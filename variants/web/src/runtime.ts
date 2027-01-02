// Protocol runtime of the host: validates messages of the app, holds the state, sends events back. Knows no SDK and no
// app.
import {
  type Command,
  type DialogConfirm,
  type DialogOpen,
  type UrlOpen,
  type ClipboardWrite,
  type SecretStore,
  type SecretLoad,
  type AutofillFill,
  type AutofillOffer,
  type TraySet,
  type ErrorEvent,
  type Node,
  PROTOCOL_VERSION,
  type Reply,
  validateMessage,
  type WindowConfigure,
} from "@glacierpane/protocol";
import { applyTheme, defaultTheme, mergeTheme, type ResolvedMode, systemMode, type ThemeOptions } from "./theme.ts";
import { type AudioReply, AudioService, type AudioPipe } from "./audio.ts";
import type { Transport } from "./transport.ts";
import { ServiceError, type WindowApi } from "./window.ts";

export const HOST_VERSION = "0.1.0";
const CLOSE_TIMEOUT_MS = 3000;
const BACK_TIMEOUT_MS = 1000;

export interface HostState {
  connected: boolean;
  appName: string | null;
  tree: Node | null;
  commands: ReadonlyMap<string, Command>;
  config: Omit<WindowConfigure, "op" | "id">;
  theme: ThemeOptions;
  mode: ResolvedMode;
  maximized: boolean;
  /** Files are being dragged over the window (D-063). */
  drag: boolean;
  /** Open questions (`dialog.confirm`), the oldest first; one is shown. */
  ask: readonly DialogConfirm[];
  /** Datasets of the app (`data.set`, D-023): name → value. */
  data: ReadonlyMap<string, unknown[]>;
}

type Msg = Record<string, unknown> & { id?: number };

export class Runtime {
  private state: HostState;
  private listeners = new Set<() => void>();
  private nextId = 1;
  private pending = new Map<number, (reply: Reply) => void>();
  private closing = false;
  /** Client audio (D-030); `null` if there is no sound here. */
  private audio: AudioService | null = null;

  constructor(
    private transport: Transport,
    readonly win: WindowApi,
    private audioPipe?: AudioPipe,
  ) {
    this.state = {
      connected: false,
      appName: null,
      tree: null,
      commands: new Map(),
      config: { structure: "bare", look: "theme" },
      theme: defaultTheme,
      mode: systemMode(),
      maximized: false,
      drag: false,
      ask: [],
      data: new Map(),
    };
  }

  private openedSubscribed = false;
  private addressSubscribed = false;
  private brightCounter = 0;

  /** Screen bright and awake until the returned function is called (`Barcode` with `bright`). */
  keepBright = (): (() => void) => {
    if (this.brightCounter++ === 0) this.win.bright?.(true);
    return () => {
      if (--this.brightCounter === 0) this.win.bright?.(false);
    };
  };

  // --- State for React -------------------------------------------------------
  getState = (): HostState => this.state;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private update(patch: Partial<HostState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  // --- Start -------------------------------------------------------------------
  async start(): Promise<void> {
    this.applyTheme(this.state.theme);
    if (typeof matchMedia === "function") {
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.applyTheme(this.state.theme));
    }
    this.win.onCloseRequested(() => void this.requestClose());
    this.win.onMaximizedChange((maximized) => this.update({ maximized }));
    this.win.onDrag?.((drag) => this.update({ drag }));
    this.win.tray?.onSelect((id) => this.send({ event: "tray.select", id }));
    if (this.audioPipe && (await this.audioPipe.present().catch(() => false))) {
      this.audio = new AudioService(this.audioPipe, (m) => this.send(m));
    }
    await this.transport.start((line) => this.receive(line));
    this.send({
      event: "hello",
      protocol: PROTOCOL_VERSION,
      host: { version: HOST_VERSION, backend: "web", platform: this.win.platform },
      capabilities: this.capabilities(),
    });
  }

