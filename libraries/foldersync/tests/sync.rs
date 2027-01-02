//! Two devices sync via the Dropbox mock.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use cloudstorage::mock::Mock;
use cloudstorage::dropbox::Dropbox;
use cloudstorage::{Condition, Entry, Error};
use foldersync::{Base, CloudFolder, Failure, Limits, ManyMissing, Options, Peer, Report};
use serde_json::{Value, json};

static NR: AtomicUsize = AtomicUsize::new(0);

fn folder(name: &str) -> PathBuf {
    // In cargo's target folder (deleted with `cargo clean`), not in /tmp.
    let p = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("foldersync-{}-{}-{name}", std::process::id(), NR.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

/// A base with one local folder and one remote folder.
struct Device {
    base: Base,
    id: String,
    address: String,
    access: Value,
}

impl Device {
    fn peer(&self) -> Box<dyn Peer> {
        self.peer_at(&self.base.remote(&self.id).unwrap().path)
    }

    fn peer_at(&self, path: &str) -> Box<dyn Peer> {
        let d = Dropbox::from_access(&self.access).unwrap().redirect(&self.address);
        Box::new(CloudFolder::new(Arc::new(d), path))
    }

    fn run(&self, o: Options) -> Result<Report, Failure> {
        self.base.sync_with(&self.id, self.peer(), &o)
    }

    /// Events of the log, oldest first: `side path event`.
    fn events(&self) -> Vec<String> {
        let mut l = self.base.changes(Some(&self.id), None, 1000).unwrap();
        l.reverse();
        l.iter().map(|c| ["side", "path", "event"].map(|k| c[k].as_str().unwrap()).join(" ")).collect()
    }

    fn known(&self, name: &str) -> Value {
        serde_json::from_slice(&std::fs::read(self.base.remote_folder(&self.id).join(name)).unwrap()).unwrap()
    }
}

fn device_at(a: &Mock, name: &str, path: &str) -> (PathBuf, Device) {
    let (o, base) = (folder(name), Base::open(&folder(&format!("{name}-base"))).unwrap());
    let local = base.add_local(Some(&o)).unwrap();
    let id = base.add_remote(name, &local, "dropbox", path).unwrap();
    (o, Device { base, id, address: a.address.clone(), access: a.access() })
}

fn device(a: &Mock, name: &str) -> (PathBuf, Device) {
    device_at(a, name, "/Notes")
}

/// The app has to decide: code and details.
fn problem(r: Result<Report, Failure>) -> (&'static str, Value) {
    match r {
        Err(Failure::Problem(p)) => (p.code, p.details),
        r => panic!("{r:?}"),
    }
}

fn write(o: &Path, rel: &str, text: &str) {
    let p = o.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

fn read(o: &Path, rel: &str) -> Option<String> {
    std::fs::read_to_string(o.join(rel)).ok()
}

fn sync(g: &Device) -> Report {
    let b = g.run(Options::default()).unwrap();
    assert!(b.error.is_empty() && b.abort.is_none(), "{b:?}");
    b
}

/// Merge lines like a simple app: all lines from both, without duplicates.
fn rows_merge(_: &str, base: Option<&[u8]>, l: &[u8], r: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let base: Vec<&str> = base.map(|b| std::str::from_utf8(b).unwrap().lines().collect()).unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    for z in std::str::from_utf8(r).unwrap().lines().chain(std::str::from_utf8(l).unwrap().lines()) {
        if !out.iter().any(|a| a == z) {
            out.push(z.to_owned());
        }
    }
    // What was deleted from the base on one side stays deleted.
    let l: Vec<&str> = std::str::from_utf8(l).unwrap().lines().collect();
    let r: Vec<&str> = std::str::from_utf8(r).unwrap().lines().collect();
    out.retain(|z| !(base.contains(&z.as_str()) && (!l.contains(&z.as_str()) || !r.contains(&z.as_str()))));
    Ok(Some(out.iter().map(|z| format!("{z}\n")).collect::<String>().into_bytes()))
}

#[test]
fn two_devices_different_files() {
    let a = Mock::start().unwrap();
    let (o1, g1) = device(&a, "one");
    let (o2, g2) = device(&a, "two");
    write(&o1, "Shopping.txt", "Milk\n");
    write(&o1, "Under/Folder/deep.txt", "deep\n");
    let b = sync(&g1);
    assert_eq!(b.uploaded.len(), 2);
    assert_eq!(a.content("/Notes/Under/Folder/deep.txt").unwrap(), b"deep\n");

    let b = sync(&g2);
    assert_eq!(b.downloaded.len(), 2);
    assert_eq!(read(&o2, "Shopping.txt").as_deref(), Some("Milk\n"));

    // Both change different files without knowing of each other.
    write(&o1, "Shopping.txt", "Milk\nBread\n");
    write(&o2, "Under/Folder/deep.txt", "deeper\n");
    write(&o2, "Fresh.txt", "fresh\n");
    let b2 = sync(&g2);
    assert_eq!(b2.uploaded, ["Fresh.txt", "Under/Folder/deep.txt"]);
    let b1 = sync(&g1);
    assert_eq!(b1.uploaded, ["Shopping.txt"]);
    assert_eq!(b1.downloaded, ["Fresh.txt", "Under/Folder/deep.txt"]);
    sync(&g2);
    for o in [&o1, &o2] {
        assert_eq!(read(o, "Shopping.txt").as_deref(), Some("Milk\nBread\n"));
        assert_eq!(read(o, "Under/Folder/deep.txt").as_deref(), Some("deeper\n"));
        assert_eq!(read(o, "Fresh.txt").as_deref(), Some("fresh\n"));
    }

    // Nothing changed: only the list and the account are requested, nothing read or written.
    let before = a.storage.lock().unwrap().requests;
    let b = sync(&g1);
    assert_eq!(b.unchanged, 3);
    assert_eq!(a.storage.lock().unwrap().requests - before, 3, "list in two pages (mock: 3 per page) and the account");
    let st: Vec<_> = g1.base.status(&g1.id, None).unwrap().into_iter().map(|s| (s.path, s.state)).collect();
    assert!(st.iter().all(|(_, z)| *z == "synced"), "{st:?}");
}

#[test]
fn both_change_the_same_file_merges() {
    let a = Mock::start().unwrap();
    let (o1, g1) = device(&a, "one");
    let (o2, g2) = device(&a, "two");
    write(&o1, "List.txt", "a\nb\nc\n");
    sync(&g1);
    sync(&g2);
    write(&o1, "List.txt", "a\nb\nc\nfrom one\n");
    write(&o2, "List.txt", "b\nc\nfrom two\n"); // “a” deleted
    sync(&g1);
    let seen = Mutex::new(None);
    let merge = |p: &str, base: Option<&[u8]>, l: &[u8], r: &[u8]| {
        *seen.lock().unwrap() = Some((p.to_owned(), base.map(<[u8]>::to_vec), l.to_vec(), r.to_vec()));
        rows_merge(p, base, l, r)
    };
    let b = g2.run(Options { merge: Some(&merge), ..Options::default() }).unwrap();
    assert_eq!(b.merged, ["List.txt"]);
    let (p, base, l, r) = seen.lock().unwrap().clone().unwrap();
    assert_eq!(p, "List.txt");
    assert_eq!(base.as_deref(), Some(&b"a\nb\nc\n"[..]));
    assert_eq!(l, b"b\nc\nfrom two\n");
    assert_eq!(r, b"a\nb\nc\nfrom one\n");
    assert_eq!(read(&o2, "List.txt").as_deref(), Some("b\nc\nfrom one\nfrom two\n"));
    sync(&g1);
    assert_eq!(read(&o1, "List.txt").as_deref(), Some("b\nc\nfrom one\nfrom two\n"));
    assert_eq!(a.content("/Notes/List.txt").unwrap(), b"b\nc\nfrom one\nfrom two\n");
}

#[test]
fn without_merge_conflict_copy() {
    let a = Mock::start().unwrap();
    let (o1, g1) = device(&a, "one");
    let (o2, g2) = device(&a, "two");
    write(&o1, "x.txt", "old\n");
    sync(&g1);
    sync(&g2);
    write(&o1, "x.txt", "one\n");
    write(&o2, "x.txt", "two\n");
    sync(&g1);
    let b = sync(&g2);
    assert_eq!(b.conflict_copies.len(), 1);
    let copy = &b.conflict_copies[0];
    assert!(copy.starts_with("x (conflict "), "{copy}");
    assert_eq!(read(&o2, "x.txt").as_deref(), Some("one\n"));
    assert_eq!(read(&o2, copy).as_deref(), Some("two\n"));
    // The copy is in the cloud too and so reaches the other device.
    sync(&g1);
    assert_eq!(read(&o1, copy).as_deref(), Some("two\n"));
}

#[test]
fn both_new_without_base() {
    let a = Mock::start().unwrap();
    let (o1, g1) = device(&a, "one");
    let (o2, g2) = device(&a, "two");
    write(&o1, "equal.txt", "same\n");
    write(&o2, "equal.txt", "same\n");
    write(&o1, "different.txt", "one\n");
    write(&o2, "different.txt", "two\n");
    sync(&g1);
    let base_was = Mutex::new(Some(Vec::new()));
    let merge = |p: &str, base: Option<&[u8]>, l: &[u8], r: &[u8]| {
        *base_was.lock().unwrap() = base.map(<[u8]>::to_vec);
        rows_merge(p, base, l, r)
    };
    let b = g2.run(Options { merge: Some(&merge), ..Options::default() }).unwrap();
    assert_eq!(b.merged, ["different.txt"]);
    assert_eq!(b.unchanged, 1, "same content: only remembered");
    assert_eq!(*base_was.lock().unwrap(), None);
    assert_eq!(read(&o2, "different.txt").as_deref(), Some("one\ntwo\n"));
}

#[test]
fn delete_and_delete_versus_change() {
    let a = Mock::start().unwrap();
    let (o1, g1) = device(&a, "one");
    let (o2, g2) = device(&a, "two");
    write(&o1, "way.txt", "1\n");
    write(&o1, "Folder/stays.txt", "2\n");
    write(&o1, "Folder/also-gone.txt", "3\n");
    sync(&g1);
    sync(&g2);
    std::fs::remove_file(o1.join("way.txt")).unwrap();
    // Deleted here, changed there: the change wins.
    std::fs::remove_file(o1.join("Folder/stays.txt")).unwrap();
    write(&o2, "Folder/stays.txt", "2 changed\n");
    std::fs::remove_file(o2.join("Folder/also-gone.txt")).unwrap();
    let b2 = sync(&g2);
    assert_eq!(b2.deleted_removes, ["Folder/also-gone.txt"]);
    let b1 = sync(&g1);
    assert_eq!(b1.deleted_removes, ["way.txt"]);
    assert_eq!(b1.deleted_local, ["Folder/also-gone.txt"]);
    assert_eq!(b1.downloaded, ["Folder/stays.txt"]);
    let b2 = sync(&g2);
    assert_eq!(b2.deleted_local, ["way.txt"]);
    assert!(a.content("/Notes/way.txt").is_none());
    assert_eq!(read(&o1, "Folder/stays.txt").as_deref(), Some("2 changed\n"));
    assert!(!o2.join("way.txt").exists());
}

/// Remote at which another device writes exactly before the first write.
struct Race {
    inside: Box<dyn Peer>,
    mock: Arc<Mock>,
    once: Mutex<Option<(String, String)>>,
}

impl Peer for Race {
    fn kind(&self) -> &str {
        self.inside.kind()
    }
    fn files(&self) -> Result<Option<Vec<Entry>>, Error> {
        self.inside.files()
    }
    fn info(&self, p: &str) -> Result<Option<Entry>, Error> {
        self.inside.info(p)
    }
    fn read(&self, p: &str) -> Result<(Vec<u8>, Entry), Error> {
        self.inside.read(p)
    }
    fn write(&self, p: &str, d: &[u8], w: &Condition) -> Result<Entry, Error> {
        if let Some((path, text)) = self.once.lock().unwrap().take() {
            self.mock.set(&path, text.as_bytes());
        }
        self.inside.write(p, d, w)
    }
    fn remove(&self, p: &str, r: &str) -> Result<(), Error> {
        self.inside.remove(p, r)
    }
    fn hash(&self, d: &[u8]) -> Option<String> {
        self.inside.hash(d)
    }
}

#[test]
fn race_while_uploading() {
    let a = Arc::new(Mock::start().unwrap());
    let (o1, g1) = device(&a, "one");
    write(&o1, "List.txt", "a\n");
    sync(&g1);
    let (o2, g2) = device(&a, "two");
    sync(&g2);
    write(&o2, "List.txt", "a\ntwo\n");
    // Between list and upload a third device writes.
    let w = Race { inside: g2.peer(), mock: a.clone(), once: Mutex::new(Some(("/Notes/List.txt".into(), "a\nthree\n".into()))) };
    let b = g2.base.sync_with(&g2.id, Box::new(w), &Options { merge: Some(&rows_merge), ..Options::default() }).unwrap();
    assert!(b.error.is_empty(), "{b:?}");
    assert_eq!(b.merged, ["List.txt"], "{b:?}");
    assert_eq!(a.content("/Notes/List.txt").unwrap(), b"a\nthree\ntwo\n");
    assert_eq!(read(&o2, "List.txt").as_deref(), Some("a\nthree\ntwo\n"));
}

#[test]
fn offline_aborts_and_catches_up() {
    let a = Mock::start().unwrap();
    let (o1, mut g1) = device(&a, "one");
    write(&o1, "a.txt", "1\n");
    sync(&g1);
    write(&o1, "a.txt", "2\n");
    let access = std::mem::replace(&mut g1.access, json!({"provider": "dropbox", "appKey": "mock", "refreshToken": "unknown"}));
    assert!(matches!(g1.run(Options::default()).unwrap().abort, Some(Error::Login(_))));
    let address = std::mem::replace(&mut g1.address, "http://127.0.0.1:9".into());
    assert!(matches!(g1.run(Options::default()).unwrap().abort, Some(Error::Net(_) | Error::Login(_))));
    g1.address = address;
    assert_eq!(g1.base.status(&g1.id, None).unwrap()[0].state, "changed");
    g1.access = access;
    assert_eq!(sync(&g1).uploaded, ["a.txt"]);
}

#[test]
fn only_certain_files() {
    let a = Mock::start().unwrap();
    let (o, g) = device_at(&a, "only", "/");
    write(&o, "Passwords.kdbx", "secret");
    write(&o, "other.txt", "not");
    let only = |f: &str| g.run(Options { files: Some(vec![f.into()]), ..Options::default() });
    assert_eq!(only("Passwords.kdbx").unwrap().uploaded, ["Passwords.kdbx"]);
    assert!(a.content("/other.txt").is_none());
    assert!(only("../x").is_err());
    assert_eq!(g.known("local_state.json")["last_full_sync"], Value::Null);
    sync(&g);
    assert!(g.known("remote_state.json")["last_full_sync"].is_string());
}

/// Connected to another (empty) account: nothing may disappear here. The app can start over with it.
#[test]
fn another_account_is_a_problem() {
    let (a, other) = (Mock::start().unwrap(), Mock::start().unwrap());
    a.storage.lock().unwrap().account = "one".into();
    other.storage.lock().unwrap().account = "two".into();
    let (o, mut g) = device(&a, "account");
    write(&o, "a.txt", "1\n");
    sync(&g);
    (g.address, g.access) = (other.address.clone(), other.access());
    let (code, details) = problem(g.run(Options::default()));
    assert_eq!((code, &details["known"], &details["current"]), ("wrong_account", &json!("one"), &json!("two")));
    g.base.reset_remote(&g.id).unwrap();
    let b = sync(&g);
    assert!(b.deleted_local.is_empty(), "{b:?}");
    assert_eq!(b.uploaded, ["a.txt"]);
    assert_eq!(read(&o, "a.txt").as_deref(), Some("1\n"));
    assert_eq!(a.content("/Notes/a.txt").unwrap(), b"1\n");
}

/// What cannot be read at the moment is not deleted.
#[cfg(unix)]
#[test]
fn unreadable_is_not_deleted() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "unreadable");
    write(&o, "sub/a.txt", "1\n");
    write(&o, "b.txt", "2\n");
    sync(&g);
    let sub = o.join("sub");
    std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o000)).unwrap();
    let locked = std::fs::read_dir(&sub).is_err();
    if !locked {
        // root may read everything: a link to itself cannot be read by anybody.
        std::fs::remove_dir_all(&sub).unwrap();
        symlink("sub", &sub).unwrap();
    }
    let b = g.run(Options::default()).unwrap();
    assert!(b.deleted_removes.is_empty() && !b.error.is_empty(), "{b:?}");
    assert_eq!(a.content("/Notes/sub/a.txt").unwrap(), b"1\n");
    if locked {
        std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(sync(&g).unchanged, 2);
    }
}

