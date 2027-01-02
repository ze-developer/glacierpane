// Title bar, panel, password field with eye, question (D-065); choosing a file, status, settings (D-067).
import type { Node } from "@glacierpane/protocol";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostApp } from "../src/HostApp.tsx";
import { RuntimeContext } from "../src/context.ts";
import { Runtime } from "../src/runtime.ts";
import type { WindowApi } from "../src/window.ts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function setup() {
  const sent: Record<string, unknown>[] = [];
  let deliver: (line: string) => void = () => {};
  const win = {
    platform: "linux", environment: "desktop", destroy: vi.fn(), startDragging: vi.fn(), toggleMaximize: vi.fn(),
    onCloseRequested: vi.fn(), onMaximizedChange: vi.fn(),
  } as unknown as WindowApi;
  const rt = new Runtime({ start: async (f) => void (deliver = f), send: (l) => sent.push(JSON.parse(l)), exit: vi.fn() }, win);
  const app = (msg: object) => act(() => deliver(JSON.stringify(msg)));
  await rt.start();
  app({ op: "hello", id: 1, protocol: "0.2", sdk: { name: "test", version: "0" }, app: { id: "t", name: "Test" } });
  render(<RuntimeContext.Provider value={rt}><HostApp /></RuntimeContext.Provider>);
  const show = (tree: Node) => app({ op: "window.render", tree });
  return { rt, sent, app, win, show };
}

describe("Title bar", () => {
  it("shows title, subtitle, children and window buttons; dragging only on empty space", async () => {
    const { show, win } = await setup();
    show({ type: "TitleBar", props: { title: "Notes", subtitle: "shopping.txt", icon: "key-round" }, children: [{ type: "Button", props: { label: "Los" } }] });
    fireEvent.mouseDown(screen.getByText("Los"), { button: 0 });
    expect(win.startDragging).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByText("shopping.txt"), { button: 0 });
    expect(win.startDragging).toHaveBeenCalledOnce();
    fireEvent.mouseDown(screen.getByText("Notes"), { button: 0, detail: 2 });
    expect(win.toggleMaximize).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Close")).toBeTruthy();
  });

  it("children are on the right unless the app places a Spacer itself", async () => {
    const { show } = await setup();
    show({ type: "TitleBar", props: { title: "A" }, children: [{ type: "Button", props: { label: "x" } }] });
    expect(document.querySelectorAll(".gp-titlebar > .gp-spacer")).toHaveLength(1);
    show({ type: "TitleBar", props: { title: "A" }, children: [{ type: "Button", props: { label: "x" } }, { type: "Spacer" }] });
    expect(document.querySelector(".gp-titlebar")!.children[1]!.textContent).toBe("x");
    expect(document.querySelectorAll(".gp-titlebar > .gp-spacer")).toHaveLength(1);
  });
});

it("Panel: buttons in the header, content below", async () => {
  const { show } = await setup();
  show({ type: "Panel", props: { title: "Listen", info: "3" }, children: [
    { type: "PanelActions", children: [{ type: "Button", props: { label: "New" } }] },
    { type: "Label", props: { text: "Content" } },
  ] });
  expect(screen.getByText("New").closest(".gp-panel__header")).toBeTruthy();
  expect(screen.getByText("Content").closest(".gp-panel__header")).toBeNull();
  expect(screen.getByRole("region", { name: "Listen" })).toBeTruthy();
});

describe("Password field with eye", () => {
  const field = (value: string): Node => ({ type: "TextField", props: { label: "Password", value, secret: true, revealable: true } });
  const kind = () => document.querySelector("input")!.type;

  it("shows and hides without the app; if the app clears the field, it is hidden again", async () => {
    const { show, sent } = await setup();
    show(field("secret"));
    expect(kind()).toBe("password");
    const before = sent.length;
    fireEvent.click(screen.getByLabelText("Show"));
    expect(kind()).toBe("text");
    expect(sent.length).toBe(before);
    show(field("secret")); // Redrawing changes nothing
    expect(kind()).toBe("text");
    show(field(""));
    expect(kind()).toBe("password");
  });

  it("if the user deletes everything, it stays visible", async () => {
    const { show } = await setup();
    show(field("a"));
    fireEvent.click(screen.getByLabelText("Show"));
    fireEvent.change(document.querySelector("input")!, { target: { value: "" } });
    show(field(""));
    expect(kind()).toBe("text");
  });

  it("no eye without revealable; revealed works as before", async () => {
    const { show } = await setup();
    show({ type: "TextField", props: { value: "x", secret: true, revealed: true } });
    expect(kind()).toBe("text");
    expect(screen.queryByLabelText("Hide")).toBeNull();
  });
});

