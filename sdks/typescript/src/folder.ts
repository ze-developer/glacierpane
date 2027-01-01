// Folders of the app on the app's computer (D-068), at the usual place of each system. For values JSON can hold,
// `app.load`/`app.save` are enough; those are in the "data" folder.

/** data: data of the app; config: settings; cache: may vanish at any time. */
export type FolderKind = "data" | "config" | "cache";

/** Are there folders here? Not in the browser and not on Android. */
export const folderThere = (): boolean => !globalThis.__glacierpaneBrowserHost && typeof process !== "undefined" && typeof process.versions?.node === "string";

/**
 * Path of the folder for an app id. It is only created with `create`.
 * $GLACIERPANE_DATA puts everything into one folder (tests, portable installation).
 */
export function appFolder(appId: string, kind: FolderKind = "data", create = false): string {
  if (!folderThere()) throw new Error("There are no folders here (browser, Android) – use app.load/app.save.");
  const { join } = process.getBuiltinModule("node:path");
  const home = process.getBuiltinModule("node:os").homedir();
  const e = process.env;
  let folder: string;
  const under = (base: string) => (kind === "data" ? join(base, appId) : join(base, appId, kind));
  if (e.GLACIERPANE_DATA) folder = under(e.GLACIERPANE_DATA);
  else if (process.platform === "win32") folder = under(kind === "cache" ? e.LOCALAPPDATA || join(home, "AppData", "Local") : e.APPDATA || join(home, "AppData", "Roaming"));
  else if (process.platform === "darwin") folder = kind === "cache" ? join(home, "Library", "Caches", appId) : under(join(home, "Library", "Application Support"));
  else {
    const base = { data: e.XDG_DATA_HOME || join(home, ".local", "share"), config: e.XDG_CONFIG_HOME || join(home, ".config"), cache: e.XDG_CACHE_HOME || join(home, ".cache") }[kind];
    folder = join(base, appId);
  }
  if (create) process.getBuiltinModule("node:fs").mkdirSync(folder, { recursive: true });
  return folder;
}
