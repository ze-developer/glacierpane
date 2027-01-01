// Back gesture on Android (D-047), as in other apps: first close what is open, then ask the app, otherwise go to the
// background. MainActivity.kt calls `window.__glacierpaneBack()`.
import { invoke } from "@tauri-apps/api/core";
import type { Runtime } from "./runtime.ts";

declare global {
  interface Window {
    __glacierpaneBack?: () => void;
  }
}

/** Close the topmost menu or dialog window (like Esc); false if nothing is open. */
export function closeOpened(): boolean {
  const opened = [...document.querySelectorAll<HTMLElement>(".gp-menu, .gp-dialog__panel")].at(-1);
  if (!opened) return false;
  opened.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  return true; // also if the dialog cannot be closed: then nothing happens
}

export function setupBack(rt: Runtime): void {
  let running = false;
  window.__glacierpaneBack = () => {
    if (running || closeOpened()) return;
    running = true;
    void rt
      .requestBack()
      .then((completed) => (completed ? undefined : invoke("gp_background")))
      .catch((e: unknown) => console.error("[glacierpane] back:", e))
      .finally(() => (running = false));
  };
}
