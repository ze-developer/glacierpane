import { describe, expect, it, vi } from "vitest";
import { Runtime } from "../src/runtime.ts";
import { findCommand, parseShortcut } from "../src/shortcuts.ts";
import { styleToCss } from "../src/style.ts";
import type { AudioPipe } from "../src/audio.ts";
import type { Transport } from "../src/transport.ts";
import type { AutofillRequest, WindowApi } from "../src/window.ts";

function setup(audio?: AudioPipe) {
  const sent: Record<string, unknown>[] = [];
  let deliver: (line: string) => void = () => {};
  const transport: Transport = {
    start: async (onLine) => {
      deliver = onLine;
    },
    send: (line) => sent.push(JSON.parse(line)),
    exit: vi.fn(),
  };
  const win: WindowApi = {
    platform: "linux",
    environment: "desktop",
    setTitle: vi.fn(),
    setSize: vi.fn(),
    setMinSize: vi.fn(),
    show: vi.fn(),
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    destroy: vi.fn(),
    startDragging: vi.fn(),
    startResize: vi.fn(),
    onCloseRequested: vi.fn(),
    onMaximizedChange: vi.fn(),
    openUrl: vi.fn(async () => {}),
  };
  const rt = new Runtime(transport, win, audio);
  const app = (msg: object) => deliver(JSON.stringify(msg));
  const hello = () => app({ op: "hello", id: 1, protocol: "0.2", sdk: { name: "test", version: "0" }, app: { id: "t", name: "Test" } });
  return { rt, sent, app, hello, win, transport };
}

describe("Runtime", () => {
  it("sends hello and answers the app's hello", async () => {
    const { rt, sent, hello } = setup();
    await rt.start();
    expect(sent[0]).toMatchObject({ event: "hello", protocol: "0.2", host: { backend: "web" } });
    hello();
    expect(sent.at(-1)).toEqual({ re: 1, ok: true });
    expect(rt.getState().connected).toBe(true);
  });

  it("rejects another protocol version", async () => {
    const { rt, sent, app } = setup();
    await rt.start();
    // Before 1.0 the second number counts too.
    for (const [i, protocol] of ["1.0", "0.1"].entries()) {
      const id = i + 1;
      app({ op: "hello", id, protocol, sdk: { name: "t", version: "0" }, app: { id: "t", name: "T" } });
      expect(sent.filter((m) => m.code === "protocol-mismatch")).toHaveLength(id);
      expect(sent.at(-1)).toMatchObject({ re: id, ok: false });
    }
  });

  it("reports invalid messages with their path, without crashing", async () => {
    const { rt, sent, app } = setup();
    await rt.start();
    app({ op: "window.render", id: 5, tree: { type: "Button", props: { onClick: "not a handler" } } });
    expect(sent).toContainEqual(expect.objectContaining({ event: "error", code: "invalid-message", path: "/tree/props/onClick", re: 5 }));
    expect(sent.at(-1)).toMatchObject({ re: 5, ok: false });
    expect(rt.getState().tree).toBeNull();
  });

  it("autofill: passes on only values for requested fields (D-079)", async () => {
    const { rt, app, hello, win } = setup();
    let ask: (a: AutofillRequest) => void = () => {};
    const answer = vi.fn(async () => {});
    win.autofill = { subscribe: (cb) => void (ask = cb), status: vi.fn(), enable: vi.fn(), answer, offer: vi.fn() };
    await rt.start();
    hello();
    await new Promise((r) => setTimeout(r, 5));
    ask({ request: "r1", target: { domain: "shop.example.com" }, kind: "card", fields: ["cardNumber", "cardExpiry"] });
    app({ op: "autofill.fill", id: 7, request: "r1", password: "x", values: { cardNumber: "4111", cardCode: "123" } });
    await vi.waitFor(() => expect(answer).toHaveBeenCalledWith("r1", { cardNumber: "4111" }));
  });

  it("reports broken JSON", async () => {
    const { rt, sent } = setup();
    await rt.start();
    rt.receive("{not json");
    expect(sent.at(-1)).toMatchObject({ event: "error", code: "invalid-json" });
  });

  it("takes over the UI tree, window and commands", async () => {
    const { rt, app, win, sent, hello } = setup();
    await rt.start();
    hello();
    app({ op: "window.configure", title: "Hello", width: 800, height: 600 });
    app({ op: "window.render", tree: { type: "Label", props: { text: "x" } } });
    app({ op: "commands.register", commands: [{ id: "a.b", label: "AB", shortcut: "Mod+B" }] });
    app({ op: "window.show" });
    expect(win.setTitle).toHaveBeenCalledWith("Hello");
    expect(win.setSize).toHaveBeenCalledWith(800, 600);
    expect(win.show).toHaveBeenCalled();
    expect(rt.getState().tree).toEqual({ type: "Label", props: { text: "x" } });
    expect(rt.invokeCommand("a.b", "button")).toBe(true);
    expect(sent.at(-1)).toEqual({ event: "command.invoke", command: "a.b", source: "button" });
    app({ op: "commands.update", command: "a.b", enabled: false });
    expect(rt.invokeCommand("a.b", "button")).toBe(false);
  });

  it("reports levels that are not implemented yet", async () => {
    const { rt, sent, app } = setup();
    await rt.start();
    app({ op: "window.configure", id: 2, structure: "shell" });
    expect(sent.at(-1)).toMatchObject({ re: 2, ok: false, error: { code: "unsupported" } });
  });

  it("asks the app before closing", async () => {
    const { rt, sent, app, win, hello } = setup();
    await rt.start();
    hello();
    const closing = rt.requestClose();
    const req = sent.at(-1) as { op: string; id: number };
    expect(req.op).toBe("window.closing");
    app({ re: req.id, ok: true, result: { allow: false } });
    await closing;
    expect(win.destroy).not.toHaveBeenCalled();

    const again = rt.requestClose();
    app({ re: (sent.at(-1) as { id: number }).id, ok: true, result: { allow: true } });
    await again;
    expect(win.destroy).toHaveBeenCalled();
  });
});

