// A single file that several devices or programs change (D-069). The app only provides the merging of two versions;
// reading, writing and syncing happen here.
// - CloudFile: in the cloud storage, with a copy in the data of the app – also works offline;
// - LocalFile: on the app's computer or on the device.
import { type Cloudstorage, CloudstorageError } from "./index.ts";

/** What an app brings along – the App of the Glacierpane SDK fulfills it. */
export interface FileStore {
  load<T>(name: string): Promise<T | null>;
  save(name: string, value: unknown): Promise<void>;
}
/** Account the file is in: `CloudAccount` (after logging out, `storage` is a different one). */
export interface FileAccount {
  readonly storage: Pick<Cloudstorage, "read" | "write" | "info">;
  readonly access?: { provider: string } | null;
}

/** Merge two versions; null: does not work (e.g. a different password). */
export type Merge = (mine: Uint8Array, theirs: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;

/** What happened last. The app makes a text from it. */
export interface FileStatus {
  /**
   * synced: the same as there; merged: merged; updated: new state fetched;
   * offline, auth (log in again), busy (the provider slows down), failed: not synced.
   */
  state: "synced" | "merged" | "updated" | "offline" | "auth" | "busy" | "failed";
  at: Date;
  /** Changes are only here and go up with the next sync. */
  pending: boolean;
  /** Reason for failed. */
  message?: string;
}

/** Two versions could not be merged. */
export class ConflictError extends Error {
  constructor(
    message: string,
    /** Our own version lies next to it under this name; the other one is open. If it is missing, nothing was written. */
    readonly savedAs?: string,
  ) {
    super(message);
  }
}

export const toBase64 = (b: Uint8Array): string => {
  let t = "";
  for (let i = 0; i < b.length; i += 0x8000) t += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(t);
};
const fromBase64 = (t: string): Uint8Array => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
const two = (n: number) => String(n).padStart(2, "0");
const code = (e: unknown) => (e instanceof CloudstorageError ? e.code : "other");

/** "/a/b.kdbx" → "/a/b (conflict 2027-01-31 1805).kdbx" */
function conflictName(path: string): string {
  const d = new Date();
  const when = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}${two(d.getMinutes())}`;
  const point = path.lastIndexOf(".");
  const since = point > path.lastIndexOf("/") + 1 ? point : path.length;
  return `${path.slice(0, since)} (conflict ${when})${path.slice(since)}`;
}

/** Copy in the data of the app. */
interface Copy {
  path: string;
  /** Provider where the file is stored; the copy is valid only for it. */
  provider?: string;
  /** Revision there on which `data` is based (null: does not exist there yet). */
  revision: string | null;
  /** Base64. */
  data: string;
  /** Changed here, not there yet. */
  pending: boolean;
}

export interface CloudFileOptions {
  merge: Merge;
  /**
   * Name of the copy in the data of the app (default "cloud-file"); a different one for each file opened at the
   * same time.
   */
  copy?: string;
}

/**
 * File in the cloud storage. It is always saved here first, then conditionally there: only if the revision the copy
 * is based on is still there. Otherwise both versions are merged (D-048).
 */
export class CloudFile {
  status: FileStatus | null = null;
  private copy: Copy | null = null;

  constructor(
    private readonly app: FileStore,
    private readonly account: FileAccount,
    readonly path: string,
    private readonly options: CloudFileOptions,
  ) {}

  /** Create a new file; if it already exists: `CloudstorageError` "conflict". */
  static async create(account: FileAccount, path: string, data: Uint8Array): Promise<void> {
    await account.storage.write(path, data, { ifAbsent: true });
  }

  /** Content: from there, offline the copy. Without a copy: `CloudstorageError` ("network", "not_found" …). */
  async read(): Promise<Uint8Array> {
    const k = await this.app.load<Copy>(this.name);
    const here = this.account.access?.provider;
    this.copy = k && k.path.toLowerCase() === this.path.toLowerCase() && (!k.provider || !here || k.provider === here) ? k : null;
    if (this.copy?.pending) return this.upload(); // first catch up on offline changes
    try {
      const r = await this.account.storage.read(this.path);
      await this.remember({ path: this.path, revision: r.entry.revision, data: toBase64(r.data), pending: false });
      this.fileStatus("synced");
      return r.data;
    } catch (e) {
      if (code(e) === "not_found" || !this.copy) throw e;
      this.failed(e);
      return fromBase64(this.copy.data);
    }
  }

  /** Save; may merge and returns the actual content (unchanged: the same `data`). */
  async write(data: Uint8Array): Promise<Uint8Array> {
    const text = toBase64(data);
    await this.remember({ path: this.path, revision: this.copy?.revision ?? null, data: text, pending: true });
    const content = await this.upload();
    return toBase64(content) === text ? data : content;
  }

  /** Sync; returns the new content if something has changed here, otherwise null. */
  async sync(): Promise<Uint8Array | null> {
    if (!this.copy) return null;
    if (this.copy.pending) {
      const before = this.copy.data;
      const afterwards = await this.upload();
      return toBase64(afterwards) === before ? null : afterwards;
    }
    try {
      const cs = this.account.storage;
      const info = await cs.info(this.path);
      if (!info || info.revision === this.copy.revision) {
        this.fileStatus("synced");
        return null;
      }
      const r = await cs.read(this.path);
      await this.remember({ path: this.path, revision: r.entry.revision, data: toBase64(r.data), pending: false });
      this.fileStatus("updated");
      return r.data;
    } catch (e) {
      this.failed(e);
      return null;
    }
  }

  private get name() {
    return this.options.copy ?? "cloud-file";
  }

  private async remember(k: Copy) {
    const provider = this.account.access?.provider ?? this.copy?.provider;
    this.copy = { ...k, ...(provider ? { provider } : {}) };
    await this.app.save(this.name, this.copy);
  }

  private fileStatus(state: FileStatus["state"], message?: string) {
    this.status = { state, at: new Date(), pending: this.copy?.pending ?? false, ...(message ? { message } : {}) };
  }

  private failed(e: unknown) {
    const c = code(e);
    const state = c === "network" ? "offline" : c === "auth" ? "auth" : c === "rate_limited" ? "busy" : "failed";
    this.fileStatus(state, state === "failed" ? (e instanceof Error ? e.message : String(e)) : undefined);
  }

  /** Upload a pending copy conditionally; on a conflict merge and try again. */
  private async upload(): Promise<Uint8Array> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const k = this.copy!;
      const mine = fromBase64(k.data);
      try {
        const cs = this.account.storage;
        try {
          const entry = await cs.write(this.path, mine, k.revision ? { ifRevision: k.revision } : { ifAbsent: true });
          await this.remember({ ...k, revision: entry.revision, pending: false });
          this.fileStatus(attempt ? "merged" : "synced");
          return mine;
        } catch (e) {
          if (code(e) !== "conflict") throw e;
        }
        // Somebody else has saved in the meantime: fetch their version and merge.
        const there = await cs.read(this.path);
        const together = await this.options.merge(mine, there.data);
        if (!together) {
          // Put our own version next to it; only then does the other one count. If that fails, our own stays here.
          const name = conflictName(this.path);
          await cs.write(name, mine, { ifAbsent: true });
          await this.remember({ path: this.path, revision: there.entry.revision, data: toBase64(there.data), pending: false });
          this.fileStatus("updated");
          throw new ConflictError(`Merging did not work; your own version is next to it as ${name}.`, name);
        }
        await this.remember({ ...k, revision: there.entry.revision, data: toBase64(together), pending: true });
      } catch (e) {
        if (!(e instanceof CloudstorageError)) throw e;
        this.failed(e);
        return fromBase64(this.copy!.data);
      }
    }
    this.fileStatus("busy");
    return fromBase64(this.copy!.data);
  }
}

export interface LocalFileOptions {
  merge: Merge;
  /** Reading and writing as the environment can do it: `readFile` and `writeFile` of the SDK. */
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}

/** File on the device: if another program has changed it in the meantime, it is merged instead of overwritten. */
export class LocalFile {
  status: FileStatus | null = null;
  private last: string | null = null;

  constructor(
    readonly path: string,
    private readonly options: LocalFileOptions,
  ) {}

  async read(): Promise<Uint8Array> {
    const b = await this.options.readFile(this.path);
    this.last = await checksum(b);
    return b;
  }

  /** Save; may merge and returns the actual content. */
  async write(data: Uint8Array): Promise<Uint8Array> {
    let content = data;
    if (this.last !== null) {
      const now = await this.options.readFile(this.path).catch(() => null);
      if (now && (await checksum(now)) !== this.last) {
        const together = await this.options.merge(data, now);
        if (!together) throw new ConflictError("Another program has changed the file, and the versions cannot be merged.");
        content = together;
        this.status = { state: "merged", at: new Date(), pending: false };
      }
    }
    await this.options.writeFile(this.path, content);
    this.last = await checksum(content);
    return content;
  }

  /** As with CloudFile; there is nothing to sync here. */
  async sync(): Promise<null> {
    return null;
  }
}

async function checksum(b: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>));
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("");
}
