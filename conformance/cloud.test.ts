// CloudFile and LocalFile (D-069): the same scenario in both languages against the mock Dropbox; plus the return from
// the browser (D-049). The account itself: cloud-account.test.ts.
// Needs glacierpane-cloudstorage and glacierpane-dropbox-mock (`just build`).
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { type Access, CloudFile, Cloudstorage, ConflictError, LocalFile } from "../libraries/cloudstorage/typescript/src/index.ts";
import { CloudAccount, type CloudApp } from "../libraries/cloudstorage/typescript/src/account.ts";

const repo = resolve(import.meta.dirname, "..");
const target = process.env.GLACIERPANE_TARGET ?? join(repo, "target", userInfo().username);
const mock = join(target, "release", "glacierpane-dropbox-mock");
const processes: ChildProcess[] = [];
afterEach(() => processes.splice(0).forEach((p) => p.kill()));

async function dropbox(): Promise<string> {
  const p = spawn(mock, ["0"], { stdio: ["ignore", "pipe", "inherit"] });
  processes.push(p);
  return new Promise((ok) => p.stdout!.once("data", (d: Buffer) => ok(/GLACIERPANE_DROPBOX_BASE=(\S+)/.exec(String(d))![1]!)));
}

/** Fake app: data in memory, `openUrl` is the user's browser. */
function fakeApp(o: { browser?: (url: string) => unknown } = {}): CloudApp & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    capabilities: new Set(["url.open"]),
    platform: "linux",
    urlSchemes: [],
    onOpenUrl() {
      return this as never;
    },
    openUrl: async (u) => void o.browser?.(u),
    load: async <T,>(n: string) => (data.has(n) ? (JSON.parse(data.get(n)!) as T) : null),
    save: async (n, w) => void data.set(n, JSON.stringify(w)),
    render() {},
  };
}
const b = (t: string) => new TextEncoder().encode(t);
const t = (x: Uint8Array | null) => (x === null ? null : new TextDecoder().decode(x));
const together = (mine: Uint8Array, other: Uint8Array) => (t(mine)!.includes("!") ? null : b([...new Set([...t(other)!.split("+"), ...t(mine)!.split("+")])].join("+")));

const there = existsSync(mock);

/** Account like `CloudAccount`, without its interface. */
function accountWith(access: Access | null = null) {
  return { access, storage: new Cloudstorage(access ?? undefined) };
}

it.skipIf(!there)("TypeScript: two devices, offline, conflict", async () => {
  process.env.GLACIERPANE_DROPBOX_BASE = await dropbox();
  const account = accountWith();
  await account.storage.loginStart("mock");
  account.access = (await account.storage.loginFinish(" mock-code ")).access;
  await CloudFile.create(account, "/a.txt", b("a"));
  await expect(CloudFile.create(account, "/a.txt", b("different"))).rejects.toMatchObject({ code: "conflict" });

  const device = () => new CloudFile(fakeApp(), account, "/a.txt", { merge: together });
  const g1 = device();
  const app2 = fakeApp();
  const g2 = new CloudFile(app2, account, "/a.txt", { merge: together });
  expect([t(await g1.read()), t(await g2.read())]).toEqual(["a", "a"]);
  await g1.write(b("a+1"));
  expect(g1.status).toMatchObject({ state: "synced", pending: false });
  expect(t(await g2.write(b("a+2")))).toBe("a+1+2");
  expect(g2.status!.state).toBe("merged");
  expect([t(await g1.sync()), g1.status!.state, t(await g1.sync())]).toEqual(["a+1+2", "updated", null]);

  // Cannot be merged: the own version lies next to it, the other one is open.
  await g1.write(b("a+1+2+3"));
  const e = (await g2.write(b("!")).catch((x: unknown) => x)) as ConflictError;
  expect(e).toBeInstanceOf(ConflictError);
  expect(e.savedAs).toMatch(/^\/a \(conflict .*\)\.txt$/);
  expect(t((await account.storage.read(e.savedAs!)).data)).toBe("!");
  expect(t(await g2.read())).toBe("a+1+2+3");

  // Offline: it is saved here, the next sync catches up.
  const base = process.env.GLACIERPANE_DROPBOX_BASE;
  process.env.GLACIERPANE_DROPBOX_BASE = "http://127.0.0.1:9";
  const way = accountWith(account.access);
  const g3 = new CloudFile(app2, way, "/a.txt", { merge: together });
  expect(t(await g3.read())).toBe("a+1+2+3");
  await g3.write(b("a+1+2+3+off"));
  expect(g3.status).toMatchObject({ state: "offline", pending: true });
  process.env.GLACIERPANE_DROPBOX_BASE = base;
  expect(t(await new CloudFile(app2, account, "/a.txt", { merge: together }).read())).toBe("a+1+2+3+off");
  expect(t(await g1.sync())).toBe("a+1+2+3+off");

  // A copy is valid only for the provider where the file is stored.
  const foreign = { access: { provider: "other" }, storage: way.storage };
  await expect(new CloudFile(app2, foreign, "/a.txt", { merge: together }).read()).rejects.toMatchObject({ code: "network" });
  account.storage.quit();
  way.storage.quit();
}, 30_000);

