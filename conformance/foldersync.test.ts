// Folder sync (D-048, D-082): the same scenario in both languages against the mock Dropbox. The method itself is tested
// in libraries/foldersync. Needs glacierpane-foldersync, glacierpane-cloudstorage and glacierpane-dropbox-mock (`just build`).
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { Cloudstorage } from "../libraries/cloudstorage/typescript/src/index.ts";
import { FoldersOverlap, Foldersync, LocalFolderMissing, ManyFilesMissing, StateDamaged } from "../libraries/foldersync/typescript/src/index.ts";

const repo = resolve(import.meta.dirname, "..");
const target = process.env.GLACIERPANE_TARGET ?? join(repo, "target", userInfo().username);
const mock = join(target, "release", "glacierpane-dropbox-mock");
const there = existsSync(mock);
const processes: ChildProcess[] = [];
afterEach(() => processes.splice(0).forEach((p) => p.kill()));

async function dropbox(): Promise<string> {
  const p = spawn(mock, ["0"], { stdio: ["ignore", "pipe", "inherit"] });
  processes.push(p);
  return new Promise((ok) => p.stdout!.once("data", (d: Buffer) => ok(/GLACIERPANE_DROPBOX_BASE=(\S+)/.exec(String(d))![1]!)));
}

it.skipIf(!there)("TypeScript: two devices, problems, log", async () => {
  process.env.GLACIERPANE_DROPBOX_BASE = await dropbox();
  const storage = new Cloudstorage();
  await storage.loginStart("mock");
  const { access } = await storage.loginFinish("mock-code");
  const device = async () => {
    const [folder, base] = [mkdtempSync(join(tmpdir(), "gp-sync-")), mkdtempSync(join(tmpdir(), "gp-base-"))];
    const merge = (_: string, b: Uint8Array | null, l: Uint8Array, r: Uint8Array) => [b!, l, r].map((x) => new TextDecoder().decode(x)).join("|");
    const fs = new Foldersync({ base, merge });
    const local = await fs.addLocal(folder);
    const remote = await fs.addRemote({ name: "Notes", local, access, path: "/Notes" });
    return { folder, fs, local, remote, file: (n: string) => join(folder, n) };
  };
  const [a, b] = [await device(), await device()];
  for (const n of ["a.txt", "b.txt"]) await writeFile(a.file(n), "0");
  expect(await a.fs.sync(a.remote, access)).toMatchObject({ uploaded: ["a.txt", "b.txt"], aborted: null });
  expect((await b.fs.sync(b.remote, access)).downloaded).toEqual(["a.txt", "b.txt"]);
  await writeFile(a.file("a.txt"), "one");
  await writeFile(b.file("a.txt"), "two");
  await a.fs.sync(a.remote, access);
  expect((await b.fs.sync(b.remote, access)).merged).toEqual(["a.txt"]);
  expect(await readFile(b.file("a.txt"), "utf8")).toBe("0|two|one");
  expect((await readdir(b.folder)).sort()).toEqual(["a.txt", "b.txt"]);

  await expect(b.fs.addLocal(join(b.folder, "sub"))).rejects.toBeInstanceOf(FoldersOverlap);
  await rename(b.folder, `${b.folder}-gone`);
  await expect(b.fs.sync(b.remote, access)).rejects.toBeInstanceOf(LocalFolderMissing);
  await b.fs.setLocal(b.local, `${b.folder}-gone`);
  for (const n of ["a.txt", "b.txt"]) await rm(`${b.folder}-gone/${n}`);
  const e = (await b.fs.sync(b.remote, access).catch((x: unknown) => x)) as ManyFilesMissing;
  expect(e).toBeInstanceOf(ManyFilesMissing);
  expect(e.paths).toEqual(["a.txt", "b.txt"]);
  expect((await b.fs.sync(b.remote, access, { manyMissing: "restore" })).downloaded).toEqual(["a.txt", "b.txt"]);
  for (const n of ["a.txt", "b.txt"]) await rm(`${b.folder}-gone/${n}`);
  expect((await b.fs.sync(b.remote, access, { confirmDeletions: e.paths })).deletedRemote).toEqual(["a.txt", "b.txt"]);

  expect((await b.fs.changes({ path: "a.txt", limit: 1 }))[0]).toMatchObject({ event: "deleted", side: "remote", remote: b.remote });
  expect(await b.fs.deleteChanges(new Date(Date.now() + 60_000))).toBeGreaterThan(5);
  expect(await b.fs.changes()).toEqual([]);
  await b.fs.removeRemote(b.remote);
  expect(await b.fs.remotes()).toEqual({});
  await expect(b.fs.status(b.remote)).rejects.toMatchObject({ code: "unknown_id" });
  const { folder } = (await a.fs.remotes())[a.remote]!;
  await writeFile(join(folder, "../../locals.json"), "{half");
  expect(await a.fs.locals().catch((x: unknown) => x)).toBeInstanceOf(StateDamaged);
  await a.fs.resetLists();
  expect([await a.fs.locals(), await a.fs.remotes()]).toEqual([{}, {}]);
  a.remote = await a.fs.addRemote({ name: "Notes", local: await a.fs.addLocal(a.folder), access, path: "/Notes" });
  process.env.GLACIERPANE_DROPBOX_BASE = "http://127.0.0.1:9";
  const offline = new Foldersync({ base: (await a.fs.remotes())[a.remote]!.folder.replace(/\/remote\/.*$/, "") });
  expect((await offline.sync(a.remote, access)).aborted).toMatchObject({ code: "network" });
  for (const x of [a.fs, b.fs, offline, storage]) x.quit();
}, 30_000);

