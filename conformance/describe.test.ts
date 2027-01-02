// Describe mode (docs/DISTRIBUTION.md, section 2): the packager asks the app for its details; no host may start while
// doing so.
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "..");
const folder = join(repo, "examples/collection");

it.each([
  { sdk: "typescript", cmd: "pnpm", args: ["exec", "tsx", "collection.ts"] },
  { sdk: "python", cmd: "python3", args: ["collection.py"] },
])("$sdk: the app writes its details and ends without a host", async ({ cmd, args }) => {
  const target = join(mkdtempSync(join(tmpdir(), "gp-describe-")), "details.json");
  await promisify(execFile)(cmd, args, {
    cwd: folder,
    // A host that does not exist: if the app started it, the call would fail.
    env: { ...process.env, PYTHONPATH: join(repo, "sdks/python"), GLACIERPANE_HOST: "/does/not/exist", GLACIERPANE_DESCRIBE: target },
    timeout: 20_000,
  });
  const { icon, ...details } = JSON.parse(readFileSync(target, "utf8"));
  expect(details).toEqual({ id: "eu.glacierpane.examples.collection", name: "Collection", autofill: false, fileTypes: [], urlSchemes: [] });
  expect(icon ?? null).toBeNull();
}, 30_000);

// Browser extension of the app (D-077): the ids are in the details and go to the host as start options.
it.each([
  { sdk: "typescript", file: "app.ts", cmd: "pnpm", args: ["exec", "tsx"],
    code: `import { App, Label } from ${JSON.stringify(join(repo, "sdks/typescript/src/index.ts"))};
const app = new App({ id: "com.example.pass", name: "Pass", autofill: true, browserExtension: { firefox: "{1}", chrome: "abc" } });
app.window(() => Label("x")); app.run();` },
  { sdk: "python", file: "app.py", cmd: "python3", args: [],
    code: `from glacierpane import App, Label
app = App(id="com.example.pass", name="Pass", autofill=True, browser_extension={"firefox": "{1}", "chrome": "abc"})
app.window(lambda: Label("x"))
app.run()` },
])("$sdk: ids of the browser extension reach packager and host", async ({ file, code, cmd, args }) => {
  const o = mkdtempSync(join(tmpdir(), "gp-extension-"));
  writeFileSync(join(o, file), code);
  writeFileSync(join(o, "host"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(join(o, "options"))}\n`);
  chmodSync(join(o, "host"), 0o755);
  const run = (env: Record<string, string>) =>
    promisify(execFile)(cmd, [...args, join(o, file)], { cwd: folder, env: { ...process.env, PYTHONPATH: join(repo, "sdks/python"), GLACIERPANE_HOST: join(o, "host"), ...env }, timeout: 20_000 });
  await run({ GLACIERPANE_DESCRIBE: join(o, "details.json") });
  expect(JSON.parse(readFileSync(join(o, "details.json"), "utf8"))).toMatchObject({ autofill: true, browserExtension: { firefox: "{1}", chrome: "abc" } });
  await run({});
  expect(readFileSync(join(o, "options"), "utf8").trim().split("\n")).toEqual(["--app-id", "com.example.pass", "--browser-firefox={1}", "--browser-chrome=abc"]);
}, 30_000);

// Kinds of data for autofill (D-079): in the details and as a start option; an unknown kind is a mistake in the app.
it.each([
  { sdk: "typescript", file: "app.ts", cmd: "pnpm", args: ["exec", "tsx"],
    code: (kinds: string) => `import { App, Label } from ${JSON.stringify(join(repo, "sdks/typescript/src/index.ts"))};
const app = new App({ id: "com.example.pass", name: "Pass", autofill: ${kinds} as never, browserExtension: { chrome: "abc" } });
app.window(() => Label("x")); app.run();` },
  { sdk: "python", file: "app.py", cmd: "python3", args: [],
    code: (kinds: string) => `from glacierpane import App, Label
app = App(id="com.example.pass", name="Pass", autofill=${kinds}, browser_extension={"chrome": "abc"})
app.window(lambda: Label("x"))
app.run()` },
])("$sdk: kinds of data reach packager and host", async ({ file, code, cmd, args }) => {
  const o = mkdtempSync(join(tmpdir(), "gp-kinds-"));
  writeFileSync(join(o, "host"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(join(o, "options"))}\n`);
  chmodSync(join(o, "host"), 0o755);
  const run = (kinds: string, env: Record<string, string> = {}) => {
    writeFileSync(join(o, file), code(kinds));
    return promisify(execFile)(cmd, [...args, join(o, file)], { cwd: folder, env: { ...process.env, PYTHONPATH: join(repo, "sdks/python"), GLACIERPANE_HOST: join(o, "host"), ...env }, timeout: 20_000 });
  };
  await run(`["login", "card"]`, { GLACIERPANE_DESCRIBE: join(o, "details.json") });
  expect(JSON.parse(readFileSync(join(o, "details.json"), "utf8")).autofill).toEqual(["login", "card"]);
  await run(`["login", "card"]`);
  expect(readFileSync(join(o, "options"), "utf8").trim().split("\n")).toEqual(["--app-id", "com.example.pass", "--browser-chrome=abc", "--autofill=login,card"]);
  await expect(run(`["bank"]`)).rejects.toThrow(/unknown kind/);
}, 30_000);

// What the packager takes along from a Python app (sdks/python/glacierpane/package.py).
it("python: modules of the app are found, the standard library and optional ones are not", async () => {
  const o = mkdtempSync(join(tmpdir(), "gp-module-"));
  writeFileSync(join(o, "start.py"), "import json, own\ntry:\n    import doesnotexist\nexcept ImportError:\n    pass\nfrom glacierpane_musicinfo import Musicinfo\n");
  writeFileSync(join(o, "own.py"), "def f():\n    import glacierpane\n");
  const { stdout } = await promisify(execFile)("python3", ["-c",
    "import sys, pathlib; from glacierpane.package import Module; m = Module(pathlib.Path(sys.argv[1])); print(sorted(m.own), sorted(m.packages), sorted(m.programs))",
    join(o, "start.py")], { cwd: o, env: { ...process.env, PYTHONPATH: [join(repo, "sdks/python"), join(repo, "libraries/musicinfo/python")].join(":") } });
  expect(stdout.trim()).toBe("['own'] ['glacierpane', 'glacierpane_musicinfo'] ['glacierpane-musicinfo']");
});
