import * as validators from "./generated/validators.js";
import type { Validator } from "./generated/validators.js";

export type * from "./generated/types.ts";

/** Protocol version (major.minor). Host and SDK must agree in the major version. */
export const PROTOCOL_VERSION = "0.2";

/** Messages an app may send to the host: key → schema definition. */
export const APP_TO_HOST = {
  "op:hello": "AppHello",
  "op:window.configure": "WindowConfigure",
  "op:window.render": "WindowRender",
  "op:window.show": "WindowShow",
  "op:window.hide": "WindowHide",
  "op:tray.set": "TraySet",
  "op:theme.set": "ThemeSet",
  "op:commands.register": "CommandsRegister",
  "op:commands.update": "CommandsUpdate",
  "op:quit": "Quit",
  "op:data.set": "DataSet",
  "op:dialog.open": "DialogOpen",
  "op:dialog.confirm": "DialogConfirm",
  "op:url.open": "UrlOpen",
  "op:clipboard.write": "ClipboardWrite",
  "op:secret.check": "SecretCheck",
  "op:secret.store": "SecretStore",
  "op:secret.load": "SecretLoad",
  "op:secret.delete": "SecretDelete",
  "op:autofill.status": "AutofillStatus",
  "op:autofill.enable": "AutofillEnable",
  "op:autofill.fill": "AutofillFill",
  "op:autofill.cancel": "AutofillCancel",
  "op:autofill.offer": "AutofillOffer",
  "op:audio.open": "AudioOpen",
  "op:audio.play": "AudioControl",
  "op:audio.pause": "AudioControl",
  "op:audio.stop": "AudioControl",
  "op:audio.close": "AudioControl",
  "op:audio.seek": "AudioSeek",
  reply: "Reply",
} as const;

/** Messages the host may send to an app. */
export const HOST_TO_APP = {
  "event:hello": "HostHello",
  "event:handler": "HandlerEvent",
  "event:command.invoke": "CommandInvokeEvent",
  "event:theme.changed": "ThemeChangedEvent",
  "event:error": "ErrorEvent",
  "op:window.closing": "WindowClosing",
  "op:window.back": "WindowBack",
  "event:audio.position": "AudioPositionEvent",
  "event:audio.ended": "AudioEndedEvent",
  "event:autofill.request": "AutofillRequestEvent",
  "event:autofill.query": "AutofillQueryEvent",
  "event:tray.select": "TraySelectEvent",
  "event:files.open": "FilesOpenEvent",
  "event:url.opened": "UrlOpenedEvent",
  reply: "Reply",
} as const;

export type Direction = "app-to-host" | "host-to-app";

/** Key of a message: "op:<name>", "event:<name>" or "reply". */
export function messageKey(msg: unknown): string | null {
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return null;
  const m = msg as Record<string, unknown>;
  if (typeof m.op === "string") return `op:${m.op}`;
  if (typeof m.event === "string") return `event:${m.event}`;
  if ("re" in m) return "reply";
  return null;
}

export type ValidationResult =
  | { ok: true; key: string }
  | { ok: false; code: "invalid-message" | "unknown-message"; message: string; path: string };

/** Checks a message against the schema for the given direction. */
export function validateMessage(direction: Direction, msg: unknown): ValidationResult {
  const table: Record<string, string> = direction === "app-to-host" ? APP_TO_HOST : HOST_TO_APP;
  const key = messageKey(msg);
  if (key === null) {
    return { ok: false, code: "invalid-message", message: "A message needs \"op\", \"event\" or \"re\".", path: "" };
  }
  const def = table[key];
  if (!def) {
    return { ok: false, code: "unknown-message", message: `Unknown message "${key}" for direction ${direction}.`, path: "" };
  }
  const validate = (validators as unknown as Record<string, Validator>)[def];
  if (!validate) throw new Error(`Validator ${def} is missing – run "pnpm gen".`);
  if (validate(msg)) return { ok: true, key };
  const err = validate.errors?.[0];
  const detail = err ? `${err.message ?? err.keyword}${err.params && Object.keys(err.params).length ? " " + JSON.stringify(err.params) : ""}` : "invalid";
  return { ok: false, code: "invalid-message", message: `${def}: ${detail}`, path: err?.instancePath ?? "" };
}
