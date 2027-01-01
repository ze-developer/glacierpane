// Read and write files, no matter where the app runs (D-031):
// - Node (desktop, web): the file system of the app's computer;
// - browser (web-standalone): what the user has brought into the browser (file dialog) –
//   the page provides it under the virtual paths that `openDialog` returned;
// - Android: the files and folders of the phone that the user has chosen there.
// So an app can work with the result of `openDialog` the same way everywhere.

/** A file in a folder (recursive). */
export interface FolderEntry {
  /** Path as `readFile` and other libraries understand it. */
  path: string;
  /** Path relative to the folder that was read, separated by "/" (“Album/01 Song.mp3”). */
  relative: string;
  /** Size in bytes. */
  size: number;
}

/** All files in `folder` and its subfolders (except hidden ones), sorted. */
export async function readFolder(folder: string): Promise<FolderEntry[]> {
  const browser = globalThis.__glacierpaneBrowserHost;
  let list: FolderEntry[];
  if (browser) {
    if (!browser.files) throw new Error("This page provides no files.");
    list = await browser.files(folder);
  } else {
    const { readdir, stat } = await import("node:fs/promises");
    const { join, relative, sep } = await import("node:path");
    list = [];
    for (const e of await readdir(folder, { recursive: true, withFileTypes: true })) {
      const path = join(e.parentPath, e.name);
      const rel = relative(folder, path);
      if (!e.isFile() || rel.split(sep).some((t) => t.startsWith("."))) continue;
      list.push({ path: path, relative: rel.split(sep).join("/"), size: (await stat(path)).size });
    }
  }
  return list.sort((a, b) => a.relative.localeCompare(b.relative, undefined, { numeric: true, sensitivity: "base" }));
}

/** Content of a file (path from `openDialog` or `readFolder`). */
export async function readFile(path: string): Promise<Uint8Array> {
  const browser = globalThis.__glacierpaneBrowserHost;
  if (browser) {
    if (!browser.file) throw new Error("This page provides no files.");
    return browser.file(path);
  }
  const { readFile: read } = await import("node:fs/promises");
  return new Uint8Array(await read(path));
}

/**
 * Write a file (path from `openDialog` with `kind: "save"`); an existing one is replaced.
 * In the browser (web-standalone) the user downloads it this way. On the app's computer it is first written
 * completely next to it, then renamed: after a crash there is never half a file, and whoever reads at the same time
 * sees the old or the new version.
 */
export async function writeFile(path: string, data: Uint8Array | string): Promise<void> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const browser = globalThis.__glacierpaneBrowserHost;
  if (browser) {
    if (!browser.write) throw new Error("This page cannot write files.");
    return browser.write(path, bytes);
  }
  const { chmod, open, rename, rm, stat } = await import("node:fs/promises");
  const fresh = `${path}.${process.pid}.fresh`;
  try {
    const f = await open(fresh, "w");
    try {
      await f.writeFile(bytes);
      await f.sync();
    } finally {
      await f.close();
    }
    const old = await stat(path).catch(() => null);
    if (old) await chmod(fresh, old.mode & 0o7777);
    await rename(fresh, path);
  } catch (e) {
    await rm(fresh, { force: true });
    throw e;
  }
}

/** File name at the end of a path (with / or \\): "/a/b.txt" → "b.txt". */
export const fileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Turn any text into a file name that every system allows. */
export function safeFileName(text: string): string {
  // eslint-disable-next-line no-control-regex
  const n = text.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/^[ .]+|[ .]+$/g, "");
  const short = [...(n || "_")].slice(0, 100).join("").replace(/[ .]+$/, "");
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(short) ? `_${short}` : short;
}