#[test]
fn missing_local_folder() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "drive");
    write(&o, "a.txt", "1\n");
    write(&o, "sub/b.txt", "2\n");
    sync(&g);
    std::fs::remove_dir_all(&o).unwrap();
    // Also if the app allows deleting: a missing folder is something else than deleted files.
    for many_missing in [ManyMissing::Raise, ManyMissing::Delete, ManyMissing::Restore] {
        let (code, details) = problem(g.run(Options { many_missing, ..Options::default() }));
        assert_eq!((code, &details["path"], &details["started"]), ("local_folder_missing", &json!(o), &Value::Null));
    }
    assert!(!o.exists() && g.base.status(&g.id, None).is_err());
    assert!(a.content("/Notes/a.txt").is_some() && a.content("/Notes/sub/b.txt").is_some());
    g.base.reset_remote(&g.id).unwrap();
    assert_eq!(sync(&g).downloaded, ["a.txt", "sub/b.txt"]);
}

#[test]
fn missing_remote_folder() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "gone");
    write(&o, "a.txt", "1\n");
    sync(&g);
    a.remove("/Notes/a.txt");
    a.remove("/Notes");
    assert_eq!(problem(g.run(Options { many_missing: ManyMissing::Delete, ..Options::default() })).0, "remote_folder_missing");
    assert_eq!(read(&o, "a.txt").as_deref(), Some("1\n"));
    g.base.reset_remote(&g.id).unwrap();
    assert_eq!(sync(&g).uploaded, ["a.txt"]);
}

