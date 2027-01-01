// Glacierpane cloud storage for TypeScript (Node): a thin wrapper around the program glacierpane-cloudstorage.
//
// Read files in a cloud storage and write them conditionally (today Dropbox):
//
//   const cs = new Cloudstorage();
//   const url = await cs.loginStart(appKey, { redirect: true }); // open in the browser (app.openUrl)
//   const { access } = await cs.loginWait();        // remember it (e.g. app.save) – treat it like a password
//   // or without a redirect: loginStart(appKey), then loginFinish(code)
//   const { data, entry } = await cs.read("/Notes/a.txt");
//   await cs.write("/Notes/a.txt", changed, { ifRevision: entry.revision });
//   // → CloudstorageError with code "conflict" if somebody else has written in the meantime
//
// Apps with an interface use `glacierpane-cloudstorage/account` for this (choosing the provider, login, D-058).
//
// Protocol: libraries/cloudstorage/PROTOCOL.md.
//
// Where no processes run (Android), the page provides the program (`__glacierpaneBrowserHost.startProgram`); it speaks
// the same lines.

/** Permanent access to an account (contains a secret: treat it like a password). */
export interface Access {
  /** Id of the provider (`providers()`). */
  provider: string;
  appKey: string;
  refreshToken: string;
}

/** Provider where one can log in. */
export interface Provider {
  id: string;
  /** Display name, e.g. “Dropbox”. */
  name: string;
  /** Glacierpane's app key at this provider (not secret). */
  appKey: string;
}

export interface Entry {
  /** Starts with `/`. */
  path: string;
  folder: boolean;
  /** Revision of the file (folder: null); changes with every write. */
  revision: string | null;
  size: number;
  /** Last change according to the server, ISO 8601. */
  modified: string | null;
  /** Checksum in the manner of the provider (`hash()` computes it locally). */
  hash: string | null;
}

export interface Account {
  name: string | null;
  email: string | null;
}

export interface WriteOptions {
  /** Only write if the file still has this revision. */
  ifRevision?: string;
  /** Only write if the file does not exist yet. */
  ifAbsent?: boolean;
}

export type ErrorCode = "not_found" | "conflict" | "auth" | "network" | "rate_limited" | "other";

export class CloudstorageError extends Error {
  constructor(
    message: string,
    /** `auth`: log in again; `network`: offline; `rate_limited`: wait `retryAfter` seconds. */
    readonly code: ErrorCode = "other",
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

/** Lines to the program and back – child process or program of the page. */
interface Pipe {
  send(row: string): void;
  stop(): void;
}

type Page = {
  startProgram?(name: string, atRow: (row: string) => void, ended: (error?: string) => void): Promise<Pipe>;
};

function program(): string {
  const { join } = process.getBuiltinModule("node:path");
  const { userInfo } = process.getBuiltinModule("node:os");
  const { fileURLToPath } = process.getBuiltinModule("node:url");
  if (process.env.GLACIERPANE_CLOUDSTORAGE) return process.env.GLACIERPANE_CLOUDSTORAGE;
  const name = process.platform === "win32" ? "glacierpane-cloudstorage.exe" : "glacierpane-cloudstorage";
  if (process.env.GLACIERPANE_BUNDLE) return join(process.env.GLACIERPANE_BUNDLE, "glacierpane", name);
  const target = process.env.GLACIERPANE_TARGET ?? fileURLToPath(new URL(`../../../../target/${userInfo().username}`, import.meta.url));
  return join(target, "release", name);
}

async function start(path: string | undefined, atRow: (row: string) => void, ended: (error?: string) => void): Promise<Pipe> {
  const page = (globalThis as { __glacierpaneBrowserHost?: Page }).__glacierpaneBrowserHost;
  if (page) {
    if (!page.startProgram) throw new CloudstorageError("There is no cloud storage here (no programs in this environment).");
    return page.startProgram("glacierpane-cloudstorage", atRow, ended);
  }
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const proc = spawn(path ?? program(), [], { stdio: ["pipe", "pipe", "inherit"] });
  proc.on("error", (e) => ended(e.message));
  proc.on("exit", () => ended());
  createInterface({ input: proc.stdout }).on("line", atRow);
  return { send: (z) => void proc.stdin.write(z), stop: () => proc.stdin.end() };
}

const toBase64 = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (t: string): Uint8Array => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));

export class Cloudstorage {
  private readonly pipe: Promise<Pipe>;
  private next = 1;
  private readonly wait = new Map<number, { ok: (v: unknown) => void; error: (e: Error) => void }>();
  private readonly connected: Promise<unknown>;

  /** Does this library exist here? Its program is there, or the environment provides it (Android). */
  static get available(): boolean {
    const page = (globalThis as { __glacierpaneBrowserHost?: Page }).__glacierpaneBrowserHost;
    if (page) return !!page.startProgram;
    return typeof process !== "undefined" && process.getBuiltinModule("node:fs").existsSync(program());
  }

  /** Connect right away with `access` (otherwise `loginStart`/`loginFinish` or `connect`). */
  constructor(access?: Access, o: { program?: string } = {}) {
    this.pipe = start(
      o.program,
      (row) => this.readLines(row),
      (error) => this.cancelAll(new CloudstorageError(error ?? "Program ended")),
    );
    // If it does not start, every request fails with this reason.
    this.pipe.catch((e: unknown) => this.cancelAll(e instanceof Error ? e : new CloudstorageError(String(e))));
    this.connected = access ? this.connect(access) : Promise.resolve();
  }

  /** Providers to choose from, the first one is the default. Works without a network and without a login. */
  async providers(): Promise<Provider[]> {
    return ((await this.ask({ op: "providers" })) as { providers: Provider[] }).providers;
  }

