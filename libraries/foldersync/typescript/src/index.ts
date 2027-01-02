// Glacierpane folder sync for TypeScript (Node): a thin wrapper around the program glacierpane-foldersync.
//
// Sync a local folder with a folder in the cloud storage (D-048):
//
//   const fs = new Foldersync({
//     local: "/home/me/Notes", access, remote: "/Notes",
//     merge: (path, base, local, remote) => merged,  // or null → conflict copy
//   });
//   const report = await fs.sync();
//
// `access` comes from glacierpane-cloudstorage (`(await cs.loginFinish(code)).access`).
// Protocol: libraries/foldersync/PROTOCOL.md.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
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

export interface FoldersyncOptions {
  /** Folder on this device. */
  local: string;
  access: Access;
  /** Folder in the cloud storage, default: root. */
  remote?: string;
  merge?: Merge;
  /** Folder for base and state (default: `local/.foldersync/…`). */
  state?: string;
  /** Only these files (relative), otherwise all. */
  files?: string[];
  onProgress?: (path: string, action: Action) => unknown;
  program?: string;
}

export class FoldersyncError extends Error {
  constructor(
    message: string,
    readonly code = "other",
  ) {
    super(message);
  }
}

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
    this.opened = this.send({ op: "open", local: o.local, access: o.access, remote: o.remote ?? "/", state: o.state, files: o.files });
    // An error here shows up at sync()/status(); do not report it as unhandled.
    this.opened.catch(() => {});
  }

  /** Identifier of the remote, e.g. `dropbox:/Notes`. */
  async remote(): Promise<string> {
    return ((await this.opened) as { remote: string }).remote;
  }

  /** Sync once. */
  async sync(): Promise<Report> {
    await this.opened;
    return (await this.send({ op: "sync", merge: this.o.merge !== undefined })) as Report;
  }

  /** State of every file without asking the cloud storage. */
  async status(): Promise<FileState[]> {
    await this.opened;
    return ((await this.send({ op: "status" })) as { files: FileState[] }).files;
  }

  quit(): void {
    this.proc.stdin.end();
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
        const f = (m.error ?? {}) as { message?: string; code?: string };
        w.error(new FoldersyncError(f.message ?? "unknown error", f.code ?? "other"));
      }
    } else if (m.event === "merge") {
      void this.merge(m as unknown as Parameters<Foldersync["merge"]>[0]);
    } else if (m.event === "progress") {
      this.o.onProgress?.(String(m.path), m.action as Action);
    }
  }
}