/// Missing here or there: the same rule on both sides.
#[test]
fn many_missing_files() {
    for here in [true, false] {
        let a = Mock::start().unwrap();
        let (o, g) = device(&a, "many");
        let name = |i: usize| format!("{i:02}.txt");
        (0..30).for_each(|i| write(&o, &name(i), "x\n"));
        sync(&g);
        let delete = |r: std::ops::Range<usize>| {
            r.for_each(|i| if here { std::fs::remove_file(o.join(name(i))).unwrap() } else { a.remove(&format!("/Notes/{}", name(i))) })
        };
        let deleted = |b: &Report| if here { b.deleted_removes.len() } else { b.deleted_local.len() };
        // Ten are still allowed.
        delete(0..10);
        assert_eq!(deleted(&sync(&g)), 10);
        delete(10..21);
        let (code, details) = problem(g.run(Options::default()));
        let missing = &details[if here { "missingLocal" } else { "missingRemote" }];
        assert_eq!((code, &details["known"], missing.as_array().unwrap().len()), ("many_files_missing", &json!(20), 11));
        // An agreement counts only for the files that were named.
        let confirmed: Vec<String> = missing.as_array().unwrap().iter().map(|p| p.as_str().unwrap().into()).collect();
        delete(21..22);
        assert_eq!(problem(g.run(Options { confirmed: confirmed.clone(), ..Options::default() })).0, "many_files_missing");
        if here {
            let b = g.run(Options { confirmed: [confirmed, vec![name(21)]].concat(), ..Options::default() }).unwrap();
            assert_eq!(deleted(&b), 12);
            assert!(g.events().contains(&"remote 21.txt confirmed".into()));
        } else {
            let b = g.run(Options { many_missing: ManyMissing::Restore, ..Options::default() }).unwrap();
            assert_eq!((deleted(&b), b.uploaded.len()), (0, 12));
            assert!(a.content("/Notes/10.txt").is_some());
        }
        assert_eq!(sync(&g).unchanged, if here { 8 } else { 20 });
    }
}

