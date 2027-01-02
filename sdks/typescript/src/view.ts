// Default view for charts (D-021, D-047): zooming with the mouse wheel or two fingers, moving by dragging, double
// click resets – within the limits the app sets.
//
// The host never changes the view itself; it only reports gestures (onViewGesture).
// This class computes the new view from them. For behavior of your own, make a subclass and override onWheel, onPinch,
// onDrag or onReset.
//
// The same calculation is in the Python SDK (view.py); conformance/trend-view.json checks both with the same cases.

export type Range = [number, number];

/**
 * Limits of an axis:
 * - undefined: free,
 * - "data": only where there is data at the moment,
 * - { min: [a, b], max: [c, d] }: the left/lower edge lies in [a, b], the right/upper one in [c, d]; null = open.
 *   Example spectrum
 *   { min: [0, 24000], max: [0, 24000] }; y from 0, open at the top: { min: [0, 0] }.
 */
export type Bounds = undefined | "data" | { min?: [number | null, number | null]; max?: [number | null, number | null] };

interface Point {
  x: number;
  y: number;
}

/** Gesture as the host reports it (see the specification, TrendProps.onViewGesture). */
export interface ViewGesture {
  kind: "wheel" | "pinch" | "drag" | "reset";
  phase?: "start" | "move" | "end";
  area: "plot" | "x-axis" | "y-axis";
  pixel: { x: number; y: number };
  value: { x: number; y: number };
  plot: { width: number; height: number };
  view: { x: Range; y: Range };
  data: { x: Range | null; y: Range | null };
  wheel?: number;
  /** Only pinch: position of the two fingers (pixels in the plot area); `pixel` is their center. */
  fingers?: [Point, Point];
  start?: { fingers?: [Point, Point]; pixel: { x: number; y: number }; value: { x: number; y: number }; view: { x: Range; y: Range } };
  paused?: boolean;
}

export interface TrendViewOptions {
  /** Which axes can be zoomed/moved and what the wheel moves over the plot area. */
  zoom?: { x?: boolean; y?: boolean; plot?: "x" | "y" | "xy" };
  xBounds?: Bounds;
  yBounds?: Bounds;
  /** Initial view (missing = all data, or automatic). */
  xView?: Range;
  yView?: Range;
  /** Width: the right side is always the end of the data; only the width is zoomed. */
  xFollow?: number;
  /**
   * Zoom and move freely even while it is running (e.g. a recording that grows); then the view no longer follows
   * the end – until you move/zoom to the end or double click.
   */
  xFollowFree?: boolean;
  /** Zoom per notch of the mouse wheel. */
  factor?: number;
}

type Limits = [number | null, number | null, number | null, number | null];
type Axis = "x" | "y";

/** Two fingers: how many pixels their distance must change in one direction until the axis joins in. */
const PINCH_FROM = 12;
/** Dampens the direction in which the fingers are close together (otherwise a tremble zooms enormously). */
const PINCH_QUIET = 48;

/** View of a Trend: pass it to Trend({ ..., view }). */
export class TrendView {
  zoomX: boolean;
  zoomY: boolean;
  plot: string;
  xBounds: Bounds;
  yBounds: Bounds;
  factor: number;
  x: Range | null;
  y: Range | null;
  follow: number | null;
  followFree: boolean;
  private readonly startValues: [Range | null, Range | null, number | null];
  /** Fixed x range while (with follow) the end is not being followed. */
  private fixedX: Range | null = null;
  /** Running two-finger gesture: width at the start (if it follows the end), axes that have already joined in. */
  private pinch: { width: number | null; axes: Set<Axis> } | null = null;

  constructor(o: TrendViewOptions = {}) {
    this.zoomX = o.zoom?.x ?? true;
    this.zoomY = o.zoom?.y ?? false;
    this.plot = o.zoom?.plot ?? "x";
    this.xBounds = o.xBounds;
    this.yBounds = o.yBounds;
    this.factor = o.factor ?? 1.2;
    this.x = o.xView ?? null;
    this.y = o.yView ?? null;
    this.follow = o.xFollow ?? null;
    this.followFree = o.xFollowFree ?? false;
    this.startValues = [this.x, this.y, this.follow];
  }

  // --- for Trend ---------------------------------------------------------------
  /** xView/yView for the Trend (Trend calls this itself). */
  props(paused = false): { xView?: object; yView?: object } {
    if (!paused && !this.followFree) this.fixedX = null;
    const out: { xView?: object; yView?: object } = {};
    if (this.follow !== null && this.fixedX === null) {
      out.xView = { width: this.follow, anchor: "end" };
    } else {
      const x = this.follow !== null ? this.fixedX : this.x;
      if (x !== null) out.xView = { min: x[0], max: x[1] };
    }
    if (this.y !== null) out.yView = { min: this.y[0], max: this.y[1] };
    return out;
  }

  /** Process a gesture of the host (handler for onViewGesture). */
  handle(e: ViewGesture): void {
    if (e.kind === "wheel") this.onWheel(e);
    else if (e.kind === "pinch") this.onPinch(e);
    else if (e.kind === "drag") this.onDrag(e);
    else if (e.kind === "reset") this.onReset(e);
  }

  // --- can be overridden -------------------------------------------------------
  onWheel(e: ViewGesture): void {
    const f = this.factor ** Number(e.wheel);
    for (const axis of this.axes(e.area)) {
      const v = e.value[axis];
      const [a, b] = e.view[axis];
      if (axis === "x" && this.follows() && (this.followFree || !e.paused)) {
        const limit = span(this.bounds("x", e));
        let width = this.follow! * f;
        if (limit !== null) width = Math.min(width, limit);
        if (width > 0) this.follow = width;
        continue;
      }
      const fresh = clampZoom([v - (v - a) * f, v + (b - v) * f], this.bounds(axis, e));
      if (fresh !== null) this.set(axis, fresh, e);
    }
  }

