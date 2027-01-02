import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Transport } from "./transport.ts";

export function tauriTransport(): Transport {
  return {
    async start(onLine) {
      await listen<string>("gp:in", (e) => onLine(e.payload));
      const queued = await invoke<string[]>("gp_ready");
      queued.forEach(onLine);
    },
    send(line) {
      // Synchronous Rust commands run one after the other on the main thread → the order is kept.
      invoke("gp_send", { line }).catch((e: unknown) => console.error("gp_send", e));
    },
    exit(code) {
      void invoke("gp_exit", { code });
    },
  };
}
