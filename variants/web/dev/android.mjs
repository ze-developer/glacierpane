#!/usr/bin/env node
// Android: a TypeScript app as an apk (D-033). Builds the page as for web-standalone – host and app in one page,
// libraries as WebAssembly – and packages it with Tauri.
//
//   node variants/web/dev/android.mjs <app.ts> [arguments for the app …]
//
// scripts/android.sh sets the environment (JAVA_HOME, ANDROID_HOME, NDK_HOME).
// GLACIERPANE_ANDROID_TARGET: processor of the device, x86_64 (default, emulator) or aarch64 (phone).
// Built in $GLACIERPANE_TARGET/android/<app-id>/. The last thing on stdout is a line of JSON: { "id": …, "apk": … };
// everything else goes to stderr.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { kindsOf } from "./browser.mjs";

const hostDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(hostDir, "../..");
const [appArg, ...args] = process.argv.slice(2);
if (!appArg?.endsWith(".ts") || !existsSync(appArg)) {
  console.error("Usage: android.mjs <app.ts> [arguments …]");
  process.exit(2);
}
const app = resolve(appArg);
const target = process.env.GLACIERPANE_TARGET ?? join(repo, "target", userInfo().username);
const device = process.env.GLACIERPANE_ANDROID_TARGET ?? "x86_64";

function end(text) {
  console.error(`✘ ${text}`);
  process.exit(1);
}

/** Start a program; output to stderr, stop on an error. */
function start(title, program, args, { cwd, env = {}, input }) {
  console.error(`· ${title}`);
  const r = spawnSync(program, args, { cwd, env: { ...process.env, ...env }, input, stdio: [input === undefined ? "ignore" : "pipe", 2, 2] });
  if (r.error) end(`${title}: ${r.error.message}`);
  if (r.status !== 0) end(`${title} failed.`);
}