#[test]
fn limits_and_all_missing() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "limits");
    (0..4).for_each(|i| write(&o, &format!("{i}.txt"), "x\n"));
    sync(&g);
    g.base.set_limits(Limits { files: 1, percent: 40 }).unwrap();
    std::fs::remove_file(o.join("0.txt")).unwrap();
    std::fs::remove_file(o.join("1.txt")).unwrap();
    assert_eq!(problem(g.run(Options::default())).0, "many_files_missing");
    g.base.set_limits(Limits::default()).unwrap();
    assert_eq!(sync(&g).deleted_removes.len(), 2);
    // All that are left: always a problem, e.g. a mount point without its drive.
    std::fs::remove_file(o.join("2.txt")).unwrap();
    std::fs::remove_file(o.join("3.txt")).unwrap();
    assert_eq!(problem(g.run(Options::default())).0, "many_files_missing");
    assert_eq!(g.run(Options { many_missing: ManyMissing::Delete, ..Options::default() }).unwrap().deleted_removes.len(), 2);
}

/// Remote that removes the local folder before the first upload (drive pulled out in the middle).
struct PulledOut(Box<dyn Peer>, PathBuf);

impl Peer for PulledOut {
    fn kind(&self) -> &str {
        self.0.kind()
    }
    fn files(&self) -> Result<Option<Vec<Entry>>, Error> {
        self.0.files()
    }
    fn info(&self, p: &str) -> Result<Option<Entry>, Error> {
        self.0.info(p)
    }
    fn read(&self, p: &str) -> Result<(Vec<u8>, Entry), Error> {
        self.0.read(p)
    }
    fn write(&self, p: &str, d: &[u8], w: &Condition) -> Result<Entry, Error> {
        std::fs::remove_dir_all(&self.1).unwrap();
        self.0.write(p, d, w)
    }
    fn remove(&self, p: &str, r: &str) -> Result<(), Error> {
        self.0.remove(p, r)
    }
    fn hash(&self, d: &[u8]) -> Option<String> {
        self.0.hash(d)
    }
}

