// Swiping sideways (D-072): `Column {onSwipe}`. Only finger and pen; the mouse selects and drags.
import { type PointerEvent, useRef } from "react";

export type Direction = "left" | "right";

/** How far sideways the finger must go, in pixels … */
const WIDTH = 48;
/** … and how much further than up and down. */
const SLANT = 1.5;
/** Slower than this is holding or pointing, not swiping. */
const DURATION_MS = 1000;

export function swipeDirection(dx: number, dy: number, ms: number): Direction | null {
  if (ms > DURATION_MS || Math.abs(dx) < WIDTH || Math.abs(dx) < SLANT * Math.abs(dy)) return null;
  return dx < 0 ? "left" : "right";
}

/** Does something under the finger need the drag itself: slider, text field, wide table, zoomed content? */
function taken(target: Element, to: Element): boolean {
  for (let el: Element | null = target; el && el !== to; el = el.parentElement) {
    // A swipe area of its own inside takes precedence.
    if (el.matches("input, textarea, select, [data-swipe]")) return true;
    if (el.classList.contains("gp-zoom")) {
      if (el.classList.contains("is-wider")) return true;
      continue;
    }
    const style = getComputedStyle(el);
    if (style.touchAction === "none") return true;
    if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(style.overflowX)) return true;
  }
  return false;
}

/** Events for the element that is swiped on. */
export function useSwipe(report: (direction: Direction) => void) {
  const finger = useRef(new Set<number>());
  const start = useRef<{ x: number; y: number; t: number } | null>(null);
  const way = (e: PointerEvent) => {
    finger.current.delete(e.pointerId);
    start.current = null;
  };
  return {
    onPointerDown(e: PointerEvent) {
      if (e.pointerType === "mouse") return;
      // `isPrimary`: first finger; whatever is still remembered from before never reported its release.
      if (e.isPrimary) finger.current.clear();
      finger.current.add(e.pointerId);
      start.current = finger.current.size === 1 && !taken(e.target as Element, e.currentTarget) ? { x: e.clientX, y: e.clientY, t: e.timeStamp } : null;
    },
    onPointerUp(e: PointerEvent) {
      const s = start.current;
      way(e);
      if (!s || getSelection()?.toString()) return;
      const r = swipeDirection(e.clientX - s.x, e.clientY - s.y, e.timeStamp - s.t);
      if (r) report(r);
    },
    onPointerCancel: way,
  };
}
