#!/usr/bin/env node
// Development host: behaves like the real host binary for the app (protocol over stdin/stdout), but shows the
// interface in the browser.
// Advantage: hot reload of the host interface; after a reload the app's history so far is replayed.
//
//   GLACIERPANE_HOST=variants/web/dev/dev-host.mjs  python3 my_app.py
//   GLACIERPANE_OPEN=1 opens the browser automatically.
//
// With GLACIERPANE_MODE=web it is the server side of a client-server web app (web): the app runs here, the interface
// in a browser on any computer (address: GLACIERPANE_ADDRESS, default only this computer; 0.0.0.0 = all networks). Then
// the browser shows the file dialog (upload to here, places of the app), and client audio plays in the browser (audio library as
// WebAssembly). There is no login yet: whoever reaches the address can use the
// app and its files. So open it only in trusted networks.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFile, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const hostDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const inWeb = process.env.GLACIERPANE_MODE === "web";
// This is how the interface learns about the environment (window.ts, browserEnvironment).
if (inWeb) process.env.VITE_GP_MODE = "web";
// stdout belongs to the protocol – all logs go to stderr.
const log = (msg) => process.stderr.write(`${msg}\n`);
const customLogger = {
  info: log,
  warn: log,
  warnOnce: log,
  error: log,
  clearScreen() {},
  hasErrorLogged: () => false,
  hasWarned: false,
};

const server = await createServer({
  root: hostDir,
  configFile: join(hostDir, "vite.config.ts"),
  customLogger,
  // As a plugin, so that the request arrives before Vite's own fallback rule (index.html).
  plugins: [
    {
      name: "glacierpane-buffer",
      configureServer: (s) => {
        s.middlewares.use("/__gp/buffer", (req, res) => bufferRequest(req, res));
        s.middlewares.use("/__gp/file", (req, res) => fileRequest(req, res));
        s.middlewares.use("/__gp/dialog", (req, res) => dialogRequest(req, res));
        s.middlewares.use("/__gp/audio", (req, res) => audioRequest(req, res));
        s.middlewares.use("/__gp/upload", (req, res) => uploadRequest(req, res));
        s.middlewares.use("/__gp/places", (req, res) => placesRequest(req, res));
        s.middlewares.use("/__gp/blob", (req, res) => blobRequest(req, res));
        s.middlewares.use("/__gp/audio-file", (req, res) => audioFileRequest(req, res));
        s.middlewares.use("/glacierpane/libraries.wasm", (_req, res) => serveModule(res));
      },
    },
  ],
  server: {
    port: Number(process.env.GLACIERPANE_DEV_PORT ?? 5173),
    strictPort: false,
    open: process.env.GLACIERPANE_OPEN === "1",
    ...(inWeb ? process.env.GLACIERPANE_ADDRESS ? { host: process.env.GLACIERPANE_ADDRESS, allowedHosts: true } : { host: "127.0.0.1" } : {}),
  },
});

// --- Buffers (D-020) ------------------------------------------------------------
// Node cannot map shared memory; the bridge from libraries/buffer reads the buffers and delivers snapshots. It is
// built and started when first needed.
const bufferDir = join(hostDir, "../../libraries/buffer");
// Build results per user (scripts/paths.sh): target/<user>/.
const target = process.env.GLACIERPANE_TARGET ?? join(hostDir, "../../target", userInfo().username);
const bridgeExe = join(target, "release", process.platform === "win32" ? "glacierpane-buffer-bridge.exe" : "glacierpane-buffer-bridge");
let bridge = null;
let bridgeError = null;
let nextId = 1;
const waiting = new Map();
let inbox = Buffer.alloc(0);

