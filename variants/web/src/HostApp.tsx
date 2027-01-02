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

/** Without any component of the title bar, in case that is what is broken. */
function PlainTitleBar({ title }: { title: string }) {
  const rt = useRuntime();
  const window = rt.win.environment === "desktop" || rt.win.environment === "development";
  return (
    <div className="gp-titlebar" onMouseDown={(e) => e.button === 0 && e.target === e.currentTarget && rt.win.startDragging()}>
      {title}
      <div className="gp-spacer" />
      {window && (
        <button type="button" className="gp-button" onClick={() => void rt.requestClose()}>
          {TEXTS.close}
        </button>
      )}
    </div>
  );
}

class SafeTitleBar extends Component<{ title: string }, { broken: boolean }> {
  state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  render() {
    if (this.state.broken) return <PlainTitleBar title={this.props.title} />;
    return <NodeView node={{ type: "TitleBar", props: { title: this.props.title } }} />;
  }
}

/**
 * If a component breaks while drawing, React would remove the whole window. Instead the app is told (`error`) and the
 * window shows the reason; the next tree of the app is tried again. The title bar of the app is gone with its tree, so
 * the host shows one of its own: the window can still be moved and closed.
 */
class Safe extends Component<{ tree: unknown; title: string; onError: (message: string) => void; children: ReactNode }, { error: string | null; tree: unknown }> {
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
    if (this.state.error === null) return this.props.children;
    return (
      <div className="gp-broken">
        <SafeTitleBar title={this.props.title} />
        <div className="gp-waiting" role="alert">{`${TEXTS.broken} ${this.state.error}`}</div>
      </div>
    );
  }
}

export function HostApp() {
  const { tree, connected, drag, appName } = useHostState();
  const rt = useRuntime();
  useShortcuts();
  useNoBrowserMenu();
  return (
    <div className="gp-root" data-platform={rt.win.platform}>
      {tree ? (
        <Safe tree={tree} title={appName ?? ""} onError={rt.drawingFailed}>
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
