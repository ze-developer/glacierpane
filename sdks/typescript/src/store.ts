// Data of the app that survives a restart (D-047): settings, saved games, recently opened files. One value per name,
// as JSON. Where it is stored depends on the system; the app uses `app.load(name)` and `app.save(name, value)`
// everywhere:
// - Node (desktop, web): the user's folder for app data on the app's computer;
// - browser (web-standalone): storage of the browser; Android: storage of the app.
import { appFolder } from "./folder.ts";

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

function check(name: string) {
  if (!NAME.test(name)) throw new Error(`Name "${name}" does not work (allowed: A–Z a–z 0–9 - _, at most 64 characters).`);
}

/** File for `name` in the app's "data" folder. */
async function file(appId: string, name: string): Promise<string> {
  const { join } = await import("node:path");
  return join(appFolder(appId), `${name}.json`);
}

export async function loadSettings(appId: string, name: string): Promise<unknown> {
  check(name);
  const browser = globalThis.__glacierpaneBrowserHost;
  let text: string | null;
  if (browser) {
    if (!browser.readStore) throw new Error("This page cannot store anything permanently.");
    text = await browser.readStore(appId, name);
  } else {
    const { readFile } = await import("node:fs/promises");
    text = await readFile(await file(appId, name), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
  }
  return text === null ? null : JSON.parse(text);
}

export async function saveSettings(appId: string, name: string, value: unknown): Promise<void> {
  check(name);
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error("This value cannot be stored as JSON.");
  const browser = globalThis.__glacierpaneBrowserHost;
  if (browser) {
    if (!browser.writeStore) throw new Error("This page cannot store anything permanently.");
    return browser.writeStore(appId, name, text);
  }
  const { mkdir, rename, writeFile } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const target = await file(appId, name);
  await mkdir(dirname(target), { recursive: true });
  // First write completely, then rename: after a crash there is never half a file.
  const fresh = `${target}.${process.pid}.fresh`;
  // Only for the user: the access to a cloud is in here too.
  await writeFile(fresh, text, { mode: 0o600 });
  await rename(fresh, target);
}