describe("datasets and file dialog (0.2)", () => {
  it("keeps datasets under their name", async () => {
    const { rt, hello, app } = setup();
    await rt.start();
    hello();
    app({ op: "data.set", source: "m", kind: "ids", value: ["a", "b"] });
    expect(rt.getState().data.get("m")).toEqual(["a", "b"]);
    app({ op: "data.set", source: "m", kind: "ids", value: [] });
    expect(rt.getState().data.get("m")).toEqual([]);
  });

  it("answers dialog.open with the chosen paths", async () => {
    const { rt, hello, app, sent, win } = setup();
    win.openDialog = vi.fn(async () => ["/home/x/Music"]);
    await rt.start();
    expect(sent[0]!.capabilities).toContain("dialog.open");
    hello();
    app({ op: "dialog.open", id: 9, kind: "folder" });
    await vi.waitFor(() => expect(sent.at(-1)).toEqual({ re: 9, ok: true, result: { paths: ["/home/x/Music"] } }));
    expect(win.openDialog).toHaveBeenCalledWith({ kind: "folder" });
  });

  it("Android is not a browser: files of the phone instead of uploading", async () => {
    const { rt, sent, win } = setup();
    Object.assign(win, { platform: "android", environment: "android", openDialog: vi.fn() });
    await rt.start();
    expect(sent[0]).toMatchObject({ host: { platform: "android" } });
    expect(sent[0]!.capabilities).toEqual(expect.arrayContaining(["dialog.open", "files"]));
    expect(sent[0]!.capabilities).not.toContain("dialog.upload");
  });

  it("opens addresses in the browser (url.open), reports the pop-up blocker as blocked", async () => {
    const { rt, hello, app, sent, win } = setup();
    await rt.start();
    expect(sent[0]!.capabilities).toContain("url.open");
    hello();
    app({ op: "url.open", id: 5, url: "https://www.dropbox.com/oauth2/authorize?a=1" });
    await vi.waitFor(() => expect(sent.at(-1)).toEqual({ re: 5, ok: true, result: {} }));
    expect(win.openUrl).toHaveBeenCalledWith("https://www.dropbox.com/oauth2/authorize?a=1");
    win.openUrl = vi.fn(async () => {
      throw new Error("blocked: pop-up blocker");
    });
    app({ op: "url.open", id: 6, url: "https://example.org/" });
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ re: 6, ok: false, error: { code: "blocked" } }));
    expect(sent.some((m) => m.event === "error" && m.re === 6)).toBe(false);
    // Only http(s): the validation of the message already rejects everything else.
    app({ op: "url.open", id: 7, url: "file:///etc/passwd" });
    expect(sent.at(-1)).toMatchObject({ re: 7, ok: false });
    expect(win.openUrl).toHaveBeenCalledTimes(1);
  });

  it("without a file dialog: unsupported", async () => {
    const { rt, hello, app, sent } = setup();
    await rt.start();
    hello();
    app({ op: "dialog.open", id: 4, kind: "file" });
    expect(sent.at(-1)).toMatchObject({ re: 4, ok: false, error: { code: "unsupported" } });
  });

  it("clipboard.write without a clipboard: unsupported", async () => {
    const { rt, hello, app, sent } = setup();
    await rt.start();
    hello();
    app({ op: "clipboard.write", id: 5, text: "x" });
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({ re: 5, ok: false, error: { code: "unsupported" } });
  });
});

