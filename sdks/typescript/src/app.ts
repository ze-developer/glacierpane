// Connection to the host: starts it, speaks the protocol, calls callbacks.
import type * as P from "@glacierpane/protocol";
import { type Callback, type El, type MenuEntryInput, normMenu } from "./components.ts";
import { loadSettings, saveSettings } from "./store.ts";
import { appFolder, type FolderKind, folderThere } from "./folder.ts";
import { absolute, besideApp, type Connection, connect } from "./connection.ts";

export const PROTOCOL_VERSION = "0.2";
export const SDK_VERSION = "0.1.0";

export interface ThemeOptions {
  mode?: "light" | "dark" | "system";
  accent?: string;
  density?: "compact" | "comfortable";
  radius?: "sharp" | "rounded" | "round";
  tokens?: Record<string, string | number>;
}

export interface WindowOptions {
  title?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
}

export interface AppOptions {
  /** Unique id, e.g. "com.company.app". */
  id: string;
  name: string;
  window?: WindowOptions;
  theme?: ThemeOptions;
  /** Path to the host binary. Default: environment variable GLACIERPANE_HOST, otherwise "glacierpane-host". */
  host?: string;
  /**
   * Image (PNG, best 256×256), path relative to the app's main file, e.g. "icon.png": icon in window, taskbar and
   * Alt+Tab (D-028).
   */
  icon?: string;
  /**
   * Places for file dialogs when the app does not run on the user's computer; applies to every `openDialog` without
   * `places` of its own.
   */
  places?: { name: string; path: string }[];
  /**
   * The app fills in fields of other apps (Android: autofill service in the package, D-052; desktop: with
   * `browserExtension`); requests arrive via `onAutofill`. Name the kinds of data the app really offers, e.g.
   * `["login", "card"]`; it gets no others. `true` is `["login"]`. What to watch out for: docs/AUTOFILL.md.
   */
  autofill?: boolean | AutofillKind[];
  /**
   * Ids of the app's own browser extension (D-077), only with `autofill`: the host answers only these extensions. How to
   * build one: variants/web/browser/README.md.
   */
  browserExtension?: { firefox?: string; chrome?: string };
  /**
   * Only one instance (D-056): if the app is started again, the running one shows its window (also from the tray)
   * and the new one ends – `run()` then returns right away.
   */
  singleInstance?: boolean;
  /**
   * Files this app opens (D-060): the package registers them with the system (“Open with”, double click, sharing),
   * on the desktop they can be dragged into the window (D-063); they arrive at `onOpenFiles`.
   */
  fileTypes?: FileType[];
  /**
   * Own schemes for addresses (D-064), e.g. `["db-abc123"]`: if another app opens `db-abc123://…`, the address
   * arrives at `onOpenUrl` (today on Android). Needed to return from the browser after a login.
   */
  urlSchemes?: string[];
}

export interface FileType {
  /** Name for the system, e.g. "Ticket". */
  name: string;
  /** Extensions without a dot, e.g. ["pkpass"]. */
  extensions: string[];
  /** MIME types; Android and Linux recognize files by them. */
  mimeTypes: string[];
  /**
   * "alternate": the app can open them but does not want to be the default program. It is only under “Open with”,
   * on Android only when sharing.
   */
  rank?: "alternate";
}

export interface CommandOptions {
  label: string;
  icon?: string;
  shortcut?: string;
  enabled?: boolean;
  checked?: boolean;
}

/** Asking with `confirm`. */
export interface ConfirmRequest {
  /** The question, e.g. “Delete the list?”. */
  title: string;
  /** What happens then. */
  text?: string;
  /** Label for yes: what will be done, e.g. “Delete”. */
  confirmLabel: string;
  cancelLabel?: string;
  /** Cannot be undone: marked as dangerous, Enter does not choose yes. */
  danger?: boolean;
}

/** Error of `openUrl`: `code` "blocked", "unsupported", "invalid" … */
export class UrlOpenError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

/** Error of a service of the host (secrets, autofill): `code` e.g. "cancelled", "not_found", "unsupported". */
export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

/** What the system shows when confirming (fingerprint, face). */
export interface SecretPrompt {
  title: string;
  subtitle?: string;
  /** Label of the cancel button. */
  cancel?: string;
}

/** Kinds of data an app can fill in (D-079); `custom`: fields that its browser extension finds itself. */
export type AutofillKind = "login" | "code" | "address" | "card" | "custom";

