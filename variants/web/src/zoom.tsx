// ZoomView (D-061): enlarge, shrink and move content. Everything goes through a transform, the layout of the content
// stays as it is. Appearance only via tokens (styles.css).
import type { Handler, ZoomViewProps } from "@glacierpane/protocol";
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconGlyph } from "./components.tsx";
import { useRuntime } from "./context.ts";
import { type View, clamp, limits, type Mass, zoomTo } from "./zoom-math.ts";

/** From this many pixels on it is a drag, below that a click. */
const JITTER = 8;
/** How long after the last change the app learns the zoom. */
const REST_MS = 250;
const LEVEL = 1.25;
/** `z: 0` stands for “fit”: follows the size of the area until the user zooms. */
const initialView = (zoom: ZoomViewProps["zoom"]): View => ({ z: zoom === "fit" ? 0 : (zoom ?? 1), x: 0, y: 0 });

export function Zoom({ props: p, style, children }: { props: ZoomViewProps; style: React.CSSProperties; children: ReactNode }) {
  const rt = useRuntime();
  const [mass0, setMass0] = useState<Mass>();
  const g = limits(p.min, p.max, mass0);
  // Requested; what is shown is what the limits currently allow (`view`). So the request applies again as soon as
  // there is room.
  const [a, setA] = useState<View>(initialView(p.zoom));
  const status = useRef(a);
  const root = useRef<HTMLDivElement>(null);
  const outside = useRef<HTMLDivElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  const finger = useRef(new Map<number, { x: number; y: number }>());
  /** Dragging or pinching since touching down: then the release is not a click. */
  const moved = useRef(false);
  const start = useRef({ x: 0, y: 0 });
  const report = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onZoom = useRef(p.onZoom);
  onZoom.current = p.onZoom;
  const reported = useRef<number[]>([]);

  const set = (fresh: View) => {
    const old = status.current;
    status.current = fresh;
    setA(fresh);
    if (fresh.z === old.z) return;
    clearTimeout(report.current);
    report.current = setTimeout(() => {
      const h = onZoom.current as Handler | undefined;
      const zoom = Math.round(status.current.z * 1000) / 1000;
      if (!h) return;
      reported.current = [...reported.current.slice(-20), zoom];
      rt.emitHandler(h.$handler, { zoom });
    }, REST_MS);
  };
  useEffect(() => () => clearTimeout(report.current), []);

  /** A single child counts itself, without the room next to it. */
  const content = () => (inside.current?.childElementCount === 1 ? (inside.current.firstElementChild as HTMLElement) : inside.current);
  const mass = (): Mass => ({
    width: outside.current?.clientWidth ?? 0,
    height: outside.current?.clientHeight ?? 0,
    contentWidth: content()?.offsetWidth ?? 0,
    contentHeight: content()?.offsetHeight ?? 0,
  });
  const view = (s: View): View => (s.z === 0 ? { z: clamp(limits(0, "fit", mass0 ?? mass()).max, 0, g.max), x: 0, y: 0 } : s.z >= g.min && s.z <= g.max ? s : zoomTo(s, s.z, { x: 0, y: 0 }, mass0 ?? mass(), g));
  const now = () => view(status.current);
  useLayoutEffect(() => {
    const measure = () => setMass0(mass());
    const b = new ResizeObserver(measure);
    b.observe(outside.current!);
    const i = content();
    if (i) b.observe(i);
    measure();
    return () => b.disconnect();
  }, []);
  /** Point in the window → distance from the center of the area. */
  const fromCenter = (x: number, y: number) => {
    const r = outside.current!.getBoundingClientRect();
    return { x: x - r.left - r.width / 2, y: y - r.top - r.height / 2 };
  };
  const zoomeAt = (factor: number, at = { x: 0, y: 0 }) => set(zoomTo(now(), now().z * factor, at, mass(), g));

  // The app sets the zoom; an echo of our own message does not disturb while the finger is already further.
  useEffect(() => {
    if (p.zoom === undefined) return;
    const i = p.zoom === "fit" ? -1 : reported.current.indexOf(p.zoom);
    if (i >= 0) reported.current = reported.current.slice(i + 1);
    else setA((status.current = initialView(p.zoom)));
  }, [p.zoom]);

  // React listens to the mouse wheel only passively; but here scrolling and zooming of the page must not happen.
  const onWheel = useRef<(e: WheelEvent) => void>(undefined);
  onWheel.current = (e) => {
    e.preventDefault();
    const rows = e.deltaMode === 1 ? 16 : 1;
    // Pinching on the touchpad arrives as the wheel with Ctrl and small steps.
    zoomeAt(Math.exp(-clamp(e.deltaY * rows, -120, 120) * (e.ctrlKey ? 0.01 : 0.002)), fromCenter(e.clientX, e.clientY));
  };
  useEffect(() => {
    const el = root.current!;
    const h = (e: WheelEvent) => onWheel.current?.(e);
    el.addEventListener("wheel", h, { passive: false });
    // Keys should work without a click before.
    if (!document.activeElement || document.activeElement === document.body) el.focus({ preventScroll: true });
    return () => el.removeEventListener("wheel", h);
  }, []);

  const button = (e: { target: EventTarget }) => (e.target as Element).closest(".gp-zoom__strip button") !== null;

  const down = (e: PointerEvent) => {
    if (button(e) || (e.pointerType === "mouse" && e.button !== 0)) return;
    if (finger.current.size === 0) {
      moved.current = false;
      start.current = { x: e.clientX, y: e.clientY };
    } else moved.current = true;
    finger.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const drag = (e: PointerEvent) => {
    const f = finger.current;
    const old = f.get(e.pointerId);
    if (!old) return;
    const fresh = { x: e.clientX, y: e.clientY };
    if (f.size === 1 && !moved.current) {
      if (Math.hypot(fresh.x - start.current.x, fresh.y - start.current.y) < JITTER) return;
      moved.current = true;
    }
    // Capture only now: that way a mere click keeps its target.
    if (!root.current!.hasPointerCapture(e.pointerId)) root.current!.setPointerCapture(e.pointerId);
    const other = [...f].find(([id]) => id !== e.pointerId)?.[1];
    f.set(e.pointerId, fresh);
    if (!other) {
      const s = now();
      set(zoomTo({ ...s, x: s.x + fresh.x - old.x, y: s.y + fresh.y - old.y }, s.z, { x: 0, y: 0 }, mass(), g));
      return;
    }
    if (f.size > 2) return;
    const width = (q: { x: number; y: number }) => Math.max(1, Math.hypot(q.x - other.x, q.y - other.y));
    const center = (q: { x: number; y: number }) => fromCenter((q.x + other.x) / 2, (q.y + other.y) / 2);
    const [before, afterwards] = [center(old), center(fresh)];
    const s = now();
    set(zoomTo({ ...s, x: s.x + afterwards.x - before.x, y: s.y + afterwards.y - before.y }, (s.z * width(fresh)) / width(old), afterwards, mass(), g));
  };
  const up = (e: PointerEvent) => finger.current.delete(e.pointerId);

  const click = () => {
    if (p.onClick) rt.emitHandler((p.onClick as Handler).$handler, {});
  };
  const keypress = (e: KeyboardEvent) => {
    if (button(e) && (e.key === "Enter" || e.key === " ")) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "+" || e.key === "=") zoomeAt(LEVEL);
    else if (e.key === "-") zoomeAt(1 / LEVEL);
    else if (e.key === "0") set({ z: clamp(1, g.min, g.max), x: 0, y: 0 });
    else if (p.onClick && (e.key === "Escape" || e.key === "Enter")) click();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const shown = view(a);
  /** The content extends beyond the sides: dragging moves it, otherwise there is room for swiping (D-072). */
  const wider = !!mass0 && mass0.contentWidth * shown.z > mass0.width + 1;
  return (
    <div
      ref={root}
      className={`gp-zoom${p.onClick ? " is-clickable" : ""}${wider ? " is-wider" : ""}`}
      style={style}
      tabIndex={0}
      onPointerDown={down}
      onPointerMove={drag}
      onPointerUp={up}
      onPointerCancel={up}
      onClick={(e) => !button(e) && !moved.current && click()}
      onKeyDown={keypress}
    >
      <div ref={outside} className="gp-zoom__surface">
        <div ref={inside} className="gp-zoom__content" style={{ transform: `translate(${shown.x}px, ${shown.y}px) scale(${shown.z})` }}>
          {children}
        </div>
      </div>
      <div className="gp-zoom__strip">
        <button type="button" className="gp-button gp-button--secondary gp-button--icon" aria-label="Zoom out" disabled={shown.z <= g.min} onClick={() => zoomeAt(1 / LEVEL)}>
          <IconGlyph name="minus" />
        </button>
        <button type="button" className="gp-button gp-button--secondary gp-button--icon" aria-label="Zoom in" disabled={shown.z >= g.max} onClick={() => zoomeAt(LEVEL)}>
          <IconGlyph name="plus" />
        </button>
      </div>
    </div>
  );
}
