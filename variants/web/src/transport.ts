// Connection between host interface and app.
// - Tauri: the Rust part reads stdin/writes stdout of the host binary (src-tauri/src/main.rs).
// - Development in the browser: dev/dev-host.mjs passes stdio through Vite's WebSocket.

export interface Transport {
  /** Start receiving. Lines of the app that are already buffered are delivered immediately. */
  start(onLine: (line: string) => void): Promise<void>;
  /** Send one protocol line to the app. */
  send(line: string): void;
  /** Quit the host. */
  exit(code: number): void;
}

/**
 * Does the interface run in the native host (desktop), with its commands `gp_…`?
 * Not as an Android app: there everything is in the page, and the shell has its own commands (src-android/).
 */
export function isTauri(): boolean {
  return import.meta.env.VITE_GP_MODE !== "android" && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function createTransport(): Promise<Transport> {
  if (isTauri()) {
    const { tauriTransport } = await import("./transport-tauri.ts");
    return tauriTransport();
  }
  if (import.meta.hot) return devTransport(import.meta.hot);
  throw new Error("No transport: neither Tauri nor a development host.");
}

function devTransport(hot: NonNullable<ImportMeta["hot"]>): Transport {
  return {
    async start(onLine) {
      hot.on("gp:in", (data: { lines: string[] }) => data.lines.forEach(onLine));
      hot.send("gp:ready", {});
    },
    send(line) {
      hot.send("gp:out", { line });
    },
    exit(code) {
      hot.send("gp:exit", { code });
    },
  };
}
