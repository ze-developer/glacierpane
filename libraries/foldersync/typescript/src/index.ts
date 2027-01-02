// Glacierpane folder sync for TypeScript (Node): a thin wrapper around the program glacierpane-foldersync.
//
// Sync local folders with folders in the cloud storage (D-048, D-082):
//
//   const fs = new Foldersync({
//     base: join(app.folder("data"), "foldersync"),
//     merge: (path, base, local, remote) => merged,  // or null → conflict copy
//   });
//   if (!Object.keys(await fs.remotes()).length) {
//     const local = await fs.addLocal("/home/me/Notes");
//     await fs.addRemote({ name: "My notes", local, access, path: "/Notes" });
//   }
//   for (const remote of Object.keys(await fs.remotes())) await fs.sync(remote, access);
//
// The app chooses the base: everything that has to be remembered is there, and nothing in the synced folders. If
// something looks like a mistake (LocalFolderMissing, ManyFilesMissing …), nothing is changed and the app decides;
// only with `details.started` it happened in the middle of the sync.
// `access` comes from glacierpane-cloudstorage (`(await cs.loginFinish(code)).access`).
// Protocol: libraries/foldersync/PROTOCOL.md.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/** Access from glacierpane-cloudstorage (`Access`); only passed on here. */
export type Access = { readonly provider: string };

/**
 * Merging: base (last common version, `null` if unknown), local and remote version. Returning `null`: cannot → the
 * local version stays as a conflict copy.
 */
export type Merge = (path: string, base: Uint8Array | null, local: Uint8Array, remote: Uint8Array) => Uint8Array | string | null | Promise<Uint8Array | string | null>;

export type Action = "upload" | "download" | "merge" | "delete-local" | "delete-remote";

export interface Report {
  uploaded: string[];
  downloaded: string[];
  merged: string[];
  /** Local versions that could not be merged (new name, also uploaded). */
  conflictCopies: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  /** These files have their turn again next time. */
  errors: { path: string; message: string }[];
  unchanged: number;
  /** Stopped (offline, login required, slowed down); it continues next time. */
  aborted: { code: string; message: string } | null;
}

export interface FileState {
  path: string;
  state: "synced" | "changed" | "new" | "deleted";
  size: number | null;
}

export interface Remote {
  /** For the user. */
  name: string;
  /** Id of the local folder. */
  local: string;
  provider: string;
  path: string;
  account: string | null;
  /** What is remembered about it, with all files as last seen in `remote/`. */
  folder: string;
}

/** One version of a file in the log. */
export interface Version {
  size: number | null;
  modified: string | null;
  hash: string | null;
  revision: string | null;
}

export interface Change {
  id: number;
  time: string;
  /** Number of the sync. */
  sync: number;
  remote: string;
  side: "local" | "remote";
  path: string;
  event: "seen_new" | "seen_changed" | "seen_missing" | "created" | "updated" | "deleted" | "merged" | "conflict_copy" | "confirmed";
  old: Version;
  new: Version;
}

export interface FoldersyncOptions {
  /** Folder for everything that is remembered, e.g. in the data of the app; not inside a synced folder. */
  base: string;
  merge?: Merge;
  onProgress?: (path: string, action: Action) => unknown;
  program?: string;
}

export interface SyncOptions {
  /** Only these files (relative), otherwise all. */
  files?: string[];
  /**
   * If many known files are missing on one side: `raise` (ManyFilesMissing, default), `delete` (delete them on the other
   * side too) or `restore` (delete nothing, bring every missing file back).
   */
  manyMissing?: "raise" | "delete" | "restore";
  /** With `raise`: these may be deleted. */
  confirmDeletions?: string[];
}

