//! glacierpane-dropbox-mock: mock Dropbox for trying things out without an account.
//!
//!     glacierpane-dropbox-mock [port]
//!
//! Prints `GLACIERPANE_DROPBOX_BASE=http://127.0.0.1:…` and runs until it is stopped.
//! The files are only in memory; the login page always shows the code `mock-code`.

fn main() {
    let port = std::env::args().nth(1).and_then(|p| p.parse().ok()).unwrap_or(0);
    let a = match cloudstorage::mock::Mock::on_port(port) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("glacierpane-dropbox-mock: {e}");
            std::process::exit(1);
        }
    };
    println!("GLACIERPANE_DROPBOX_BASE={}", a.address);
    loop {
        std::thread::park();
    }
}
