#!/usr/bin/env node
// Test the browser extension of an app from end to end (D-057, D-077), without a screen:
// Chromium (Playwright) with the extension → background.js → Native Messaging → glacierpane-browser → a simulated app
// (instead of host and app: answers query/request like KeeOtter).
//
//   node variants/web/dev/browser-test.mjs [folder of an app]    (IMAGE=list.png: screenshot of the suggestions)
//
// Without a folder: an extension only for this test. Before that: `cargo build --bin glacierpane-browser`.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, buildFor, idsOf, nativeName } from "./browser.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const target = process.env.GLACIERPANE_TARGET ?? join(repo, "target", process.env.USER ?? "me");
const bridge = join(target, "debug", "glacierpane-browser");
const tmp = mkdtempSync(join(tmpdir(), "gp-browser-"));
const rt = join(tmp, "rt");
mkdirSync(join(rt, "glacierpane-autofill"), { recursive: true });

// The extension to test.
const TEST = {
  name: "Test Autofill",
  version: "0.1.0",
  description: "Only for tests",
  chrome: {
    key: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA5FL9vOwADkbJFVu2bdZE1uxdxctQjq3jkOsmcwz0GEx4/GwOlCIM3joVzIaTQiUnl6NrdB0jtqoom2o1z2yJlkCtFCp7D43lvQY8BXTIZGfGVn3B2UGu5lRUjBOEgsg1CL4vjltXIFins4Va5oXCZi8kkQSHqxRQMJfAbErcfwqNlJ3tEZI16YrV2Y+xo4elaX4H5jv+zXVGjXfDhz8N/0B9KAydQbKFdMCrlacRr3TFMlkOGEgry4+Cp4FFJvIKF5GQBP70sf5+PV2vq/4ErNKadiejASF5tFEPsHGII1P2Ua3KS5RW8BLwzwfeqSaZ63l1m/HkQJdYpsygxWjZSQIDAQAB",
  },
};
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const appFolder = process.argv[2] && resolve(process.argv[2]);
const tested = appFolder
  ? buildFor(appFolder, join(tmp, "extension"))
  : { own: TEST, app: { id: "com.example.Test-App" }, built: build(TEST, { id: "com.example.Test-App", icons: { 32: PIXEL, 128: PIXEL }, target: join(tmp, "extension") }) };
const extension = tested.built.find(([b]) => b === "chrome")[1];
const appId = tested.app.id;
const id = idsOf(tested.own).chrome;
const name = nativeName(appId);

const profile = join(tmp, "profile");
mkdirSync(join(profile, "NativeMessagingHosts"), { recursive: true });
writeFileSync(
  join(profile, "NativeMessagingHosts", `${name}.json`),
  JSON.stringify({ name, description: "Test", path: bridge, type: "stdio", allowed_origins: [`chrome-extension://${id}/`] }),
);

// Simulated app: protocol as in src-tauri/src/browser.rs (secret, message, reply).
const get = [];
const app = tcpServer((s) => {
  let buffer = "";
  s.on("data", (d) => {
    buffer += d;
    const rows = buffer.split("\n");
    if (rows.length < 3) return;
    if (rows[0] !== "secret") return s.destroy();
    const m = JSON.parse(rows[1]);
    get.push(m);
    const me = { name: "glacierpane-host", title: "KeeOtter", icon: null };
    const reply =
      m.kind === "query"
        ? { kind: "offer", entries: m.domain === "127.0.0.1" ? [{ id: "e1", title: "FAZ", subtitle: "anna@example.org" }] : [], app: me }
        : m.entry === "e1"
          ? { kind: "fill", username: "anna@example.org", password: "secret#1", app: me }
          : { kind: "cancel", app: me };
    s.end(`${JSON.stringify(reply)}\n`);
  });
}).listen(0, "127.0.0.1");
await new Promise((r) => app.once("listening", r));
const announce = (ids) => writeFileSync(join(rt, "glacierpane-autofill", appId), `${app.address().port} secret\n${ids}\n`);
announce(`{for-firefox} ${id}`);
// Another app that is running too: it must never be asked.
let foreign = 0;
const other = tcpServer((s) => (foreign++, s.destroy())).listen(0, "127.0.0.1");
await new Promise((r) => other.once("listening", r));
writeFileSync(join(rt, "glacierpane-autofill", "com.example.other"), `${other.address().port} secret\n${id}\n`);

const page = createServer((_, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(`<!doctype html><title>Login</title>
    <form><label>E-mail address <input id=mail type=text name=identity></label>
    <label>Password <input id=pw type=password></label><button>Login</button></form>
    <input id=search type=search placeholder=Search>`);
}).listen(0, "127.0.0.1");
await new Promise((r) => page.once("listening", r));
const address = `http://127.0.0.1:${page.address().port}/`;

let error = 0;
const check = (ok, text) => {
  console.log(`${ok ? "✔" : "✘"} ${text}`);
  if (!ok) error++;
};

const browser = await chromium.launchPersistentContext(profile, {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  env: { ...process.env, XDG_RUNTIME_DIR: rt },
});
try {
  const p = await browser.newPage();
  await p.goto(address);
  await p.waitForTimeout(500);
  await p.click("#mail");
  // The list is in a closed shadow DOM: from outside it can only be operated with the keyboard.
  await p.waitForTimeout(1500);
  check(get.some((m) => m.kind === "query" && m.domain === "127.0.0.1" && m.fields.join() === "username,password"), "Request with the address from the browser and both fields");
  if (process.env.IMAGE) await p.screenshot({ path: process.env.IMAGE });
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(800);
  check(get.some((m) => m.kind === "request" && m.entry === "e1"), "Choice of the entry arrives");
  check((await p.inputValue("#mail")) === "anna@example.org", "User name filled in");
  check((await p.inputValue("#pw")) === "secret#1", "Password filled in");
  const color = await p.$eval("#pw", (el) => getComputedStyle(el).backgroundColor);
  check(color === "rgb(220, 252, 231)", `Field colored green (${color})`);
  await p.click("#pw");
  await p.keyboard.type("x");
  const after = await p.$eval("#pw", (el) => getComputedStyle(el).backgroundColor);
  check(after !== "rgb(220, 252, 231)", "Color gone as soon as the user types");
  let before = get.length;
  await p.click("#search");
  await p.waitForTimeout(800);
  check(get.length === before, "Search field does not ask");
  check(foreign === 0, "Other running app is not asked");
  check(existsSync(join(rt, "glacierpane-autofill", `.${appId}.extension`)), "App sees that the extension is set up");
  announce("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  before = get.length;
  await p.click("#mail");
  await p.waitForTimeout(800);
  check(get.length === before, "App with another extension gets nothing");
} finally {
  await browser.close();
  app.close();
  other.close();
  page.close();
}
console.log(error ? `${error} failed` : "All good");
process.exit(error ? 1 : 0);
