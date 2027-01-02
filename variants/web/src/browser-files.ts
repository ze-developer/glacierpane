// Files the user has “uploaded” into the browser (web-standalone: everything runs in the browser). They stay where
// they are; the page only remembers the File objects under a virtual path (`/browser/<n>/<relative path>`), which the
// app gets like a file path. After a reload of the page they are gone.
import type { FileSource } from "./file-dialog.tsx";

const files = new Map<string, File>();
let stack = 0;

/** All files below `folder` (recursive), as the SDK needs them (`readFolder`). */
export function browserFolder(folder: string): { path: string; relative: string; size: number }[] {
  const front = `${folder.replace(/\/$/, "")}/`;
  return [...files]
    .filter(([p]) => p.startsWith(front))
    .map(([p, d]) => ({ path: p, relative: p.slice(front.length), size: d.size }));
}

/** File object for a virtual path (or undefined). */
export function browserFile(path: string): File | undefined {
  return files.get(path);
}

export const browserSource: FileSource = {
  target: "The files stay on this device; the app sees them until the page is reloaded.",
  async upload(list, progress) {
    const n = ++stack;
    const paths = list.map(({ file, path }) => {
      const p = `/browser/${n}/${path}`;
      files.set(p, file);
      return p;
    });
    progress(list.length);
    return paths;
  },
};
