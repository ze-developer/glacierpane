// Calculations for ZoomView (D-061), without an interface.

/** Zoom and offset of the content's center from the center of the area, in pixels. */
export interface View {
  z: number;
  x: number;
  y: number;
}
export interface Mass {
  width: number;
  height: number;
  /** Content without zoom. */
  contentWidth: number;
  contentHeight: number;
}
export interface Limits {
  min: number;
  max: number;
}

export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
/** `max: "fit"`: at most so large that the content fits entirely into the area – that even takes precedence over `min`. */
export function limits(min = 0.25, max: number | "fit" = 8, m?: Mass): Limits {
  if (max !== "fit") return { min, max: Math.max(min, max) };
  const fits = m && m.contentWidth && m.contentHeight ? Math.min(m.width / m.contentWidth, m.height / m.contentHeight) : 1;
  return { min: Math.min(min, fits), max: fits };
}

/**
 * New zoom; the point `at` (distance from the center of the area) stays in its place.
 * Moving only goes as far as the content extends beyond the area.
 */
export function zoomTo(a: View, zoom: number, at: { x: number; y: number }, m: Mass, g: Limits): View {
  const z = clamp(zoom, g.min, g.max);
  const f = z / a.z;
  const margin = (content: number, surface: number) => Math.max(0, (content * z - surface) / 2);
  const [rx, ry] = [margin(m.contentWidth, m.width), margin(m.contentHeight, m.height)];
  return { z, x: clamp(at.x - (at.x - a.x) * f, -rx, rx), y: clamp(at.y - (at.y - a.y) * f, -ry, ry) };
}
