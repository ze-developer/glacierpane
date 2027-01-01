// Glacierpane music info for TypeScript (Node): a thin wrapper around the program glacierpane-musicinfo.
//
// The program reads details of music files (tags, duration, cover) and looks for covers on the internet too:
//
//   const info = new Musicinfo();
//   const tracks = await info.scan(["/home/me/Music"], { cache: "…/music.json" });
//   const image = await info.cover(tracks.map((t) => t.path), { out: "…/cover" });
//
// Protocol: libraries/musicinfo/PROTOCOL.md.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/** Details of a music file; missing details are null. */
export interface Track {
  path: string;
  size: number;
  mtime: number;
  duration: number | null;
  title: string | null;
  artist: string | null;
  albumArtist: string | null;
  album: string | null;
  track: number | null;
  disc: number | null;
  year: number | null;
  genre: string | null;
  hasCover: boolean;
  /** Fields that were guessed from folder or file names. */
  guessed: ("title" | "artist" | "album" | "track")[];
}

export class MusicinfoError extends Error {}

function programPath(): string {
  if (process.env.GLACIERPANE_MUSICINFO) return process.env.GLACIERPANE_MUSICINFO;
  const name = process.platform === "win32" ? "glacierpane-musicinfo.exe" : "glacierpane-musicinfo";
  if (process.env.GLACIERPANE_BUNDLE) return join(process.env.GLACIERPANE_BUNDLE, "glacierpane", name);
  const target = process.env.GLACIERPANE_TARGET ?? fileURLToPath(new URL(`../../../../target/${userInfo().username}`, import.meta.url));
  return join(target, "release", name);
}

interface Waiting {
  ok: (v: unknown) => void;
  error: (e: Error) => void;
  progress?: (found: number, parsed: number) => unknown;
}

export class Musicinfo {
  /** Does this library exist here (its program is there)? Otherwise the constructor or every request fails. */
  static get available(): boolean {
    return existsSync(programPath());
  }

  private readonly proc: ChildProcessByStdio<Writable, Readable, null>;
  private next = 1;
  private readonly wait = new Map<number, Waiting>();

  constructor(program?: string) {
    this.proc = spawn(program ?? programPath(), [], { stdio: ["pipe", "pipe", "inherit"] });
    const allError = (e: Error) => {
      for (const w of this.wait.values()) w.error(e);
      this.wait.clear();
    };
    this.proc.on("error", allError);
    this.proc.on("exit", () => allError(new MusicinfoError("Program ended")));
    createInterface({ input: this.proc.stdout }).on("line", (row) => this.readLines(row));
  }

  /** Details of a file. */
  read(path: string): Promise<Track> {
    return this.ask({ op: "read", path }) as Promise<Track>;
  }

  /** All music files below `roots`; `cache` = file for the cache. */
  async scan(roots: string[], o: { cache?: string; onProgress?: (found: number, parsed: number) => unknown } = {}): Promise<Track[]> {
    const r = (await this.ask({ op: "scan", roots, ...(o.cache ? { cache: o.cache } : {}) }, o.onProgress)) as { tracks: Track[] };
    return r.tracks;
  }

  /** Cover for the files of an album (embedded or in the folder); null = none. */
  async cover(files: string[], o: { out: string; size?: number }): Promise<string | null> {
    const r = (await this.ask({ op: "cover", files, out: o.out, size: o.size ?? 300 })) as { file: string | null };
    return r.file;
  }

  /** Look for a cover on the internet (MusicBrainz, Cover Art Archive); null = nothing found. */
  async coverOnline(artist: string, album: string, o: { out: string; size?: number }): Promise<string | null> {
    const r = (await this.ask({ op: "cover.online", artist, album, out: o.out, size: o.size ?? 300 })) as { file: string | null };
    return r.file;
  }

  /** Genres of an album from MusicBrainz (at most three, most frequent first); [] = nothing found. */
  async genreOnline(artist: string, album: string): Promise<string[]> {
    const r = (await this.ask({ op: "genre.online", artist, album })) as { genres: string[] };
    return r.genres;
  }

  /** End the program (also happens when the app ends). */
  quit(): void {
    this.proc.stdin.end();
  }

  private ask(msg: object, progress?: Waiting["progress"]): Promise<unknown> {
    const id = this.next++;
    return new Promise((ok, error) => {
      this.wait.set(id, { ok, error, progress });
      this.proc.stdin.write(`${JSON.stringify({ id, ...msg })}\n`);
    });
  }

  private readLines(row: string) {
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
      else w.error(new MusicinfoError(String((m.error as { message?: string })?.message ?? "unknown error")));
    } else if (m.event === "progress") {
      this.wait.get(m.request as number)?.progress?.(Number(m.found), Number(m.read));
    }
  }
}
