// File dialog with web (app on a server, interface in the browser): uploads end up on the app's computer, places
// (`places`) are read by the server part of the host.
// Counterpart: dev/dev-host.mjs (`/__gp/upload`, `/__gp/places`).
import type { FileSource } from "./file-dialog.tsx";

let stack = 0;

export const remoteSource: FileSource = {
  target: "Is uploaded to the app's computer.",
  async upload(list, progress) {
    const n = `${Date.now().toString(36)}-${++stack}`;
    const paths: string[] = [];
    for (const { file, path } of list) {
      const r = await fetch(`/__gp/upload?${new URLSearchParams({ stack: n, path })}`, { method: "POST", body: file });
      const text = await r.text();
      if (!r.ok) throw new Error(text);
      paths.push(text);
      progress(paths.length);
    }
    return paths;
  },
  async list(path) {
    const r = await fetch(`/__gp/places?${new URLSearchParams({ path })}`);
    if (!r.ok) throw new Error(await r.text());
    return (await r.json()) as { folder: string[]; files: string[] };
  },
};
