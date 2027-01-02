// Translates the backend-neutral style vocabulary (level 0) into CSS.
import type { Length, Space, Style, TokenRef } from "@glacierpane/protocol";
import type { CSSProperties } from "react";

const isToken = (v: unknown): v is TokenRef => typeof v === "object" && v !== null && "$token" in v;
export const tokenVar = (t: TokenRef) => `var(--gp-${t.$token})`;

const px = (v: number | TokenRef): string => (isToken(v) ? tokenVar(v) : `${v}px`);
const length = (v: Length): string => (isToken(v) ? tokenVar(v) : typeof v === "number" ? `${v}px` : v);
const space = (v: Space): string => {
  if (isToken(v)) return tokenVar(v);
  if (typeof v === "number") return `${v}px`;
  return v.map((n) => `${n}px`).join(" ");
};
export const color = (v: string | TokenRef): string => (isToken(v) ? tokenVar(v) : v);

const ALIGN = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" } as const;
const JUSTIFY = { start: "flex-start", center: "center", end: "flex-end", between: "space-between" } as const;
const WEIGHT = { normal: 400, medium: 500, bold: 650 } as const;

export function styleToCss(s: Style | undefined): CSSProperties {
  if (!s) return {};
  const css: CSSProperties = {};
  if (s.width !== undefined) css.width = length(s.width);
  if (s.height !== undefined) css.height = length(s.height);
  if (s.minWidth !== undefined) css.minWidth = length(s.minWidth);
  if (s.maxWidth !== undefined) css.maxWidth = length(s.maxWidth);
  if (s.minHeight !== undefined) css.minHeight = length(s.minHeight);
  if (s.maxHeight !== undefined) css.maxHeight = length(s.maxHeight);
  if (s.grow !== undefined) {
    css.flexGrow = s.grow;
    // grow distributes the room proportionally (like “fr”), independent of the content.
    if (s.grow > 0) css.flexBasis = 0;
  }
  if (s.shrink !== undefined) css.flexShrink = s.shrink;
  if (s.padding !== undefined) css.padding = space(s.padding);
  if (s.gap !== undefined) css.gap = px(s.gap);
  if (s.align !== undefined) css.alignItems = ALIGN[s.align];
  if (s.justify !== undefined) css.justifyContent = JUSTIFY[s.justify];
  if (s.background !== undefined) css.background = color(s.background);
  if (s.foreground !== undefined) css.color = color(s.foreground);
  if (s.border !== undefined) css.border = `1px solid ${color(s.border)}`;
  if (s.borderTop !== undefined) css.borderTop = `1px solid ${color(s.borderTop)}`;
  if (s.borderBottom !== undefined) css.borderBottom = `1px solid ${color(s.borderBottom)}`;
  if (s.radius !== undefined) css.borderRadius = px(s.radius);
  if (s.fontSize !== undefined) css.fontSize = px(s.fontSize);
  if (s.fontWeight !== undefined) css.fontWeight = WEIGHT[s.fontWeight];
  if (s.overflow !== undefined) css.overflow = s.overflow === "scroll" ? "auto" : s.overflow;
  return css;
}