it.skipIf(!there)("Python: the same", async () => {
  const base = await dropbox();
  const { stdout } = await promisify(execFile)("python3", ["-c", `
import os
from glacierpane_cloudstorage import CloudFile, Cloudstorage, CloudstorageError, ConflictError
class App:
    def __init__(self): self.data = {}
    def load(self, n, default=None): return self.data.get(n, default)
    def save(self, n, w): self.data[n] = w
class Account:
    def __init__(self, access=None): self.access = access; self.storage = Cloudstorage(access)
def merge(m, a): return None if b"!" in m else b"+".join(dict.fromkeys(a.split(b"+") + m.split(b"+")))
k = Account(); k.storage.login_start("mock"); k.access = k.storage.login_finish(" mock-code ")["access"]
CloudFile.create(k, "/a.txt", b"a")
try: CloudFile.create(k, "/a.txt", b"different"); assert False
except CloudstorageError as e: assert e.code == "conflict"
app2 = App(); g1 = CloudFile(App(), k, "/a.txt", merge); g2 = CloudFile(app2, k, "/a.txt", merge)
assert g1.read() == g2.read() == b"a"
g1.write(b"a+1"); assert g1.status["state"] == "synced"
assert g2.write(b"a+2") == b"a+1+2" and g2.status["state"] == "merged"
assert g1.sync() == b"a+1+2" and g1.status["state"] == "updated" and g1.sync() is None
g1.write(b"a+1+2+3")
try: g2.write(b"!"); assert False
except ConflictError as e: assert k.storage.read(e.saved_as)[0] == b"!"
assert g2.read() == b"a+1+2+3"
base = os.environ["GLACIERPANE_DROPBOX_BASE"]; os.environ["GLACIERPANE_DROPBOX_BASE"] = "http://127.0.0.1:9"
gone = Account(k.access); g3 = CloudFile(app2, gone, "/a.txt", merge)
assert g3.read() == b"a+1+2+3"; g3.write(b"a+1+2+3+off"); assert g3.status["state"] == "offline" and g3.status["pending"]
os.environ["GLACIERPANE_DROPBOX_BASE"] = base
assert CloudFile(app2, k, "/a.txt", merge).read() == b"a+1+2+3+off" and g1.sync() == b"a+1+2+3+off"
gone.access = {"provider": "other"}
try: CloudFile(app2, gone, "/a.txt", merge).read(); assert False
except CloudstorageError as e: assert e.code == "network"
k.storage.quit(); gone.storage.quit(); print("good")`], { env: { ...process.env, GLACIERPANE_DROPBOX_BASE: base, PYTHONPATH: join(repo, "libraries/cloudstorage/python") } });
  expect(stdout.trim()).toBe("good");
}, 30_000);

it.skipIf(!there)("Login with return from the browser; cancelling and switching to the code report no error", async () => {
  process.env.GLACIERPANE_DROPBOX_BASE = await dropbox();
  let connected!: () => void;
  const done = new Promise<void>((ok) => (connected = ok));
  let visit = false;
  const account = await CloudAccount.open(fakeApp({ browser: (u) => visit && fetch(u) }), { appKeys: { dropbox: "mock" }, onChange: () => connected() });
  const quiet = () => new Promise((ok) => setTimeout(ok, 200));
  await account.connect();
  await account.cancel();
  await quiet();
  expect([account.connected, account.error]).toEqual([false, null]);
  await account.connect();
  await account.connect(undefined, { code: true });
  await quiet();
  expect([account.connected, account.error]).toEqual([false, null]);
  await account.cancel();
  visit = true;
  await account.connect();
  await done;
  expect([account.connected, account.error, account.name]).toEqual([true, null, "Dropbox"]);
  account.close();
}, 30_000);

it("LocalFile: a change by another program is merged", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "gp-local-")), "a.txt");
  await writeFile(path, "a");
  const io = { merge: together, readFile: async (p: string) => new Uint8Array(await readFile(p)), writeFile };
  const f = new LocalFile(path, io);
  await f.read();
  await writeFile(path, "a+foreign");
  expect(t(await f.write(b("a+me")))).toBe("a+foreign+me");
  expect(f.status!.state).toBe("merged");
  await writeFile(path, "a+again");
  await expect(f.write(b("!"))).rejects.toBeInstanceOf(ConflictError);
  expect(await readFile(path, "utf8")).toBe("a+again"); // nothing overwritten
});
