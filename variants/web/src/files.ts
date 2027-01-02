// Reading files of the app (images for GroupedList and Player, `FilePath` in the protocol).
//
// The interface does not read files itself: the native part does (Tauri, `gp_file`) or, in the development host,
// `/__gp/file`. Both only hand out image files. Each file is fetched once and cached as a blob URL; older ones drop
// out when there are too many.
import { useEffect, useState } from "react";
import { isTauri } from "./transport.ts";
import { appInPage, browserEnvironment } from "./window.ts";

const MAX = 400;
const cache = new Map<string, Promise<string | null>>();

async function load(path: string): Promise<ArrayBuffer> {
  if (path.startsWith("/browser/")) {
    // web-standalone: “uploaded” into the browser by the user (browser-files.ts).
    const { browserFile } = await import("./browser-files.ts");
    const d = browserFile(path);
    if (!d) throw new Error("not in the browser (any more)");
    return d.arrayBuffer();
  }
  if (browserEnvironment() === "android") {
    const { androidFile } = await import("./android-files.ts");
    return (await androidFile(path)).buffer as ArrayBuffer;
  }
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ArrayBuffer>("gp_file", { path });
  }
  const r = await fetch(`/__gp/file?path=${encodeURIComponent(path)}`);
  if (!r.ok) throw new Error(await r.text());
  return r.arrayBuffer();
}

const TYPE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" };

/** Blob URL of an image; `null` if it is missing or not readable. */
export function imageUrl(path: string): Promise<string | null> {
  const there = cache.get(path);
  if (there) {
    // Recently used ones go to the end, so that they do not drop out first.
    cache.delete(path);
    cache.set(path, there);
    return there;
  }
  const type = TYPE[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
  const p = load(path).then(
    (b) => URL.createObjectURL(new Blob([b], { type: type })),
    (e: unknown) => {
      console.warn(`[glacierpane] image not readable: ${path} (${(e as Error).message ?? e})`);
      return null;
    },
  );
  cache.set(path, p);
  while (cache.size > MAX) {
    const [old, url] = cache.entries().next().value as [string, Promise<string | null>];
    cache.delete(old);
    void url.then((u) => u && URL.revokeObjectURL(u));
  }
  return p;
}

/** Bytes of a data block of the app (D-032). */
async function block(name: string): Promise<BlobPart> {
  if (appInPage(browserEnvironment())) {
    const { datablocks } = await import("./web-standalone.ts");
    const b = datablocks.get(name);
    if (!b) throw new Error("does not exist (any more)");
    return b as BlobPart;
  }
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ArrayBuffer>("gp_blob", { name });
  }
  const r = await fetch(`/__gp/blob?${new URLSearchParams({ name })}`);
  if (!r.ok) throw new Error(await r.text());
  return r.arrayBuffer();
}

/** React: URL of the image in a data block; valid as long as the component shows it. */
export function useBlobImage(name: string | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!name) {
      setUrl(null);
      return;
    }
    let active = true;
    let fresh: string | undefined;
    block(name).then(
      (b) => {
        if (active) setUrl((fresh = URL.createObjectURL(new Blob([b]))));
      },
      (e: unknown) => console.warn(`[glacierpane] DataBlock ${name}: ${(e as Error).message ?? e}`),
    );
    return () => {
      active = false;
      if (fresh) URL.revokeObjectURL(fresh);
    };
  }, [name]);
  return url;
}

/** React: URL for the path (or null while it is loading or if there is no image). */
export function useImage(path: string | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!path) {
      setUrl(null);
      return;
    }
    let active = true;
    void imageUrl(path).then((u) => active && setUrl(u));
    return () => {
      active = false;
    };
  }, [path]);
  return url;
}
