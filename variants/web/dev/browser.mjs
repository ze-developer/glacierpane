#!/usr/bin/env node
// Build the browser extension of an app (D-077): the code from variants/web/browser/, name, version and ids and icons from
// `browser/` of the app, its id from the app itself.
//
//   scripts/browser-extension.sh <folder of the app>      (sets up the environment, then starts this file)
//
// Result in dist/browser/ of the app:
//   firefox/   for trying out: about:debugging → “Load Temporary Add-on” → manifest.json
//   chrome/    chrome://extensions → Developer mode → “Load unpacked”
//   <folder>-<version>-firefox.zip  for signing at Mozilla (addons.mozilla.org)
//   <folder>-<version>-chrome.zip   for the Chrome Web Store
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = join(dirname(fileURLToPath(import.meta.url)), "..", "browser");
const repo = resolve(source, "..", "..", "..");

/** Id Chrome derives from the public key in the manifest. */
export const chromeId = (key) =>
  [...createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");

/** Name under which the host registers the bridge with the browser; like `native_name` in src-tauri/src/browser.rs. */
export const nativeName = (id) => id.toLowerCase().replace(/[^a-z0-9_.]/g, "_");

/** Ids of an extension as the app has to name them (`browserExtension`). */
export const idsOf = ({ firefox, chrome }) => ({
  ...(firefox ? { firefox: firefox.browser_specific_settings?.gecko?.id } : {}),
  ...(chrome ? { chrome: chromeId(chrome.key ?? "") } : {}),
});

/** Kinds of data as in the detail `autofill` of the app (D-079); `true` is only the login. */
export const kindsOf = (autofill) => (Array.isArray(autofill) ? autofill : autofill ? ["login"] : []);

/** One folder per browser the manifest `own` names. `icons`: size → PNG; `fields`: the app's fields.js. Result: [browser, folder]. */
export function build(own, { id, icons, target, kinds = ["login"], fields }) {
  const common = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8"));
  const result = [];
  for (const browser of ["firefox", "chrome"]) {
    if (!own[browser]) continue;
    const folder = join(target, browser);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(join(folder, "icons"), { recursive: true });
    const put = (text) => text.replaceAll("__AUTOFILL_KINDS__", kinds.join(","));
    writeFileSync(join(folder, "content.js"), put(readFileSync(join(source, "content.js"), "utf8")));
    if (fields) cpSync(fields, join(folder, "fields.js"));
    const background = put(readFileSync(join(source, "background.js"), "utf8")).replace("__NATIVE_NAME__", nativeName(id)).replace("__APP_ID__", id);
    writeFileSync(join(folder, "background.js"), background);
    for (const [size, png] of Object.entries(icons)) writeFileSync(join(folder, "icons", `${size}.png`), png);
    const only = ({ firefox, chrome, ...shared }) => ({ ...shared, ...(browser === "firefox" ? firefox : chrome) });
    const manifest = { ...only(common), ...only(own) };
    // The app's own file first: content.js asks it for fields.
    if (fields) manifest.content_scripts = manifest.content_scripts.map((c) => ({ ...c, js: ["fields.js", ...c.js] }));
    writeFileSync(join(folder, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    cpSync(join(repo, "LICENSE"), join(folder, "LICENSE-glacierpane"));
    cpSync(join(repo, "NOTICE"), join(folder, "NOTICE-glacierpane"));
    result.push([browser, folder]);
  }
  return result;
}

const end = (text) => {
  console.error(`Error: ${text}`);
  process.exit(1);
};

/** Details of the app: it runs briefly in describe mode (docs/DISTRIBUTION.md, section 2). */
function describe(folder) {
  const ts = existsSync(join(folder, "package.json"));
  const start = ts
    ? JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).glacierpane?.start
    : /^\[tool\.glacierpane\][^[]*?^start\s*=\s*["'](.+?)["']/ms.exec(existsSync(join(folder, "pyproject.toml")) ? readFileSync(join(folder, "pyproject.toml"), "utf8") : "")?.[1];
  if (!start) end(`No app in ${folder}: package.json or pyproject.toml must name a start file.`);
  const tmp = mkdtempSync(join(tmpdir(), "glacierpane-extension-"));
  try {
    const file = join(tmp, "details.json");
    const [program, args] = ts ? ["pnpm", ["exec", "tsx", start]] : ["python3", ["-B", start]];
    const r = spawnSync(program, args, { cwd: folder, env: { ...process.env, GLACIERPANE_DESCRIBE: file }, encoding: "utf8", timeout: 30_000 });
    if (!existsSync(file)) end(`The app did not describe itself:\n${r.stderr ?? r.error ?? ""}`);
    return JSON.parse(readFileSync(file, "utf8"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Extension of the app in `folder` into `target`; stops if the app would not recognize it. */
export function buildFor(folder, target = join(folder, "dist", "browser")) {
  const file = join(folder, "browser", "manifest.json");
  if (!existsSync(file)) end(`${file} is missing (see variants/web/browser/README.md).`);
  const own = JSON.parse(readFileSync(file, "utf8"));
  for (const k of ["name", "version", "description"]) if (!own[k]) end(`${file}: “${k}” is missing.`);
  const app = describe(folder);
  const ids = idsOf(own);
  const named = app.browserExtension ?? {};
  if (!app.autofill || ids.firefox !== named.firefox || ids.chrome !== named.chrome)
    end(`The app must name the ids of ${file}:\n  autofill: true, browserExtension: ${JSON.stringify(ids)}`);
  const icons = {};
  for (const size of [32, 128]) {
    const png = join(folder, "browser", "icons", `${size}.png`);
    if (!existsSync(png)) end(`${png} is missing: the icon of the app, ${size} × ${size}.`);
    icons[size] = readFileSync(png);
  }
  const kinds = kindsOf(app.autofill);
  const fieldsFile = join(folder, "browser", "fields.js");
  const fields = existsSync(fieldsFile) ? fieldsFile : undefined;
  if (kinds.includes("custom") !== Boolean(fields)) end(`“custom” in \`autofill\` of the app and ${fieldsFile} belong together: one of them is missing.`);
  mkdirSync(target, { recursive: true });
  const built = build(own, { id: app.id, icons, target, kinds, fields });
  for (const [browser, out] of built) {
    for (const f of ["LICENSE", "NOTICE", "AUTHORS"]) if (existsSync(join(folder, f))) cpSync(join(folder, f), join(out, f));
    const archive = join(target, `${basename(resolve(folder))}-${own.version}-${browser}.zip`);
    rmSync(archive, { force: true });
    execFileSync("zip", ["-qr", "-X", archive, "."], { cwd: out });
    console.log(`${browser}: ${out}\n         ${archive}`);
  }
  return { own, app, built };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (!process.argv[2]) end("The folder of the app is missing.");
  buildFor(resolve(process.argv[2]));
}