#[test]
fn drive_removed_during_the_sync() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "pulled");
    ["a", "b", "c"].iter().for_each(|n| write(&o, &format!("{n}.txt"), "1\n"));
    sync(&g);
    write(&o, "a.txt", "changed\n");
    let r = g.base.sync_with(&g.id, Box::new(PulledOut(g.peer(), o.clone())), &Options { many_missing: ManyMissing::Delete, ..Options::default() });
    let (code, details) = problem(r);
    assert_eq!((code, &details["started"]), ("local_folder_missing", &json!(true)));
    assert!(!o.exists());
    for n in ["a", "b", "c"] {
        assert!(a.content(&format!("/Notes/{n}.txt")).is_some(), "{n}");
    }
}

/// The cloud does not distinguish upper and lower case, also not for `Ü`.
#[test]
fn remote_folder_written_differently() {
    let a = Mock::start().unwrap();
    a.set("/ÄÖÜ/a.txt", b"1\n");
    let (o, g) = device_at(&a, "case", "/äöü");
    assert_eq!(sync(&g).downloaded, ["a.txt"]);
    assert_eq!(sync(&g).unchanged, 1);
    assert_eq!(read(&o, "a.txt").as_deref(), Some("1\n"));
}

/// One local folder with two remote folders: each has its own memory.
#[test]
fn chain() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "chain");
    let local = g.base.remote(&g.id).unwrap().local;
    let second = Device { id: g.base.add_remote("second", &local, "dropbox", "/Second").unwrap(), base: Base::open(g.base.folder()).unwrap(), address: a.address.clone(), access: a.access() };
    write(&o, "a.txt", "1\n");
    write(&o, "b.txt", "1\n");
    sync(&g);
    sync(&second);
    a.remove("/Notes/a.txt");
    a.set("/Notes/b.txt", b"2\n");
    sync(&g);
    let b = sync(&second);
    assert_eq!((b.uploaded, b.deleted_removes), (vec!["b.txt".into()], vec!["a.txt".into()]));
    assert!(g.base.remove_local(&local).is_err(), "still connected");
    g.base.remove_remote(&second.id).unwrap();
    assert!(!g.base.folder().join("remote").join(&second.id).exists());
    assert_eq!(a.content("/Second/b.txt").unwrap(), b"2\n");
    assert_eq!(second.events().last().unwrap(), "remote b.txt updated", "the log stays");
}