const AUTOFILL_KINDS: readonly string[] = ["login", "code", "address", "card", "custom"] satisfies AutofillKind[];

/** A field to fill in (D-079); `cardExpiry` is "MM/YY". */
export type AutofillField =
  | "username" | "password"
  | "oneTimeCode"
  | "name" | "givenName" | "familyName" | "organization" | "email" | "phone"
  | "street" | "street2" | "postalCode" | "city" | "region" | "country"
  | "cardNumber" | "cardHolder" | "cardExpiry" | "cardExpiryMonth" | "cardExpiryYear" | "cardCode"
  | `custom:${string}`;

/** Another app or page wants data for its fields (D-052, D-079). */
export interface AutofillRequest {
  /** Id for the reply. */
  request: string;
  /** Package name of the app or host name of the page – reported by the system; appName is only for display. */
  target: { app?: string; appName?: string; domain?: string };
  /** All fields of a request are of one kind. */
  kind: AutofillKind;
  fields: AutofillField[];
  /** The user has chosen this entry from an offer (`onAutofillQuery`): fill it in without asking back if possible. */
  entry?: string;
}

/** Silent question what matches (D-052): show nothing, only name entries. */
export type AutofillQuery = Omit<AutofillRequest, "entry">;

/** Offered entry – only names, no passwords. */
export interface AutofillEntry {
  /** Comes back as `entry` in `onAutofill` when chosen. */
  id: string;
  title: string;
  /** Second line, e.g. the user name. */
  subtitle?: string;
}

/** Wishes for the file dialog (`dialog.open`). */
export interface DialogRequest {
  kind: "file" | "folder" | "save";
  title?: string;
  multiple?: boolean;
  directory?: string;
  /** Only save: suggested file name, e.g. "values.csv". */
  fileName?: string;
  filters?: { name: string; extensions: string[] }[];
  /**
   * Places on the app's computer that the dialog offers when the interface runs elsewhere (default: `places` of the
   * app). Uploads come back as a path on the app's computer.
   */
  places?: { name: string; path: string }[];
}

type Msg = Record<string, unknown>;

const isReply = (line: string): boolean => {
  try {
    const m: unknown = JSON.parse(line);
    return typeof m === "object" && m !== null && "re" in m && !("op" in m) && !("event" in m);
  } catch {
    return false;
  }
};

/**
 * Describe mode (docs/DISTRIBUTION.md, section 2): the packager only wants the app's details. They go into the file
 * $GLACIERPANE_DESCRIBE, then the program ends.
 */
function describe({ id, name, icon, autofill, browserExtension, fileTypes, urlSchemes }: AppOptions): void {
  if (typeof process === "undefined" || !process.env?.GLACIERPANE_DESCRIBE) return;
  process.getBuiltinModule("node:fs").writeFileSync(process.env.GLACIERPANE_DESCRIBE, JSON.stringify({ id, name, icon, autofill: autofill ?? false, ...(browserExtension ? { browserExtension } : {}), fileTypes: fileTypes ?? [], urlSchemes: urlSchemes ?? [] }));
  process.exit(0);
}

/** Start options for the host: which browser extension belongs to the app, and what it may ask for. */
const toBrowser = (e: AppOptions["browserExtension"], kinds: true | AutofillKind[]): string[] => {
  const ids = (["firefox", "chrome"] as const).flatMap((b) => (e?.[b] ? [`--browser-${b}=${e[b]}`] : []));
  return ids.length && kinds !== true ? [...ids, `--autofill=${kinds.join(",")}`] : ids;
};

/** Files from the command line that match `fileTypes` (only Node): to the host as `--open=<absolute path>`. */
function toOpen(types: FileType[]): string[] {
  if (!types.length || globalThis.__glacierpaneBrowserHost || typeof process === "undefined" || !process.getBuiltinModule) return [];
  const { existsSync } = process.getBuiltinModule("node:fs");
  const { resolve } = process.getBuiltinModule("node:path");
  const extensions = new Set(types.flatMap((t) => t.extensions.map((e) => e.toLowerCase())));
  return process.argv
    .slice(2)
    .filter((a) => extensions.has(a.split(".").pop()!.toLowerCase()) && existsSync(a))
    .map((a) => `--open=${resolve(a)}`);
}

