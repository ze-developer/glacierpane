// Reading buffers (D-020, format: spec/buffer.md).
//
// The interface does not read buffers itself: the native part does (Tauri, `gp_buffer`) or, in the development host,
// the bridge (`/__gp/buffer`), and in web-standalone the buffer module of the page (WebAssembly, glacierpane-buffer).
// All of them deliver a snapshot (layout: libraries/buffer/src/snapshot.rs) – and data only if something has changed
// since the last state.
//
// All components share one loop: at most one request per subscription and frame. The native part reads each buffer
// with exactly one reader and sends only the visible part, condensed to pixel columns.
import { isTauri } from "./transport.ts";
import { browserEnvironment } from "./window.ts";

export interface LiveStatus {
  /** Points as pairs (x, y), already condensed to the view. */
  values: Float64Array;
  /** Number of pairs. */
  rows: number;
  /** Complete: generation; ring: rows written. */
  status: number;
  ended: boolean;
  /** x of the first and last existing row in the buffer (NaN = no data). */
  xStart: number;
  xEnd: number;
}

/** Which part is needed: x range (null = edge of the data) and width in pixels. */
export interface View {
  x0: number | null;
  x1: number | null;
  columns: number;
}

export type BufferErrorCode = "buffer-busy" | "buffer-unavailable";

export interface LiveMessage {
  status?: LiveStatus;
  error?: string;
  /** Protocol error code for `error`. */
  code?: BufferErrorCode;
}

/** Error of the native part or the bridge: `"<code>\t<text>"` or just text. */
export function bufferError(e: unknown): { code: BufferErrorCode; error: string } {
  const text = e instanceof Error ? e.message : String(e);
  const tab = text.indexOf("\t");
  const code = tab > 0 ? text.slice(0, tab) : "";
  if (code === "buffer-busy" || code === "buffer-unavailable") return { code, error: text.slice(tab + 1) };
  return { code: "buffer-unavailable", error: text };
}

const SNAPSHOT_HEADER = 48;
const DATA = 1;
const ENDED = 2;
const WAIT_AFTER_ERROR = 1000;

/** Reads a snapshot (layout: libraries/buffer/src/snapshot.rs). `null` = unchanged. */
export function readSnapshot(buf: ArrayBuffer): { data: LiveStatus | null; ended: boolean } {
  const v = new DataView(buf);
  if (buf.byteLength < SNAPSHOT_HEADER) throw new Error("Snapshot too short");
  const traits = v.getUint32(0, true);
  const rows = v.getUint32(4, true);
  const status = Number(v.getBigUint64(8, true));
  const xStart = v.getFloat64(24, true);
  const xEnd = v.getFloat64(32, true);
  const ended = (traits & ENDED) !== 0;
  if (!(traits & DATA)) return { data: null, ended };
  if (buf.byteLength !== SNAPSHOT_HEADER + rows * 16) throw new Error("Snapshot has the wrong length");
  // The header is 48 bytes → the values are 8-byte aligned.
  const values = new Float64Array(buf, SNAPSHOT_HEADER, rows * 2);
  return { data: { values, rows, status, ended, xStart, xEnd }, ended };
}

interface Request {
  name: string;
  status: number;
  last: number;
  view: View;
  halted: boolean;
}
type Fetch = (a: Request) => Promise<ArrayBuffer>;
type Close = (name: string) => void;

/** Buffers in the libraries module of the page (browser: web-standalone; with web those of client audio). */
async function browserAccess(): Promise<{ fetch: Fetch; close: Close; knows(name: string): boolean }> {
  const { bufferInBrowser, BufferError } = await import("glacierpane-buffer");
  const module = await bufferInBrowser();
  const opened = new Map<string, number>();
  const asError = (e: unknown) => (e instanceof BufferError ? new Error(`${e.code}\t${e.message}`) : e);
  const open = (name: string) => {
    let nr = opened.get(name);
    if (nr === undefined) opened.set(name, (nr = module.open(name)));
    return nr;
  };
  return {
    async fetch({ name, status, last, view, halted }) {
      try {
        return module.fetch(open(name), status, last, view.x0, view.x1, Math.max(1, Math.round(view.columns)), halted);
      } catch (e) {
        throw asError(e);
      }
    },
    close(name) {
      const nr = opened.get(name);
      opened.delete(name);
      if (nr !== undefined) module.close(nr);
    },
    /** Is the buffer here? (Opens it in the process – there is exactly one reader.) */
    knows(name) {
      try {
        open(name);
        return true;
      } catch (e) {
        if (e instanceof BufferError && e.code === "buffer-busy") throw asError(e);
        return false;
      }
    },
  };
}

