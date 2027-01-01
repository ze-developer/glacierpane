//! Dropbox connection against the mock: login, reading, conditional writing, deleting, errors.

use cloudstorage::mock::{Mock, CODE};
use cloudstorage::dropbox::{Login, Dropbox, content_hash};
use cloudstorage::{Provider, Condition, Error};

fn connected() -> (Mock, Dropbox) {
    let a = Mock::start().unwrap();
    let z = a.access();
    let d = Dropbox::from_access(&z).unwrap().redirect(&a.address);
    (a, d)
}

#[test]
fn login_with_code() {
    let a = Mock::start().unwrap();
    let m = Login::redirected("my-key", &a.address).unwrap();
    assert!(m.url.contains("/oauth2/authorize?client_id=my-key&response_type=code&code_challenge="));
    assert!(m.url.contains("token_access_type=offline"));
    assert!(matches!(m.finish("wrong"), Err(Error::Login(_))));
    let d = m.finish(CODE).unwrap();
    let z = d.access();
    assert_eq!(z["provider"], "dropbox");
    assert_eq!(z["appKey"], "my-key");
    assert!(z["refreshToken"].as_str().unwrap().starts_with("mock-refresh-"));
    assert_eq!(d.account().unwrap()["name"], "Mock");
}

#[test]
fn write_only_with_matching_revision() {
    let (a, d) = connected();
    let e1 = d.write("/Notes/Shopping.txt", b"Milk\n", &Condition::Fresh).unwrap();
    assert_eq!(e1.path, "/Notes/Shopping.txt");
    assert_eq!(e1.hash.as_deref(), Some(content_hash(b"Milk\n").as_str()));
    // The same content as new once more: no conflict; different content: conflict.
    assert!(d.write("/Notes/Shopping.txt", b"Milk\n", &Condition::Fresh).is_ok());
    assert_eq!(d.write("/Notes/Shopping.txt", b"Bread\n", &Condition::Fresh), Err(Error::Conflict("/Notes/Shopping.txt".into())));

    let e2 = d.write("/Notes/Shopping.txt", b"Milk\nBread\n", &Condition::Revision(e1.revision.clone())).unwrap();
    assert_ne!(e2.revision, e1.revision);
    // Another device writes in between: the old revision is no longer valid.
    a.set("/Notes/Shopping.txt", b"Eggs\n");
    assert!(matches!(
        d.write("/Notes/Shopping.txt", b"x", &Condition::Revision(e2.revision.clone())),
        Err(Error::Conflict(_))
    ));
    assert_eq!(a.content("/notes/shopping.txt").unwrap(), b"Eggs\n");
    // Deleted and a revision given: also a conflict (strict_conflict).
    a.remove("/Notes/Shopping.txt");
    assert!(matches!(d.write("/Notes/Shopping.txt", b"x", &Condition::Revision(e2.revision)), Err(Error::Conflict(_))));
    assert!(d.write("/Notes/Shopping.txt", b"x", &Condition::Always).is_ok());
}

#[test]
fn read_list_info_umlauts() {
    let (_a, d) = connected();
    for (p, t) in [("/Köln/ä.txt", "ä"), ("/Köln/b.txt", "b"), ("/Köln/Sub/c.txt", "c"), ("/top.txt", "o"), ("/x/y/z.txt", "z")] {
        d.write(p, t.as_bytes(), &Condition::Always).unwrap();
    }
    let (data, e) = d.read("/Köln/ä.txt").unwrap();
    assert_eq!(data, "ä".as_bytes());
    assert_eq!(e.path, "/Köln/ä.txt");
    assert_eq!(e.size, 2);
    // Upper or lower case does not matter, as at Dropbox.
    assert_eq!(d.info("/köln/Ä.TXT").unwrap().unwrap().path, "/Köln/ä.txt");
    assert!(d.info("/missing.txt").unwrap().is_none());
    assert!(d.info("/Köln").unwrap().unwrap().folder);
    assert!(matches!(d.read("/missing.txt"), Err(Error::NotFound(_))));

    // More entries than one page of the mock (3): list_folder/continue.
    let mut all: Vec<String> = d.list("", true).unwrap().into_iter().filter(|e| !e.folder).map(|e| e.path).collect();
    all.sort();
    assert_eq!(all, ["/Köln/Sub/c.txt", "/Köln/b.txt", "/Köln/ä.txt", "/top.txt", "/x/y/z.txt"]);
    let mut flat: Vec<(String, bool)> = d.list("/Köln", false).unwrap().into_iter().map(|e| (e.path, e.folder)).collect();
    flat.sort();
    assert_eq!(flat, [("/Köln/Sub".into(), true), ("/Köln/b.txt".into(), false), ("/Köln/ä.txt".into(), false)]);
    assert!(matches!(d.list("/doesnotexist", true), Err(Error::NotFound(_))));
}

