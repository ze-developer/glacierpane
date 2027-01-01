// Glacierpane drives for TypeScript (Node): a thin wrapper around the program glacierpane-drives.
//
// The program detects inserted removable media (USB sticks, memory cards) and reports when one comes or goes:
//
//   const drives = new Drives({ onChange: (media) => … });
//   const media = await drives.watch();
//
// Protocol: libraries/drives/PROTOCOL.md.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

export interface Drive {
  /** Stable id of the medium (UUID of the file system or serial number). */
  id: string;
  name: string;
  /** Where it is mounted. */
  path: string;
  device: string;
  /** USB stick, memory card, hard disk (also SSD) or a folder for trying things out (`extra`). */
  kind: "stick" | "card" | "disk" | "folder";
  filesystem: string;
  /** Bytes. */
  total: number;
  free: number;
  readOnly: boolean;
  /** Can be formatted here (`format`). `false` for hard disks: they are protected, see `allowDisk`. */
  canFormat: boolean;
}

export interface FormatOptions {
  /** New name (shortened to fit, see `labelFor`). */
  label?: string;
  /** "vfat" or "exfat"; otherwise as before. */
  filesystem?: "vfat" | "exfat";
  /** Also format a hard disk. Warn the user clearly first: backups are often stored there. */
  allowDisk?: boolean;
  extra?: string[];
}

export class DrivesError extends Error {}

function program(): string {
  if (process.env.GLACIERPANE_DRIVES) return process.env.GLACIERPANE_DRIVES;
  const name = process.platform === "win32" ? "glacierpane-drives.exe" : "glacierpane-drives";
  if (process.env.GLACIERPANE_BUNDLE) return join(process.env.GLACIERPANE_BUNDLE, "glacierpane", name);
  const target = process.env.GLACIERPANE_TARGET ?? fileURLToPath(new URL(`../../../../target/${userInfo().username}`, import.meta.url));
  return join(target, "release", name);
}

export class Drives {
  /** Does this library exist here (its program is there)? Otherwise the constructor or every request fails. */
  static get available(): boolean {
    return existsSync(program());
  }

  private readonly proc: ChildProcessByStdio<Writable, Readable, null>;
  private next = 1;
  private readonly wait = new Map<number, { ok: (v: unknown) => void; error: (e: Error) => void }>();

  constructor(private readonly o: { onChange?: (drives: Drive[]) => unknown; program?: string } = {}) {
    this.proc = spawn(o.program ?? program(), [], { stdio: ["pipe", "pipe", "inherit"] });
    this.proc.on("error", (e) => {
      for (const w of this.wait.values()) w.error(e);
      this.wait.clear();
    });
    createInterface({ input: this.proc.stdout }).on("line", (row) => this.read(row));
  }

  /** Inserted removable media; `extra`: folders that count as a medium. */
  async list(extra: string[] = []): Promise<Drive[]> {
    return ((await this.ask({ op: "list", extra })) as { drives: Drive[] }).drives;
  }

  /** Like `list`; afterwards `onChange` as soon as a medium comes or goes. */
  async watch(extra: string[] = [], intervalMs = 1000): Promise<Drive[]> {
    return ((await this.ask({ op: "watch", extra, interval: intervalMs })) as { drives: Drive[] }).drives;
  }

  /**
   * Quick-format the medium at `path` (everything on it is gone afterwards) and name it. Returns the medium
   * afterwards – with a new `id` and possibly a new `path`.
   */
  async format(path: string, o: FormatOptions = {}): Promise<Drive> {
    return ((await this.ask({ op: "format", path, label: o.label, filesystem: o.filesystem, allowDisk: o.allowDisk ?? false, extra: o.extra ?? [] })) as { drive: Drive }).drive;
  }

  /** Which name and which file system `format` would result in, e.g. { label: "SUMMER ROAD", filesystem: "vfat" }. */
  async labelFor(path: string, label: string, o: Pick<FormatOptions, "filesystem" | "extra"> = {}): Promise<{ label: string; filesystem: string }> {
    return (await this.ask({ op: "label", path, label, filesystem: o.filesystem, extra: o.extra ?? [] })) as { label: string; filesystem: string };
  }

  quit(): void {
    this.proc.stdin.end();
  }

  private ask(msg: object): Promise<unknown> {
    const id = this.next++;
    return new Promise((ok, error) => {
      this.wait.set(id, { ok, error });
      this.proc.stdin.write(`${JSON.stringify({ id, ...msg })}\n`);
    });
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
      else w.error(new DrivesError(String((m.error as { message?: string })?.message ?? "unknown error")));
    } else if (m.event === "changed") {
      this.o.onChange?.((m.drives as Drive[]) ?? []);
    }
  }
}