/** `code` also `busy`: a sync with this base is already running. `details`: see PROTOCOL.md. */
export class FoldersyncError extends Error {
  constructor(
    message: string,
    readonly code = "other",
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Drive not connected, or the folder was moved (`setLocal`) or deleted. `resetRemote` and `sync`: download again. */
export class LocalFolderMissing extends FoldersyncError {}
/** Moved (`setRemote`) or deleted. `resetRemote` and `sync`: upload everything again. */
export class RemoteFolderMissing extends FoldersyncError {}
/** `sync(…, { confirmDeletions: e.paths })`: deleted on purpose; `{ manyMissing: "restore" }`: bring them back. */
export class ManyFilesMissing extends FoldersyncError {
  get paths(): string[] {
    return [...((this.details.missingLocal as string[]) ?? []), ...((this.details.missingRemote as string[]) ?? [])];
  }
}
/** So far synced with another account. `resetRemote`: start over with this one. */
export class WrongAccount extends FoldersyncError {}
/** Two local folders are the same, or one is inside the other. */
export class FoldersOverlap extends FoldersyncError {}
/** The base is inside a local folder. */
export class BaseInsideFolder extends FoldersyncError {}
/** The log cannot be read. `resetDatabase`: start an empty one. */
export class DatabaseDamaged extends FoldersyncError {}
/**
 * What is remembered cannot be read. With `details.remote` it concerns this remote folder: `resetRemote`, start over, nothing
 * is deleted. Without it the lists are damaged: `resetLists`, then add the folders again.
 */
export class StateDamaged extends FoldersyncError {}

const PROBLEMS: Record<string, typeof FoldersyncError> = {
  local_folder_missing: LocalFolderMissing,
  remote_folder_missing: RemoteFolderMissing,
  many_files_missing: ManyFilesMissing,
  wrong_account: WrongAccount,
  folders_overlap: FoldersOverlap,
  base_inside_folder: BaseInsideFolder,
  database_damaged: DatabaseDamaged,
  state_damaged: StateDamaged,
};

function program(): string {
  if (process.env.GLACIERPANE_FOLDERSYNC) return process.env.GLACIERPANE_FOLDERSYNC;
  const name = process.platform === "win32" ? "glacierpane-foldersync.exe" : "glacierpane-foldersync";
  if (process.env.GLACIERPANE_BUNDLE) return join(process.env.GLACIERPANE_BUNDLE, "glacierpane", name);
  const target = process.env.GLACIERPANE_TARGET ?? fileURLToPath(new URL(`../../../../target/${userInfo().username}`, import.meta.url));
  return join(target, "release", name);
}

const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));

export class Foldersync {
  /** Does this library exist here (its program is there)? Otherwise the constructor or every request fails. */
  static get available(): boolean {
    return existsSync(program());
  }

  private readonly proc: ChildProcessByStdio<Writable, Readable, null>;
  private next = 1;
  private readonly wait = new Map<number, { ok: (v: unknown) => void; error: (e: Error) => void }>();
  private readonly opened: Promise<unknown>;

  constructor(private readonly o: FoldersyncOptions) {
    this.proc = spawn(o.program ?? program(), [], { stdio: ["pipe", "pipe", "inherit"] });
    this.proc.on("error", (e) => this.cancelAll(e));
    this.proc.on("exit", () => this.cancelAll(new FoldersyncError("Program ended")));
    createInterface({ input: this.proc.stdout }).on("line", (row) => this.read(row));
    this.opened = this.send({ op: "open", base: resolve(o.base) });
    // An error here shows up at the first request; do not report it as unhandled.
    this.opened.catch(() => {});
  }

  // --- Folders ---

  /** Local folders: id → path. */
  async locals(): Promise<Record<string, string>> {
    const { locals } = await this.ask<{ locals: Record<string, { path: string }> }>({ op: "list" });
    return Object.fromEntries(Object.entries(locals).map(([id, l]) => [id, l.path]));
  }

  /** Remote folders by id. */
  async remotes(): Promise<Record<string, Remote>> {
    return (await this.ask<{ remotes: Record<string, Remote> }>({ op: "list" })).remotes;
  }

  /** Add a local folder; without `path` one in the base. Returns its id. */
  async addLocal(path?: string): Promise<string> {
    return (await this.ask<{ id: string }>({ op: "local.add", path: path === undefined ? undefined : resolve(path) })).id;
  }

  /** The folder is somewhere else now. What is known about its files stays. */
  async setLocal(local: string, path: string): Promise<void> {
    await this.ask({ op: "local.set", local, path: resolve(path) });
  }

  /** Remove the entry; the folder and its files stay. First remove its remote folders. */
  async removeLocal(local: string): Promise<void> {
    await this.ask({ op: "local.remove", local });
  }

  /** Connect a local folder (id) with a folder in the cloud storage (`path`, default: root). Returns its id. */
  async addRemote(o: { name: string; local: string; access: Access; path?: string }): Promise<string> {
    return (await this.ask<{ id: string }>({ op: "remote.add", name: o.name, local: o.local, provider: o.access.provider, path: o.path })).id;
  }