#[test]
fn local_folder_moves() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "moves");
    write(&o, "a.txt", "1\n");
    sync(&g);
    let to = folder("moved");
    std::fs::remove_dir(&to).unwrap();
    std::fs::rename(&o, &to).unwrap();
    g.base.set_local(&g.base.remote(&g.id).unwrap().local, &to).unwrap();
    assert_eq!(sync(&g).unchanged, 1);
}

#[test]
fn content_of_the_base() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "content");
    write(&o, "Under/Shopping.txt", "Milk\n");
    write(&o, "stays.txt", "x\n");
    sync(&g);
    let copy = g.base.remote_folder(&g.id).join("remote/Under/Shopping.txt");
    assert_eq!(std::fs::read(&copy).unwrap(), b"Milk\n");
    let (l, r) = (g.known("local_state.json"), g.known("remote_state.json"));
    assert!(l["saved_at"].is_string() && r["last_full_sync"].is_string());
    assert!(l["files"]["Under/Shopping.txt"]["sha256"].is_string() && r["files"]["Under/Shopping.txt"]["revision"].is_string());
    assert!(g.base.locals().unwrap().keys().chain([&g.id]).all(|id| id.len() == 16));
    // Only the files of the user are in both folders.
    assert_eq!(std::fs::read_dir(&o).unwrap().count(), 2);
    write(&o, "other.txt", "x\n");
    std::fs::remove_file(o.join("Under/Shopping.txt")).unwrap();
    sync(&g);
    assert!(!copy.parent().unwrap().exists());
    let events: Vec<String> = g.events().into_iter().filter(|e| !e.contains("stays")).collect();
    assert_eq!(
        events,
        [
            "local Under/Shopping.txt seen_new", "remote Under/Shopping.txt created",
            "local other.txt seen_new", "local Under/Shopping.txt seen_missing", "remote other.txt created", "remote Under/Shopping.txt deleted",
        ]
    );
    // Without a path of its own the local folder is in the base.
    let id = g.base.add_local(None).unwrap();
    assert_eq!(g.base.locals().unwrap()[&id], g.base.folder().join("local").join(&id));
}

#[test]
fn folders_overlap() {
    let o = folder("overlap");
    let base = Base::open(&o.join("base")).unwrap();
    let code = |p: &Path| base.add_local(Some(p)).map_err(|e| e.code());
    std::fs::create_dir_all(o.join("one")).unwrap();
    assert!(code(&o.join("one")).is_ok());
    assert_eq!(code(&o.join("one")), Err("folders_overlap"));
    assert_eq!(code(&o.join("one/sub/not-there")), Err("folders_overlap"));
    assert_eq!(code(&o.join("x/../one")), Err("folders_overlap"));
    assert_eq!(code(&o.join("base/remote")), Err("folders_overlap"));
    assert_eq!(code(&o), Err("base_inside_folder"));
    assert!(code(Path::new("relative")).is_err());
    assert!(code(&o.join("one more")).is_ok());
    assert_eq!(base.locals().unwrap().len(), 2, "rejected ones are not added");
}

