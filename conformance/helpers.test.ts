// Helpers of the SDKs (D-067, D-068): Work, folders of the app, file names – the same in both languages.
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { App, appFolder, type FolderKind, fileName, safeFileName, Work } from "../sdks/typescript/src/index.ts";

const repo = resolve(import.meta.dirname, "..");
const python = (code: string, env: Record<string, string | undefined> = {}) =>
  execFileSync("python3", ["-c", code], { env: { ...process.env, PYTHONPATH: join(repo, "sdks/python"), ...env }, encoding: "utf8" }).trim();
const wait = () => new Promise((ok) => setTimeout(ok, 5));

describe("Work", () => {
  it("shows text, catches errors, redraws", async () => {
    const history: unknown[] = [];
    const w: Work = new Work({ render: () => history.push([w.busy, w.error]) });
    w.start("Loading", async () => w.update("Soon", 0.5));
    await wait();
    w.start("Loading", () => Promise.reject(new Error("out")));
    await wait();
    expect(history).toEqual([["Loading", null], ["Soon", null], [null, null], ["Loading", null], [null, "out"]]);
    w.status().onDismiss!();
    expect(w.error).toBeNull();
    expect(python(`
import time
from glacierpane import Work
v = []
class A:
    def render(self): v.append([w.busy, w.error])
w = Work(A())
w.start("Loading", lambda: w.update("Soon", 0.5)); time.sleep(.05)
def out(): raise RuntimeError("out")
w.start("Loading", out); time.sleep(.05)
import json; print(json.dumps(v, ensure_ascii=False))`)).toBe('[["Loading", null], ["Soon", null], [null, null], ["Loading", null], [null, "out"]]');
  });

  it("stays busy until all are done; errorText can hide errors", async () => {
    const w = new Work({ render() {} }, { errorText: (e) => ((e as Error).message === "silent" ? null : "Ups") });
    let done!: () => void;
    w.start("A", () => new Promise<void>((ok) => (done = ok)));
    w.start("B", () => Promise.reject(new Error("silent")));
    await wait();
    expect([w.busy, w.error]).toEqual(["B", null]);
    done();
    await wait();
    expect(w.busy).toBeNull();
    w.fail(new Error("x"));
    expect(w.error).toBe("Ups");
  });
});

describe("Folder of the app", () => {
  it.each([{}, { GLACIERPANE_DATA: "/tmp/gp" }, { XDG_DATA_HOME: "/d", XDG_CONFIG_HOME: "/c", XDG_CACHE_HOME: "/k" }])("the same in both SDKs: %o", (env: object) => {
    const clean = { GLACIERPANE_DATA: undefined, XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined, XDG_CACHE_HOME: undefined, ...env } as Record<string, string | undefined>;
    const old = { ...process.env };
    for (const [k, v] of Object.entries(clean)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    const ts = (["data", "config", "cache"] as FolderKind[]).map((k) => appFolder("x.y", k));
    process.env = old;
    expect(python('from glacierpane import app_folder\nfor k in ("data", "config", "cache"): print(app_folder("x.y", k))', clean).split("\n")).toEqual(ts);
    expect(new Set(ts).size).toBe(3);
  });
  it("app.folder creates it; app.args are the arguments", () => {
    const o = mkdtempSync(join(tmpdir(), "gp-folder-"));
    process.env.GLACIERPANE_DATA = o;
    const app = new App({ id: "x.y", name: "T" });
    expect(app.hasFolders).toBe(true);
    expect(app.folder("cache")).toBe(join(o, "x.y", "cache"));
    expect(app.args).toEqual(process.argv.slice(2));
  });
});

it("File names: the same in both SDKs", () => {
  const texts = ["Jazz", 'a/b:c*?"<>|', "  .x. ", "", "CON", "nul.txt", "Café 🎵", "x".repeat(150), "a\tb"];
  const paths = ["/a/b.txt", "C:\\x\\y.kdbx", "only.txt", "/a/b/", "/"];
  const py = JSON.parse(python(`
import json, sys
from glacierpane import safe_file_name, file_name
print(json.dumps([[safe_file_name(t) for t in json.loads(${JSON.stringify(JSON.stringify(texts))})], [file_name(p) for p in json.loads(${JSON.stringify(JSON.stringify(paths))})]]))`));
  expect(py).toEqual([texts.map(safeFileName), paths.map(fileName)]);
  expect(safeFileName('a/b:c*?"<>|')).toBe("a_b_c______");
  expect(paths.map(fileName)).toEqual(["b.txt", "y.kdbx", "only.txt", "b", "/"]);
});
