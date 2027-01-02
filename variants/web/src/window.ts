// Window functions, independent of whether the host runs in Tauri or in the browser.
import type { DialogOpen } from "@glacierpane/protocol";
import { isTauri } from "./transport.ts";

/** Wishes for the file dialog (like `dialog.open`, without op/id). */
export type DialogOptions = Omit<DialogOpen, "op" | "id">;

export type Platform = "linux" | "windows" | "macos" | "android" | "browser";

/**
 * Where the interface runs:
 * - `desktop`: native window (Tauri), app on the same computer;
 * - `development`: development host in the browser, app on the same computer;
 * - `web`: browser, app on a (different) computer – the server;
 * - `web-standalone`: everything in the browser, including the app;
 * - `android`: app on the phone. Host and app run in one page as with web-standalone, but it is not a browser:
 *   files come directly from the phone (android-files.ts).
 */
export type Environment = "desktop" | "development" | "web" | "web-standalone" | "android";
export type ResizeDir = "North" | "South" | "East" | "West" | "NorthEast" | "NorthWest" | "SouthEast" | "SouthWest";

export interface WindowApi {
  platform: Platform;
  environment: Environment;
  setTitle(title: string): void;
  setSize(width: number, height: number): void;
  setMinSize(width: number, height: number): void;
  show(): void;
  minimize(): void;
  toggleMaximize(): void;
  destroy(): void;
  startDragging(): void;
  startResize(dir: ResizeDir): void;
  /** Close request from the system (Alt+F4, taskbar …). The host then asks the app. */
  onCloseRequested(cb: () => void): void;
  onMaximizedChange(cb: (maximized: boolean) => void): void;
  /** Icon of the app (path of an image) for window, taskbar and Alt+Tab; `name` = name of the app. */
  setIcon?(path: string, name: string): void;
  /** The system's file dialog; missing if the environment has none. Result: chosen paths, empty = cancelled. */
  openDialog?(options: DialogOptions): Promise<string[]>;
  /**
   * Open an address (http/https) in the user's browser (`url.open`). Rejects with “blocked: …” if the browser
   * prevents the window.
   */
  openUrl(url: string): Promise<void>;
  /** Text into the clipboard (`clipboard.write`, D-054); `secret`: not into the history; `clearAfter`: seconds. */
  clipboard?(text: string, secret: boolean, clearAfter?: number): Promise<void>;
  /** Secrets at the user's place, only after their confirmation (`secret.*`, D-051); missing where this does not exist. */
  secret?: Secrets;
  /** Data for the fields of other apps (`autofill.*`, D-052, D-079); missing where this does not exist. */
  autofill?: Autofill;
  /** Icon in the notification area (`tray.set`); missing where this does not exist. */
  tray?: Tray;
  /** Files the user opens with this app (`files.open`, D-060) – also those it was started with. */
  opened?(cb: (paths: string[]) => void): void;
  /** Addresses with a scheme of the app that another app opens (`url.opened`, D-064). */
  addressOpened?(cb: (address: string) => void): void;
  /** Whether files the app can open are currently being dragged over the window (D-063). */
  onDrag?(cb: (on: boolean) => void): void;
  /** Keep the screen bright and awake (`Barcode` with `bright`, D-059). */
  bright?(on: boolean): void;
}

export interface TrayEntry {
  id?: string;
  label?: string;
  disabled?: boolean;
  separator?: boolean;
}

export interface Tray {
  /** Show/replace (`visible`) or remove. Left click shows the window (the native part does that itself). */
  set(visible: boolean, tooltip: string | undefined, menu: TrayEntry[]): Promise<void>;
  /** Choice in the menu. */
  onSelect(cb: (id: string) => void): void;
  /** Hide the window (only with a visible icon, otherwise minimize). */
  hide(): void;
}

/** Error of a service with a code for the protocol (e.g. "cancelled"). */
export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Confirmation {
  title: string;
  subtitle?: string;
  cancel?: string;
}

export interface Secrets {
  check(): Promise<{ available: boolean; reason?: string }>;
  store(name: string, value: string, question: Confirmation): Promise<void>;
  fetch(name: string, question: Confirmation): Promise<string>;
  remove(name: string): Promise<void>;
}

export interface AutofillRequest {
  request: string;
  target: { app?: string; domain?: string };
  /** Kind of data and its fields (`AutofillKind`, `AutofillField` in the specification, D-079). */
  kind?: string;
  fields: string[];
  /** Chosen entry from an offer (`autofill.request {entry}`). */
  entry?: string;
  /** Only ask silently what matches (`autofill.query`); reply with `offer`. */
  question?: boolean;
}