  /**
   * Two fingers: x and y are computed separately, depending on how far the fingers move apart in that direction.
   * Where on the chart does not matter (unlike the mouse wheel); axes that may not be zoomed stay put.
   */
  onPinch(e: ViewGesture): void {
    const start = e.start;
    if (e.phase === "start" || this.pinch === null) {
      const follows = this.follows() && (this.followFree || !e.paused);
      this.pinch = { width: follows ? this.follow : null, axes: new Set() };
    }
    const p = this.pinch;
    if (e.phase !== "start" && start?.fingers && e.fingers) {
      for (const axis of ["x", "y"] as const) {
        if (!(axis === "x" ? this.zoomX : this.zoomY)) continue;
        const before = Math.abs(start.fingers[0][axis] - start.fingers[1][axis]);
        const change = Math.abs(e.fingers[0][axis] - e.fingers[1][axis]) - before;
        const now = before + Math.sign(change) * Math.max(0, Math.abs(change) - PINCH_FROM);
        if (now !== before) p.axes.add(axis);
        if (!p.axes.has(axis)) continue;
        const f = Math.hypot(before, PINCH_QUIET) / Math.hypot(now, PINCH_QUIET);
        if (axis === "x" && p.width !== null) {
          this.follow = Math.min(p.width * f, span(this.bounds("x", e)) ?? Infinity);
          continue;
        }
        // The value between the fingers stays between the fingers.
        const [a, b] = start.view[axis];
        const size = (axis === "x" ? e.plot.width : e.plot.height) || 1;
        const moved = (e.pixel[axis] - start.pixel[axis]) / size;
        const v = start.value[axis];
        const t = (v - a) / (b - a) + (axis === "x" ? moved : -moved);
        const width = (b - a) * f;
        this.set(axis, clampPan([v - t * width, v + (1 - t) * width], this.bounds(axis, e)), e);
      }
    }
    if (e.phase === "end") this.pinch = null;
  }

  onDrag(e: ViewGesture): void {
    if (e.phase !== "move" && e.phase !== "end") return;
    const start = e.start!;
    for (const axis of this.axes(e.area)) {
      if (axis === "x" && this.follows() && !e.paused && !this.followFree) continue; // running: the end stays on the right
      const [a, b] = start.view[axis];
      const size = (axis === "x" ? e.plot.width : e.plot.height) || 1;
      const delta = ((e.pixel[axis] - start.pixel[axis]) / size) * (b - a);
      // The content follows the mouse: dragging right shows more of the left; dragging down shows more of the top
      // (pixels count downwards).
      const shift = axis === "x" ? -delta : delta;
      this.set(axis, clampPan([a + shift, b + shift], this.bounds(axis, e)), e);
    }
  }

  onReset(_e: ViewGesture): void {
    [this.x, this.y, this.follow] = this.startValues;
    this.fixedX = null;
  }

  // --- Helpers -------------------------------------------------------------------
  /** Which axes a gesture in `area` moves. */
  axes(area: string): Axis[] {
    const wanted = area === "x-axis" ? "x" : area === "y-axis" ? "y" : this.plot;
    return (["x", "y"] as const).filter((a) => wanted.includes(a) && (a === "x" ? this.zoomX : this.zoomY));
  }

  /** Is the view currently following the end of the data? */
  private follows(): boolean {
    return this.follow !== null && this.fixedX === null;
  }

  private set(axis: Axis, r: Range, e: ViewGesture) {
    if (axis === "y") this.y = r;
    else if (this.follow !== null) {
      const end = e.data?.x?.[1];
      if (this.followFree && end !== undefined && r[1] >= end - 1e-9 * (r[1] - r[0])) {
        // Moved/zoomed to the end: follow the end again.
        this.follow = r[1] - r[0];
        this.fixedX = null;
      } else {
        this.fixedX = r;
      }
    } else this.x = r;
  }

  private bounds(axis: Axis, e: ViewGesture): Limits {
    const b = axis === "x" ? this.xBounds : this.yBounds;
    if (b === "data") {
      const d = e.data?.[axis];
      return d ? [d[0], d[1], d[0], d[1]] : [null, null, null, null];
    }
    if (b) {
      const lo = b.min ?? [null, null];
      const hi = b.max ?? [null, null];
      return [lo[0], lo[1], hi[0], hi[1]];
    }
    return [null, null, null, null];
  }
}

function clip(v: number, lo: number | null, hi: number | null): number {
  if (lo !== null && v < lo) v = lo;
  if (hi !== null && v > hi) v = hi;
  return v;
}

function span(g: Limits): number | null {
  return g[0] === null || g[3] === null ? null : g[3] - g[0];
}

/** Each edge into its limits; too narrow or reversed → no change. */
function clampZoom(r: Range, g: Limits): Range | null {
  const a = clip(r[0], g[0], g[1]);
  const b = clip(r[1], g[2], g[3]);
  return b > a ? [a, b] : null;
}

/** Move, keeping the width: as far as possible, but not beyond the limits. */
function clampPan(r: Range, g: Limits): Range {
  const [a, b] = r;
  const lo = Math.max(-Infinity, ...(g[0] === null ? [] : [g[0] - a]), ...(g[2] === null ? [] : [g[2] - b]));
  const hi = Math.min(Infinity, ...(g[1] === null ? [] : [g[1] - a]), ...(g[3] === null ? [] : [g[3] - b]));
  if (lo > hi) return clampZoom(r, g) ?? r; // does not fit: limit as when zooming
  const s = Math.min(Math.max(0, lo), hi);
  return [a + s, b + s];
}
