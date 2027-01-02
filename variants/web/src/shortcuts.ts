// Shortcuts like "Mod+S", "Shift+Alt+F", "F5". Mod = Ctrl (Linux/Windows) or Cmd (macOS).
import type { Command } from "@glacierpane/protocol";
import type { Platform } from "./window.ts";

function normalizeKey(key: string): string {
  const k = key.length === 1 ? key.toUpperCase() : key;
  const alias: Record<string, string> = { Esc: "Escape", Del: "Delete", Space: " ", Plus: "+", Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight" };
  return alias[k] ?? k;
}

export interface Chord {
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export function parseShortcut(spec: string, platform: Platform): Chord | null {
  const parts = spec.split("+").map((p) => p.trim());
  // "Mod++" → the last key is "+"
  if (spec.endsWith("++")) parts.splice(parts.length - 2, 2, "+");
  const chord: Chord = { ctrl: false, meta: false, alt: false, shift: false, key: "" };
  for (const p of parts) {
    switch (p.toLowerCase()) {
      case "mod":
        if (platform === "macos") chord.meta = true;
        else chord.ctrl = true;
        break;
      case "ctrl":
      case "control":
        chord.ctrl = true;
        break;
      case "cmd":
      case "meta":
      case "super":
        chord.meta = true;
        break;
      case "alt":
      case "option":
        chord.alt = true;
        break;
      case "shift":
        chord.shift = true;
        break;
      default:
        chord.key = normalizeKey(p);
    }
  }
  return chord.key ? chord : null;
}

export function matches(chord: Chord, e: KeyboardEvent): boolean {
  return (
    chord.ctrl === e.ctrlKey &&
    chord.meta === e.metaKey &&
    chord.alt === e.altKey &&
    chord.shift === e.shiftKey &&
    normalizeKey(e.key) === chord.key
  );
}

/** Shows a shortcut for the platform, e.g. "Ctrl+K". */
export function formatShortcut(spec: string, platform: Platform): string {
  const mac = platform === "macos";
  return spec
    .split("+")
    .map((p) => {
      const l = p.toLowerCase();
      if (l === "mod") return mac ? "⌘" : "Ctrl";
      if (l === "ctrl") return "Ctrl";
      if (l === "shift") return mac ? "⇧" : "Shift";
      if (l === "alt") return mac ? "⌥" : "Alt";
      return p.length === 1 ? p.toUpperCase() : p;
    })
    .join(mac ? "" : "+");
}

const TEXT_KEYS = new Set(["Z", "Y", "A", "C", "V", "X"]);

/** Is something selected in the text field (or editable area)? */
function highlighted(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    try {
      return target.selectionStart !== null && target.selectionStart !== target.selectionEnd;
    } catch {
      return true; // Field type without a selection (e.g. number): leave it to the field
    }
  }
  const s = document.getSelection();
  return s !== null && !s.isCollapsed;
}

export function findCommand(commands: Iterable<Command>, e: KeyboardEvent, platform: Platform): Command | null {
  const inText = e.target instanceof HTMLElement && e.target.closest("input, textarea, [contenteditable]") !== null;
  for (const cmd of commands) {
    if (!cmd.shortcut) continue;
    const chord = parseShortcut(cmd.shortcut, platform);
    if (!chord || !matches(chord, e)) continue;
    // Do not intercept shortcuts without Ctrl/Cmd/Alt in text fields.
    if (inText && !chord.ctrl && !chord.meta && !chord.alt && !/^F\d+$/.test(chord.key)) continue;
    // Editing in a text field (undo, copy …) belongs to the text field, not to the app – except copying without a
    // selection: there the field would do nothing (e.g. Ctrl+C in the search field copies the password).
    if (inText && (chord.ctrl || chord.meta) && !chord.alt && TEXT_KEYS.has(chord.key) && !(chord.key === "C" && !highlighted(e.target))) continue;
    return cmd;
  }
  return null;
}