describe("Shortcuts", () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

  it("Mod = Ctrl on Linux/Windows, Cmd on macOS", () => {
    expect(parseShortcut("Mod+S", "linux")).toMatchObject({ ctrl: true, meta: false, key: "S" });
    expect(parseShortcut("Mod+S", "macos")).toMatchObject({ ctrl: false, meta: true, key: "S" });
  });

  it("finds the matching command", () => {
    const cmds = [{ id: "save", label: "S", shortcut: "Mod+S" }, { id: "f5", label: "R", shortcut: "F5" }];
    expect(findCommand(cmds, key({ key: "s", ctrlKey: true }), "linux")?.id).toBe("save");
    expect(findCommand(cmds, key({ key: "s" }), "linux")).toBeNull();
    expect(findCommand(cmds, key({ key: "F5" }), "linux")?.id).toBe("f5");
  });
  it("Ctrl+C in a text field: with a selection the field copies, without one the app", () => {
    const cmds = [{ id: "copy", label: "C", shortcut: "Mod+C" }];
    const field = document.createElement("input");
    field.value = "abc";
    document.body.append(field);
    const inField = () => {
      const e = key({ key: "c", ctrlKey: true });
      Object.defineProperty(e, "target", { value: field });
      return e;
    };
    field.setSelectionRange(0, 2);
    expect(findCommand(cmds, inField(), "linux")).toBeNull();
    field.setSelectionRange(1, 1);
    expect(findCommand(cmds, inField(), "linux")?.id).toBe("copy");
    field.remove();
  });
});

describe("Style vocabulary", () => {
  it("translates tokens, spacing and alignment", () => {
    expect(
      styleToCss({ padding: [4, 8], background: { $token: "accent" }, align: "center", justify: "between", grow: 1, width: "50%" }),
    ).toEqual({
      padding: "4px 8px",
      background: "var(--gp-accent)",
      alignItems: "center",
      justifyContent: "space-between",
      flexGrow: 1,
      flexBasis: 0,
      width: "50%",
    });
  });
});

describe("Numbers in tables", async () => {
  const { parseNumber } = await import("../src/data.tsx");
  const de = { group: ".", decimal: "," };
  const en = { group: ",", decimal: "." };

  it("reads the system's notation", () => {
    expect(parseNumber("1.234,5", de)).toBe(1234.5);
    expect(parseNumber("1,234.5", en)).toBe(1234.5);
    expect(parseNumber("-12", de)).toBe(-12);
  });

  it("a single comma or point is the decimal point if no group of three fits", () => {
    expect(parseNumber("1500,5", en)).toBe(1500.5);
    expect(parseNumber("1500.5", de)).toBe(1500.5);
    expect(parseNumber(",5", de)).toBe(0.5);
  });

  it("empty → null, nonsense and ambiguous input → undefined", () => {
    expect(parseNumber("  ", de)).toBeNull();
    expect(parseNumber("abc", de)).toBeUndefined();
    expect(parseNumber("1.234,5", en)).toBeUndefined();
    expect(parseNumber("1,2,3", de)).toBeUndefined();
  });
});

