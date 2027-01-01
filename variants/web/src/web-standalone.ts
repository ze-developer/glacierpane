// web-standalone: everything in the browser – host and app in the same page. The same as an Android app; there only
// the files come from elsewhere (android-files.ts).
//
// The app (today: TypeScript) is loaded into the page with the SDK. Instead of stdin/stdout there is a pipe within the
// page: the SDK finds it at `globalThis.__glacierpaneBrowserHost` (sdks/typescript/src/connection.ts), the host uses
// it as a `Transport`. The protocol stays the same – every message is still one JSON line.
import { browserFile, browserFolder } from "./browser-files.ts";
import type { Transport } from "./transport.ts";
import { browserEnvironment } from "./window.ts";

/** Data blocks of the app in this page (web-standalone). */
export const datablocks = new Map<string, Uint8Array>();

export function standalonePipe(): Transport {
  let toHost: ((row: string) => void) | null = null;
  let toApp: ((row: string) => void) | null = null;
  const forApp: string[] = [];
  // Never deliver messages in the same call: otherwise a handler of the app would run in the middle of processing a
  // host message (and vice versa).
  const later = (fn: () => void) => queueMicrotask(fn);

  globalThis.__glacierpaneBrowserHost = {
    connect(atRow) {
      toApp = atRow;
      for (const z of forApp.splice(0)) later(() => atRow(z));
      return { send: (z) => later(() => toHost?.(z)) };
    },
    // Data blocks of the app (D-032): bytes from its memory, e.g. for client audio.
    storeBlob: (name, bytes) => void datablocks.set(name, bytes),
    releaseBlob: (name) => void datablocks.delete(name),
    // Files the user has chosen in the file dialog.
    async files(folder) {
      if (browserEnvironment() === "android") return (await import("./android-files.ts")).androidFolder(folder);
      return browserFolder(folder);
    },
    async write(path, bytes) {
      if (browserEnvironment() === "android") return (await import("./android-files.ts")).writeAndroid(path, bytes);
      download(path.split("/").pop() || "file", bytes);
    },
    async readStore(app, name) {
      if (browserEnvironment() === "android") return (await import("./android-files.ts")).readAndroidStore(name);
      return localStorage.getItem(`glacierpane:${app}:${name}`);
    },
    async writeStore(app, name, text) {
      if (browserEnvironment() === "android") return (await import("./android-files.ts")).writeAndroidStore(name, text);
      localStorage.setItem(`glacierpane:${app}:${name}`, text);
    },
    // Programs of libraries: on Android they run in the native part of the app.
    // It is missing entirely in the browser: that is how the wrappers recognize that they do not exist here.
    ...(browserEnvironment() === "android"
      ? { startProgram: async (name, atRow, ended) => (await import("./android-programs.ts")).startProgram(name, atRow, ended) }
      : {}),
    async file(path) {
      if (browserEnvironment() === "android") return (await import("./android-files.ts")).androidFile(path);
      const d = browserFile(path);
      if (!d) throw new Error(`not in the browser: ${path}`);
      return new Uint8Array(await d.arrayBuffer());
    },
  };

  return {
    async start(onLine) {
      toHost = onLine;
    },
    send(row) {
      if (toApp) later(() => toApp?.(row));
      else forApp.push(row);
    },
    exit() {
      if (browserEnvironment() === "android") {
        void import("@tauri-apps/api/core").then(({ invoke }) => invoke("gp_stop"));
        return;
      }
      document.body.innerHTML = '<p style="font:14px system-ui;padding:24px">App ended.</p>';
    },
  };
}

declare global {
  // eslint-disable-next-line no-var
  var __glacierpaneBrowserHost:
    | {
        connect(atRow: (row: string) => void): { send(row: string): void };
        files?(folder: string): Promise<{ path: string; relative: string; size: number }[]>;
        file?(path: string): Promise<Uint8Array>;
        write?(path: string, bytes: Uint8Array): Promise<void>;
        readStore?(appId: string, name: string): Promise<string | null>;
        writeStore?(appId: string, name: string, text: string): Promise<void>;
        storeBlob?(name: string, bytes: Uint8Array): void;
        releaseBlob?(name: string): void;
        startProgram?(name: string, atRow: (row: string) => void, ended: (error?: string) => void): Promise<{ send(row: string): void; stop(): void }>;
      }
    | undefined;
}

/** In the browser, saving means downloading. */
function download(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Load the app (dev/web-standalone-host.mjs sets path and arguments as a virtual module). */
export async function startStandaloneApp(): Promise<void> {
  const { loadApp, appName, args } = await import("virtual:glacierpane-standalone-app");
  // Node leftovers that apps use often (process.argv, process.exitCode …).
  const g = globalThis as { process?: unknown };
  g.process ??= { argv: ["browser", appName, ...args], env: {}, exitCode: 0, platform: "browser", cwd: () => "/" };
  try {
    await loadApp();
  } catch (e) {
    console.error(e);
    document.body.insertAdjacentHTML(
      "beforeend",
      `<pre style="position:fixed;inset:auto 12px 12px 12px;font:12px ui-monospace,monospace;padding:12px;background:#fee;color:#900;white-space:pre-wrap;border-radius:6px">App ${appName} does not run in the browser:\n${String((e as Error).message ?? e)}\n\n(Does it need Node – processes, files, libraries? Then it only works with web or on the desktop.)</pre>`,
    );
  }
}
