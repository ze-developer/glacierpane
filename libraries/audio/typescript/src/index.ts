// Server audio for TypeScript (Node): a thin wrapper around the program glacierpane-audio.
//
// The sound comes from the computer the app runs on (e.g. a server that is controlled remotely). If the sound should
// play at the user's place, `ClientAudio` from the SDK is right (D-030); both have the same interface.
//
// The program decodes and plays; it writes wave, spectrum and history into buffers (D-020). This wrapper starts it,
// sends commands and reports the position – the samples never go through the app:
//
//   const audio = new ServerAudio({ onPosition: (s, d, playing) => app.render() });
//   const info = await audio.open("song.mp3");
//   Trend({ series: [{ id: "wave", live: audio.wave! }] });
//   await audio.play();
//
// Protocol: libraries/audio/PROTOCOL.md.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/** A buffer of the audio program; pass it directly as `live` to `Trend`. */
export interface AudioBuffer {
  readonly bufferName: string;
}

export interface AudioInfo {
  sampleRate: number;
  channels: number;
  duration: number | null;
  /** "sound" or "muted (reason)". */
  output: string;
  /** null if opened without analysis (`open(path, { analysis: false })`). */
  buffers: { wave: string; spectrum: string; history: string } | null;
}

export interface AudioOptions {
  onPosition?: (seconds: number, duration: number | null, playing: boolean) => unknown;
  onEnded?: () => unknown;
  /** Path of the program (otherwise $GLACIERPANE_AUDIO, $GLACIERPANE_TARGET, build folder in the repository). */
  program?: string;
}

export class AudioError extends Error {}

function program(): string {
  if (process.env.GLACIERPANE_AUDIO) return process.env.GLACIERPANE_AUDIO;
  const name = process.platform === "win32" ? "glacierpane-audio.exe" : "glacierpane-audio";
  if (process.env.GLACIERPANE_BUNDLE) return join(process.env.GLACIERPANE_BUNDLE, "glacierpane", name);
  const target = process.env.GLACIERPANE_TARGET ?? fileURLToPath(new URL(`../../../../target/${userInfo().username}`, import.meta.url));
  return join(target, "release", name);
}

/** Controls an audio program. Call `app.render()` after callbacks to redraw. */
export class ServerAudio {
  /** Does this library exist here (its program is there)? Otherwise the constructor or every request fails. */
  static get available(): boolean {
    return existsSync(program());
  }

  wave: AudioBuffer | null = null;
  spectrum: AudioBuffer | null = null;
  history: AudioBuffer | null = null;
  info: AudioInfo | null = null;
  seconds = 0;
  duration: number | null = null;
  playing = false;
  private readonly proc: ChildProcessByStdio<Writable, Readable, null>;
  private next = 1;
  private readonly wait = new Map<number, { ok: (v: unknown) => void; error: (e: Error) => void }>();

  constructor(private readonly o: AudioOptions = {}) {
    this.proc = spawn(o.program ?? program(), [], { stdio: ["pipe", "pipe", "inherit"] });
    this.proc.on("error", (e) => {
      for (const w of this.wait.values()) w.error(e);
      this.wait.clear();
    });
    createInterface({ input: this.proc.stdout }).on("line", (row) => this.read(row));
  }

  /**
   * Open a file (the previous one is closed – even if opening fails).
   * `analysis: false`: only play, no buffers for wave, spectrum and history.
   */
  async open(path: string, options: { analysis?: boolean } = {}): Promise<AudioInfo> {
    // The program closes the previous file before opening – its buffers are no longer valid.
    this.wave = this.spectrum = this.history = null;
    this.info = null;
    this.duration = null;
    this.seconds = 0;
    this.playing = false;
    const info = (await this.ask({ op: "open", path, analysis: options.analysis ?? true })) as AudioInfo;
    if (info.buffers) {
      this.wave = { bufferName: info.buffers.wave };
      this.spectrum = { bufferName: info.buffers.spectrum };
      this.history = { bufferName: info.buffers.history };
    }
    this.info = info;
    this.duration = info.duration;
    return info;
  }

  play = () => this.ask({ op: "play" }).then(() => undefined);
  pause = () => this.ask({ op: "pause" }).then(() => undefined);
  stop = () => this.ask({ op: "stop" }).then(() => undefined);
  seek = (seconds: number) => this.ask({ op: "seek", seconds }).then(() => undefined);

  async close(): Promise<void> {
    await this.ask({ op: "close" });
    this.wave = this.spectrum = this.history = null;
  }

  /** End the program (also happens when the app ends). */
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
      else w.error(new AudioError(String((m.error as { message?: string })?.message ?? "unknown error")));
    } else if (m.event === "position") {
      this.seconds = Number(m.seconds);
      this.duration = (m.duration as number | null) ?? null;
      this.playing = Boolean(m.playing);
      this.o.onPosition?.(this.seconds, this.duration, this.playing);
    } else if (m.event === "ended") {
      this.playing = false;
      this.o.onEnded?.();
    }
  }
}