export interface AutofillEntry {
  id: string;
  title: string;
  subtitle?: string;
}

export interface Autofill {
  /** Receive requests of other apps (also those that came before connecting). */
  subscribe(cb: (a: AutofillRequest) => void): void;
  status(): Promise<{ available: boolean; enabled: boolean }>;
  enable(): Promise<{ enabled: boolean }>;
  /** Fill in values (`cancel`: fill in nothing). Unknown request: `ServiceError` "expired". */
  answer(request: string, values: Record<string, string> | null): Promise<void>;
  /** Reply to a silent query: offer these entries. Too late: `ServiceError` "expired". */
  offer(request: string, entries: AutofillEntry[]): Promise<void>;
}

function detectOs(): Exclude<Platform, "android" | "browser"> {
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return "windows";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macos";
  return "linux";
}

/** Does the app itself run in this page (no process of its own)? */
export const appInPage = (u: Environment): boolean => u === "web-standalone" || u === "android";

/** Environment without a native host: set at build time or by the server (`VITE_GP_MODE`), otherwise development. */
export function browserEnvironment(): Environment {
  const m = import.meta.env.VITE_GP_MODE as string | undefined;
  return m === "web" || m === "web-standalone" || m === "android" ? m : "development";
}

export async function createWindowApi(): Promise<WindowApi> {
  if (browserEnvironment() === "android") {
    const { androidDialog } = await import("./android-files.ts");
    // There is no window; the icon of the app is in the apk.
    const { invoke } = await import("@tauri-apps/api/core");
    const destroy = () => void invoke("gp_stop");
    const openUrl = (address: string) => invoke<void>("gp_open_address", { address });
    const { androidSecrets, androidAutofill, androidClipboard, androidAddressOpened, androidOpened, androidBright } = await import("./android-services.ts");
    return {
      ...browserWindow("android"),
      platform: "android",
      setIcon: undefined,
      openDialog: androidDialog,
      destroy,
      openUrl,
      secret: androidSecrets,
      autofill: androidAutofill,
      clipboard: androidClipboard,
      opened: androidOpened,
      addressOpened: androidAddressOpened,
      bright: androidBright,
    };
  }
  if (!isTauri()) return browserWindow(browserEnvironment());
  const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
  const { invoke } = await import("@tauri-apps/api/core");
  const w = getCurrentWindow();
  const log = (what: string) => (e: unknown) => console.error(`window.${what}`, e);
  // Autofill in the browser (D-057): only if the app wants it (host with `--browser-…`, D-077).
  const autofill = (await invoke<boolean>("gp_autofill_there").catch(() => false)) ? desktopAutofill(invoke) : undefined;
  return {
    autofill,
    opened(cb) {
      // First listen, then fetch what is already waiting: that way nothing gets lost.
      void import("@tauri-apps/api/event")
        .then(({ listen }) => listen<string[]>("gp:opened", (e) => cb(e.payload)))
        .then(() => invoke<string[]>("gp_opened"))
        .then(cb)
        .catch(log("opened"));
    },
    onDrag(cb) {
      void import("@tauri-apps/api/event").then(({ listen }) => listen<boolean>("gp:drag", (e) => cb(e.payload))).catch(log("onDrag"));
    },
    platform: detectOs(),
    environment: "desktop",
    setTitle: (t) => void w.setTitle(t).catch(log("setTitle")),
    setSize: (wd, h) => void w.setSize(new LogicalSize(wd, h)).catch(log("setSize")),
    setMinSize: (wd, h) => void w.setMinSize(new LogicalSize(wd, h)).catch(log("setMinSize")),
    show: () => void w.show().then(() => w.setFocus()).catch(log("show")),
    minimize: () => void w.minimize().catch(log("minimize")),
    toggleMaximize: () => void w.toggleMaximize().catch(log("toggleMaximize")),
    destroy: () => void w.destroy().catch(log("destroy")),
    startDragging: () => void w.startDragging().catch(log("startDragging")),
    startResize: (dir) => void w.startResizeDragging(dir as never).catch(log("startResize")),
    onCloseRequested(cb) {
      void w.onCloseRequested((e) => {
        e.preventDefault();
        cb();
      });
    },
    onMaximizedChange(cb) {
      let last: boolean | undefined;
      const check = () =>
        void w.isMaximized().then((m) => {
          if (m !== last) cb((last = m));
        });
      check();
      void w.onResized(check);
    },
    openDialog: (o) => invoke<string[]>("gp_dialog", { options: o }),
    openUrl: (address) => invoke<void>("gp_open_address", { address }),
    clipboard: (text, secret, clearAfter) => invoke<void>("gp_clipboard", { text, secret, clearAfter: clearAfter ?? null }),
    setIcon: (path, name) => void invoke("gp_symbol", { path, name }).catch(log("setIcon")),
    tray: {
      set: (visible, tooltip, menu) => invoke<void>("gp_tray", { visible, tooltip: tooltip ?? null, entries: menu }),
      onSelect(cb) {
        void import("@tauri-apps/api/event").then(({ listen }) => listen<string>("gp:tray", (e) => cb(e.payload)));
      },
      hide: () => void invoke("gp_hide").catch(log("hide")),
    },
  };
}

