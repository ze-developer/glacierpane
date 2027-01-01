// Glacierpane PDF for TypeScript (Node, Android): a thin wrapper around the program glacierpane-pdf (D-062).
//
//   const pdf = new Pdf();
//   const doc = await pdf.open(bytes);
//   const lines = await doc.text(0);        // text with position and font size
//   const codes = await doc.codes(0);       // barcodes, as `Barcode` draws them
//   const { png } = await doc.render(0, 1200);
//   doc.close();
//
// Protocol: libraries/pdf/PROTOCOL.md. Where no processes run (Android), the page provides the program
// (`__glacierpaneBrowserHost.startProgram`).

export interface TextLine {
  text: string;
  /** Position in points (1/72 inch) from the top left; `y` is the baseline. */
  x: number;
  y: number;
  width: number;
  /** Font size in points. */
  size: number;
}

export interface PdfCode {
  /** As in the component `Barcode`. */
  format: "qr" | "aztec" | "datamatrix" | "pdf417" | "code128" | "code39" | "code93" | "codabar" | "ean8" | "ean13" | "upca" | "itf";
  value: string;
  encoding: "utf-8" | "latin1";
  x: number;
  y: number;
  width: number;
  height: number;
}

/** `password`: protected with a password; `invalid`: not a readable PDF. */
export type ErrorCode = "password" | "invalid" | "other";

export class PdfError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "other",
  ) {
    super(message);
  }
}

/** Lines to the program and back – child process or program of the page. */
interface Pipe {
  send(row: string): void;
  stop(): void;
}

type Page = {
  startProgram?(name: string, atRow: (row: string) => void, ended: (error?: string) => void): Promise<Pipe>;
};

function program(): string {
  const { join } = process.getBuiltinModule("node:path");
  const { userInfo } = process.getBuiltinModule("node:os");
  const { fileURLToPath } = process.getBuiltinModule("node:url");
  if (process.env.GLACIERPANE_PDF) return process.env.GLACIERPANE_PDF;
  const name = process.platform === "win32" ? "glacierpane-pdf.exe" : "glacierpane-pdf";
  if (process.env.GLACIERPANE_BUNDLE) return join(process.env.GLACIERPANE_BUNDLE, "glacierpane", name);
  const target = process.env.GLACIERPANE_TARGET ?? fileURLToPath(new URL(`../../../../target/${userInfo().username}`, import.meta.url));
  return join(target, "release", name);
}

async function start(path: string | undefined, atRow: (row: string) => void, ended: (error?: string) => void): Promise<Pipe> {
  const page = (globalThis as { __glacierpaneBrowserHost?: Page }).__glacierpaneBrowserHost;
  if (page) {
    if (!page.startProgram) throw new PdfError("There is no PDF here (no programs in this environment).");
    return page.startProgram("glacierpane-pdf", atRow, ended);
  }
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const proc = spawn(path ?? program(), [], { stdio: ["pipe", "pipe", "inherit"] });
  proc.on("error", (e) => ended(e.message));
  proc.on("exit", () => ended());
  createInterface({ input: proc.stdout }).on("line", atRow);
  return { send: (z) => void proc.stdin.write(z), stop: () => proc.stdin.end() };
}

const toBase64 = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (t: string): Uint8Array => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));

/** An open PDF; pages count from 0. */
export class PdfDocument {
  constructor(
    private readonly ask: (msg: { op: string } & Record<string, unknown>) => Promise<unknown>,
    private readonly doc: number,
    /** Pages in points, rotated as one sees them. */
    readonly pages: { width: number; height: number }[],
  ) {}

  async text(page: number): Promise<TextLine[]> {
    return ((await this.ask({ op: "text", doc: this.doc, page })) as { lines: TextLine[] }).lines;
  }

  /** Barcodes of the page, the largest first. */
  async codes(page: number): Promise<PdfCode[]> {
    return ((await this.ask({ op: "codes", doc: this.doc, page })) as { codes: PdfCode[] }).codes;
  }

  /** Page as PNG, `width` in pixels. */
  async render(page: number, width = 1200): Promise<{ png: Uint8Array; width: number; height: number }> {
    const r = (await this.ask({ op: "render", doc: this.doc, page, width })) as { png: string; width: number; height: number };
    return { ...r, png: fromBase64(r.png) };
  }

  close(): void {
    this.ask({ op: "close", doc: this.doc }).catch(() => {});
  }
}

/** The program; one is enough for many documents. */
export class Pdf {
  /** Does this library exist here? Its program is there, or the environment provides it (Android). */
  static get available(): boolean {
    const page = (globalThis as { __glacierpaneBrowserHost?: Page }).__glacierpaneBrowserHost;
    if (page) return !!page.startProgram;
    return typeof process !== "undefined" && process.getBuiltinModule("node:fs").existsSync(program());
  }

  private readonly pipe: Promise<Pipe>;
  private next = 1;
  private readonly wait = new Map<number, { ok: (v: unknown) => void; error: (e: Error) => void }>();
  private end: Error | null = null;

  constructor(o: { program?: string } = {}) {
    this.pipe = start(
      o.program,
      (row) => this.read(row),
      (error) => this.cancelAll((this.end = new PdfError(error ?? "Program ended"))),
    );
    this.pipe.catch((e: unknown) => this.cancelAll(e instanceof Error ? e : new PdfError(String(e))));
  }

  /** Open the content of a PDF; throws `PdfError`. */
  async open(data: Uint8Array): Promise<PdfDocument> {
    const r = (await this.ask({ op: "open", data: toBase64(data) })) as { doc: number; pages: { width: number; height: number }[] };
    return new PdfDocument((m) => this.ask(m), r.doc, r.pages);
  }

  quit(): void {
    void this.pipe.then((l) => l.stop()).catch(() => {});
  }

  private async ask(msg: { op: string } & Record<string, unknown>): Promise<unknown> {
    const pipe = await this.pipe;
    if (this.end) throw this.end;
    const id = this.next++;
    return new Promise((ok, error) => {
      this.wait.set(id, { ok, error });
      pipe.send(`${JSON.stringify({ id, ...msg })}\n`);
    });
  }

  private cancelAll(e: Error) {
    for (const w of this.wait.values()) w.error(e);
    this.wait.clear();
  }

  private read(row: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(row) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof m.re !== "number") return;
    const w = this.wait.get(m.re);
    this.wait.delete(m.re);
    if (!w) return;
    if (m.ok) w.ok(m.result);
    else {
      const f = (m.error ?? {}) as { message?: string; code?: ErrorCode };
      w.error(new PdfError(f.message ?? "unknown error", f.code ?? "other"));
    }
  }
}