/** Buffers on the app's computer, read by the development host or server part (web). */
function serverAccess(): { fetch: Fetch; close: Close } {
  return {
    async fetch({ name, status, last, view, halted }) {
      const q = new URLSearchParams({
        name,
        status: String(status),
        last: String(last),
        x0: view.x0 === null ? "" : String(view.x0),
        x1: view.x1 === null ? "" : String(view.x1),
        columns: String(Math.max(1, Math.round(view.columns))),
        halted: halted ? "1" : "0",
      });
      const r = await fetch(`/__gp/buffer?${q}`);
      if (!r.ok) throw new Error(await r.text());
      if (r.headers.get("content-type") !== "application/octet-stream") throw new Error("The development host delivers no buffers");
      return r.arrayBuffer();
    },
    close(name) {
      void fetch(`/__gp/buffer?${new URLSearchParams({ name, close: "1" })}`).catch(() => {});
    },
  };
}

async function openAccess(): Promise<{ fetch: Fetch; close: Close }> {
  const u = browserEnvironment();
  const native = async (): Promise<{ fetch: Fetch; close: Close }> => {
    const { invoke } = await import("@tauri-apps/api/core");
    return {
      fetch: ({ name, status, last, view, halted }) =>
        invoke<ArrayBuffer>("gp_buffer", {
          name,
          status,
          last,
          x0: view.x0,
          x1: view.x1,
          columns: Math.max(1, Math.round(view.columns)),
          halted,
        }),
      close: (name) => void invoke("gp_close_buffer", { name }).catch(() => {}),
    };
  };
  if (isTauri()) return native();
  if (u === "web-standalone") {
    // Everything in one page: the buffers are in the page's module; the writers are libraries of the app.
    return browserAccess();
  }
  if (u === "web" || u === "android") {
    // Both. web: buffers of the app are on the server (snapshots over the network), buffers of client audio in the
    // browser. Android: buffers of the app in the page's module, those of client audio in the native part. Look up
    // once per name where it is.
    const browser = await browserAccess().catch(() => null);
    const server = u === "android" ? await native() : serverAccess();
    const origin = new Map<string, typeof server>();
    const target = (name: string) => {
      let z = origin.get(name);
      if (!z) origin.set(name, (z = browser?.knows(name) ? browser : server));
      return z;
    };
    return {
      fetch: (a) => target(a.name).fetch(a),
      close(name) {
        origin.get(name)?.close(name);
        origin.delete(name);
      },
    };
  }
  return serverAccess();
}

interface Position {
  name: string;
  last: number;
  listener: (m: LiveMessage) => void;
  status: number;
  view: View;
  halted: boolean;
  underway: boolean;
  waitUntil: number;
}

const digits = new Set<Position>();
let access: Promise<{ fetch: Fetch; close: Close }> | null = null;
let loop = 0;

function clock() {
  loop = 0;
  if (digits.size === 0) return;
  const now = performance.now();
  for (const s of digits) {
    if (s.underway || now < s.waitUntil) continue;
    // Paused and the view unchanged: nothing to fetch.
    if (s.halted && s.status !== 0) continue;
    s.underway = true;
    void query(s);
  }
  loop = requestAnimationFrame(clock);
}

async function query(s: Position) {
  try {
    const z = await (access ??= openAccess());
    const asked = s.status;
    const buf = await z.fetch({ name: s.name, status: asked, last: s.last, view: s.view, halted: s.halted });
    const { data } = readSnapshot(buf);
    // If the view has changed in the meantime (state back to 0), the reply is outdated.
    if (s.status !== asked) return;
    if (data) {
      // State 0 means “nothing yet”; an empty buffer delivers state 0 – still, do not ask again all the time.
      s.status = data.status || 1;
      s.listener({ status: data });
    }
  } catch (e) {
    s.waitUntil = performance.now() + WAIT_AFTER_ERROR;
    s.listener(bufferError(e));
  } finally {
    s.underway = false;
  }
}

const equal = (a: View, b: View) => a.x0 === b.x0 && a.x1 === b.x1 && Math.round(a.columns) === Math.round(b.columns);

export interface BufferSubscription {
  /** Change view and pausing; after a change it fetches again. */
  set(view: View, halted: boolean): void;
  /** Unsubscribe. */
  end(): void;
}

/**
 * Subscribes to a buffer. `last`: ring – only the newest n rows (0 = all).
 * The listener is called at most once per frame, and only if something has changed (new data, other view, pausing).
 */
export function subscribeBuffer(name: string, last: number, listener: (m: LiveMessage) => void): BufferSubscription {
  const s: Position = {
    name,
    last,
    listener,
    status: 0,
    view: { x0: null, x1: null, columns: 1000 },
    halted: false,
    underway: false,
    waitUntil: 0,
  };
  digits.add(s);
  if (!loop) loop = requestAnimationFrame(clock);
  return {
    set(view, halted) {
      if (equal(view, s.view) && halted === s.halted) return;
      s.view = view;
      s.halted = halted;
      s.status = 0;
    },
    end() {
      if (!digits.delete(s)) return;
      // Close the reader only when nobody shows this buffer any more.
      if (![...digits].some((x) => x.name === name)) void access?.then((z) => z.close(name));
    },
  };
}
