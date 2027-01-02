// Files on Android (D-045): the system's picker and direct reading where the file is – as on the desktop, nothing is
// uploaded or copied. The native part of the app does the work (src-android/: lib.rs, Shell.kt).
import { invoke } from "@tauri-apps/api/core";
import type { DialogOptions } from "./window.ts";

/** The system's file picker. Android decides the title (`title`) and the start folder (`directory`). */
export function androidDialog(o: DialogOptions): Promise<string[]> {
  return call("gp_choose", {
    kind: o.kind,
    multiple: o.kind === "file" && o.multiple === true,
    extensions: (o.filters ?? []).flatMap((f) => f.extensions),
    name: o.fileName ?? null,
  });
}

/** Content of a chosen file (also from a chosen folder). */
export const androidFile = async (path: string): Promise<Uint8Array> => new Uint8Array(await call<ArrayBuffer>("gp_read", { path }));

/** Write a file (path from the `save` dialog, or a chosen file if Android allows it). */
export const writeAndroid = (path: string, bytes: Uint8Array): Promise<void> => call("gp_write", { path, base64: base64(bytes) });

/** Permanent data of the app (`app.load`/`app.save`). */
export const readAndroidStore = (name: string): Promise<string | null> => call("gp_read_store", { name });
export const writeAndroidStore = (name: string, text: string): Promise<void> => call("gp_write_store", { name, text });

/** Bytes as text: an Android page cannot send bytes to the app, only text. */
export function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** All files in a chosen folder, as the SDK needs them (`readFolder`). */
export const androidFolder = (path: string): Promise<{ path: string; relative: string; size: number }[]> => call("gp_list", { path });

/** Tauri rejects with text; all callers expect an Error. */
async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e));
  }
}