  /** Another name, or the folder has another path there now. */
  async setRemote(remote: string, o: { name?: string; path?: string }): Promise<void> {
    await this.ask({ op: "remote.set", remote, name: o.name, path: o.path });
  }

  /** Forget what was seen. The next sync is like the first one: both sides only get what they are missing. */
  async resetRemote(remote: string): Promise<void> {
    await this.ask({ op: "remote.reset", remote });
  }

  /**
   * Replace damaged lists with empty ones. Afterwards look at `locals` and `remotes` and add what is missing. No file of the
   * user is deleted.
   */
  async resetLists(): Promise<void> {
    await this.ask({ op: "lists.reset" });
  }

  /** Remove the entry and delete its `folder` in the base. The files here and in the cloud stay. */
  async removeRemote(remote: string): Promise<void> {
    await this.ask({ op: "remote.remove", remote });
  }

  // --- Sync ---

  /** Sync once. */
  sync(remote: string, access: Access, o: SyncOptions = {}): Promise<Report> {
    return this.ask({ op: "sync", remote, access, merge: this.o.merge !== undefined, ...o });
  }

  /** State of every file without asking the cloud storage. */
  async status(remote: string, files?: string[]): Promise<FileState[]> {
    return (await this.ask<{ files: FileState[] }>({ op: "status", remote, files })).files;
  }

  /** ManyFilesMissing comes if more than `files` and more than `percent` are missing (default: 10 and 20), and always if all are. */
  async setLimits(o: { files?: number; percent?: number }): Promise<void> {
    await this.ask({ op: "limits.set", ...o });
  }

  // --- Log ---

  /** What was seen and done, newest first. */
  async changes(o: { remote?: string; path?: string; limit?: number } = {}): Promise<Change[]> {
    return (await this.ask<{ changes: Change[] }>({ op: "changes", ...o })).changes;
  }

  /** Delete older entries of the log. Returns how many. Nothing is ever deleted there by itself. */
  async deleteChanges(before: Date, remote?: string): Promise<number> {
    const time = before.toISOString().replace(/\.\d+Z$/, "Z");
    return (await this.ask<{ deleted: number }>({ op: "changes.delete", before: time, remote })).deleted;
  }

  /** Delete a damaged log and start an empty one. */
  async resetDatabase(): Promise<void> {
    await this.ask({ op: "database.reset" });
  }

  quit(): void {
    this.proc.stdin.end();
  }

  private async ask<T>(msg: object): Promise<T> {
    await this.opened;
    return (await this.send(msg)) as T;
  }

  private send(msg: object): Promise<unknown> {
    const id = this.next++;
    return new Promise((ok, error) => {
      this.wait.set(id, { ok, error });
      this.proc.stdin.write(`${JSON.stringify({ id, ...msg })}\n`);
    });
  }

  private cancelAll(e: Error) {
    for (const w of this.wait.values()) w.error(e);
    this.wait.clear();
  }

  private async merge(m: { request: number; path: string; base: string | null; local: string; remote: string }) {
    const reply: Record<string, unknown> = { op: "merge.result", request: m.request };
    try {
      const r = await this.o.merge!(m.path, m.base === null ? null : bytes(m.base), bytes(m.local), bytes(m.remote));
      reply.data = r === null ? null : Buffer.from(typeof r === "string" ? new TextEncoder().encode(r) : r).toString("base64");
    } catch (e) {
      // Error of the app: this file stays as it is.
      console.error(e);
      reply.error = e instanceof Error ? e.message : String(e);
    }
    this.proc.stdin.write(`${JSON.stringify(reply)}\n`);
  }

  private read(row: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(row) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof m.re === "number") {
      const w = this.wait.get(m.re);
      this.wait.delete(m.re);
      if (!w) return;
      if (m.ok) w.ok(m.result);
      else {
        const f = (m.error ?? {}) as { message?: string; code?: string; details?: Record<string, unknown> };
        const code = f.code ?? "other";
        w.error(new (PROBLEMS[code] ?? FoldersyncError)(f.message ?? "unknown error", code, f.details));
      }
    } else if (m.event === "merge") {
      void this.merge(m as unknown as Parameters<Foldersync["merge"]>[0]);
    } else if (m.event === "progress") {
      this.o.onProgress?.(String(m.path), m.action as Action);
    }
  }
}
