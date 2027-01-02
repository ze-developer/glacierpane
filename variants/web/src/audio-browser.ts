// Client audio in the browser (web, web-standalone; D-030, D-031): the same audio library as WebAssembly
// (libraries/wasm, `gp_audio_*`), sound via Web Audio.
//
// The module decodes and analyzes; this pipe schedules the values in small pieces on the time axis of the AudioContext
// and tells the module what has already been heard – only then do the values go to the analysis (wave and spectrum
// show what is heard). To the outside it speaks the same lines as the program glacierpane-audio
// (libraries/audio/PROTOCOL.md); the AudioService notices no difference.
import type { AudioPipe } from "./audio.ts";

interface AudioExports {
  memory: { buffer: ArrayBuffer };
  gp_input(n: number): number;
  gp_output(): number;
  gp_audio_data(n: number): number;
  gp_audio_command(): number;
  gp_audio_format(): number;
  gp_fetch_audio(frames: number): number;
  gp_audio_values(): number;
  gp_audio_belongs(frames: number): void;
  gp_audio_status(): number;
}

/** Where the bytes of a file come from: `path` (computer of the app) or `blob` (data block of the app). */
export type FetchBytes = (source: { path?: string; blob?: string }) => Promise<Uint8Array>;

/** How far ahead the pipe schedules (s); how large a piece is (s). */
const LEADIN = 0.3;
const PIECE = 0.1;
const TICK_MS = 25;

interface Planned {
  source: AudioBufferSourceNode;
  /** Time in the AudioContext at which the piece starts. */
  start: number;
  frames: number;
  /** Sample rate of the file (the piece lasts frames / rate seconds). */
  rate: number;
  /** How many frames have already been reported to the module as heard. */
  reported: number;
}

export function browserAudioPipe(fetchBytes: FetchBytes): AudioPipe {
  let e: AudioExports | null = null;
  let ctx: AudioContext | null = null;
  let atRow: (z: string) => void = () => {};
  let plays = false;
  let next = 0;
  let planned: Planned[] = [];
  let clock: ReturnType<typeof setInterval> | null = null;
  const text = new TextDecoder();

  const module = async () => {
    if (e) return e;
    const { librariesModule } = await import("glacierpane-buffer");
    const ex = (await librariesModule()) as unknown as AudioExports;
    if (typeof ex.gp_audio_command !== "function") throw new Error("Libraries module without audio");
    return (e = ex);
  };

  // Browsers allow sound only after an interaction: get ready on the first click.
  const context = () => {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    return ctx;
  };
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", () => context(), { capture: true, once: true });
    document.addEventListener("keydown", () => context(), { capture: true, once: true });
  }

  const output = (n: number) => text.decode(new Uint8Array(e!.memory.buffer, e!.gp_output(), n));

  /** Discard what is scheduled (pause, jump, new file). */
  const discard = () => {
    for (const g of planned) {
      try {
        g.source.stop();
      } catch {}
      g.source.disconnect();
    }
    planned = [];
    next = 0;
  };

  const tick = () => {
    if (!e) return;
    const c = ctx;
    if (plays && c) {
      // Heard: what has already passed of the schedule goes to the analysis.
      for (const g of planned) {
        const past = Math.min(g.frames, Math.max(0, Math.floor((c.currentTime - g.start) * g.rate)));
        if (past > g.reported) {
          e.gp_audio_belongs(past - g.reported);
          g.reported = past;
        }
      }
      planned = planned.filter((g) => g.reported < g.frames);
      // Add more, up to LEAD seconds ahead.
      const format = e.gp_audio_format();
      const rate = Math.floor(format / 16);
      const channels = format % 16;
      if (rate > 0) {
        next = Math.max(next, c.currentTime + 0.02);
        while (next < c.currentTime + LEADIN) {
          const n = e.gp_fetch_audio(Math.ceil(rate * PIECE));
          if (n === 0) break;
          const values = new Float32Array(e.memory.buffer, e.gp_audio_values(), n * channels);
          const buffer = c.createBuffer(channels, n, rate);
          for (let k = 0; k < channels; k++) {
            const channel = buffer.getChannelData(k);
            for (let i = 0; i < n; i++) channel[i] = values[i * channels + k]!;
          }
          const source = c.createBufferSource();
          source.buffer = buffer;
          source.connect(c.destination);
          source.start(next);
          planned.push({ source, start: next, frames: n, rate, reported: 0 });
          next += n / rate;
        }
      }
    }
    // Messages of the module (position, end) as lines like those of glacierpane-audio.
    const n = e.gp_audio_status();
    for (const m of JSON.parse(output(n)) as { event: string }[]) {
      if (m.event === "ended") plays = false;
      atRow(JSON.stringify(m));
    }
  };

  return {
    async present() {
      if (typeof AudioContext === "undefined") return false;
      try {
        await module();
        return true;
      } catch (err) {
        console.warn("[glacierpane] client audio in the browser is not available:", err);
        return false;
      }
    },
    async start(row) {
      atRow = row;
      await module();
      clock ??= setInterval(tick, TICK_MS);
    },
    async send(row) {
      const ex = await module();
      const m = JSON.parse(row) as { op: string; id: number; path?: string; blob?: string };
      const { id, ...command } = m;
      const answer = (a: object) => atRow(JSON.stringify({ re: id, ...a }));
      if (m.op === "open") {
        let bytes: Uint8Array;
        try {
          bytes = await fetchBytes({ path: m.path, blob: m.blob });
        } catch (err) {
          answer({ ok: false, error: { message: (err as Error).message ?? String(err) } });
          return;
        }
        // First get room (can make the memory grow), then read memory.buffer.
        const p = ex.gp_audio_data(bytes.length);
        new Uint8Array(ex.memory.buffer, p, bytes.length).set(bytes);
      }
      // A jump does not stop playback (as with glacierpane-audio); everything else except play does. What was
      // scheduled no longer applies afterwards.
      const before = plays;
      if (m.op !== "play") {
        plays = false;
        discard();
      }
      const b = new TextEncoder().encode(JSON.stringify(command));
      const p = ex.gp_input(b.length);
      new Uint8Array(ex.memory.buffer, p, b.length).set(b);
      const reply = JSON.parse(output(ex.gp_audio_command())) as { ok: boolean };
      if (m.op === "play" && reply.ok) {
        context();
        plays = true;
      }
      if (m.op === "seek") plays = before;
      answer(reply);
      tick();
    },
  };
}
