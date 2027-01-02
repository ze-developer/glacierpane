import { Component, type ReactNode, useEffect } from "react";
import { NodeView } from "./components.tsx";
import { FileDialogLayer } from "./file-dialog.tsx";
import { useHostState, useRuntime } from "./context.ts";
import { ConfirmationLayer } from "./confirmation.tsx";
import { findCommand } from "./shortcuts.ts";
import { TEXTS } from "./texts.ts";
import type { ResizeDir } from "./window.ts";

const EDGES: [ResizeDir, string][] = [
  ["North", "n"],
  ["South", "s"],
  ["East", "e"],
  ["West", "w"],
  ["NorthEast", "ne"],
  ["NorthWest", "nw"],
  ["SouthEast", "se"],
  ["SouthWest", "sw"],
];

/** Invisible edges for resizing the window (frameless window). */
function ResizeBorders() {
  const rt = useRuntime();
  const { maximized } = useHostState();
  if (maximized || rt.win.platform === "browser" || rt.win.platform === "android") return null;
  return (
    <>
      {EDGES.map(([dir, cls]) => (
        <div
          key={dir}
          className={`gp-resize gp-resize--${cls}`}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            rt.win.startResize(dir);
          }}
        />
      ))}
    </>
  );
}

function useShortcuts() {
  const rt = useRuntime();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const cmd = findCommand(rt.getState().commands.values(), e, rt.win.platform);
      if (cmd && rt.invokeCommand(cmd.id, "shortcut")) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rt]);
}

/**
 * The browser's menu (back, reload, inspect …) does not belong in an app.
 * It stays only in text fields – there it offers cut, copy, paste.
 * Components with a context menu show menus of their own (e.g. GroupedList `itemMenu`).
 */
function useNoBrowserMenu() {
  useEffect(() => {
    const fn = (e: MouseEvent) => {
      const t = e.target;
      if (t instanceof HTMLElement && t.closest("input, textarea, [contenteditable]")) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", fn);
    return () => window.removeEventListener("contextmenu", fn);
  }, []);
}

/**
 * If a component breaks while drawing, React would remove the whole window. Instead the app is told (`error`), the
 * window shows the reason and can still be closed; the next tree of the app is tried again.
 */
class Safe extends Component<{ tree: unknown; onError: (message: string) => void; children: ReactNode }, { error: string | null; tree: unknown }> {
  state = { error: null as string | null, tree: this.props.tree };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  static getDerivedStateFromProps(p: { tree: unknown }, s: { tree: unknown }) {
    return p.tree === s.tree ? null : { tree: p.tree, error: null };
  }
  componentDidCatch(e: unknown) {
    this.props.onError(e instanceof Error ? e.message : String(e));
  }
  render() {
    return this.state.error === null ? this.props.children : <div className="gp-waiting" role="alert">{`${TEXTS.broken} ${this.state.error}`}</div>;
  }
}

export function HostApp() {
  const { tree, connected, drag } = useHostState();
  const rt = useRuntime();
  useShortcuts();
  useNoBrowserMenu();
  return (
    <div className="gp-root" data-platform={rt.win.platform}>
      {tree ? (
        <Safe tree={tree} onError={rt.drawingFailed}>
          <NodeView node={tree} />
        </Safe>
      ) : (
        <div className="gp-waiting">{connected ? "Waiting for content …" : "Waiting for the app …"}</div>
      )}
      <ResizeBorders />
      <FileDialogLayer />
      {drag && <div className="gp-put" aria-hidden />}
      <ConfirmationLayer />
    </div>
  );
}
