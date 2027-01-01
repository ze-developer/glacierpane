//! Two devices sync via the Dropbox mock.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use cloudstorage::mock::Mock;
use cloudstorage::dropbox::Dropbox;
use cloudstorage::{Condition, Entry, Error};
use foldersync::{FolderSync, Report, CloudFolder, Peer};

static NR: AtomicUsize = AtomicUsize::new(0);

fn folder(name: &str) -> PathBuf {
    // In cargo's target folder (deleted with `cargo clean`), not in /tmp.
    let p = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("foldersync-{}-{}-{name}", std::process::id(), NR.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn cloud(a: &Mock, folder: &str) -> Box<dyn Peer> {
    let d = Dropbox::from_access(&a.access()).unwrap().redirect(&a.address);
    Box::new(CloudFolder::fresh(Arc::new(d), folder))
}

fn device(a: &Mock, name: &str) -> (PathBuf, FolderSync) {
    let o = folder(name);
    let g = FolderSync::fresh(&o, cloud(a, "/Notes"), None, None).unwrap();
    (o, g)
}

fn write(o: &Path, rel: &str, text: &str) {
    let p = o.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

fn read(o: &Path, rel: &str) -> Option<String> {
    std::fs::read_to_string(o.join(rel)).ok()
}

fn sync(g: &FolderSync) -> Report {
    let b = g.synchronize(None, &|_, _| {}).unwrap();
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

    // Nothing changed: only one request (the list), nothing read or written.
    let before = a.storage.lock().unwrap().requests;
    let b = sync(&g1);
    assert_eq!(b.unchanged, 3);
    assert_eq!(a.storage.lock().unwrap().requests - before, 2, "list in two pages (mock: 3 per page)");
    let st: Vec<_> = g1.status().unwrap().into_iter().map(|s| (s.path, s.state)).collect();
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
    let b = g2.synchronize(Some(&merge), &|_, _| {}).unwrap();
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
    let b = g2.synchronize(Some(&merge), &|_, _| {}).unwrap();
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
    fn id(&self) -> String {
        self.inside.id()
    }
    fn files(&self) -> Result<Vec<Entry>, Error> {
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
    let o2 = folder("two");
    let w = Race {
        inside: cloud(&a, "/Notes"),
        mock: a.clone(),
        once: Mutex::new(None),
    };
    let g2 = FolderSync::fresh(&o2, Box::new(w), None, None).unwrap();
    sync(&g2);
    write(&o2, "List.txt", "a\ntwo\n");
    // Between list and upload a third device writes.
    // (Access via a new remote, so that the racing object is inside the sync.)
    let w2 = Race { inside: cloud(&a, "/Notes"), mock: a.clone(), once: Mutex::new(Some(("/Notes/List.txt".into(), "a\nthree\n".into()))) };
    let g2 = FolderSync::fresh(&o2, Box::new(w2), None, None).unwrap();
    let b = g2.synchronize(Some(&rows_merge), &|_, _| {}).unwrap();
    assert!(b.error.is_empty(), "{b:?}");
    assert_eq!(b.merged, ["List.txt"], "{b:?}");
    assert_eq!(a.content("/Notes/List.txt").unwrap(), b"a\nthree\ntwo\n");
    assert_eq!(read(&o2, "List.txt").as_deref(), Some("a\nthree\ntwo\n"));
}

#[test]
fn offline_aborts_and_catches_up() {
    let a = Mock::start().unwrap();
    let (o1, g1) = device(&a, "one");
    write(&o1, "a.txt", "1\n");
    sync(&g1);
    write(&o1, "a.txt", "2\n");
    // Another device with an invalid access: login required, nothing broken.
    let wrong = Dropbox::fresh("mock", "unknown").redirect(&a.address);
    let g = FolderSync::fresh(&o1, Box::new(CloudFolder::fresh(Arc::new(wrong), "/Notes")), None, None).unwrap();
    assert!(matches!(g.synchronize(None, &|_, _| {}), Err(Error::Login(_))));
    let st = g1.status().unwrap();
    assert_eq!(st[0].state, "changed");
    assert_eq!(sync(&g1).uploaded, ["a.txt"]);
}

#[test]
fn only_certain_files() {
    let a = Mock::start().unwrap();
    let o = folder("only");
    write(&o, "Passwords.kdbx", "secret");
    write(&o, "other.txt", "not");
    let g = FolderSync::fresh(&o, cloud(&a, "/"), None, Some(vec!["Passwords.kdbx".into()])).unwrap();
    assert_eq!(sync(&g).uploaded, ["Passwords.kdbx"]);
    assert!(a.content("/other.txt").is_none());
    assert!(FolderSync::fresh(&o, cloud(&a, "/"), None, Some(vec!["../x".into()])).is_err());
}