const NOT_CONNECTED = "Not connected to the host yet – call this in onReady, a handler or a command.";

/** Part of the version that has to be the same: before 1.0 also the second number ("0.2"), then only the first. */
const compatible = (version: string) => version.split(".").slice(0, version.startsWith("0.") ? 2 : 1).join(".");

export class App {
  private renderFn?: () => El;
  private readonly commands = new Map<string, { def: P.Command; run: () => unknown }>();
  private handlers = new Map<string, Callback>();
  private previousHandlers = new Map<string, Callback>();
  private generation = 0;
  private nextId = 1;
  private connection?: Connection;
  private connected = false;
  private closeHandler: () => boolean | Promise<boolean> = () => true;
  private backHandler: () => boolean | Promise<boolean> = () => false;
  private themeHandler?: (mode: "light" | "dark") => unknown;
  private queue: Promise<void> = Promise.resolve();
  private readonly data = new Map<string, { kind: "groups" | "ids"; value: unknown[] }>();
  private readonly pending = new Map<number, (reply: P.Reply) => unknown>();
  private readonly readyHandlers: (() => unknown)[] = [];
  private audioEvent?: (msg: Msg) => unknown;
  private autofillHandler?: (r: AutofillRequest) => unknown;
  private openFilesHandler?: (paths: string[]) => unknown;
  private readonly openUrlHandlers: ((url: string) => unknown)[] = [];
  private traySelectHandler?: (id: string) => unknown;
  private autofillQueryHandler?: (q: AutofillQuery) => AutofillEntry[] | Promise<AutofillEntry[]>;
  /** Capabilities of the host (from its hello), e.g. "dialog.open". */
  capabilities = new Set<string>();
  /** Where the interface runs (from the host's hello); "browser": possibly on another computer than the app. */
  platform?: "linux" | "windows" | "macos" | "android" | "browser";
  /** Mode actually shown (after resolving "system"). */
  mode: "light" | "dark" = "light";

  constructor(private readonly options: AppOptions) {
    for (const k of Array.isArray(options.autofill) ? options.autofill : [])
      if (!AUTOFILL_KINDS.includes(k)) throw new Error(`autofill: unknown kind ${JSON.stringify(k)} (allowed: ${AUTOFILL_KINDS.join(", ")})`);
    describe(options);
  }

  /** Arguments the app was started with, e.g. files; empty in the browser and on Android. */
  get args(): string[] {
    return folderThere() ? process.argv.slice(2) : [];
  }

  /**
   * Folder of the app (D-068), at the system's usual place and already created: "data", "config" or "cache" (may
   * vanish at any time). Only with a file system (`hasFolders`); for simple values `load` and `save` are enough,
   * which work everywhere.
   */
  folder(kind: FolderKind = "data"): string {
    return appFolder(this.options.id, kind, true);
  }

  /** Does `folder` exist here? Not in the browser and not on Android. */
  get hasFolders(): boolean {
    return folderThere();
  }

  /** Content of the window (level 0). Called again after every event. */
  window(render: () => El): this {
    this.renderFn = render;
    return this;
  }

  /** Register a command: defined once, usable by shortcut, button (command: id), later menu. */
  command(id: string, options: CommandOptions, run: () => unknown): this {
    const def: P.Command = { id, ...options };
    this.commands.set(id, { def, run });
    if (this.connected) this.send({ op: "commands.register", commands: [def] });
    return this;
  }

  /** Change the state of a command (enabled, checked, label). */
  updateCommand(id: string, patch: Partial<Pick<P.Command, "label" | "icon" | "enabled" | "checked">>): void {
    const cmd = this.commands.get(id);
    if (!cmd) throw new Error(`Unknown command "${id}"`);
    Object.assign(cmd.def, patch);
    if (this.connected) this.send({ op: "commands.update", command: id, ...patch });
  }

  /** Change the theme. Values that are not given stay. */
  theme(options: ThemeOptions): void {
    this.options.theme = { ...this.options.theme, ...options, tokens: { ...this.options.theme?.tokens, ...options.tokens } };
    if (this.connected) this.send({ op: "theme.set", ...options });
  }

  /**
   * Set or replace a dataset (D-023); components refer to it with `data(source)`.
   * Send it only if something has changed – the whole value goes to the host every time.
   */
  setData(source: string, value: unknown[], kind: "groups" | "ids" = "groups"): void {
    this.data.set(source, { kind, value });
    if (this.connected) this.send({ op: "data.set", source, kind, value });
  }