/** Requests of the browser extension via the native part (`src-tauri/src/browser.rs`). */
function desktopAutofill(invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>): Autofill {
  const call = async <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> => {
    try {
      return await invoke<T>(cmd, args);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      const m = /^([a-z_]+): ?([\s\S]*)$/.exec(text);
      throw m ? new ServiceError(m[1]!, m[2] || m[1]!) : new ServiceError("error", text);
    }
  };
  return {
    subscribe(cb) {
      void import("@tauri-apps/api/event").then(({ listen }) => listen<AutofillRequest>("gp:autofill", (e) => cb(e.payload)));
    },
    status: () => call("gp_autofill_status"),
    // The user installs the extension in the browser; the host cannot do that for them.
    enable: () => Promise.reject(new ServiceError("unsupported", "The browser extension is installed in the browser.")),
    async answer(request, values) {
      await call("gp_autofill_reply", { request, kind: values ? "fill" : "cancel", entries: null, values });
    },
    async offer(request, entries) {
      await call("gp_autofill_reply", { request, kind: "offer", entries, values: null });
    },
  };
}

function browserWindow(environment: Environment): WindowApi {
  return {
    platform: "browser",
    environment,
    setTitle: (t) => (document.title = t),
    setSize: () => {},
    setMinSize: () => {},
    show: () => {},
    minimize: () => console.info("[glacierpane] minimize (no effect in the browser)"),
    toggleMaximize: () => console.info("[glacierpane] maximize (no effect in the browser)"),
    destroy: () => {
      document.body.innerHTML = '<p style="font:14px system-ui;padding:24px">Window closed.</p>';
    },
    startDragging: () => {},
    startResize: () => {},
    onCloseRequested: () => {},
    onMaximizedChange: () => {},
    // In the browser: icon of the app as the favicon of the tab.
    setIcon: (path) => {
      void import("./files.ts").then(({ imageUrl }) =>
        imageUrl(path).then((url) => {
          if (!url) return;
          let link = document.querySelector<HTMLLinkElement>("link[rel=icon]");
          if (!link) {
            link = document.createElement("link");
            link.rel = "icon";
            document.head.append(link);
          }
          link.href = url;
        }),
      );
    },
    // New tab. Without a click shortly before, the browser can prevent it; then the app knows.
    openUrl: async (url) => {
      const w = window.open(url, "_blank");
      if (!w) throw new Error("blocked: the browser prevented opening it (pop-up blocker).");
      w.opener = null;
    },
    // Clipboard of the browser (needs a secure page). It is cleared only if the browser allows reading and the same
    // text is still in it – otherwise foreign content would not be spared.
    clipboard: navigator.clipboard
      ? async (text, _secret, clearAfter) => {
          await navigator.clipboard.writeText(text);
          if (clearAfter)
            setTimeout(() => {
              void navigator.clipboard
                .readText()
                .then((now) => (now === text ? navigator.clipboard.writeText("") : undefined))
                .catch(() => {});
            }, clearAfter * 1000);
        }
      : undefined,
    // web/web-standalone: dialog in the browser (upload, places of the app). Development host: the dialog runs on the
    // host's computer (zenity), see dev/dev-host.mjs.
    openDialog: async (o) => {
      if (environment === "web" || environment === "web-standalone") {
        const { openFileDialog } = await import("./file-dialog.tsx");
        const source = environment === "web" ? (await import("./remote-source.ts")).remoteSource : (await import("./browser-files.ts")).browserSource;
        return openFileDialog(o, source);
      }
      const r = await fetch("/__gp/dialog", { method: "POST", body: JSON.stringify(o) });
      const text = await r.text();
      if (!r.ok) throw new Error(text);
      return JSON.parse(text) as string[];
    },
  };
}