function startBridge() {
  if (bridge || bridgeError) return;
  if (!existsSync(bridgeExe)) {
    log("[glacierpane] building the buffer bridge (once) …");
    const cargo = existsSync(join(homedir(), ".cargo/bin/cargo")) ? join(homedir(), ".cargo/bin/cargo") : "cargo";
    const r = spawnSync(cargo, ["build", "--release", "--bin", "glacierpane-buffer-bridge"], { cwd: bufferDir, stdio: ["ignore", 2, 2], env: { ...process.env, CARGO_TARGET_DIR: target } });
    if (r.status !== 0 || !existsSync(bridgeExe)) {
      bridgeError = "The buffer bridge could not be built (cargo missing?)";
      return;
    }
  }
  bridge = spawn(bridgeExe, [], { stdio: ["pipe", "pipe", "inherit"] });
  bridge.on("exit", () => {
    bridge = null;
    for (const w of waiting.values()) w.reject(new Error("Buffer bridge ended"));
    waiting.clear();
  });
  bridge.stdout.on("data", (chunk) => {
    inbox = Buffer.concat([inbox, chunk]);
    while (inbox.length >= 8) {
      const id = inbox.readUInt32LE(0);
      const len = inbox.readInt32LE(4);
      const n = Math.abs(len);
      if (inbox.length < 8 + n) break;
      const body = inbox.subarray(8, 8 + n);
      inbox = inbox.subarray(8 + n);
      const w = waiting.get(id);
      waiting.delete(id);
      if (!w) continue;
      if (len < 0) w.reject(new Error(body.toString("utf8")));
      else w.resolve(Buffer.from(body));
    }
  });
}

function askBridge(row) {
  startBridge();
  if (!bridge) return Promise.reject(new Error(bridgeError ?? "The buffer bridge is not running"));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    bridge.stdin.write(`${id} ${row}\n`);
  });
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
function bufferRequest(req, res) {
  const q = new URL(req.url ?? "", "http://x").searchParams;
  const name = q.get("name") ?? "";
  const num = (s) => (/^[0-9]{1,19}$/.test(s ?? "") ? s : "0");
  if (!NAME.test(name)) {
    res.statusCode = 400;
    res.end("invalid buffer name");
    return;
  }
  const margin = (s) => (s !== null && Number.isFinite(Number(s)) && s.trim() !== "" ? String(Number(s)) : "-");
  const row = q.get("close")
    ? `close ${name}`
    : `fetch ${name} ${num(q.get("status"))} ${num(q.get("last"))} ${margin(q.get("x0"))} ${margin(q.get("x1"))} ${num(q.get("columns")) || "1000"} ${q.get("halted") === "1" ? 1 : 0}`;
  askBridge(row).then(
    (body) => {
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("cache-control", "no-store");
      res.end(body);
    },
    (e) => {
      res.statusCode = 404;
      res.end(e.message);
    },
  );
}

// --- Image files (FilePath in the protocol) -------------------------------------
// Only images whose path the app has named as "image" or "icon" in a message are served – the server should not hand
// out arbitrary files.
const IMAGE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const TYPE = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" };
const named = new Set();
function rememberImages(line) {
  if (!line.includes('"image"') && !line.includes('"icon"')) return;
  for (const m of line.matchAll(/"(?:image|icon)":("(?:[^"\\]|\\.)*")/g)) {
    try {
      named.add(JSON.parse(m[1]));
    } catch {}
  }
}
function fileRequest(req, res) {
  const path = new URL(req.url ?? "", "http://x").searchParams.get("path") ?? "";
  if (!IMAGE.test(path) || !named.has(path)) {
    res.statusCode = 403;
    res.end("not an image named by the app");
    return;
  }
  readFile(path, (e, data) => {
    if (e) {
      res.statusCode = 404;
      res.end(e.message);
      return;
    }
    res.setHeader("content-type", TYPE[path.split(".").pop().toLowerCase()] ?? "application/octet-stream");
    res.setHeader("cache-control", "no-store");
    res.end(data);
  });
}

// --- File dialog (dialog.open) --------------------------------------------------
// The browser knows no paths; the dialog therefore runs on the computer of the development host with zenity. Without
// zenity (or without a screen): "unsupported".
function dialogRequest(req, res) {
  if (inWeb) {
    res.statusCode = 501;
    res.end("unsupported: with web the browser shows the file dialog");
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let o;
    try {
      o = JSON.parse(body);
    } catch {
      res.statusCode = 400;
      res.end("invalid request");
      return;
    }
    const args = ["--file-selection"];
    if (o.title) args.push(`--title=${o.title}`);
    if (o.kind === "folder") args.push("--directory");
    if (o.kind === "save") args.push("--save", "--confirm-overwrite");
    if (o.multiple) args.push("--multiple", "--separator=\n");
    if (o.directory || o.fileName) args.push(`--filename=${o.directory ? o.directory.replace(/\/?$/, "/") : ""}${o.fileName ?? ""}`);
    for (const f of o.filters ?? []) args.push(`--file-filter=${f.name} | ${f.extensions.map((e) => `*.${e}`).join(" ")}`);
    const z = spawn("zenity", args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    z.stdout.on("data", (c) => (out += c));
    z.on("error", () => {
      res.statusCode = 501;
      res.end("unsupported: zenity is missing");
    });
    z.on("close", (code) => {
      if (res.writableEnded) return;
      if (code === 0) res.end(JSON.stringify(out.split("\n").filter(Boolean)));
      else if (code === 1) res.end("[]"); // cancelled
      else {
        res.statusCode = 501;
        res.end("unsupported: no file dialog (zenity without a screen?)");
      }
    });
  });
}