  /** What this host can do here (hello); depends on the environment (window.ts, `Environment`). */
  private capabilities(): string[] {
    const u = this.win.environment;
    return [
      "window.render",
      "theme.set",
      "commands",
      "data",
      // Buffers: with web-standalone in the page's buffer module. Image files: with web-standalone only what is in the
      // browser (Android: what the user has chosen).
      "buffers",
      ...(u === "web-standalone" ? [] : ["files"]),
      "dialog.confirm",
      ...(this.win.openDialog ? ["dialog.open"] : []),
      "url.open",
      ...(u === "web" || u === "web-standalone" ? ["dialog.upload"] : []),
      ...(u === "web" ? ["dialog.places"] : []),
      ...(this.audio ? ["audio"] : []),
      ...(this.win.clipboard ? ["clipboard"] : []),
      ...(this.win.secret ? ["secret"] : []),
      ...(this.win.autofill ? ["autofill"] : []),
      ...(this.win.tray ? ["tray"] : []),
      ...(this.win.bright ? ["display.bright"] : []),
      ...(this.win.opened ? ["files.open"] : []),
      ...(this.win.addressOpened ? ["url.opened"] : []),
      // Data blocks of the app (D-032): desktop/web from the folder of the data blocks, web-standalone from the page.
      "blobs",
    ];
  }