/// It can also happen later, e.g. with a link.
#[cfg(unix)]
#[test]
fn folders_overlap_later() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "later");
    write(&o, "a.txt", "1\n");
    sync(&g);
    let other = folder("other");
    g.base.add_local(Some(&other)).unwrap();
    std::fs::remove_dir(&other).unwrap();
    std::os::unix::fs::symlink(&o, &other).unwrap();
    write(&o, "a.txt", "2\n");
    assert_eq!(problem(g.run(Options::default())).0, "folders_overlap");
    assert_eq!(a.content("/Notes/a.txt").unwrap(), b"1\n");
}

#[test]
fn damaged_database_and_state() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "damaged");
    write(&o, "a.txt", "1\n");
    sync(&g);
    write(&o, "a.txt", "2\n");
    let db = g.base.folder().join("foldersync.sqlite");
    for content in [Some("this is not a database, but long enough to be looked at by SQLite as if it were one, with its whole header of 100 bytes"), Some(""), None] {
        match content {
            Some(c) => std::fs::write(&db, c).unwrap(),
            None => std::fs::remove_file(&db).unwrap(),
        }
        assert_eq!(problem(g.run(Options::default())).0, "database_damaged", "{content:?}");
        assert!(g.base.changes(None, None, 1).is_err());
    }
    assert_eq!(a.content("/Notes/a.txt").unwrap(), b"1\n");
    g.base.reset_database().unwrap();
    assert_eq!(sync(&g).uploaded, ["a.txt"]);

    let state = g.base.remote_folder(&g.id).join("remote_state.json");
    std::fs::write(&state, "{half").unwrap();
    let (code, details) = problem(g.run(Options::default()));
    assert_eq!((code, &details["remote"]), ("state_damaged", &json!(g.id)));
    // Only one of the two files is there: nothing counts as known, nothing is deleted.
    std::fs::remove_file(&state).unwrap();
    std::fs::remove_file(o.join("a.txt")).unwrap();
    assert_eq!(sync(&g).downloaded, ["a.txt"]);
}

#[test]
fn delete_changes() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "log");
    write(&o, "a.txt", "1\n");
    sync(&g);
    assert_eq!(g.base.delete_changes("2000-01-01T00:00:00Z", None).unwrap(), 0);
    assert_eq!(g.base.delete_changes("2999-01-01T00:00:00Z", Some("another")).unwrap(), 0);
    assert_eq!(g.base.delete_changes("2999-01-01T00:00:00Z", Some(&g.id)).unwrap(), 2);
    assert!(g.events().is_empty());
    sync(&g);
    assert!(g.events().is_empty(), "nothing changed, nothing to log");
}

/// Another program with the same base: only one syncs.
#[test]
fn one_sync_at_a_time() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "busy");
    write(&o, "a.txt", "1\n");
    let second = Base::open(g.base.folder()).unwrap();
    let code = Mutex::new(None);
    let progress = |_: &str, _: &str| *code.lock().unwrap() = second.reset_remote(&g.id).map_err(|e| e.code()).err();
    g.run(Options { progress: Some(&progress), ..Options::default() }).unwrap();
    assert_eq!(*code.lock().unwrap(), Some("busy"));
    assert!(second.reset_remote(&g.id).is_ok());
}

/// A selection with only a new file: the missing folder is still a problem, on both sides.
#[test]
fn missing_folder_with_selection() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "selection");
    (0..20).for_each(|i| write(&o, &format!("{i}.txt"), "x\n"));
    sync(&g);
    let only = || g.run(Options { files: Some(vec!["new.txt".into()]), ..Options::default() });
    std::fs::rename(&o, o.with_extension("away")).unwrap();
    assert_eq!(problem(only()).0, "local_folder_missing");
    assert!(!o.exists());
    std::fs::rename(o.with_extension("away"), &o).unwrap();
    (0..20).for_each(|i| a.remove(&format!("/Notes/{i}.txt")));
    a.remove("/Notes");
    write(&o, "new.txt", "x\n");
    assert_eq!(problem(only()).0, "remote_folder_missing");
}