// --- Client audio (audio.*, D-030) ----------------------------------------------
// The program glacierpane-audio runs on the computer of the development host – during development that is also the
// user's computer. The interface sends command lines by POST; replies and messages go through Vite's WebSocket.
const audioName = process.platform === "win32" ? "glacierpane-audio.exe" : "glacierpane-audio";
const audioExe = process.env.GLACIERPANE_AUDIO ?? join(target, "release", audioName);
let audio = null;

function isAudioCommand(line) {
  if (!line.includes('"audio.')) return false;
  try {
    return String(JSON.parse(line).op ?? "").startsWith("audio.");
  } catch {
    return false;
  }
}

function audioRequest(req, res) {
  if (inWeb) {
    // Client audio must sound at the user's place, i.e. in the browser – that is still to come (the same library as
    // WebAssembly). Playing here would mean: on the server.
    if (req.method === "POST") res.statusCode = 501;
    res.end(req.method === "POST" ? "unsupported: no sound in the browser with web yet" : "no");
    return;
  }
  if (req.method !== "POST") {
    res.end(existsSync(audioExe) ? "yes" : "no");
    return;
  }
  let row = "";
  req.on("data", (c) => (row += c));
  req.on("end", () => {
    if (row.includes("\n")) {
      res.statusCode = 400;
      res.end("A line must not contain a line break");
      return;
    }
    if (!audio) {
      if (!existsSync(audioExe)) {
        res.statusCode = 501;
        res.end(`glacierpane-audio not found (${audioExe})`);
        return;
      }
      const p = spawn(audioExe, [], { stdio: ["pipe", "pipe", "inherit"] });
      audio = p;
      p.stdin.on("error", () => {});
      createInterface({ input: p.stdout }).on("line", (z) => client?.send("gp:audio", { row: z }));
      p.on("exit", () => {
        if (audio === p) audio = null;
        client?.send("gp:audio-ended", {});
      });
    }
    audio.stdin.write(`${row}\n`);
    res.end();
  });
}

// --- web: uploading and places (dialog.open, capabilities dialog.upload / dialog.places) ---
// Uploads go into a folder of this session, which is deleted on exit.
const session = join(tmpdir(), `glacierpane-web-${userInfo().username}-${process.pid}`);
// Places the app has named in dialog.open: the browser may browse only in them.
const places = new Set();

function rememberPlaces(line) {
  if (!line.includes('"places"')) return;
  try {
    for (const p of JSON.parse(line).places ?? []) {
      try {
        places.add(realpathSync(p.path));
      } catch {}
    }
  } catch {}
}

/** Is `path` (really, after resolving links) inside a named place? */
function inPlace(path) {
  let real;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  for (const o of places) if (real === o || real.startsWith(o.endsWith(sep) ? o : o + sep)) return real;
  return null;
}

function placesRequest(req, res) {
  const path = new URL(req.url ?? "", "http://x").searchParams.get("path") ?? "";
  const real = inWeb ? inPlace(path) : null;
  if (!real || !statSync(real).isDirectory()) {
    res.statusCode = 403;
    res.end("not a folder in one of the app's places");
    return;
  }
  const folder = [];
  const files = [];
  for (const e of readdirSync(real, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    let isFolder = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isFolder = statSync(join(real, e.name)).isDirectory();
      } catch {
        continue;
      }
    }
    (isFolder ? folder : files).push(e.name);
  }
  const sort = (a) => a.sort((x, y) => x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" }));
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ folder: sort(folder), files: sort(files) }));
}

