// Services of the host that only exist on Android; the native part of the app does the work (src-android/: lib.rs →
// Secret.kt, Autofill.kt).
//
// - Secrets (`secret.*`, D-051): encrypted with a key in the Android Keystore that can only be used after fingerprint
//   or face (BiometricPrompt).
// - Autofill (`autofill.*`, D-052): other apps and browsers ask for login data via the system's autofill; the request
//   goes to the app, its reply back to the system.
import { Channel, invoke } from "@tauri-apps/api/core";
import { type Autofill, type AutofillRequest, type Secrets, ServiceError } from "./window.ts";

/** Errors from Kotlin arrive as “code: text”. */
async function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    const m = /^([a-z_]+): ?([\s\S]*)$/.exec(text);
    throw m ? new ServiceError(m[1]!, m[2] || m[1]!) : new ServiceError("error", text);
  }
}

const shell = <T>(command: string, args: Record<string, unknown> = {}) => call<T>("gp_shell", { command, args });

export const androidSecrets: Secrets = {
  check: () => shell("checkSecret"),
  async store(name, value, question) {
    await shell("storeSecret", { name, value, title: question.title, subtitle: question.subtitle ?? null, cancel: question.cancel ?? null });
  },
  async fetch(name, question) {
    const r = await shell<{ value: string }>("fetchSecret", { name, title: question.title, subtitle: question.subtitle ?? null, cancel: question.cancel ?? null });
    return r.value;
  },
  async remove(name) {
    await shell("deleteSecret", { name });
  },
};

export const androidAutofill: Autofill = {
  subscribe(cb) {
    const channel = new Channel<AutofillRequest>();
    channel.onmessage = cb;
    void call("gp_connect_autofill", { channel }).catch((e: unknown) => console.error("[glacierpane] Autofill:", e));
  },
  status: () => shell("autofillStatus"),
  enable: () => shell("enableAutofill"),
  async answer(request, values) {
    await shell("answerAutofill", { request, user: values?.username ?? null, password: values?.password ?? null, cancel: values === null });
  },
  async offer(request, entries) {
    await shell("offerAutofill", { request, entries: JSON.stringify(entries) });
  },
};

/** Clipboard (`clipboard.write`, D-054): secrets with a hidden preview (Android 13+). */
export const androidClipboard = async (text: string, secret: boolean, clearAfter?: number): Promise<void> => {
  await shell("writeClipboard", { text, secret, clearAfter: clearAfter ?? null });
};

/** Files the user opens with or shares to this app (D-060). */
export function androidOpened(cb: (paths: string[]) => void): void {
  const channel = new Channel<{ paths: string[] }>();
  channel.onmessage = (m) => cb(m.paths);
  void call("gp_connect_opened", { channel }).catch((e: unknown) => console.error("[glacierpane] opening files:", e));
}

/** Addresses with a scheme of the app, e.g. from the browser after a login (D-064). */
export function androidAddressOpened(cb: (address: string) => void): void {
  const channel = new Channel<{ address: string }>();
  channel.onmessage = (m) => cb(m.address);
  void call("gp_connect_address_opened", { channel }).catch((e: unknown) => console.error("[glacierpane] opening addresses:", e));
}

/** Screen bright and awake (`Barcode` with `bright`, D-059). */
export function androidBright(on: boolean): void {
  void shell("bright", { on }).catch((e: unknown) => console.error("[glacierpane] Brightness:", e));
}