/// A new remote folder must not create a local folder that another one knows.
#[test]
fn missing_folder_known_by_another_remote() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "another");
    write(&o, "a.txt", "1\n");
    sync(&g);
    a.set("/Second/b.txt", b"2\n");
    let id = g.base.add_remote("second", &g.base.remote(&g.id).unwrap().local, "dropbox", "/Second").unwrap();
    let second = Device { id, base: Base::open(g.base.folder()).unwrap(), address: a.address.clone(), access: a.access() };
    std::fs::remove_dir_all(&o).unwrap();
    assert_eq!(problem(second.run(Options::default())).0, "local_folder_missing");
    assert!(!o.exists());
    g.base.reset_remote(&g.id).unwrap();
    assert_eq!(sync(&second).downloaded, ["b.txt"]);
}

/// If the old state cannot be deleted, it must not count for another account.
#[cfg(unix)]
#[test]
fn reset_that_fails_keeps_the_account() {
    use std::os::unix::fs::PermissionsExt;
    let a = Mock::start().unwrap();
    a.storage.lock().unwrap().account = "one".into();
    let (o, g) = device(&a, "reset");
    write(&o, "a.txt", "1\n");
    sync(&g);
    let f = g.base.remote_folder(&g.id);
    std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o500)).unwrap();
    let r = g.base.reset_remote(&g.id);
    std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o700)).unwrap();
    // root may delete anyway.
    if r.is_err() {
        assert_eq!(g.base.remote(&g.id).unwrap().account.as_deref(), Some("one"));
        g.base.reset_remote(&g.id).unwrap();
    }
    assert_eq!(g.base.remote(&g.id).unwrap().account, None);
    assert_eq!(sync(&g).unchanged, 1);
}

/// Two folders that overlap do not stop a third one.
#[cfg(unix)]
#[test]
fn overlap_of_others_does_not_matter() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "third");
    write(&o, "a.txt", "1\n");
    let (one, two) = (folder("third-one"), folder("third-two"));
    g.base.add_local(Some(&one)).unwrap();
    let id = g.base.add_local(Some(&two)).unwrap();
    std::fs::remove_dir(&two).unwrap();
    std::os::unix::fs::symlink(&one, &two).unwrap();
    assert_eq!(sync(&g).uploaded, ["a.txt"]);
    let bad = g.base.add_remote("bad", &id, "dropbox", "/Bad").unwrap();
    assert_eq!(problem(g.base.sync_with(&bad, g.peer(), &Options::default())).0, "folders_overlap");
}

#[test]
fn damaged_lists() {
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "lists");
    write(&o, "a.txt", "1\n");
    sync(&g);
    for name in ["remotes.json", "locals.json"] {
        let (kept, id) = (g.base.locals().unwrap(), g.base.remotes().unwrap().into_keys().next().unwrap());
        std::fs::write(g.base.folder().join(name), "{half").unwrap();
        assert_eq!(problem(g.base.sync_with(&id, g.peer_at("/Notes"), &Options::default())).0, "state_damaged");
        g.base.reset_lists().unwrap();
        assert!(g.base.remotes().unwrap().is_empty() && !g.base.remote_folder(&id).exists());
        let local = match g.base.locals().unwrap() {
            l if name == "remotes.json" => {
                assert_eq!(l, kept);
                l.into_keys().next().unwrap()
            }
            l => {
                assert!(l.is_empty());
                g.base.add_local(Some(&o)).unwrap()
            }
        };
        let id = g.base.add_remote("again", &local, "dropbox", "/Notes").unwrap();
        let b = g.base.sync_with(&id, g.peer_at("/Notes"), &Options::default()).unwrap();
        assert_eq!((b.unchanged, b.deleted_removes.len()), (1, 0));
    }
    // Lists that can be read stay.
    std::fs::write(g.base.folder().join("settings.json"), "").unwrap();
    g.base.reset_lists().unwrap();
    assert_eq!((g.base.limits().unwrap(), g.base.remotes().unwrap().len()), (Limits::default(), 1));
}

/// Damage in the middle of the database: found when the base is used for the first time.
#[test]
fn damaged_page_in_the_database() {
    use std::io::{Seek, SeekFrom, Write};
    let a = Mock::start().unwrap();
    let (o, g) = device(&a, "page");
    (0..200).for_each(|i| write(&o, &format!("{i}.txt"), "x\n"));
    sync(&g);
    let db = g.base.folder().join("foldersync.sqlite");
    let size = std::fs::metadata(&db).unwrap().len();
    let mut f = std::fs::OpenOptions::new().write(true).open(&db).unwrap();
    f.seek(SeekFrom::Start(size / 2 / 4096 * 4096)).unwrap();
    f.write_all(&[0xff; 4096]).unwrap();
    let again = Base::open(g.base.folder()).unwrap();
    assert_eq!(problem(again.sync_with(&g.id, g.peer(), &Options::default())).0, "database_damaged");
}