/** Id, name and icon: the app runs briefly in describe mode (docs/DISTRIBUTION.md, section 2). */
function describe() {
  const tmp = mkdtempSync(join(tmpdir(), "glacierpane-android-"));
  try {
    const file = join(tmp, "details.json");
    const r = spawnSync("pnpm", ["exec", "tsx", app, ...args], {
      cwd: dirname(app),
      env: { ...process.env, GLACIERPANE_DESCRIBE: file },
      encoding: "utf8",
      timeout: 30_000,
    });
    if (!existsSync(file)) end(`The app did not describe itself (new App({ id, name })):\n${r.stderr ?? ""}`);
    return JSON.parse(readFileSync(file, "utf8"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const { id, name, icon, autofill, fileTypes = [], urlSchemes = [] } = describe();
// Android uses the id as the package name: at least two parts of letters, digits and _.
if (!/^[a-zA-Z]\w*(\.[a-zA-Z]\w*)+$/.test(id)) end(`The id “${id}” does not work on Android (allowed: com.example.my_app).`);

const folder = join(target, "android", id);
const tauriDir = join(folder, "src-tauri");
const interfacePackages = join(folder, "interface-packages.json");
mkdirSync(folder, { recursive: true });

start("Building the interface and the app", join(hostDir, "node_modules/.bin/vite"), ["build", "--logLevel", "error", "--outDir", join(folder, "dist"), "--emptyOutDir"], {
  cwd: hostDir,
  env: {
    VITE_GP_MODE: "android",
    GLACIERPANE_LICENSES: interfacePackages,
    GLACIERPANE_STANDALONE_APP: app,
    GLACIERPANE_STANDALONE_ARGS: JSON.stringify(args),
    GLACIERPANE_STANDALONE_WASM: join(target, "wasm32-unknown-unknown/release/glacierpane_libraries_wasm.wasm"),
  },
});

// Tauri project of the app: the template src-android/ with the app's details. gen/ (Gradle project) is kept between
// runs, which makes it faster.
cpSync(join(hostDir, "src-android"), tauriDir, { recursive: true });
const cargo = join(tauriDir, "Cargo.toml");
writeFileSync(cargo, readFileSync(cargo, "utf8").replaceAll("__REPO__", repo));
const template = JSON.parse(readFileSync(join(hostDir, "src-android/tauri.conf.json"), "utf8"));
writeFileSync(join(tauriDir, "tauri.conf.json"), JSON.stringify({ ...template, productName: name, identifier: id }, null, 2));

// npm_*: otherwise Gradle would call the tauri CLI via pnpm, which does not exist in the build folder.
const withoutNpm = Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith("npm_")).map((k) => [k, undefined]));
const tauri = (title, ...args) =>
  start(title, process.execPath, [join(hostDir, "node_modules/@tauri-apps/cli/tauri.js"), ...args], {
    cwd: folder,
    env: { ...withoutNpm, CARGO_TARGET_DIR: join(target, "android/cargo") },
  });

if (!existsSync(join(tauriDir, "gen/android/gradlew"))) tauri("Creating the Android project", "android", "init", "--ci", "--skip-targets-install");
// Older build folders: update the minimum version (“android init” runs only once).
const gradle = join(tauriDir, "gen/android/app/build.gradle.kts");
writeFileSync(gradle, readFileSync(gradle, "utf8").replace(/minSdk = \d+/, `minSdk = ${template.bundle.android.minSdkVersion}`));
// Only now: otherwise “android init” puts Tauri's icon over it.
tauri("Icons", "icon", icon ? resolve(dirname(app), icon) : join(hostDir, "src-tauri/icons/icon.png"));
// Our MainActivity instead of Tauri's (room for the status bar and the keyboard).
writeFileSync(
  join(tauriDir, "gen/android/app/src/main/java", ...id.split("."), "MainActivity.kt"),
  readFileSync(join(hostDir, "src-android/MainActivity.kt"), "utf8").replace("__ID__", id),
);
// The Kotlin part (files, media controls …); the package is the same in every app.
const shell = join(tauriDir, "gen/android/app/src/main/java/eu/glacierpane/shell");
rmSync(shell, { recursive: true, force: true });
mkdirSync(shell, { recursive: true });
for (const d of ["Shell.kt", "Media.kt", "Secret.kt", "Autofill.kt", "FieldNames.kt", "Browsers.kt"]) cpSync(join(hostDir, "src-android", d), join(shell, d));
// Libraries for fingerprint (Secret.kt) and the keyboard bar (Autofill.kt).
const dependent = ['implementation("androidx.biometric:biometric:1.1.0")', 'implementation("androidx.autofill:autofill:1.1.0")'];
const gradleText = readFileSync(gradle, "utf8");
if (!gradleText.includes("androidx.biometric")) writeFileSync(gradle, gradleText.replace(/\ndependencies \{\n/, `\ndependencies {\n${dependent.map((a) => `    ${a}\n`).join("")}`));
// Playing in the background: permissions and service (Media.kt) into the manifest.
const manifest = join(tauriDir, "gen/android/app/src/main/AndroidManifest.xml");
const xml = readFileSync(manifest, "utf8");
if (!xml.includes("MediaService")) {
  const rights = ["FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK", "WAKE_LOCK"].map((r) => `    <uses-permission android:name="android.permission.${r}" />\n`).join("");
  const service = `        <service android:name="eu.glacierpane.shell.MediaService" android:exported="false" android:foregroundServiceType="mediaPlayback" />\n`;
  writeFileSync(manifest, xml.replace("    <application", `${rights}\n    <application`).replace("    </application>", `${service}    </application>`));
}
// Autofill (D-052): only apps that want it (the `autofill` detail) appear as a service in the settings.
const AF_START = "        <!-- glacierpane-autofill -->\n";
const AF_END = "        <!-- /glacierpane-autofill -->\n";
let mxml = readFileSync(manifest, "utf8");
const ASK_AF = "    <!-- glacierpane-autofill-queries -->\n";
mxml = mxml.replace(new RegExp(`${AF_START}[\\s\\S]*?${AF_END}`), "").replace(new RegExp(`${ASK_AF}[\\s\\S]*?${ASK_AF}`), "");
const kinds = kindsOf(autofill);
if (kinds.length) {
  const block =
    AF_START +
    `        <service android:name="eu.glacierpane.shell.GlacierpaneAutofillService" android:label="${name.replace(/[<>&"]/g, "")}" android:permission="android.permission.BIND_AUTOFILL_SERVICE" android:exported="true">\n` +
    `            <intent-filter><action android:name="android.service.autofill.AutofillService" /></intent-filter>\n` +
    `            <meta-data android:name="android.autofill" android:resource="@xml/glacierpane_autofill" />\n` +
    `            <meta-data android:name="glacierpane.autofill" android:value="${kinds.join(",")}" />\n` +
    `        </service>\n` +
    `        <activity android:name="eu.glacierpane.shell.AutofillActivity" android:exported="false" android:excludeFromRecents="true" android:taskAffinity="" android:theme="@android:style/Theme.Translucent.NoTitleBar" />\n` +
    AF_END;
  mxml = mxml.replace("    </application>", `${block}    </application>`);
  // Names of the other apps (Android 11+ otherwise only sees itself): apps with an icon on the home screen.
  const ask = ASK_AF + `    <queries><intent><action android:name="android.intent.action.MAIN" /><category android:name="android.intent.category.LAUNCHER" /></intent></queries>\n` + ASK_AF;
  mxml = mxml.replace("    <application", `${ask}    <application`);
  const xmlFolder = join(tauriDir, "gen/android/app/src/main/res/xml");
  mkdirSync(xmlFolder, { recursive: true });
  writeFileSync(join(xmlFolder, "glacierpane_autofill.xml"), '<?xml version="1.0" encoding="utf-8"?>\n<autofill-service xmlns:android="http://schemas.android.com/apk/res/android" android:supportsInlineSuggestions="true" />\n');
}
// “Open with” and sharing (D-060): filters in the MainActivity for the app's file types (`fileTypes`).
const DT_START = "            <!-- glacierpane-filetypes -->\n";
const DT_END = "            <!-- /glacierpane-filetypes -->\n";
mxml = mxml.replace(new RegExp(`${DT_START}[\\s\\S]*?${DT_END}`), "");
if (fileTypes.length) {
  // What the app only opens as an extra (`rank: "alternate"`) is offered only when sharing.
  const own = fileTypes.filter((t) => t.rank !== "alternate");
  const mime = [...new Set(own.flatMap((t) => t.mimeTypes))];
  const aside = [...new Set(fileTypes.flatMap((t) => t.mimeTypes))];
  const filter = (actions, types, names = []) =>
    `            <intent-filter>\n${actions.map((a) => `                <action android:name="android.intent.action.${a}" />\n`).join("")}` +
    `                <category android:name="android.intent.category.DEFAULT" />\n` +
    types.map((m) => `                <data android:mimeType="${m.replace(/[<>&"]/g, "")}" />\n`).join("") +
    names.join("") +
    `            </intent-filter>\n`;
  // Many apps do not know the type and report “any file” or “archive”. When sharing, the app may then appear in the
  // list; when opening, it would offer itself for every unknown file.
  // Exception: the address ends with the file name, and that has an extension of the app (many mail apps).
  const names = [...new Set(own.flatMap((t) => t.extensions))].map((x) => {
    const e = x.replace(/[^\w-]/g, "");
    // pathSuffix exists from Android 12 on; before that pathPattern counts (it only fails on further dots in the name).
    return `                <data android:scheme="content" android:host="*" android:pathPattern=".*\\\\.${e}" android:pathSuffix=".${e}" />\n`;
  });
  const unknown = ["application/octet-stream", "application/zip"];
  const block = DT_START + (mime.length ? filter(["VIEW"], mime) : "") + (names.length ? filter(["VIEW"], unknown, names) : "") + filter(["SEND", "SEND_MULTIPLE"], [...aside, ...unknown]) + DT_END;
  const before = mxml;
  mxml = mxml.replace(/(<activity[^>]*MainActivity[\s\S]*?)([ \t]*<\/activity>)/, (_m, a, b) => `${a.replace(/[ \t]+$/, "")}${block}${b}`);
  if (mxml === before) end("MainActivity not found in the manifest (file types).");
}
// Own schemes (D-064): the browser opens the app with `<schema>://…`, e.g. after a login.
const SCH_START = "            <!-- glacierpane-schemas -->\n";
const SCH_END = "            <!-- /glacierpane-schemas -->\n";
mxml = mxml.replace(new RegExp(`${SCH_START}[\\s\\S]*?${SCH_END}`), "");
if (urlSchemes.length) {
  for (const s of urlSchemes) if (!/^[a-z][a-z0-9+.-]*$/.test(s) || ["http", "https", "content", "file", "intent"].includes(s)) end(`The scheme “${s}” does not work (urlSchemes).`);
  const block =
    SCH_START +
    `            <intent-filter>\n                <action android:name="android.intent.action.VIEW" />\n` +
    `                <category android:name="android.intent.category.DEFAULT" />\n                <category android:name="android.intent.category.BROWSABLE" />\n` +
    urlSchemes.map((s) => `                <data android:scheme="${s}" />\n`).join("") +
    `            </intent-filter>\n` +
    SCH_END;
  const before = mxml;
  mxml = mxml.replace(/(<activity[^>]*MainActivity[\s\S]*?)([ \t]*<\/activity>)/, (_m, a, b) => `${a.replace(/[ \t]+$/, "")}${block}${b}`);
  if (mxml === before) end("MainActivity not found in the manifest (schemes).");
}
writeFileSync(manifest, mxml);
// licenses.txt (D-081) as a file in the apk (assets/): what is in it is known by the packager.
const assets = join(tauriDir, "gen/android/app/src/main/assets");
mkdirSync(assets, { recursive: true });
let project = dirname(app);
while (!existsSync(join(project, "package.json")) && project !== dirname(project)) project = dirname(project);
const p = existsSync(join(project, "package.json")) ? JSON.parse(readFileSync(join(project, "package.json"), "utf8")) : {};
const built = spawnSync(join(repo, "packager/build.sh"), { encoding: "utf8", stdio: ["ignore", "pipe", 2] });
if (built.status !== 0) end("The packager could not be built (licenses).");
start("Licenses", built.stdout.trim().split("\n").at(-1), ["licenses"], {
  cwd: repo,
  input: JSON.stringify({
    root: repo,
    details: { id, name, version: p.version ?? template.version, license: typeof p.license === "string" ? p.license : undefined },
    project: p.name ? project : undefined,
    require_licenses: p.glacierpane?.requireLicenses ?? false,
    manifests: [[cargo, `${device}-linux-android`], [join(repo, "libraries/wasm/Cargo.toml"), "wasm32-unknown-unknown"]],
    interface: interfacePackages,
    output: join(assets, "licenses.txt"),
  }),
});
const apk = join(tauriDir, "gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk");
// Otherwise Gradle packs into the old file, which then never gets smaller again.
rmSync(apk, { force: true });
tauri("Building the apk (this takes a few minutes the first time)", "android", "build", "--ci", "--debug", "--apk", "--target", device);

if (!existsSync(apk)) end(`apk not found: ${apk}`);
console.log(JSON.stringify({ id, apk }));
