// Client audio (D-030): sound where the user is.
//
// The app sends `audio.*` to the host; the host passes the commands on to an audio program and reports
// `audio.position` / `audio.ended` back. On the desktop the program is `glacierpane-audio` from libraries/audio – the
// same one the server audio wrapper starts. How the lines get there is up to one `AudioPipe` per environment (Tauri,
// development host; later a worker with the same library as WebAssembly). The lines follow
// libraries/audio/PROTOCOL.md.
import { isTauri } from "./transport.ts";

/** Lines to the audio program and back. */
export interface AudioPipe {
  /** Is there an audio program here? (Without: the "audio" capability is missing.) */
  present(): Promise<boolean>;
  /** Start receiving; `ended` is called when the program ends or crashes. */
  start(atRow: (row: string) => void, ended: () => void): Promise<void>;
  send(row: string): Promise<void>;
}

/** Result of a command, already in the form of a protocol reply. */
export type AudioReply =
  | { ok: true; result?: Record<string, unknown> }
  | { ok: false; error: { code: "unsupported" | "audio"; message: string } };

/** Message of the program, in protocol form (`audio.position`, `audio.ended`). */
export type AudioMessage =
  | { event: "audio.position"; seconds: number; duration: number | null; playing: boolean }
  | { event: "audio.ended" };

/** Matches replies of the program to the commands and translates messages. */
export class AudioService {
  private next = 1;
  private readonly wait = new Map<number, (a: AudioReply) => void>();
  private started: Promise<void> | null = null;

  constructor(
    private readonly pipe: AudioPipe,
    private readonly report: (m: AudioMessage) => void,
  ) {}

  /**
   * Run a protocol command: `audio.open` → `open` etc. `fields`: the message without op and id. `done` is called at
   * the same moment as the program's reply – before messages that come later (the order is kept).
   */
  command(op: string, fields: Record<string, unknown>, done: (a: AudioReply) => void): void {
    this.started ??= this.pipe.start(
      (z) => this.row(z),
      () => this.ended(),
    );
    this.started.then(
      () => {
        const id = this.next++;
        this.wait.set(id, done);
        this.pipe.send(JSON.stringify({ ...fields, op: op.replace(/^audio\./, ""), id })).catch((e: unknown) => {
          if (!this.wait.delete(id)) return;
          done({ ok: false, error: { code: "unsupported", message: `Audio program not reachable: ${(e as Error).message ?? e}` } });
        });
      },
      (e: unknown) => {
        this.started = null;
        done({ ok: false, error: { code: "unsupported", message: `No sound at the user's place: ${(e as Error).message ?? e}` } });
      },
    );
  }

  private row(row: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(row) as Record<string, unknown>;
    } catch {
      console.error("[glacierpane] audio: not a JSON line:", row);
      return;
    }
    if (typeof m.re === "number") {
      const done = this.wait.get(m.re);
      this.wait.delete(m.re);
      if (!done) return;
      if (m.ok) {
        const r = m.result;
        done({ ok: true, ...(r && typeof r === "object" ? { result: r as Record<string, unknown> } : {}) });
      } else {
        const message = String((m.error as { message?: unknown } | undefined)?.message ?? "unknown error");
        done({ ok: false, error: { code: "audio", message } });
      }
    } else if (m.event === "position") {
      this.report({
        event: "audio.position",
        seconds: Number(m.seconds),
        duration: typeof m.duration === "number" ? m.duration : null,
        playing: Boolean(m.playing),
      });
    } else if (m.event === "ended") {
      this.report({ event: "audio.ended" });
    } else if (m.event === "error") {
      console.error("[glacierpane] Audio:", m.message);
    }
  }

  private ended() {
    this.started = null;
    for (const done of this.wait.values()) done({ ok: false, error: { code: "audio", message: "Audio program ended" } });
    this.wait.clear();
  }
}

/** Pipe of the environment the interface runs in; `undefined` = none. */
export async function createAudioPipe(): Promise<AudioPipe | undefined> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const { listen } = await import("@tauri-apps/api/event");
    let receive = false;
    return {
      present: () => invoke<boolean>("gp_audio_present"),
      async start(atRow, ended) {
        if (receive) return; // the same receivers after a restart of the program
        receive = true;
        await listen<string>("gp:audio", (e) => atRow(e.payload));
        await listen("gp:audio-ended", () => ended());
      },
      send: (row) => invoke("gp_audio", { row }),
    };
  }
  const hot = import.meta.hot;
  if (hot) {
    // Development host: the program runs on its computer (dev/dev-host.mjs).
    let receive = false;
    return {
      present: () =>
        fetch("/__gp/audio")
          .then((r) => (r.ok ? r.text() : ""))
          .then((t) => t === "yes")
          .catch(() => false),
      async start(atRow, ended) {
        if (receive) return;
        receive = true;
        hot.on("gp:audio", ({ row }: { row: string }) => atRow(row));
        hot.on("gp:audio-ended", () => ended());
      },
      async send(row) {
        const r = await fetch("/__gp/audio", { method: "POST", body: row });
        if (!r.ok) throw new Error(await r.text());
      },
    };
  }
  return undefined;
}