describe("Question (dialog.confirm)", () => {
  const question = (id: number, title = "Delete?", more = {}) => ({ op: "dialog.confirm", id, title, confirmLabel: "Delete", ...more });

  it("yes and no arrive as the answer; Escape means no", async () => {
    const { app, sent } = await setup();
    app(question(5, "Delete?", { text: "Everything is gone.", danger: true }));
    expect(screen.getByText("Everything is gone.")).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("Cancel"); // dangerous: Enter does not delete
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(sent.at(-1)).toEqual({ re: 5, ok: true, result: { confirmed: true } });
    expect(screen.queryByRole("dialog")).toBeNull();

    app(question(6, "Send?", { cancelLabel: "No" }));
    expect(document.activeElement?.textContent).toBe("Delete"); // harmless: Enter confirms
    expect(screen.getByText("No")).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(sent.at(-1)).toEqual({ re: 6, ok: true, result: { confirmed: false } });
  });

  it("two questions one after the other; the same one again is answered no at once", async () => {
    const { app, sent } = await setup();
    app(question(5, "A?"));
    app(question(6, "B?"));
    app(question(7, "A?"));
    expect(sent.at(-1)).toEqual({ re: 7, ok: true, result: { confirmed: false } });
    expect(screen.getByRole("dialog", { name: "A?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("dialog", { name: "B?" })).toBeTruthy();
  });

  it("on closing the host waits while the app is asking – afterwards the time limit applies again", async () => {
    vi.useFakeTimers();
    const { rt, app, win, sent } = await setup();
    const closed = rt.requestClose();
    const id = sent.find((m) => m.op === "window.closing")!.id as number;
    app(question(5, "Unsaved – quit?"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(win.destroy).not.toHaveBeenCalled();
    act(() => rt.answerQuestion(5, false));
    app({ re: id, ok: true, result: { allow: false } });
    await closed;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(win.destroy).not.toHaveBeenCalled();

    // If the app does not answer after the question, the host closes after the time limit.
    void rt.requestClose();
    app(question(8, "Quit?"));
    act(() => rt.answerQuestion(8, true));
    await vi.advanceTimersByTimeAsync(3_100);
    expect(win.destroy).toHaveBeenCalledOnce();
  });
});

describe("Choose a file", () => {
  const field = (value: string, rest: object = {}): Node => ({ type: "FileField", props: { label: "file", value, kind: "file", title: "Choose", clearable: true, onChange: { $handler: "h" }, ...rest } });

  it("opens the dialog itself and reports the choice; cancelling reports nothing", async () => {
    const { show, sent, win } = await setup();
    const dialog = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(["/a/b.txt"]);
    (win as { openDialog: unknown }).openDialog = dialog;
    show(field(""));
    const before = sent.length;
    await act(async () => void fireEvent.click(screen.getByText("Choose …")));
    expect(sent).toHaveLength(before);
    await act(async () => void fireEvent.click(screen.getByText("Choose …")));
    expect(dialog).toHaveBeenLastCalledWith({ kind: "file", title: "Choose" });
    expect(sent.at(-1)).toMatchObject({ event: "handler", handler: "h", payload: { value: "/a/b.txt" } });
    show(field("/a/b.txt"));
    expect(screen.getByLabelText<HTMLInputElement>("file").value).toBe("/a/b.txt");
    fireEvent.click(screen.getByLabelText("Clear"));
    expect(sent.at(-1)).toMatchObject({ payload: { value: "" } });
  });

  it("shows when the dialog fails; without a dialog the button is disabled", async () => {
    const { show, win } = await setup();
    show(field(""));
    expect(screen.getByText("Choose …").closest("button")!.disabled).toBe(true);
    (win as { openDialog: unknown }).openDialog = vi.fn().mockRejectedValue(new Error("broken"));
    show(field("", { buttonLabel: "Los" }));
    await act(async () => void fireEvent.click(screen.getByText("Los")));
    expect(screen.getByRole("alert").textContent).toBe("broken");
  });
});

it("Status: running, an error to close, otherwise nothing", async () => {
  const { show, sent } = await setup();
  show({ type: "Column", children: [{ type: "Status", props: { busy: "Loading", value: 0.5, error: "Off", onDismiss: { $handler: "way" } } }] });
  expect(screen.getByRole("status").textContent).toBe("Loading");
  fireEvent.click(screen.getByLabelText("Close", { selector: ".gp-status button" }));
  expect(sent.at(-1)).toMatchObject({ handler: "way" });
  show({ type: "Column", children: [{ type: "Status", props: {} }] });
  expect(document.querySelector(".gp-status")).toBeNull();
});

it("Settings page: back only with a handler, sections with an explanation", async () => {
  const { show, sent } = await setup();
  const page = (props: object): Node => ({ type: "SettingsPage", props: { title: "Settings", ...props }, children: [{ type: "SettingsSection", props: { title: "File", text: "Where it is" }, children: [{ type: "Label", props: { text: "x" } }] }] });
  show(page({}));
  expect(screen.queryByLabelText("Back")).toBeNull();
  expect(screen.getByRole("region", { name: "File" }).textContent).toBe("FileWhere it isx");
  show(page({ onBack: { $handler: "z" } }));
  fireEvent.click(screen.getByLabelText("Back"));
  expect(sent.at(-1)).toMatchObject({ handler: "z" });
});

describe("Swiping (D-072)", () => {
  const h = { $handler: "w" };
  const swipe = (el: Element, dx: number, dy = 0, pointerType = "touch") => {
    const o = { pointerId: 1, pointerType, isPrimary: true };
    fireEvent.pointerDown(el, { ...o, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(el, { ...o, clientX: 200 + dx, clientY: 200 + dy });
  };
  const text: Node = { type: "Label", props: { text: "Card" } };

  it("reports the direction of the finger; not for the mouse, diagonal, short or two fingers", async () => {
    const { show, sent } = await setup();
    show({ type: "Column", props: { onSwipe: h }, children: [text, { type: "TextField", props: { value: "" } }] } as Node);
    const directions = () => sent.flatMap((m) => (m.handler === "w" ? [(m.payload as { direction: string }).direction] : []));
    const el = screen.getByText("Card");
    swipe(el, 20);
    swipe(el, 60, 60);
    swipe(el, 90, 0, "mouse");
    swipe(document.querySelector("input")!, 90);
    fireEvent.pointerDown(el, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 200 });
    fireEvent.pointerDown(el, { pointerId: 2, pointerType: "touch", isPrimary: false, clientX: 250, clientY: 200 });
    fireEvent.pointerUp(el, { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 200 });
    fireEvent.pointerUp(el, { pointerId: 2, pointerType: "touch", clientX: 400, clientY: 200 });
    expect(directions()).toEqual([]);
    swipe(el, -90, 10);
    swipe(el, 90);
    expect(directions()).toEqual(["left", "right"]);
  });

  it("nested: only the innermost Column reports", async () => {
    const { show, sent } = await setup();
    show({ type: "Column", props: { onSwipe: { $handler: "outside" } }, children: [{ type: "Column", props: { onSwipe: h }, children: [text] }] } as Node);
    swipe(screen.getByText("Card"), -90);
    expect(sent.filter((m) => m.handler).map((m) => m.handler)).toEqual(["w"]);
  });
});

describe("Table", () => {
  const columns = [{ id: "v", label: "Value", editable: true }];
  const table = (...ids: string[]): Node =>
    ({ type: "Table", props: { columns, rows: ids.map((id) => ({ id, cells: { v: `value ${id}` } })), onEdit: { $handler: "edit" } } }) as unknown as Node;

  it("an edit stays in its row when rows are inserted meanwhile", async () => {
    const { show, sent } = await setup();
    show(table("a", "b"));
    fireEvent.click(screen.getByText("value b"));
    fireEvent.change(screen.getByDisplayValue("value b"), { target: { value: "new" } });
    show(table("x", "a", "b"));
    fireEvent.keyDown(screen.getByDisplayValue("new"), { key: "Enter" });
    const edits = sent.filter((m) => JSON.stringify(m).includes('"column":"v"'));
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits[0])).toContain('"row":"b"');
  });

  it("an edit ends when its row disappears", async () => {
    const { show, sent } = await setup();
    show(table("a", "b"));
    fireEvent.click(screen.getByText("value b"));
    fireEvent.change(screen.getByDisplayValue("value b"), { target: { value: "new" } });
    show(table("a", "c"));
    expect(screen.queryByDisplayValue("new")).toBeNull();
    expect(sent.some((m) => JSON.stringify(m).includes('"column":"v"'))).toBe(false);
  });
});

it("a component that breaks does not take the window with it", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  const { rt, show, sent, win } = await setup();
  const { registry } = await import("../src/components.tsx");
  const before = registry.Spacer;
  registry.Spacer = () => {
    throw new Error("broken on purpose");
  };
  show({ type: "Spacer" });
  expect(screen.getByRole("alert").textContent).toContain("broken on purpose");
  expect(sent.some((m) => m.event === "error" && String(m.message).includes("broken on purpose"))).toBe(true);
  // The title bar of the app is gone with its tree; the one of the host moves and closes the window.
  fireEvent.mouseDown(screen.getByText("Test"), { button: 0 });
  expect(win.startDragging).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByLabelText("Close"));
  expect(sent.some((m) => m.op === "window.closing")).toBe(true);
  // Even if the title bar itself is broken.
  const bar = registry.TitleBar;
  registry.TitleBar = registry.Spacer;
  show({ type: "TitleBar", props: { title: "App" } });
  expect(screen.getByRole("alert").textContent).toContain("broken on purpose");
  const close = vi.spyOn(rt, "requestClose").mockResolvedValue();
  fireEvent.click(screen.getByText("Close"));
  expect(close).toHaveBeenCalledOnce();
  registry.TitleBar = bar;
  registry.Spacer = before;
  show({ type: "Label", props: { text: "fine again" } });
  expect(screen.getByText("fine again")).toBeTruthy();
  quiet.mockRestore();
});