  // --- Incoming ----------------------------------------------------------------
  receive(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      this.error({ code: "invalid-json", message: `Not valid JSON: ${(e as Error).message}` });
      return;
    }
    const v = validateMessage("app-to-host", msg);
    const id = (msg as Msg)?.id;
    if (!v.ok) {
      this.error({ code: v.code, message: v.message, path: v.path, ...(typeof id === "number" ? { re: id } : {}) });
      if (typeof id === "number") this.reply(id, false, undefined, { code: v.code, message: v.message });
      return;
    }
    try {
      this.dispatch(v.key, msg as Msg);
    } catch (e) {
      const message = (e as Error).message;
      this.error({ code: "internal", message, ...(typeof id === "number" ? { re: id } : {}) });
      if (typeof id === "number") this.reply(id, false, undefined, { code: "internal", message });
    }
  }

  /** A component broke while drawing (HostApp). */
  readonly drawingFailed = (message: string): void => this.error({ code: "internal", message: `Drawing failed: ${message}` });

  private dispatch(key: string, msg: Msg): void {
    const id = msg.id;
    let ok = true;
    let error: { code: string; message: string } | undefined;

    switch (key) {
      case "op:hello": {
        // Before 1.0 the second number counts too: 0.1 and 0.2 are not compatible.
        const compatible = (v: string) => v.split(".").slice(0, v.startsWith("0.") ? 2 : 1).join(".");
        if (compatible(msg.protocol as string) !== compatible(PROTOCOL_VERSION)) {
          ok = false;
          error = { code: "protocol-mismatch", message: `The host speaks protocol ${PROTOCOL_VERSION}, the app ${String(msg.protocol)}.` };
          this.error({ code: "protocol-mismatch", message: error.message });
          break;
        }
        const app = msg.app as { name: string };
        this.update({ connected: true, appName: app.name });
        // Files the app was started with (D-060), and later ones: only once the app is there.
        if (this.win.opened && !this.openedSubscribed) {
          this.openedSubscribed = true;
          const opened = this.win.opened;
          setTimeout(() => opened((paths) => paths.length && this.send({ event: "files.open", paths })), 0);
        }
        if (this.win.addressOpened && !this.addressSubscribed) {
          this.addressSubscribed = true;
          const address = this.win.addressOpened;
          setTimeout(() => address((url) => this.send({ event: "url.opened", url })), 0);
        }
        // Autofill requests (also those already waiting) only once the app is there – and after the reply to hello.
        if (this.win.autofill && !this.autofillSubscribed) {
          this.autofillSubscribed = true;
          const af = this.win.autofill;
          // `question`: silently ask for matching entries (autofill.query), otherwise the actual request.
          setTimeout(
            () =>
              af.subscribe(({ question, ...a }) => {
                if (!question) this.autofillFields.set(a.request, a.fields);
                this.send({ event: question ? "autofill.query" : "autofill.request", ...a });
              }),
            0,
          );
        }
        break;
      }
      case "op:window.configure": {
        const { op: _op, id: _id, ...cfg } = msg as unknown as WindowConfigure;
        if (cfg.title !== undefined) this.win.setTitle(cfg.title);
        if (cfg.width !== undefined || cfg.height !== undefined) this.win.setSize(cfg.width ?? 1000, cfg.height ?? 700);
        if (cfg.minWidth !== undefined || cfg.minHeight !== undefined) this.win.setMinSize(cfg.minWidth ?? 320, cfg.minHeight ?? 240);
        if (cfg.icon !== undefined) this.win.setIcon?.(cfg.icon, cfg.title ?? this.state.appName ?? "");
        this.update({ config: { ...this.state.config, ...cfg } });
        const unsupported = [cfg.structure === "shell" && 'structure "shell"', cfg.look === "raw" && 'look "raw"'].filter(Boolean);
        if (unsupported.length) {
          ok = false;
          error = { code: "unsupported", message: `Not implemented yet: ${unsupported.join(", ")}.` };
          this.error({ code: "unsupported", message: error.message });
        }
        break;
      }
      case "op:window.render":
        this.update({ tree: msg.tree as Node });
        break;
      case "op:window.show":
        this.win.show();
        break;
      case "op:window.hide":
        if (this.win.tray) this.win.tray.hide();
        else this.win.minimize();
        break;
      case "op:tray.set":
        void this.setTray(msg as unknown as TraySet);
        return;
      case "op:theme.set":
        this.applyTheme(mergeTheme(this.state.theme, msg as never));
        break;
      case "op:commands.register": {
        const commands = new Map(this.state.commands);
        for (const c of msg.commands as Command[]) commands.set(c.id, c);
        this.update({ commands });
        break;
      }
      case "op:commands.update": {
        const { op: _op, id: _id, command, ...patch } = msg as { command: string } & Msg;
        const existing = this.state.commands.get(command);
        if (!existing) {
          ok = false;
          error = { code: "invalid-message", message: `Unknown command "${command}".` };
          this.error({ code: "invalid-message", message: error.message, path: "/command" });
          break;
        }
        this.update({ commands: new Map(this.state.commands).set(command, { ...existing, ...patch }) });
        break;
      }
      case "op:data.set":
        this.update({ data: new Map(this.state.data).set(msg.source as string, msg.value as unknown[]) });
        break;
      case "op:dialog.open":
        // The reply comes only once the user has chosen.
        void this.openDialog(msg as unknown as DialogOpen);
        return;
      case "op:dialog.confirm": {
        // The reply comes when the user has chosen (`answerQuestion`).
        const question = msg as unknown as DialogConfirm;
        // Triggered twice (e.g. Alt+F4 while “Quit?” is already open): do not ask twice.
        if (this.state.ask.some((f) => f.title === question.title && f.text === question.text)) this.reply(question.id, true, { confirmed: false });
        else this.update({ ask: [...this.state.ask, question] });
        return;
      }
      case "op:url.open":
        void this.openUrl(msg as unknown as UrlOpen);
        return;
      case "op:clipboard.write":
        void this.clipboard(msg as unknown as ClipboardWrite);
        return;
      case "op:secret.check":
      case "op:secret.store":
      case "op:secret.load":
      case "op:secret.delete":
        // The reply comes only after the user's confirmation.
        void this.secretCommand(msg);
        return;
      case "op:autofill.status":
      case "op:autofill.enable":
      case "op:autofill.fill":
      case "op:autofill.cancel":
      case "op:autofill.offer":
        void this.autofillCommand(msg);
        return;
      case "op:audio.open":
      case "op:audio.play":
      case "op:audio.pause":
      case "op:audio.stop":
      case "op:audio.close":
      case "op:audio.seek":
        // The reply comes when the audio program has answered.
        this.audioCommand(msg);
        return;
      case "op:quit":
        this.transport.exit(0);
        break;
      case "reply": {
        const reply = msg as unknown as Reply;
        this.pending.get(reply.re)?.(reply);
        this.pending.delete(reply.re);
        return;
      }
    }
    if (typeof id === "number") this.reply(id, ok, undefined, error);
  }

  // --- Outgoing ------------------------------------------------------------------
  private send(msg: object): void {
    this.transport.send(JSON.stringify(msg));
  }

  private reply(re: number, ok: boolean, result?: object, error?: { code: string; message: string }) {
    this.send({ re, ok, ...(result ? { result } : {}), ...(error ? { error } : {}) });
  }

  /** Report an error noticed by a component (e.g. a buffer with a second reader) to the app. */
  reportError(e: Omit<ErrorEvent, "event">) {
    this.error(e);
  }

  private error(e: Omit<ErrorEvent, "event">) {
    console.error(`[glacierpane] ${e.code}: ${e.message}${e.path ? ` (at ${e.path})` : ""}`);
    this.send({ event: "error", ...e });
  }

  private request(msg: object): Promise<Reply> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ ...msg, id });
    });
  }

  /** The user's answer to a question (confirmation.tsx). */
  answerQuestion(id: number, confirmed: boolean): void {
    if (!this.state.ask.some((f) => f.id === id)) return; // already answered (double click)
    this.update({ ask: this.state.ask.filter((f) => f.id !== id) });
    this.reply(id, true, { confirmed });
  }

  /** File dialog for a component of the host (FileField): the paths, [] = cancelled. */
  async chooseFile(options: Omit<DialogOpen, "op" | "id">): Promise<string[]> {
    if (!this.win.openDialog) throw new Error("This variant has no file dialog.");
    return this.win.openDialog(options);
  }

  private async openDialog(msg: DialogOpen): Promise<void> {
    if (!this.win.openDialog) {
      const message = "This variant has no file dialog.";
      this.error({ code: "unsupported", message, re: msg.id });
      this.reply(msg.id, false, undefined, { code: "unsupported", message });
      return;
    }
    try {
      const { op: _op, id: _id, ...options } = msg;
      const paths = await this.win.openDialog(options);
      this.reply(msg.id, true, { paths });
    } catch (e) {
      const text = (e as Error).message ?? String(e);
      const code = text.startsWith("unsupported") ? "unsupported" : "internal";
      this.error({ code, message: text, re: msg.id });
      this.reply(msg.id, false, undefined, { code, message: text });
    }
  }

  private autofillSubscribed = false;
  /** Requested fields per open request: only these are filled in (D-079). */
  private autofillFields = new Map<string, readonly string[]>();

  /** Error of a service as a reply: code from `ServiceError`, otherwise "error". */
  private serviceError(id: number, e: unknown) {
    const code = e instanceof ServiceError ? e.code : "error";
    this.reply(id, false, undefined, { code, message: e instanceof Error ? e.message : String(e) });
  }

  /** `secret.*` (D-051): secrets at the user's place, only after their confirmation. */
  /** `clipboard.write` (D-054). */
  private async clipboard(msg: ClipboardWrite): Promise<void> {
    const z = this.win.clipboard;
    if (!z) return this.reply(msg.id, false, undefined, { code: "unsupported", message: "No clipboard in this environment." });
    try {
      await z(msg.text, msg.sensitive === true, msg.clearAfter);
      this.reply(msg.id, true, {});
    } catch (e) {
      this.reply(msg.id, false, undefined, { code: "failed", message: e instanceof Error ? e.message : String(e) });
    }
  }

  private async secretCommand(msg: Record<string, unknown>): Promise<void> {
    const id = msg.id as number;
    const g = this.win.secret;
    if (msg.op === "secret.check" && !g) return this.reply(id, true, { available: false, reason: "unsupported" });
    if (!g) return this.reply(id, false, undefined, { code: "unsupported", message: "There are no secrets in this environment." });
    const m = msg as unknown as SecretStore;
    try {
      if (msg.op === "secret.check") return this.reply(id, true, await g.check());
      if (msg.op === "secret.store") await g.store(m.name, m.value, m.prompt);
      else if (msg.op === "secret.load") return this.reply(id, true, { value: await g.fetch(m.name, (msg as unknown as SecretLoad).prompt) });
      else await g.remove(m.name);
      this.reply(id, true, {});
    } catch (e) {
      this.serviceError(id, e);
    }
  }

  /** `tray.set`: icon in the notification area. */
  private async setTray(msg: TraySet): Promise<void> {
    const id = msg.id;
    const reply = (ok: boolean, error?: { code: string; message: string }) => {
      if (id !== undefined) this.reply(id, ok, ok ? {} : undefined, error);
    };
    if (!this.win.tray) return reply(false, { code: "unsupported", message: "There is no tray icon in this environment." });
    try {
      const menu = (msg.menu ?? []).map((e) => ("separator" in e ? { separator: true } : { id: e.id, label: e.label, disabled: e.disabled ?? false }));
      await this.win.tray.set(msg.visible, msg.tooltip, menu);
      reply(true);
    } catch (e) {
      reply(false, { code: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** `autofill.*` (D-052): the app's replies to requests of other apps. */
  private async autofillCommand(msg: Record<string, unknown>): Promise<void> {
    const id = msg.id as number;
    const af = this.win.autofill;
    if (msg.op === "autofill.status" && !af) return this.reply(id, true, { available: false, enabled: false });
    if (!af) return this.reply(id, false, undefined, { code: "unsupported", message: "There is no autofill in this environment." });
    try {
      if (msg.op === "autofill.status") return this.reply(id, true, await af.status());
      if (msg.op === "autofill.enable") return this.reply(id, true, await af.enable());
      if (msg.op === "autofill.offer") {
        const o = msg as unknown as AutofillOffer;
        await af.offer(o.request, o.entries);
        return this.reply(id, true, {});
      }
      const f = msg as unknown as AutofillFill;
      const asked = this.autofillFields.get(f.request) ?? [];
      this.autofillFields.delete(f.request);
      const all: Record<string, string | undefined> = { username: f.username, password: f.password, ...f.values };
      const values = Object.fromEntries(asked.flatMap((k) => (typeof all[k] === "string" ? [[k, all[k]]] : [])));
      await af.answer(f.request, msg.op === "autofill.fill" ? values : null);
      this.reply(id, true, {});
    } catch (e) {
      this.serviceError(id, e);
    }
  }

  private async openUrl(msg: UrlOpen): Promise<void> {
    try {
      await this.win.openUrl(msg.url);
      this.reply(msg.id, true, {});
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      // “blocked” (pop-up blocker) and “invalid” are up to the app: it then shows the address itself.
      const code = text.startsWith("blocked") ? "blocked" : text.startsWith("invalid") ? "invalid" : "internal";
      if (code === "internal") this.error({ code, message: text, re: msg.id });
      this.reply(msg.id, false, undefined, { code, message: text });
    }
  }

  private audioCommand(msg: Msg): void {
    const { op, id, ...fields } = msg as Msg & { op: string; id: number };
    if (this.audio) this.audio.command(op, fields, (a) => this.audioReply(id, a));
    else this.audioReply(id, { ok: false, error: { code: "unsupported", message: "This variant cannot play sound here (the capability \"audio\" is missing)." } });
  }

  private audioReply(id: number, reply: AudioReply): void {
    if (reply.ok) {
      this.reply(id, true, reply.result);
    } else {
      // A rejected command (file not readable …) is up to the app; only “I cannot do that” is an error event too.
      if (reply.error.code === "unsupported") this.error({ code: "unsupported", message: reply.error.message, re: id });
      this.reply(id, false, undefined, reply.error);
    }
  }

  /** A callback of the app was triggered (click, input …). */
  emitHandler(handler: string, payload: object = {}): void {
    this.send({ event: "handler", handler, payload });
  }

  /** Run a command if it exists and is enabled. */
  invokeCommand(command: string, source: "shortcut" | "button" | "menu" | "palette"): boolean {
    const cmd = this.state.commands.get(command);
    if (!cmd || cmd.enabled === false) return false;
    this.send({ event: "command.invoke", command, source });
    return true;
  }

  /** Back (Android): has the app done something? If it does not answer, the answer counts as no. */
  async requestBack(): Promise<boolean> {
    if (!this.state.connected) return false;
    const timeout = new Promise<Reply>((resolve) => setTimeout(() => resolve({ re: 0, ok: false }), BACK_TIMEOUT_MS));
    const reply = await Promise.race([this.request({ op: "window.back" }), timeout]);
    return reply.ok && (reply.result as { handled?: boolean } | undefined)?.handled === true;
  }

  /** Close request: the app decides (e.g. unsaved changes). */
  async requestClose(): Promise<void> {
    if (this.closing) return;
    if (!this.state.connected) {
      this.win.destroy();
      return;
    }
    this.closing = true;
    let deadline = () => {};
    try {
      // If the app does not answer, the host closes anyway – but not while the app is asking the user (“Unsaved –
      // quit?”): then the time limit starts anew after the user's answer.
      let clock: ReturnType<typeof setTimeout>;
      const timeout = new Promise<Reply>((resolve) => {
        const expired = () => resolve({ re: 0, ok: true, result: { allow: true } });
        const digits = () => {
          clearTimeout(clock);
          if (!this.state.ask.length) clock = setTimeout(expired, CLOSE_TIMEOUT_MS);
        };
        digits();
        let opened = this.state.ask.length;
        deadline = this.subscribe(() => {
          if (opened !== this.state.ask.length) digits();
          opened = this.state.ask.length;
        });
      });
      const reply = await Promise.race([this.request({ op: "window.closing" }), timeout]);
      const allow = reply.ok ? (reply.result as { allow?: boolean } | undefined)?.allow !== false : true;
      clearTimeout(clock!);
      if (allow) this.win.destroy();
    } finally {
      deadline();
      this.closing = false;
    }
  }

  private applyTheme(theme: ThemeOptions) {
    const mode = applyTheme(theme);
    const changed = mode !== this.state.mode;
    this.update({ theme, mode });
    if (changed && this.state.connected) this.send({ event: "theme.changed", mode });
  }
}