function uploadRequest(req, res) {
  const q = new URL(req.url ?? "", "http://x").searchParams;
  const stack = q.get("stack") ?? "";
  const rel = normalize(q.get("path") ?? "");
  if (!inWeb || req.method !== "POST" || !/^[A-Za-z0-9_-]{1,64}$/.test(stack) || !rel || rel.startsWith("..") || rel.startsWith(sep) || rel.includes(`${sep}..${sep}`)) {
    res.statusCode = 400;
    res.end("invalid request");
    return;
  }
  const target = join(session, "uploaded", stack, rel);
  mkdirSync(dirname(target), { recursive: true });
  const out = createWriteStream(target);
  req.pipe(out);
  out.on("finish", () => res.end(target));
  out.on("error", (e) => {
    res.statusCode = 500;
    res.end(e.message);
  });
}

// --- web: client audio in the browser (D-031, D-032) -----------------------------
// The browser fetches the bytes here: data blocks of the app (spec/datablocks.md) and files the app has named in
// audio.open – nothing else.
const module = join(target, "wasm32-unknown-unknown/release/glacierpane_libraries_wasm.wasm");
function serveModule(res) {
  if (!existsSync(module)) {
    res.statusCode = 404;
    res.end(`Libraries module is missing (${module}) – scripts/current.sh builds it`);
    return;
  }
  res.setHeader("content-type", "application/wasm");
  res.end(readFileSync(module));
}

function dataFolder() {
  if (process.env.GLACIERPANE_BUFFER_FOLDER) return join(process.env.GLACIERPANE_BUFFER_FOLDER, "data");
  const user = (process.env.USER ?? process.env.USERNAME ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "glacierpane";
  const base = process.platform === "linux" && existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
  return join(base, `glacierpane-${user}`, "data");
}

function blobRequest(req, res) {
  const name = new URL(req.url ?? "", "http://x").searchParams.get("name") ?? "";
  if (!NAME.test(name)) {
    res.statusCode = 400;
    res.end("invalid name");
    return;
  }
  readFile(join(dataFolder(), name), (e, data) => {
    if (e) {
      res.statusCode = 404;
      res.end(`Data block ${name} does not exist (any more)`);
      return;
    }
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("cache-control", "no-store");
    res.end(data);
  });
}

const audioFiles = new Set();
function rememberAudioFiles(line) {
  if (!line.includes('"audio.open"')) return;
  try {
    const m = JSON.parse(line);
    if (m.op === "audio.open" && typeof m.path === "string") audioFiles.add(m.path);
  } catch {}
}
function audioFileRequest(req, res) {
  const path = new URL(req.url ?? "", "http://x").searchParams.get("path") ?? "";
  if (!inWeb || !audioFiles.has(path)) {
    res.statusCode = 403;
    res.end("not an audio file named by the app");
    return;
  }
  readFile(path, (e, data) => {
    if (e) {
      res.statusCode = 404;
      res.end(`File not found: ${path}`);
      return;
    }
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("cache-control", "no-store");
    res.end(data);
  });
}

const files = inWeb ? [] : process.argv.filter((a) => a.startsWith("--open=")).map((a) => a.slice(7));
const history = [];
let client = null;

server.ws.on("gp:ready", (_data, c) => {
  client = c;
  c.send("gp:in", { lines: history });
});
server.ws.on("gp:out", ({ line }) => process.stdout.write(`${line}\n`));
server.ws.on("gp:exit", ({ code }) => shutdown(code ?? 0));

createInterface({ input: process.stdin })
  .on("line", (line) => {
    rememberImages(line);
    rememberPlaces(line);
    rememberAudioFiles(line);
    // Do not repeat commands to client audio after a reload (the file would be opened again).
    if (!isAudioCommand(line)) history.push(line);
    // Files the app was started with (D-060) are reported here by the development host itself.
    if (files.length && line.includes('"op":"hello"')) setTimeout((paths) => process.stdout.write(`${JSON.stringify({ event: "files.open", paths })}\n`), 300, files.splice(0));
    client?.send("gp:in", { lines: [line] });
  })
  .on("close", () => shutdown(0));

async function shutdown(code) {
  bridge?.kill();
  audio?.kill();
  rmSync(session, { recursive: true, force: true });
  await server.close();
  process.exit(code);
}

await server.listen();
if (inWeb) {
  const addresses = [...(server.resolvedUrls?.network ?? []), ...(server.resolvedUrls?.local ?? [])];
  log(`[glacierpane] web – the app runs here, the interface in the browser on any computer:`);
  for (const a of addresses) log(`[glacierpane]   ${a}`);
  log("[glacierpane] No login: use only in trusted networks.");
} else {
  log(`[glacierpane] Development host: open ${server.resolvedUrls?.local[0] ?? "?"} in the browser`);
}