describe("Trend axes", async () => {
  const { niceDomain } = await import("../src/trend.tsx");

  it("round limits and ticks", () => {
    expect(niceDomain(99.8, 148.5, 5)).toEqual({ lo: 90, hi: 150, ticks: [90, 100, 110, 120, 130, 140, 150] });
  });

  it("a single value still gets a range", () => {
    const d = niceDomain(5, 5, 4);
    expect(d.lo).toBeLessThan(5);
    expect(d.hi).toBeGreaterThan(5);
  });
});

/** Fake audio program: answers like glacierpane-audio (libraries/audio/PROTOCOL.md). */
function fakeAudio() {
  const received: Record<string, unknown>[] = [];
  let row: (z: string) => void = () => {};
  const pipe: AudioPipe = {
    present: async () => true,
    start: async (atRow) => {
      row = atRow;
    },
    send: async (z) => {
      const m = JSON.parse(z) as { op: string; id: number; path?: string };
      received.push(m);
      queueMicrotask(() => {
        if (m.op === "open" && m.path?.endsWith(".wma")) row(JSON.stringify({ re: m.id, ok: false, error: { message: "WMA does not work" } }));
        else if (m.op === "open")
          row(JSON.stringify({ re: m.id, ok: true, result: { sampleRate: 48000, channels: 2, duration: 3, output: "muted (test)", buffers: { wave: "w", spectrum: "s", history: "h" } } }));
        else row(JSON.stringify({ re: m.id, ok: true, result: null }));
        if (m.op === "play") row(JSON.stringify({ event: "position", seconds: 0.5, duration: 3, playing: true }));
      });
    },
  };
  return { pipe, received, report: (m: object) => row(JSON.stringify(m)) };
}

describe("Clientaudio (D-030)", () => {
  const wait = () => new Promise((r) => setTimeout(r, 0));

  it("reports the capability only with an audio program", async () => {
    const without = setup();
    await without.rt.start();
    expect(without.sent[0]?.capabilities).not.toContain("audio");
    const using = setup(fakeAudio().pipe);
    await using.rt.start();
    expect(using.sent[0]?.capabilities).toContain("audio");
  });

  it("translates commands, replies and messages", async () => {
    const a = fakeAudio();
    const { rt, sent, app, hello } = setup(a.pipe);
    await rt.start();
    hello();
    app({ op: "audio.open", id: 5, path: "/music/song.flac", analysis: true });
    await wait();
    expect(a.received[0]).toMatchObject({ op: "open", path: "/music/song.flac", analysis: true });
    expect(sent.at(-1)).toMatchObject({ re: 5, ok: true, result: { buffers: { wave: "w" } } });
    app({ op: "audio.play", id: 6 });
    await wait();
    expect(sent.slice(-2)).toEqual([
      { re: 6, ok: true },
      { event: "audio.position", seconds: 0.5, duration: 3, playing: true },
    ]);
    a.report({ event: "ended" });
    expect(sent.at(-1)).toEqual({ event: "audio.ended" });
  });

  it("rejected command: a reply with code audio, no error event", async () => {
    const a = fakeAudio();
    const { rt, sent, app, hello } = setup(a.pipe);
    await rt.start();
    hello();
    app({ op: "audio.open", id: 7, path: "/music/old.wma" });
    await wait();
    expect(sent.at(-1)).toEqual({ re: 7, ok: false, error: { code: "audio", message: "WMA does not work" } });
    expect(sent.some((m) => m.event === "error")).toBe(false);
  });

  it("without audio: unsupported", async () => {
    const { rt, sent, app, hello } = setup();
    await rt.start();
    hello();
    app({ op: "audio.play", id: 8 });
    await wait();
    expect(sent.at(-1)).toMatchObject({ re: 8, ok: false, error: { code: "unsupported" } });
    expect(sent.at(-2)).toMatchObject({ event: "error", code: "unsupported", re: 8 });
  });
});