  /**
   * The system's file dialog. Result: chosen paths (empty = cancelled).
   * If the host cannot do that, the promise is rejected with the error. Then it redraws.
   */
  openDialog(request: DialogRequest): Promise<string[]> {
    if (!this.connected) return Promise.reject(new Error(NOT_CONNECTED));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, (reply) => {
        if (reply.ok) resolve(((reply.result as { paths?: string[] } | undefined)?.paths ?? []).map(String));
        else reject(new Error(`${reply.error?.code ?? "error"}: ${reply.error?.message ?? ""}`));
      });
      const places = (request.places ?? this.options.places)?.map((p) => ({ name: p.name, path: absolute(p.path) }));
      this.send({ op: "dialog.open", id, ...request, ...(places?.length ? { places } : {}) });
    });
  }

  /**
   * Ask the user (D-065): `if (await app.confirm({ title: "Delete the list?", confirmLabel: "Delete", danger: true
   * })) …`.
   * Escape and a click outside count as no. Also works in `onClose`: the host waits for the answer before closing.
   */
  async confirm(request: ConfirmRequest): Promise<boolean> {
    return (await this.service<{ confirmed: boolean }>({ op: "dialog.confirm", ...request })).confirmed;
  }

  /**
   * Open an address (http/https) in the user's browser, e.g. a login page.
   * Fulfilled as soon as the browser has started. Otherwise rejected with `UrlOpenError`:
   * `code` "blocked" (pop-up blocker in the browser), "unsupported" or "invalid" – then show the address yourself.
   */
  openUrl(url: string): Promise<void> {
    if (!this.connected) return Promise.reject(new Error(NOT_CONNECTED));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, (reply) => {
        if (reply.ok) resolve();
        else reject(new UrlOpenError(reply.error?.code ?? "error", reply.error?.message ?? ""));
      });
      this.send({ op: "url.open", id, url });
    });
  }

  /**
   * Send a request to the host; the promise delivers its reply (also with `ok: false`).
   * Works only once the app is connected. For helper classes such as `ClientAudio`.
   */
  request(msg: { op: string } & Msg): Promise<P.Reply> {
    if (!this.connected) {
      return Promise.reject(new Error(NOT_CONNECTED));
    }
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.pending.set(id, resolve);
      this.send({ ...msg, id });
    });
  }

  /** Request to a service; errors as ServiceError. */
  private async service<T>(msg: { op: string } & Msg): Promise<T> {
    const r = await this.request(msg);
    if (!r.ok) throw new ServiceError(r.error?.code ?? "error", r.error?.message ?? "");
    return (r.result ?? {}) as T;
  }

  /**
   * Put text into the user's clipboard (D-054). `sensitive`: a secret, not into the clipboard history;
   * `clearAfter`: clear after this many seconds if the same text is still in it.
   * ServiceError: "unsupported", "failed".
   */
  async clipboardWrite(text: string, options: { sensitive?: boolean; clearAfter?: number } = {}): Promise<void> {
    await this.service({ op: "clipboard.write", text, ...options });
  }

  /** Can this device hand out secrets only after confirmation (fingerprint, face, D-051)? */
  secretCheck(): Promise<{ available: boolean; reason?: "no-hardware" | "none-enrolled" | "unsupported" }> {
    return this.service({ op: "secret.check" });
  }

  /**
   * Store a secret at the user's place; they confirm with a fingerprint or similar. ServiceError: "cancelled",
   * "unavailable", "unsupported".
   */
  async secretStore(name: string, value: string, prompt: SecretPrompt): Promise<void> {
    await this.service({ op: "secret.store", name, value, prompt });
  }

  /**
   * Fetch a secret after confirmation. ServiceError: "not_found", "invalidated" (set up again), "cancelled",
   * "unavailable", "unsupported".
   */
  async secretLoad(name: string, prompt: SecretPrompt): Promise<string> {
    return (await this.service<{ value: string }>({ op: "secret.load", name, prompt })).value;
  }

  /** Delete a secret (without confirmation). */
  async secretDelete(name: string): Promise<void> {
    await this.service({ op: "secret.delete", name });
  }

  /** Another app wants data for its fields (D-052); answer with `autofillFill` or `autofillCancel`. Only with `autofill`. */
  onAutofill(handler: (r: AutofillRequest) => unknown): this {
    this.autofillHandler = handler;
    return this;
  }

  /**
   * Silently ask which entries match as soon as the user enters a matching field (D-052): show nothing, answer quickly
   * (locked: empty list). If the user chooses one, `onAutofill` is called with `entry`. Without a handler the host
   * offers only the app itself.
   */
  onAutofillQuery(handler: (q: AutofillQuery) => AutofillEntry[] | Promise<AutofillEntry[]>): this {
    this.autofillQueryHandler = handler;
    return this;
  }

  /** Is the app registered as an autofill service (`available`) and chosen by the user (`enabled`)? */
  autofillStatus(): Promise<{ available: boolean; enabled: boolean }> {
    return this.service({ op: "autofill.status" });
  }

  /** Ask the user whether this app may fill data into other apps. */
  async autofillEnable(): Promise<boolean> {
    return (await this.service<{ enabled: boolean }>({ op: "autofill.enable" })).enabled;
  }

  /** Reply to a request: fill in these values (only requested fields count). ServiceError "expired": no longer valid. */
  async autofillFill(request: string, values: { [field in AutofillField]?: string }): Promise<void> {
    const { username, password, ...others } = values;
    await this.service({ op: "autofill.fill", request, username, password, ...(Object.keys(others).length ? { values: others } : {}) });
  }

  /** Reject a request (fill in nothing). */
  async autofillCancel(request: string): Promise<void> {
    await this.service({ op: "autofill.cancel", request });
  }

  /** @internal Receiver for `audio.*` events (ClientAudio, D-030); one per app. */
  registerAudio(fn: (msg: Msg) => unknown): void {
    if (this.audioEvent) throw new Error("There is one ClientAudio per app.");
    this.audioEvent = fn;
  }

  /** Called once as soon as the app is connected and shows the window (e.g. to open a file from the command line). */
  onReady(handler: () => unknown): this {
    this.readyHandlers.push(handler);
    return this;
  }

  /** Asked when the user wants to close the window. false = keep it open. */
  onClose(handler: () => boolean | Promise<boolean>): this {
    this.closeHandler = handler;
    return this;
  }

  /**
   * Asked when the user wants to go back (Android: back gesture). true = handled, e.g. switched to the previous
   * page; false = as usual in the system (app to the background).
   * The host closes open menus and dialogs itself before that.
   */
  onBack(handler: () => boolean | Promise<boolean>): this {
    this.backHandler = handler;
    return this;
  }

  /**
   * Load a value stored by `save`; null if it does not exist. Survives restarts, on every system (D-047). Works
   * even before `run()`.
   */
  load<T = unknown>(name: string): Promise<T | null> {
    return loadSettings(this.options.id, name) as Promise<T | null>;
  }

  /**
   * Store a value (anything JSON can hold) permanently under `name`. For data of the app; files of the user:
   * `openDialog` with `kind: "save"` and `writeFile`.
   */
  save(name: string, value: unknown): Promise<void> {
    return saveSettings(this.options.id, name, value);
  }

  /** Called when light/dark actually changes. */
  onThemeChange(handler: (mode: "light" | "dark") => unknown): this {
    this.themeHandler = handler;
    return this;
  }

  /** Send the window content again (e.g. after changes from a timer). This happens automatically after events. */
  render(): void {
    if (!this.connected || !this.renderFn) return;
    this.previousHandlers = this.handlers;
    this.handlers = new Map();
    this.generation++;
    let n = 0;
    const serialize = (e: El): P.Node => {
      const node: P.Node = { type: e.type };
      if (e.key !== undefined) node.key = e.key;
      if (e.props) {
        const props: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(e.props)) {
          if (typeof v === "function") {
            const id = `g${this.generation}.${++n}`;
            this.handlers.set(id, v as Callback);
            props[k] = { $handler: id };
          } else if (v !== undefined) {
            props[k] = v;
          }
        }
        node.props = props;
      }
      // The host opens the dialog itself: pass the app's places along, as with openDialog.
      const places = e.type === "FileField" && ((e.props?.places as { name: string; path: string }[] | undefined) ?? this.options.places);
      if (places && places.length) node.props = { ...node.props, places: places.map((p) => ({ name: p.name, path: absolute(p.path) })) };
      if (e.style) node.style = e.style;
      if (e.children) node.children = e.children.map(serialize);
      return node;
    };
    this.send({ op: "window.render", tree: serialize(this.renderFn()) });
  }

  /**
   * Icon in the notification area (tray, capability "tray"): left click shows the window, right click the menu; the
   * choice arrives at `onTraySelect`. Calling it again replaces text and menu; `null` removes it.
   * ServiceError "unsupported" where this does not exist.
   */
  async setTray(tray: { tooltip?: string; menu?: MenuEntryInput[] } | null): Promise<void> {
    await this.service(tray ? { op: "tray.set", visible: true, ...(tray.tooltip ? { tooltip: tray.tooltip } : {}), ...(tray.menu ? { menu: normMenu(tray.menu) } : {}) } : { op: "tray.set", visible: false });
  }

  /** An entry of the tray icon's menu was chosen. */
  onTraySelect(handler: (id: string) => unknown): this {
    this.traySelectHandler = handler;
    return this;
  }

  /**
   * The user has opened files with this app (D-060; detail `fileTypes`). Read them with `readFile`, and do it right
   * away: on Android access is often valid only while the app is running. Shared files and files dragged into the
   * window may have other extensions too – the app then says itself that it cannot do anything with them.
   */
  onOpenFiles(handler: (paths: string[]) => unknown): this {
    this.openFilesHandler = handler;
    return this;
  }

  /** The app's own schemes (detail `urlSchemes`), in lower case. */
  get urlSchemes(): string[] {
    return (this.options.urlSchemes ?? []).map((s) => s.toLowerCase());
  }

  /**
   * Another app has opened an address with a scheme of this app (D-064). Several receivers are possible, each takes
   * only what it knows. Any app can send such addresses: check the content.
   */
  onOpenUrl(handler: (url: string) => unknown): this {
    this.openUrlHandlers.push(handler);
    return this;
  }

  /** Hide the window, the app keeps running (only with a tray icon; otherwise the host minimizes it). */
  hideWindow(): void {
    this.send({ op: "window.hide" });
  }

  /** Show the window and bring it to the front. */
  showWindow(): void {
    this.send({ op: "window.show" });
  }

  /** Quit app and host. */
  quit(): void {
    this.send({ op: "quit" });
  }

  /**
   * Start the host and process events. Ends when the host ends. With `exit` the program ends then too, even if
   * something is still open (libraries, timers).
   */
  async run(options: { exit?: boolean } = {}): Promise<number> {
    const code = await this.runLoop();
    if (options.exit && folderThere()) process.exit(code);
    return code;
  }

  private runLoop(): Promise<number> {
    return new Promise((resolve, reject) => {
      const atRow = (line: string) => {
        // Process replies immediately: a handler waiting for a reply (e.g. await app.openDialog(…)) would otherwise
        // block the queue.
        if (isReply(line)) {
          void this.receive(line).catch((e: unknown) => console.error("[glacierpane]", e));
          return;
        }
        this.queue = this.queue.then(() => this.receive(line)).catch((e: unknown) => console.error("[glacierpane]", e));
      };
      const ended = (code: number) => {
        // After that nobody replies any more: whoever waits gets an error.
        this.connected = false;
        for (const [re, fn] of this.pending) void fn({ re, ok: false, error: { code: "closed", message: "Host ended" } });
        this.pending.clear();
        resolve(code);
      };
      // Start options for the host: only one instance (D-056), autofill in the browser (D-057), files (D-060, D-063).
      const change = [...(this.options.singleInstance ? ["--single-instance"] : []), ...(this.options.autofill ? toBrowser(this.options.browserExtension, this.options.autofill) : []), ...(this.options.fileTypes?.length ? ["--drop"] : []), ...toOpen(this.options.fileTypes ?? [])];
      connect(this.options.host, this.options.id, atRow, ended, change).then((v) => (this.connection = v), reject);
    });
  }

  private send(msg: Msg): void {
    this.connection?.send(JSON.stringify(msg));
  }

  private async receive(line: string): Promise<void> {
    let msg: Msg;
    try {
      msg = JSON.parse(line) as Msg;
    } catch {
      console.error("[glacierpane] Invalid line from the host:", line);
      return;
    }
    if (msg.event === "hello") {
      if (!this.onHello(msg as unknown as P.HostHello)) return;
      for (const fn of this.readyHandlers) await fn();
      if (this.readyHandlers.length) this.render();
      return;
    }
    if (msg.event === "handler") {
      const id = msg.handler as string;
      const fn = this.handlers.get(id) ?? this.previousHandlers.get(id);
      if (!fn) return;
      await fn((msg.payload as Record<string, unknown>) ?? {});
      return this.render();
    }
    if (msg.event === "command.invoke") {
      const cmd = this.commands.get(msg.command as string);
      if (!cmd) return;
      await cmd.run();
      return this.render();
    }
    if (msg.event === "tray.select") {
      await this.traySelectHandler?.(String(msg.id));
      return this.render();
    }
    if (msg.event === "files.open") {
      await this.openFilesHandler?.((msg.paths as string[]).map(String));
      return this.render();
    }
    if (msg.event === "url.opened") {
      for (const h of this.openUrlHandlers) await h(String(msg.url));
      return this.render();
    }
    if (msg.event === "theme.changed") {
      this.mode = msg.mode as "light" | "dark";
      await this.themeHandler?.(this.mode);
      return this.render();
    }
    if (msg.event === "autofill.request") {
      const r = msg as unknown as AutofillRequest;
      if (!this.autofillHandler) {
        void this.request({ op: "autofill.cancel", request: r.request });
        return;
      }
      await this.autofillHandler({ request: r.request, target: r.target, kind: r.kind ?? "login", fields: r.fields, ...(r.entry ? { entry: r.entry } : {}) });
      return this.render();
    }
    if (msg.event === "autofill.query") {
      const q = msg as unknown as AutofillQuery;
      let entries: AutofillEntry[] = [];
      try {
        entries = (await this.autofillQueryHandler?.({ request: q.request, target: q.target, kind: q.kind ?? "login", fields: q.fields })) ?? [];
      } catch (e) {
        console.error("[glacierpane] onAutofillQuery:", e);
      }
      // Too late (“expired”) is not an error: the host then offers without the entries.
      void this.request({ op: "autofill.offer", request: q.request, entries: entries.slice(0, 20) }).catch(() => {});
      return;
    }
    if (msg.event === "audio.position" || msg.event === "audio.ended") {
      await this.audioEvent?.(msg);
      return;
    }
    if (msg.event === "error") {
      const e = msg as unknown as P.ErrorEvent;
      console.error(`[glacierpane] Host reports ${e.code}: ${e.message}${e.path ? ` (at ${e.path})` : ""}`);
      return;
    }
    if (msg.op === "window.closing") {
      const allow = await this.closeHandler();
      this.send({ re: msg.id, ok: true, result: { allow } });
      return;
    }
    if (msg.op === "window.back") {
      const handled = await this.backHandler();
      this.send({ re: msg.id, ok: true, result: { handled } });
      return handled ? this.render() : undefined;
    }
    if ("re" in msg) {
      const fn = this.pending.get(msg.re as number);
      if (!fn) return;
      this.pending.delete(msg.re as number);
      await fn(msg as unknown as P.Reply);
      return this.render();
    }
  }

  /** true = connected now (for the first time). */
  private onHello(hello: P.HostHello): boolean {
    if (this.connected) return false; // Development host after a reload
    if (compatible(hello.protocol) !== compatible(PROTOCOL_VERSION)) {
      console.error(`[glacierpane] The host speaks protocol ${hello.protocol}, the SDK ${PROTOCOL_VERSION}.`);
      this.quit();
      return false;
    }
    this.connected = true;
    this.capabilities = new Set(hello.capabilities ?? []);
    this.platform = hello.host.platform;
    const { id, name, window: win, theme, icon } = this.options;
    this.send({ op: "hello", id: this.nextId++, protocol: PROTOCOL_VERSION, sdk: { name: "glacierpane-typescript", version: SDK_VERSION }, app: { id, name } });
    this.send({ op: "window.configure", title: win?.title ?? name, ...win, ...(icon ? { icon: this.connection?.icon ?? besideApp(icon) } : {}), structure: "bare", look: "theme" });
    if (theme) this.send({ op: "theme.set", ...theme });
    if (this.commands.size) this.send({ op: "commands.register", commands: [...this.commands.values()].map((c) => c.def) });
    for (const [source, d] of this.data) this.send({ op: "data.set", source, kind: d.kind, value: d.value });
    this.render();
    this.send({ op: "window.show" });
    return true;
  }
}
