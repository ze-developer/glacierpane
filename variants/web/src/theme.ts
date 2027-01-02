// Level 1 (theme): creates all tokens from a few inputs.
// In the web backend tokens become CSS variables --gp-<name>.
import { formatCss, oklch, parse } from "culori";
import type { ThemeSet } from "@glacierpane/protocol";
import { FINGER } from "./arrangement.ts";

export interface ThemeOptions {
  mode: "light" | "dark" | "system";
  accent: string;
  density: "compact" | "comfortable";
  radius: "sharp" | "rounded" | "round";
  tokens: Record<string, string | number>;
}

export const defaultTheme: ThemeOptions = {
  mode: "system",
  accent: "#3b82f6",
  density: "compact",
  radius: "rounded",
  tokens: {},
};

export type ResolvedMode = "light" | "dark";

export function mergeTheme(current: ThemeOptions, msg: ThemeSet): ThemeOptions {
  return {
    mode: msg.mode ?? current.mode,
    accent: msg.accent ?? current.accent,
    density: msg.density ?? current.density,
    radius: msg.radius ?? current.radius,
    tokens: { ...current.tokens, ...((msg.tokens ?? {}) as Record<string, string | number>) },
  };
}

export function systemMode(): ResolvedMode {
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveMode(mode: ThemeOptions["mode"]): ResolvedMode {
  return mode === "system" ? systemMode() : mode;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Sizes for the finger (phone, tablet): easy to hit, text easy to read. */
const FINGER_SIZES = {
  compact: { "control-height": 40, "font-size": 15, "font-size-sm": 13, "font-size-lg": 17, "font-size-xl": 23, "titlebar-height": 48 },
  comfortable: { "control-height": 46, "font-size": 16, "font-size-sm": 14, "font-size-lg": 18, "font-size-xl": 25, "titlebar-height": 54 },
};

/** All tokens as name → CSS value. `finger`: operation with the finger instead of the mouse. */
export function buildTokens(opts: ThemeOptions, mode: ResolvedMode, finger = FINGER): Record<string, string> {
  const base = oklch(parse(opts.accent) ?? parse(defaultTheme.accent)!)!;
  const hue = base.h ?? 260;
  const c = (l: number, ch = 0.006, alpha?: number) =>
    formatCss({ mode: "oklch", l, c: ch, h: hue, ...(alpha === undefined ? {} : { alpha }) });

  const dark = mode === "dark";
  const accentL = dark ? clamp(base.l, 0.6, 0.76) : clamp(base.l, 0.45, 0.62);
  const accentC = clamp(base.c, 0.04, 0.25);
  const accent = (dl = 0, alpha?: number) => c(accentL + dl, accentC, alpha);

  const neutrals = dark
    ? {
        surface: c(0.205),
        "surface-raised": c(0.235),
        "surface-sunken": c(0.18),
        "surface-hover": c(0.275, 0.008),
        "surface-active": c(0.31, 0.01),
        border: c(0.3),
        "border-strong": c(0.4),
        text: c(0.94, 0.004),
        "text-muted": c(0.7, 0.01),
        titlebar: c(0.17),
        "titlebar-text": c(0.86, 0.006),
        overlay: "oklch(0 0 0 / 0.5)",
        shadow: "0 10px 30px oklch(0 0 0 / 0.45), 0 1px 3px oklch(0 0 0 / 0.35)",
      }
    : {
        surface: c(0.985, 0.003),
        "surface-raised": c(1, 0),
        "surface-sunken": c(0.958, 0.005),
        "surface-hover": c(0.935, 0.008),
        "surface-active": c(0.9, 0.012),
        border: c(0.895),
        "border-strong": c(0.8),
        text: c(0.22, 0.012),
        "text-muted": c(0.5, 0.012),
        titlebar: c(0.952, 0.006),
        "titlebar-text": c(0.3, 0.012),
        overlay: "oklch(0 0 0 / 0.3)",
        shadow: "0 10px 30px oklch(0 0 0 / 0.12), 0 1px 3px oklch(0 0 0 / 0.08)",
      };

  const density =
    opts.density === "compact"
      ? { "control-height": 28, "font-size": 13, "font-size-sm": 12, "font-size-lg": 15, "font-size-xl": 22, "space-1": 4, "space-2": 8, "space-3": 12, "space-4": 16, "titlebar-height": 38 }
      : { "control-height": 34, "font-size": 14, "font-size-sm": 12.5, "font-size-lg": 16, "font-size-xl": 24, "space-1": 6, "space-2": 10, "space-3": 14, "space-4": 20, "titlebar-height": 44 };

  const radius = { sharp: [2, 3, 4], rounded: [4, 6, 10], round: [8, 12, 16] }[opts.radius];

  const tokens: Record<string, string> = {
    ...neutrals,
    accent: accent(),
    "accent-hover": accent(dark ? 0.05 : -0.05),
    "accent-active": accent(dark ? 0.09 : -0.09),
    "accent-soft": accent(0, dark ? 0.22 : 0.14),
    "accent-text": accentL > 0.68 ? "oklch(0.2 0.02 " + hue + ")" : "oklch(0.99 0 0)",
    danger: dark ? "oklch(0.68 0.19 25)" : "oklch(0.58 0.21 25)",
    "danger-hover": dark ? "oklch(0.72 0.19 25)" : "oklch(0.53 0.21 25)",
    "danger-text": "oklch(0.99 0 0)",
    focus: accent(0, 0.55),
    // Comparison (TextCompare): left in the tone of the accent, right opposite, conflict reddish.
    "compare-left": accent(0, dark ? 0.24 : 0.16),
    // Right: far from the accent and from the red of the conflict (green for a blue accent).
    "compare-right": `oklch(${dark ? 0.66 : 0.75} 0.16 ${((hue + 250) % 360).toFixed(1)} / ${dark ? 0.26 : 0.24})`,
    "compare-conflict": dark ? "oklch(0.62 0.21 25 / 0.34)" : "oklch(0.64 0.22 25 / 0.24)",
    // Scanners must recognize barcodes: dark on light in every theme.
    "barcode-background": "#ffffff",
    "barcode-foreground": "#000000",
    ...chartColors(hue, dark),
    "radius-sm": `${radius[0]}px`,
    "radius-md": `${radius[1]}px`,
    "radius-lg": `${radius[2]}px`,
  };
  for (const [k, v] of Object.entries({ ...density, ...(finger ? FINGER_SIZES[opts.density] : {}) })) tokens[k] = `${v}px`;
  for (const [k, v] of Object.entries(opts.tokens)) tokens[k] = typeof v === "number" ? `${v}px` : v;
  return tokens;
}

/**
 * Eight chart colors (chart-1 … chart-8), starting from the hue of the accent.
 * Neighboring colors are 135° apart, so that adjacent segments are easy to tell apart; lightness and saturation
 * match the mode.
 */
function chartColors(hue: number, dark: boolean): Record<string, string> {
  const order = [0, 3, 6, 1, 4, 7, 2, 5];
  const l = dark ? 0.72 : 0.64;
  const c = dark ? 0.14 : 0.16;
  return Object.fromEntries(order.map((k, i) => [`chart-${i + 1}`, `oklch(${l} ${c} ${((hue + k * 45) % 360).toFixed(1)})`]));
}

/** Applies the theme to the document and returns the mode actually shown. */
export function applyTheme(opts: ThemeOptions, root: HTMLElement = document.documentElement): ResolvedMode {
  const mode = resolveMode(opts.mode);
  for (const [name, value] of Object.entries(buildTokens(opts, mode))) root.style.setProperty(`--gp-${name}`, value);
  root.dataset.mode = mode;
  root.dataset.density = opts.density;
  root.style.colorScheme = mode;
  return mode;
}
