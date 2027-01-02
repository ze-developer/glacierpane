// Glacierpane buffers for TypeScript (D-020, D-031).
//
// Test signal: artificial data in three buffers (wave, spectrum, recording) – the same Rust code on the desktop
// (program glacierpane-buffer-probe) and in the browser (WebAssembly in the page). The app sees nothing of this:
//
//   const signal = await TestSignal.start();
//   Trend({ series: [{ id: "wave", live: signal.names.wave }] });
export { librariesModule, BufferError, BufferModule, bufferInBrowser } from "./browser.ts";
export type { Exports } from "./browser.ts";

export interface TestSignal {
  /** Buffer names; give them directly to trends as `live`. */
  names: { wave: string; spectrum: string; recording: string };
  /** Stop; the buffers count as ended afterwards. */
  stop(): void;
}

/** Does the code run in a browser (and not in Node)? */
const inBrowser = () => "document" in globalThis && typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node !== "string";

export const TestSignal = {
  /** Start the test signal: in Node as a program, in the browser in the buffer module of the page. */
  async start(): Promise<TestSignal> {
    if (!inBrowser()) return (await import("./node.ts")).testSignalNode();
    const module = await (await import("./browser.ts")).bufferInBrowser();
    const s = module.testSignal();
    const start = performance.now();
    // No thread of its own in the browser: regularly catch up on what is due since the start.
    const clock = setInterval(() => s.to((performance.now() - start) / 1000), 4);
    return {
      names: s.names,
      stop() {
        clearInterval(clock);
        s.end();
      },
    };
  },
};
