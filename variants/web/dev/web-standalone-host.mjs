#!/usr/bin/env node
// web-standalone: an app entirely in the browser – host and app in the same page, no process on the computer except
// this server, which only serves the files.
//
//   node variants/web/dev/web-standalone-host.mjs <app.ts> [arguments for the app …]
//
// Today for TypeScript apps that use the SDK and libraries with a browser part (libraries module as WebAssembly at
// /glacierpane/libraries.wasm). Python in the browser (Pyodide) comes later.
// GLACIERPANE_DEV_PORT: port (default 5173), GLACIERPANE_ADDRESS: address (default localhost), GLACIERPANE_OPEN=1
// opens the browser.
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const hostDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(hostDir, "../..");
const [appArg, ...args] = process.argv.slice(2);
if (!appArg || !existsSync(appArg)) {
  console.error("Usage: web-standalone-host.mjs <app.ts> [arguments …]");
  process.exit(2);
}
const app = resolve(appArg);
const log = (msg) => process.stderr.write(`${msg}\n`);
/** Folders the page may load code from: that of the app and of packages it enters with `link:`. */
function appFolders(file) {
  let folder = dirname(file);
  while (!existsSync(join(folder, "package.json"))) {
    if (dirname(folder) === folder) return [dirname(file)];
    folder = dirname(folder);
  }
  const { dependencies = {} } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
  return [folder, ...Object.values(dependencies).filter((v) => v.startsWith("link:")).map((v) => resolve(folder, v.slice(5)))];
}
process.env.VITE_GP_MODE = "web-standalone";
const target = process.env.GLACIERPANE_TARGET ?? join(repo, "target", userInfo().username);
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

process.env.GLACIERPANE_STANDALONE_APP = app;
process.env.GLACIERPANE_STANDALONE_ARGS = JSON.stringify(args);
const server = await createServer({
  root: hostDir,
  configFile: join(hostDir, "vite.config.ts"),
  customLogger: { info: log, warn: log, warnOnce: log, error: log, clearScreen() {}, hasErrorLogged: () => false, hasWarned: false },
  plugins: [
    {
      // The page's libraries module (libraries/wasm, built by scripts/current.sh).
      name: "glacierpane-libraries-wasm",
      configureServer: (s) => {
        s.middlewares.use("/glacierpane/libraries.wasm", (_req, res) => serveModule(res));
      },
    },
  ],
  server: {
    port: Number(process.env.GLACIERPANE_DEV_PORT ?? 5173),
    strictPort: false,
    host: process.env.GLACIERPANE_ADDRESS ?? "localhost",
    open: process.env.GLACIERPANE_OPEN === "1",
    fs: { allow: [repo, ...appFolders(app)] },
  },
});
await server.listen();
log(`[glacierpane] web-standalone – ${basename(app)} runs entirely in the browser:`);
for (const a of [...(server.resolvedUrls?.local ?? []), ...(server.resolvedUrls?.network ?? [])]) log(`[glacierpane]   ${a}`);
const end = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGINT", end);
process.on("SIGTERM", end);
