// How the app reaches the host – independent of the environment:
// - Node (desktop, server): host as a child process, protocol via stdin/stdout.
// - Browser (everything in the browser, “web-standalone”): host in the same page; the page creates
//   `globalThis.__glacierpaneBrowserHost` before it loads the app.

/** Open connection to the host. */
export interface Connection {
  send(row: string): void;
  /** Icon in the finished app bundle; replaces the path from development. */
  icon?: string;
}

/** What the browser page provides (variants/web/src/web-standalone.ts). */
export interface BrowserHost {
  connect(atRow: (row: string) => void): Connection;
  /** Files below a path from the file dialog (recursive). */
  files?(folder: string): Promise<{ path: string; relative: string; size: number }[]>;
  /** Content of a file from the file dialog. */
  file?(path: string): Promise<Uint8Array>;
  /** Write a file whose path comes from the file dialog (`save`). */
  write?(path: string, bytes: Uint8Array): Promise<void>;
  /** Permanent data of the app (store.ts), one JSON text per name. */
  readStore?(appId: string, name: string): Promise<string | null>;
  writeStore?(appId: string, name: string, text: string): Promise<void>;
  /** Put a data block (D-032) into the page's list, or release it. */
  storeBlob?(name: string, bytes: Uint8Array): void;
  releaseBlob?(name: string): void;
  /**
   * Start the program of a library where no processes run (Android): the same JSON lines as via stdin/stdout. The
   * wrappers of the libraries use this instead of a child process; if it is missing or the page does not know the
   * program, the library does not exist here.
   */
  startProgram?(name: string, atRow: (row: string) => void, ended: (error?: string) => void): Promise<{ send(row: string): void; stop(): void }>;
}

declare global {
  // eslint-disable-next-line no-var
  var __glacierpaneBrowserHost: BrowserHost | undefined;
}

/**
 * Reach the host. `atRow` gets every line of the host, `ended` the exit code when it ends. `host`: path of the host
 * binary (only Node).
 */
export async function connect(
  host: string | undefined,
  appId: string,
  atRow: (row: string) => void,
  ended: (code: number) => void,
  change: string[] = [],
): Promise<Connection> {
  const browser = globalThis.__glacierpaneBrowserHost;
  if (browser) return browser.connect(atRow);
  const { connectNode } = await import("./connection-node.ts");
  return connectNode(host, appId, atRow, ended, change);
}

/** File that belongs to the app (icon): relative to the app's main file, otherwise to the working directory. */
export function besideApp(path: string): string {
  const start = typeof process !== "undefined" && !globalThis.__glacierpaneBrowserHost ? process.argv?.[1] : undefined;
  if (!start || /^([A-Za-z]:)?[\\/]/.test(path)) return absolute(path);
  const beside = process.getBuiltinModule("node:path").resolve(start, "..", path);
  return process.getBuiltinModule("node:fs").existsSync(beside) ? beside : absolute(path);
}

/** Make a path absolute (relative to the working directory); unchanged in the browser. */
export function absolute(path: string): string {
  if (/^([A-Za-z]:)?[\\/]/.test(path)) return path;
  const p = (globalThis as { process?: { cwd?: () => string } }).process;
  return p?.cwd ? `${p.cwd().replace(/[\\/]$/, "")}/${path}` : path;
}
