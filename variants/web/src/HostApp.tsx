import { useEffect } from "react";
import { NodeView } from "./components.tsx";
import { FileDialogLayer } from "./file-dialog.tsx";
import { useHostState, useRuntime } from "./context.ts";
import { ConfirmationLayer } from "./confirmation.tsx";
import { findCommand } from "./shortcuts.ts";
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

export function HostApp() {
  const { tree, connected, drag } = useHostState();
  const rt = useRuntime();
  useShortcuts();
  useNoBrowserMenu();
  return (
    <div className="gp-root" data-platform={rt.win.platform}>
      {tree ? (
        <NodeView node={tree} />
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