#[test]
fn delete_conditionally() {
    let (a, d) = connected();
    let e = d.write("/a.txt", b"1", &Condition::Always).unwrap();
    let fresh = a.set("/a.txt", b"2");
    assert!(matches!(d.remove("/a.txt", Some(&e.revision)), Err(Error::Conflict(_))));
    d.remove("/a.txt", Some(&fresh)).unwrap();
    assert!(a.content("/a.txt").is_none());
    assert!(matches!(d.remove("/a.txt", None), Err(Error::NotFound(_))));
}

#[test]
fn renew_token_and_throttle() {
    let (a, d) = connected();
    d.write("/a.txt", b"1", &Condition::Always).unwrap();
    // Access token expired: silently fetches a new one.
    a.tokens_expire();
    assert_eq!(d.read("/a.txt").unwrap().0, b"1");
    // 429 with Retry-After: 1 → waits and tries again.
    a.storage.lock().unwrap().throttle = 1;
    assert_eq!(d.read("/a.txt").unwrap().0, b"1");
    // Invalid access: login required.
    let wrong = Dropbox::fresh("mock", "unknown").redirect(&a.address);
    assert!(matches!(wrong.info("/a.txt"), Err(Error::Login(_))));
}

#[test]
fn offline() {
    // A port on which nobody listens.
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", l.local_addr().unwrap());
    drop(l);
    let d = Dropbox::fresh("k", "r").redirect(&address);
    assert!(matches!(d.info("/a.txt"), Err(Error::Net(_))));
}

/// What the browser does: follow the address (the mock redirects immediately) and fetch the page.
fn browser(url: &str) -> (String, String) {
    use std::io::{Read, Write};
    let fetch = |url: &str| {
        let rest = url.strip_prefix("http://").unwrap();
        let (host, way) = rest.split_once('/').unwrap();
        let mut v = std::net::TcpStream::connect(host.replace("localhost", "127.0.0.1")).unwrap();
        write!(v, "GET /{way} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").unwrap();
        let mut a = String::new();
        v.read_to_string(&mut a).unwrap();
        a
    };
    let first = fetch(url);
    let target = first.lines().find_map(|z| z.strip_prefix("Location: ")).map(str::to_owned);
    match target {
        Some(z) => (z.clone(), fetch(&z)),
        None => (String::new(), first),
    }
}

#[test]
fn login_with_redirect() {
    use cloudstorage::redirect::Receiver;
    use std::time::Duration;
    let a = Mock::start().unwrap();
    let e = std::sync::Arc::new(Receiver::open(0).unwrap());
    let m = Login::redirected_with_redirect("my-key", &a.address, e.port()).unwrap();
    let (target, state) = m.redirect.clone().unwrap();
    assert_eq!(target, format!("http://localhost:{}/dropbox", e.port()));
    assert!(m.url.contains(&format!("&redirect_uri=http%3A%2F%2Flocalhost%3A{}%2Fdropbox&state={state}", e.port())));

    let wait = {
        let (e, state) = (e.clone(), state.clone());
        std::thread::spawn(move || e.wait("/dropbox", &state, Duration::from_secs(10)))
    };
    // Foreign requests do not end the wait.
    let (_, s) = browser(&format!("http://localhost:{}/favicon.ico", e.port()));
    assert!(s.starts_with("HTTP/1.1 404"));
    let (_, s) = browser(&format!("http://localhost:{}/dropbox?code=x&state=wrong", e.port()));
    assert!(s.starts_with("HTTP/1.1 400"));
    // The browser follows the login page; the redirect brings the code.
    let (destination, s) = browser(&m.url);
    assert!(destination.starts_with(&target), "{destination}");
    assert!(s.starts_with("HTTP/1.1 200") && s.contains("Logged in"), "{s}");
    let code = wait.join().unwrap().unwrap();
    assert_eq!(code, CODE);
    let d = m.finish(&code).unwrap();
    assert_eq!(d.account().unwrap()["name"], "Mock");
}

#[test]
fn redirect_rejected_or_cancelled() {
    use cloudstorage::redirect::Receiver;
    use std::time::Duration;
    let e = std::sync::Arc::new(Receiver::open(0).unwrap());
    let wait = {
        let e = e.clone();
        std::thread::spawn(move || e.wait("/dropbox", "s1", Duration::from_secs(10)))
    };
    let (_, s) = browser(&format!("http://localhost:{}/dropbox?error=access_denied&state=s1", e.port()));
    assert!(s.contains("rejected"));
    assert!(matches!(wait.join().unwrap(), Err(Error::Login(m)) if m.contains("access_denied")));

    let wait = {
        let e = e.clone();
        std::thread::spawn(move || e.wait("/dropbox", "s2", Duration::from_secs(10)))
    };
    std::thread::sleep(Duration::from_millis(100));
    e.cancel();
    assert!(matches!(wait.join().unwrap(), Err(Error::Otherwise(_))));
    // Without a reply: after the time limit.
    let e2 = Receiver::open(0).unwrap();
    assert!(matches!(e2.wait("/dropbox", "s3", Duration::from_millis(200)), Err(Error::Login(_))));
}
