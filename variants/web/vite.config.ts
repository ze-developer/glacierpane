/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { defineConfig, type Plugin } from "vite";

// web-standalone (everything in the browser): the app the page loads. dev/web-standalone-host.mjs and dev/android.mjs
// set GLACIERPANE_STANDALONE_APP (path) and GLACIERPANE_STANDALONE_ARGS (JSON); otherwise an empty module.
// When building (Android) the libraries module GLACIERPANE_STANDALONE_WASM is put into the page.
const APP_MODULE = "virtual:glacierpane-standalone-app";
let build = false;
const standaloneApp: Plugin = {
  name: "glacierpane-standalone-app",
  configResolved(c) {
    build = c.command === "build";
  },
  buildStart() {
    const wasm = process.env.GLACIERPANE_STANDALONE_WASM;
    if (!build || !wasm) return;
    if (!existsSync(wasm)) this.error(`Libraries module is missing: ${wasm}`);
    this.emitFile({ type: "asset", fileName: "glacierpane/libraries.wasm", source: readFileSync(wasm) });
  },
  resolveId: (id) => (id === APP_MODULE ? `\0${APP_MODULE}` : undefined),
  load(id) {
    if (id !== `\0${APP_MODULE}`) return undefined;
    const app = process.env.GLACIERPANE_STANDALONE_APP;
    if (!app) return `export const appName = ""; export const args = []; export const loadApp = async () => { throw new Error("no app (GLACIERPANE_STANDALONE_APP)"); };`;
    return (
      `export const appName = ${JSON.stringify(basename(app))};\n` +
      `export const args = ${process.env.GLACIERPANE_STANDALONE_ARGS ?? "[]"};\n` +
      `export const loadApp = () => import(${JSON.stringify(build ? app : `/@fs${app}`)});\n`
    );
  },
};

// For licenses.txt in the packages (D-081): which npm packages have got into the page. The packager sets the variable.
const licenses: Plugin = {
  name: "glacierpane-licenses",
  generateBundle(_options, bundle) {
    const target = process.env.GLACIERPANE_LICENSES;
    if (!target) return;
    const found = new Map<string, object>();
    for (const id of Object.values(bundle).flatMap((b) => (b.type === "chunk" ? b.moduleIds : []))) {
      const path = id.replace(/^\0/, "").replace(/\?.*$/, "");
      if (!path.includes("/node_modules/")) continue;
      for (let folder = dirname(path); folder !== dirname(folder); folder = dirname(folder)) {
        const file = join(folder, "package.json");
        if (!existsSync(file)) continue;
        const p = JSON.parse(readFileSync(file, "utf8"));
        if (!p.name || !p.version) continue;
        found.set(folder, { name: p.name, version: p.version, license: typeof p.license === "string" ? p.license : undefined, source: `https://www.npmjs.com/package/${p.name}`, folder });
        break;
      }
    }
    writeFileSync(target, JSON.stringify([...found.values()], null, 2));
  },
};

export default defineConfig({
  plugins: [react(), standaloneApp, licenses],
  // Per user: the project owner and the agent share the directory (see scripts/paths.sh).
  cacheDir: `node_modules/.vite-${userInfo().username}`,
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: { target: ["es2022", "safari16"], outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
  test: { environment: "jsdom" },
});