  /**
   * Start a login (without `appKey` with Glacierpane's app key): returns the address the user opens in the browser.
   * `redirect`: the provider then sends the browser back to this program (`loginWait`); works only if the browser
   * runs on this computer. If no port is free: `CloudstorageError` – then without `redirect` and with
   * `loginFinish`.
   */
  async loginStart(appKey?: string, o: { provider?: string; redirect?: boolean } = {}): Promise<string> {
    const msg = { op: "login.start", ...(o.provider ? { provider: o.provider } : {}), ...(appKey ? { appKey } : {}), redirect: o.redirect ?? false };
    return ((await this.ask(msg)) as { url: string }).url;
  }

  /**
   * Login after which the browser opens the app itself (`redirectUri`, e.g. `db-…://2/token`; D-064).
   * For this the app must have registered its scheme (`urlSchemes`). The address it is opened with (`onOpenUrl`)
   * goes to `loginFinish`.
   */
  async loginStartApp(appKey?: string, o: { provider?: string } = {}): Promise<{ url: string; redirectUri: string }> {
    return (await this.ask({ op: "login.start", ...o, ...(appKey ? { appKey } : {}), redirect: "app" })) as { url: string; redirectUri: string };
  }

  /** After `loginStart(…, { redirect: true })`: waits until the user has agreed in the browser (at most 10 minutes). */
  async loginWait(): Promise<{ access: Access; account: Account | null }> {
    return (await this.ask({ op: "login.wait" })) as { access: Access; account: Account | null };
  }

  /** End a login that was started; a waiting `loginWait` ends with an error. */
  async loginCancel(): Promise<void> {
    await this.ask({ op: "login.cancel" });
  }

  /** Finish with the code the provider has shown to the user; connected afterwards. */
  async loginFinish(code: string): Promise<{ access: Access; account: Account | null }> {
    return (await this.ask({ op: "login.finish", code })) as { access: Access; account: Account | null };
  }

  /** Connect with a remembered access (also works offline; errors only with the first request). */
  async connect(access: Access): Promise<void> {
    await this.ask({ op: "connect", access });
  }

  async account(): Promise<Account> {
    return (await this.ask({ op: "account" })) as Account;
  }

  /** Details of a file or folder, `null` if it does not exist. */
  async info(path: string): Promise<Entry | null> {
    return ((await this.ask({ op: "info", path })) as { entry: Entry | null }).entry;
  }

  async list(path = "", o: { recursive?: boolean } = {}): Promise<Entry[]> {
    return ((await this.ask({ op: "list", path, recursive: o.recursive ?? false })) as { entries: Entry[] }).entries;
  }

  async read(path: string): Promise<{ data: Uint8Array; entry: Entry }> {
    const r = (await this.ask({ op: "read", path })) as { data: string; entry: Entry };
    return { data: fromBase64(r.data), entry: r.entry };
  }

  /** Download into a local file (first next to it, then renamed). */
  async download(path: string, file: string): Promise<Entry> {
    return ((await this.ask({ op: "read", path, file })) as { entry: Entry }).entry;
  }

  /** Write a whole file; if the condition is not met: `CloudstorageError` with `code: "conflict"`. */
  async write(path: string, data: Uint8Array | string, o: WriteOptions = {}): Promise<Entry> {
    const b64 = toBase64(typeof data === "string" ? new TextEncoder().encode(data) : data);
    return ((await this.ask({ op: "write", path, data: b64, ...condition(o) })) as { entry: Entry }).entry;
  }

  async upload(path: string, file: string, o: WriteOptions = {}): Promise<Entry> {
    return ((await this.ask({ op: "write", path, file, ...condition(o) })) as { entry: Entry }).entry;
  }

  async delete(path: string, o: { ifRevision?: string } = {}): Promise<void> {
    await this.ask({ op: "delete", path, ...(o.ifRevision ? { ifRevision: o.ifRevision } : {}) });
  }

  /** Checksum in the manner of the provider (like `Entry.hash`), computed locally. */
  async hash(data: Uint8Array): Promise<string | null> {
    return ((await this.ask({ op: "hash", data: toBase64(data) })) as { hash: string | null }).hash;
  }

  quit(): void {
    void this.pipe.then((l) => l.stop()).catch(() => {});
  }

  private async ask(msg: { op: string } & Record<string, unknown>): Promise<unknown> {
    if (msg.op !== "connect") await this.connected;
    const pipe = await this.pipe;
    const id = this.next++;
    return new Promise((ok, error) => {
      this.wait.set(id, { ok, error });
      pipe.send(`${JSON.stringify({ id, ...msg })}\n`);
    });
  }

  private cancelAll(e: Error) {
    for (const w of this.wait.values()) w.error(e);
    this.wait.clear();
  }

  private readLines(row: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(row) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof m.re !== "number") return;
    const w = this.wait.get(m.re);
    this.wait.delete(m.re);
    if (!w) return;
    if (m.ok) w.ok(m.result);
    else {
      const f = (m.error ?? {}) as { message?: string; code?: ErrorCode; retryAfter?: number };
      w.error(new CloudstorageError(f.message ?? "unknown error", f.code ?? "other", f.retryAfter));
    }
  }
}

function condition(o: WriteOptions): Record<string, unknown> {
  if (o.ifRevision) return { ifRevision: o.ifRevision };
  if (o.ifAbsent) return { ifAbsent: true };
  return {};
}

export { CloudFile, type CloudFileOptions, ConflictError, type FileStatus, LocalFile, type LocalFileOptions, type Merge } from "./sync.ts";
