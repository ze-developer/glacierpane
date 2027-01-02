// Data blocks (D-032, spec/datablocks.md): bytes from the app's memory for the host – e.g. an audio file for
// ClientAudio. Only the name goes through the protocol.
// - Node: file in the folder of the data blocks (on Linux in /dev/shm, i.e. in RAM);
// - browser (web-standalone): list of the page.

/** A stored data block; `name` goes to the host (e.g. `audio.open(blob)`). */
export interface DataBlock {
  readonly name: string;
  /** Release it when it is no longer needed (otherwise at the end of the app). */
  release(): void;
}

let counter = 0;
const opened = new Set<string>();
let cleanup = false;

/** Store bytes as a data block. */
export async function createBlob(bytes: Uint8Array): Promise<DataBlock> {
  const browser = globalThis.__glacierpaneBrowserHost;
  if (browser) {
    if (!browser.storeBlob) throw new Error("This page cannot accept data blocks.");
    const name = `d1-${++counter}`;
    browser.storeBlob(name, bytes);
    return { name, release: () => browser.releaseBlob?.(name) };
  }
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const folder = await dataFolder();
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!cleanup) {
    cleanup = true;
    removeOrphaned(fs, folder, join);
    process.on("exit", () => {
      for (const n of opened) fs.rmSync(join(folder, n), { force: true });
    });
  }
  const name = `d${process.pid}-${++counter}`;
  // First write completely, then rename: a reader never sees half a block.
  fs.writeFileSync(join(folder, `.${name}`), bytes, { mode: 0o600 });
  fs.renameSync(join(folder, `.${name}`), join(folder, name));
  opened.add(name);
  return {
    name,
    release() {
      opened.delete(name);
      fs.rmSync(join(folder, name), { force: true });
    },
  };
}

/**
 * Like libraries/buffer (`folder()`): $GLACIERPANE_BUFFER_FOLDER, /dev/shm/glacierpane-<user>,
 * <temp>/glacierpane-<user>; `data` in it.
 */
async function dataFolder(): Promise<string> {
  const { existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  if (process.env.GLACIERPANE_BUFFER_FOLDER) return join(process.env.GLACIERPANE_BUFFER_FOLDER, "data");
  const user = (process.env.USER ?? process.env.USERNAME ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "glacierpane";
  const base = process.platform === "linux" && existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
  return join(base, `glacierpane-${user}`, "data");
}

/** Remove blocks of processes that are no longer running (only where this can be checked: Linux). */
function removeOrphaned(fs: typeof import("node:fs"), folder: string, join: (...p: string[]) => string) {
  if (process.platform !== "linux") return;
  for (const n of fs.readdirSync(folder)) {
    const pid = /^\.?d(\d+)-/.exec(n)?.[1];
    if (pid && Number(pid) !== process.pid && !fs.existsSync(`/proc/${pid}`)) fs.rmSync(join(folder, n), { force: true });
  }
}
