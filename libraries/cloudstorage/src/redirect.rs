//! Logging in without typing a code: after the user has agreed, the provider sends the browser to
//! `http://localhost:<port>/<path>?code=…&state=…`, where a small server accepts the reply (OAuth for programs on the
//! computer, RFC 8252). It listens only on its own computer, accepts exactly one matching reply and then closes.
//!
//! Works only if the browser runs on the same computer as this program. Otherwise there is still the way with the code
//! that the provider shows.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::Error;

/// This is how long a login waits for the browser.
pub const DEADLINE: Duration = Duration::from_secs(10 * 60);

pub struct Receiver {
    listener: Vec<TcpListener>,
    port: u16,
    abort: Arc<AtomicBool>,
}

impl Receiver {
    /// Listen on `port` (0 = any free one), on 127.0.0.1 and, if possible, on ::1: browsers often ask for “localhost”
    /// via IPv6 first.
    pub fn open(port: u16) -> std::io::Result<Self> {
        let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
        let port = v4.local_addr()?.port();
        let mut listener = vec![v4];
        if let Ok(v6) = TcpListener::bind((Ipv6Addr::LOCALHOST, port)) {
            listener.push(v6);
        }
        for l in &listener {
            l.set_nonblocking(true)?;
        }
        Ok(Receiver { listener, port, abort: Arc::new(AtomicBool::new(false)) })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Cancels a running `wait` (new login, user cancels).
    pub fn cancel(&self) {
        self.abort.store(true, Ordering::SeqCst);
    }

    /// Wait for the reply to `path` with the matching `state`; returns the code.
    /// It answers other requests (favicon, foreign state) and keeps waiting.
    pub fn wait(&self, path: &str, state: &str, deadline: Duration) -> Result<String, Error> {
        let end = Instant::now() + deadline;
        loop {
            if self.abort.load(Ordering::SeqCst) {
                return Err(Error::Otherwise("Login cancelled".into()));
            }
            if Instant::now() >= end {
                return Err(Error::Login("no reply from the browser – start the login again".into()));
            }
            for l in &self.listener {
                if let Ok((connection, _)) = l.accept()
                    && let Some(result) = operate(connection, path, state)
                {
                    return result;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// A request of the browser. `None`: was not the expected one, keep waiting.
fn operate(mut v: TcpStream, path: &str, state: &str) -> Option<Result<String, Error>> {
    let _ = v.set_nonblocking(false);
    let _ = v.set_read_timeout(Some(Duration::from_secs(5)));
    let mut header = Vec::new();
    let mut part = [0u8; 1024];
    while !header.windows(4).any(|w| w == b"\r\n\r\n") && header.len() < 16 * 1024 {
        match v.read(&mut part) {
            Ok(0) | Err(_) => break,
            Ok(n) => header.extend_from_slice(&part[..n]),
        }
    }
    let header = String::from_utf8_lossy(&header);
    let target = header.lines().next().and_then(|z| z.strip_prefix("GET ")).and_then(|z| z.split(' ').next()).unwrap_or("");
    let (way, query) = target.split_once('?').unwrap_or((target, ""));
    if way != path {
        answer(&mut v, "404 Not Found", "Not found", "This address belongs to the login, there is nothing here.");
        return None;
    }
    let value = |name: &str| {
        query.split('&').find_map(|p| p.split_once('=').filter(|(k, _)| *k == name).map(|(_, w)| percent_gone(w)))
    };
    if value("state").as_deref() != Some(state) {
        // Not from the login that is running (old tab, foreign page).
        answer(&mut v, "400 Bad Request", "The login does not match", "This reply does not belong to the running login. Please start again in the app.");
        return None;
    }
    if let Some(code) = value("code").filter(|c| !c.is_empty()) {
        answer(&mut v, "200 OK", "Logged in", "You can close this window and go back to the app.");
        return Some(Ok(code));
    }
    let reason = value("error_description").or_else(|| value("error")).unwrap_or_else(|| "without a code".into());
    answer(&mut v, "200 OK", "Not logged in", "The login was rejected. You can close this window.");
    Some(Err(Error::Login(format!("Login rejected: {reason}"))))
}

fn answer(v: &mut TcpStream, status: &str, title: &str, text: &str) {
    let page = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>{title}</title>\
         <body style=\"font:16px system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 1em\">\
         <h1 style=\"font-size:1.4em\">{title}</h1><p>{text}</p></body></html>"
    );
    let _ = write!(
        v,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    let _ = v.flush();
}

/// Code from what the user has pasted: the code itself or the whole address the browser was sent to
/// (`http://localhost:…/dropbox?code=…&state=…`). For an address, `state` must match if the login has one.
pub fn code_from_input(input: &str, state: Option<&str>) -> Result<String, Error> {
    let e = input.trim();
    let Some((_, query)) = e.split_once('?').filter(|_| e.contains("://")) else {
        return Ok(e.to_owned());
    };
    let query = query.split('#').next().unwrap_or("");
    let value = |name: &str| {
        query.split('&').find_map(|p| p.split_once('=').filter(|(k, _)| *k == name).map(|(_, w)| percent_gone(w)))
    };
    if let Some(s) = state
        && value("state").as_deref() != Some(s)
    {
        return Err(Error::Login("this address does not belong to the running login".into()));
    }
    if let Some(reason) = value("error_description").or_else(|| value("error")) {
        return Err(Error::Login(format!("Login rejected: {reason}")));
    }
    value("code").filter(|c| !c.is_empty()).ok_or_else(|| Error::Login("there is no code in the address".into()))
}

/// Decode `%xx` and `+` of a query.
fn percent_gone(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                let hex = |c: u8| (c as char).to_digit(16);
                match (hex(b[i + 1]), hex(b[i + 2])) {
                    (Some(h), Some(l)) => {
                        out.push((h * 16 + l) as u8);
                        i += 2;
                    }
                    _ => out.push(b'%'),
                }
            }
            x => out.push(x),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_from_address_or_code() {
        assert_eq!(code_from_input("  abc ", Some("s")).unwrap(), "abc");
        assert_eq!(code_from_input("http://localhost:1/dropbox?code=a%2Bb&state=s", Some("s")).unwrap(), "a+b");
        assert!(code_from_input("http://localhost:1/dropbox?code=a&state=x", Some("s")).is_err());
        assert!(code_from_input("http://localhost:1/dropbox?state=s", Some("s")).is_err());
        assert_eq!(code_from_input("db-key://2/token?state=s&code=a", Some("s")).unwrap(), "a");
        assert!(code_from_input("db-key://2/token?state=s&error=access_denied", Some("s")).unwrap_err().to_string().contains("access_denied"));
    }

    #[test]
    fn percent() {
        assert_eq!(percent_gone("a%2Fb+c%3d"), "a/b c=");
        assert_eq!(percent_gone("100%"), "100%");
        assert_eq!(percent_gone("%C3%BC"), "\u{fc}");
    }
}
