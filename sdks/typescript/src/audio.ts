// Client audio (D-030): sound where the user is – via the host.
//
// The same interface as the server audio wrapper (`glacierpane-serveraudio`); the only difference is where the sound
// plays: server audio starts the audio program on the app's computer, client audio asks the host to do it.
//
//   const audio = new ClientAudio(app, { onPosition: () => app.render() });
//   app.onReady(async () => { await audio.open("song.mp3"); await audio.play(); });
//   Trend({ series: [{ id: "wave", live: audio.wave! }] });
//
// Commands only work once the app is connected (in handlers, commands or `onReady`). `app.capabilities.has("audio")`
// tells whether the host can play sound; otherwise commands fail with `AudioError` (`code === "unsupported"`).
import type { App } from "./app.ts";
import type { DataBlock } from "./datablock.ts";

/** A buffer of the playback; pass it directly as `live` to `Trend`. */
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

export interface ClientAudioOptions {
  onPosition?: (seconds: number, duration: number | null, playing: boolean) => unknown;
  onEnded?: () => unknown;
}

/** A command was rejected: `code` "audio" (e.g. file not readable) or "unsupported" (no sound at the host). */
export class AudioError extends Error {
  constructor(
    message: string,
    readonly code: string = "audio",
  ) {
    super(message);
  }
}

/** Plays via the host. Call `app.render()` after callbacks to redraw. */
export class ClientAudio {
  wave: AudioBuffer | null = null;
  spectrum: AudioBuffer | null = null;
  history: AudioBuffer | null = null;
  info: AudioInfo | null = null;
  seconds = 0;
  duration: number | null = null;
  playing = false;

  constructor(
    private readonly app: App,
    private readonly o: ClientAudioOptions = {},
  ) {
    app.registerAudio((m) => this.event(m));
  }

  /**
   * Open a file (the previous one is closed – even if opening fails).
   * `source`: path on the app's computer or a data block (`createBlob`) with the bytes from the app's memory.
   * `analysis: false`: only play, no buffers for wave, spectrum and history.
   * `title`, `subtitle`: what the system's media controls show (Android).
   */
  async open(source: string | DataBlock, options: { analysis?: boolean; title?: string; subtitle?: string } = {}): Promise<AudioInfo> {
    this.wave = this.spectrum = this.history = null;
    this.info = null;
    this.duration = null;
    this.seconds = 0;
    this.playing = false;
    const origin = typeof source === "string" ? { path: source } : { blob: source.name };
    const info = (await this.ask({ op: "audio.open", ...origin, ...options, analysis: options.analysis ?? true })) as unknown as AudioInfo;
    if (info.buffers) {
      this.wave = { bufferName: info.buffers.wave };
      this.spectrum = { bufferName: info.buffers.spectrum };
      this.history = { bufferName: info.buffers.history };
    }
    this.info = info;
    this.duration = info.duration;
    return info;
  }

  play = () => this.ask({ op: "audio.play" }).then(() => undefined);
  pause = () => this.ask({ op: "audio.pause" }).then(() => undefined);
  stop = () => this.ask({ op: "audio.stop" }).then(() => undefined);
  seek = (seconds: number) => this.ask({ op: "audio.seek", seconds: Math.max(0, seconds) }).then(() => undefined);

  async close(): Promise<void> {
    await this.ask({ op: "audio.close" });
    this.wave = this.spectrum = this.history = null;
  }

  /** As with server audio: end the playback. The program belongs to the host; only the file is closed here. */
  quit(): void {
    this.close().catch(() => {});
  }

  private async ask(msg: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
    const reply = await this.app.request(msg);
    if (!reply.ok) throw new AudioError(reply.error?.message ?? "unknown error", reply.error?.code ?? "audio");
    return (reply.result as Record<string, unknown> | undefined) ?? {};
  }

  private event(m: Record<string, unknown>) {
    if (m.event === "audio.position") {
      this.seconds = Number(m.seconds);
      this.duration = (m.duration as number | null | undefined) ?? null;
      this.playing = Boolean(m.playing);
      return this.o.onPosition?.(this.seconds, this.duration, this.playing);
    }
    if (m.event === "audio.ended") {
      this.playing = false;
      return this.o.onEnded?.();
    }
  }
}
