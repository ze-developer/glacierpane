// Narrow windows (phone, D-047): how a row behaves when there is not enough room.
//
// On wide windows exactly what the app says applies. If the window is narrow (styles.css, “Narrow windows”), nothing
// should run over the edge. What makes sense then depends on the content of the row, so the host decides it here:
// - `strip`: buttons, texts, inputs … → wrap;
// - `header`: bar with tabs (title bar) → the tabs get a row of their own;
// - `stack`: panels side by side (cards, tables, charts) → one below the other, scrollable.
import type { Node } from "@glacierpane/protocol";

const SURFACES = new Set(["Table", "Chart", "Trend", "GroupedList"]);
const BLOCKS = new Set(["Column", "Card", "Panel", "SettingsPage", "SettingsSection", ...SURFACES]);

const hasPanel = (n: Node): boolean => SURFACES.has(n.type) || (n.children ?? []).some(hasPanel);

export function rowKind(node: Node): "strip" | "header" | "stack" | null {
  const children = node.children ?? [];
  if (children.some(hasPanel)) return children.filter((k) => BLOCKS.has(k.type)).length > 1 ? "stack" : null;
  const cards = children.filter((k) => k.type === "Card" || k.type === "Panel").length;
  if (cards > 1) return "stack";
  if (children.length > 1 && children.some((k) => k.type === "Tabs" && (k.props as { variant?: string })?.variant !== "pill")) return "header";
  // Fixed height (status bar …): there would be no room to wrap; shorten texts instead.
  if (node.style?.height !== undefined) return null;
  // A column that takes the available room (list entry with a button next to it) stays next to it.
  return children.some((k) => BLOCKS.has(k.type) && (k.style?.grow ?? 0) > 0) ? null : "strip";
}

/** Does the user operate with a finger? Then controls are larger (theme.ts, list.tsx). */
export const FINGER = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