it.skipIf(!there)("Python: the same", async () => {
  const base = await dropbox();
  const { stdout } = await promisify(execFile)("python3", ["-c", `
import os, tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from glacierpane_cloudstorage import Cloudstorage
from glacierpane_foldersync import Foldersync, FoldersyncError, FoldersOverlap, LocalFolderMissing, ManyFilesMissing, StateDamaged
def fails(kind, f):
    try: f()
    except kind as e: return e
    raise AssertionError(kind)
storage = Cloudstorage(); storage.login_start("mock"); access = storage.login_finish("mock-code")["access"]
class Device:
    def __init__(self):
        self.folder = Path(tempfile.mkdtemp())
        self.fs = Foldersync(tempfile.mkdtemp(), merge=lambda p, b, l, r: b"|".join((b, l, r)))
        self.local = self.fs.add_local(self.folder)
        self.remote = self.fs.add_remote("Notes", self.local, access, "/Notes")
    def sync(self, **o): return self.fs.sync(self.remote, access, **o)
a, b = Device(), Device()
names = ["a.txt", "b.txt"]
for n in names: (a.folder / n).write_text("0")
r = a.sync(); assert r["uploaded"] == names and r["aborted"] is None
assert b.sync()["downloaded"] == names
(a.folder / "a.txt").write_text("one"); (b.folder / "a.txt").write_text("two")
a.sync(); assert b.sync()["merged"] == ["a.txt"]
assert (b.folder / "a.txt").read_text() == "0|two|one"
assert sorted(os.listdir(b.folder)) == names
fails(FoldersOverlap, lambda: b.fs.add_local(b.folder / "sub"))
gone = Path(str(b.folder) + "-gone"); b.folder.rename(gone)
fails(LocalFolderMissing, b.sync)
b.fs.set_local(b.local, gone)
for n in names: (gone / n).unlink()
e = fails(ManyFilesMissing, b.sync); assert e.paths == names
assert b.sync(many_missing="restore")["downloaded"] == names
for n in names: (gone / n).unlink()
assert b.sync(confirm_deletions=e.paths)["deletedRemote"] == names
c = b.fs.changes(path="a.txt", limit=1)[0]
assert (c["event"], c["side"], c["remote"]) == ("deleted", "remote", b.remote)
assert b.fs.delete_changes(datetime.now(timezone.utc) + timedelta(minutes=1)) > 5 and b.fs.changes() == []
b.fs.remove_remote(b.remote); assert b.fs.remotes() == {}
assert fails(FoldersyncError, lambda: b.fs.status(b.remote)).code == "unknown_id"
(a.fs.base / "locals.json").write_text("{half"); assert "remote" not in fails(StateDamaged, a.fs.locals).details
a.fs.reset_lists(); assert a.fs.locals() == a.fs.remotes() == {}
a.remote = a.fs.add_remote("Notes", a.fs.add_local(a.folder), access, "/Notes")
os.environ["GLACIERPANE_DROPBOX_BASE"] = "http://127.0.0.1:9"
offline = Foldersync(a.fs.base); assert offline.sync(a.remote, access)["aborted"]["code"] == "network"
for x in (a.fs, b.fs, offline, storage): x.quit()
print("good")`], { env: { ...process.env, GLACIERPANE_DROPBOX_BASE: base, PYTHONPATH: ["cloudstorage", "foldersync"].map((l) => join(repo, "libraries", l, "python")).join(":") } });
  expect(stdout.trim()).toBe("good");
}, 30_000);
