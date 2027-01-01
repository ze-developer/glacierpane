// The libraries module of the page (browser): libraries/wasm – buffers, test signal and audio as one WebAssembly
// module. Everyone in the page shares it: writers (test signal of an app, audio analysis) and readers (the host) find
// buffers there by name, as on the desktop via the buffer folder (spec/buffer.md).
//
// The page delivers the module at `/glacierpane/libraries.wasm` (or at `globalThis.__glacierpaneModuleUrl`).

/** All functions of the module; `BufferModule` uses the buffer parts, other wrappers the rest. */
export interface Exports {
  memory: { buffer: ArrayBuffer };
  [more: string]: unknown;
}

/** Error of the module: `code` as in the protocol ("buffer-busy", "buffer-unavailable" …). */
export class BufferError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface BufferExports {
  memory: { buffer: ArrayBuffer };
  gp_input(n: number): number;
  gp_output(): number;
  gp_output_length(): number;
  gp_open_fetcher(): number;
  gp_fetch(nr: number, status: number, last: number, x0: number, x1: number, columns: number, halted: number): number;
  gp_close_fetcher(nr: number): void;
  gp_test_signal_new(): number;
  gp_test_signal_until(nr: number, seconds: number): number;
  gp_test_signal_end(nr: number): void;
}

export class BufferModule {
  private readonly text = new TextDecoder();
  constructor(private readonly e: BufferExports) {}

  private output(n: number): Uint8Array {
    return new Uint8Array(this.e.memory.buffer, this.e.gp_output(), n);
  }

  private error(n: number): BufferError {
    const t = this.text.decode(this.output(Math.abs(n)));
    const tab = t.indexOf("\t");
    return tab > 0 ? new BufferError(t.slice(0, tab), t.slice(tab + 1)) : new BufferError("buffer-unavailable", t);
  }

  /** Open a fetcher for a buffer (exactly one per buffer). Result: number. */
  open(name: string): number {
    const b = new TextEncoder().encode(name);
    // First get room (can make the memory grow), then read memory.buffer.
    const p = this.e.gp_input(b.length);
    new Uint8Array(this.e.memory.buffer, p, b.length).set(b);
    const nr = this.e.gp_open_fetcher();
    if (!nr) throw this.error(this.e.gp_output_length());
    return nr;
  }

  /** Fetch a snapshot (layout: libraries/buffer/src/snapshot.rs), as a copy. x0/x1: null = edge of the data. */
  fetch(nr: number, status: number, last: number, x0: number | null, x1: number | null, columns: number, halted: boolean): ArrayBuffer {
    const n = this.e.gp_fetch(nr, status, last, x0 ?? Number.NaN, x1 ?? Number.NaN, columns, halted ? 1 : 0);
    if (n < 0) throw this.error(n);
    return this.output(n).slice().buffer;
  }

  close(nr: number): void {
    this.e.gp_close_fetcher(nr);
  }

  /** Create a test signal; `to(s)` writes everything up to s seconds after the start. */
  testSignal(): { names: { wave: string; spectrum: string; recording: string }; to(s: number): void; end(): void } {
    const nr = this.e.gp_test_signal_new();
    if (!nr) throw this.error(this.e.gp_output_length());
    const names = JSON.parse(this.text.decode(this.output(this.e.gp_output_length()))) as { wave: string; spectrum: string; recording: string };
    return {
      names,
      to: (s) => {
        const r = this.e.gp_test_signal_until(nr, s);
        if (r < 0) throw this.error(r);
      },
      end: () => this.e.gp_test_signal_end(nr),
    };
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __glacierpaneModule: Promise<Exports> | undefined;
  // eslint-disable-next-line no-var
  var __glacierpaneModuleUrl: string | undefined;
}

/** The libraries module of the page (loaded on the first call, shared afterwards). */
export function librariesModule(): Promise<Exports> {
  globalThis.__glacierpaneModule ??= (async () => {
    const url = globalThis.__glacierpaneModuleUrl ?? "/glacierpane/libraries.wasm";
    const r = await fetch(url);
    if (!r.ok) throw new BufferError("buffer-unavailable", `Libraries module not loaded (${url}: ${r.status})`);
    // Without DOM types, so that apps (Node and browser) can check the package without lib "DOM".
    const wasm = (globalThis as unknown as { WebAssembly: { instantiate(b: ArrayBuffer, i: object): Promise<{ instance: { exports: unknown } }> } }).WebAssembly;
    const { instance } = await wasm.instantiate(await r.arrayBuffer(), {});
    return instance.exports as Exports;
  })();
  return globalThis.__glacierpaneModule;
}

let buffer: BufferModule | null = null;
/** The buffer functions of the module. */
export async function bufferInBrowser(): Promise<BufferModule> {
  return (buffer ??= new BufferModule((await librariesModule()) as unknown as BufferExports));
}
