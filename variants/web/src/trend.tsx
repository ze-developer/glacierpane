// Trend: line chart over numbers or days (web backend).
//
// Lines (series) and points are objects with events. The host only reports what the user does (hover, click, drag – in
// data values); it never moves a point itself. What follows from that is decided by the app, which sends new values.
// While dragging, the axes stay fixed so that the mouse does not “run away” when the value range changes.
//
// Live lines (`live`, D-020) come from a buffer: they are drawn on a canvas above the SVG, at most once per frame, and
// with many points they are condensed to screen columns (minimum/maximum per column).
import type { Handler, TrendPointRef, TrendProps, TrendSeries } from "@glacierpane/protocol";
import { type PointerEvent as ReactPointerEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ViewProps } from "./components.tsx";
import { useRuntime } from "./context.ts";
import { isoToMs, msToIso } from "./dates.ts";
import { type LiveMessage, type BufferSubscription, subscribeBuffer, type View } from "./buffer.ts";
import { color, styleToCss } from "./style.ts";

const DAY = 86_400_000;
const DRAG_THRESHOLD = 3;
const cls = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

/** Round step (1, 2, 5 × 10ⁿ) for about `count` sections. */
export function niceStep(range: number, count: number): number {
  const raw = range / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}

/** Value range with round limits and ticks. */
export function niceDomain(min: number, max: number, count: number): { lo: number; hi: number; ticks: number[] } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { lo: 0, hi: 1, ticks: [0, 1] };
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1;
    min -= pad;
    max += pad;
  }
  const step = niceStep(max - min, count);
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let t = lo; t <= hi + step / 2; t += step) ticks.push(Number(t.toFixed(10)));
  return { lo, hi, ticks };
}

interface Domain {
  x: [number, number];
  y: [number, number];
  yTicks: number[];
}

/** Id that changes as soon as a live line shows another buffer. */
const liveKey = (series: TrendSeries[]) =>
  series
    .filter((s) => s.live)
    .map((s) => `${s.id}=${s.live!.$buffer}|${s.liveLast ?? 0}`)
    .join(",");

/**
 * Holds the newest states of the live lines. Redrawn at most once per frame. The component sets the view (x range,
 * width) and whether it is paused on every draw via `setView`.
 */
function useLive(series: TrendSeries[], report: (code: "buffer-busy" | "buffer-unavailable", text: string) => void) {
  const data = useRef(new Map<string, LiveMessage>());
  const subscriptions = useRef(new Map<string, BufferSubscription>());
  // Report each error of a line to the app only once, until data arrives again.
  const reported = useRef(new Map<string, string>());
  const [version, setVersion] = useState(0);
  const key = liveKey(series);
  useEffect(() => {
    let frame = 0;
    const plan = () => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        setVersion((v) => v + 1);
      });
    };
    data.current.clear();
    for (const s of series) {
      if (!s.live) continue;
      const id = s.id;
      const name = s.live.$buffer;
      subscriptions.current.set(
        id,
        subscribeBuffer(name, s.liveLast ?? 0, (m) => {
          // An error after valid data leaves the last state in place.
          const old = data.current.get(id);
          data.current.set(id, m.status ? m : { ...old, error: m.error, code: m.code });
          if (m.status) reported.current.delete(id);
          else if (m.code && reported.current.get(id) !== m.code) {
            reported.current.set(id, m.code);
            report(m.code, `Trend line "${id}", buffer "${name}": ${m.error}`);
          }
          plan();
        }),
      );
    }
    const mine = subscriptions.current;
    return () => {
      for (const a of mine.values()) a.end();
      mine.clear();
      if (frame) cancelAnimationFrame(frame);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const setView = (visible: View, halted: boolean) => {
    for (const a of subscriptions.current.values()) a.set(visible, halted);
  };
  return { live: data.current, version, key, setView };
}

/** Range [min, max] over numbers; null if there are none. */
function area(values: Iterable<number>): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (Number.isNaN(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return lo <= hi ? [lo, hi] : null;
}

interface ViewDrag {
  pointerId: number;
  startX: number;
  startY: number;
  started: boolean;
  frame: number;
  start: object;
  last: PointerEvent | null;
  area: "plot" | "x-axis" | "y-axis";
}

/** Two fingers on the chart (zoom, D-047). */
interface Pinch {
  ids: [number, number];
  places: Map<number, { clientX: number; clientY: number }>;
  frame: number;
  start: object;
  area: ViewDrag["area"];
}

interface DragState {
  ref: TrendPointRef;
  pointerId: number;
  startX: number;
  startY: number;
  started: boolean;
  frame: number;
  last: { x: number | string; y: number } | null;
}

export function Trend({ node }: ViewProps) {
  const p = node.props as unknown as TrendProps;
  const rt = useRuntime();
  const emit = (h: Handler | undefined, payload: object) => h && rt.emitHandler(h.$handler, payload);
  const isDate = p.xKind === "date";
  const { live, version, key, setView } = useLive(p.series, (code, message) => rt.reportError({ code, message }));
  const paused = p.paused === true;
  const hasLive = key !== "";

  const boxRef = useRef<HTMLDivElement>(null);
  const clipId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 600, h: 300 });
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fmtY = useMemo(
    () => new Intl.NumberFormat(undefined, { minimumFractionDigits: p.decimals ?? 0, maximumFractionDigits: p.decimals ?? 2 }),
    [p.decimals],
  );
  const fmtDateShort = useMemo(() => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "numeric", timeZone: "UTC" }), []);
  const fmtDateLong = useMemo(
    () => new Intl.DateTimeFormat(undefined, { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }),
    [],
  );
  const toNum = (x: number | string) => (typeof x === "string" ? isoToMs(x) : x);
  const fmtX = (x: number | string) => (isDate ? fmtDateLong.format(toNum(x)) : fmtY.format(toNum(x)));

  // --- Value range (frozen while dragging) ------------------------------------
  const plotH0 = Math.max(40, size.h - 40);
  const liveY = useRef({ key: "", lo: 0, hi: 0 });
  // Existing data: live lines report their whole range too (not only the visible part).
  const dataX = useMemo(() => {
    const xs: number[] = [];
    for (const s of p.series) {
      const st = s.live ? live.get(s.id)?.status : undefined;
      if (st && !Number.isNaN(st.xStart)) xs.push(st.xStart, st.xEnd);
      for (const pt of s.points ?? []) xs.push(toNum(pt.x));
    }
    return area(xs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.series, version, key]);
  // End of the live data (for a view that “follows the end”).
  const liveEnd = useMemo(() => {
    const xs = p.series.flatMap((s) => {
      const st = s.live ? live.get(s.id)?.status : undefined;
      return st && !Number.isNaN(st.xEnd) ? [st.xEnd] : [];
    });
    return xs.length ? Math.max(...xs) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.series, version, key]);

  const xView = isDate ? undefined : p.xView;
  const follows = xView !== undefined && "anchor" in xView;

  const computed: Domain = useMemo(() => {
    // --- x: view of the app, otherwise fixed limits, otherwise all data
    let xMin: number;
    let xMax: number;
    if (xView && "anchor" in xView) {
      const end = liveEnd ?? dataX?.[1] ?? xView.width;
      // Never before the start of the data: as long as there is less than the width, the view is narrower.
      [xMin, xMax] = [Math.max(end - xView.width, dataX?.[0] ?? -Infinity), end];
    } else if (xView) {
      [xMin, xMax] = [xView.min, xView.max];
    } else {
      xMin = (!isDate ? p.xMin : undefined) ?? dataX?.[0] ?? 0;
      xMax = (!isDate ? p.xMax : undefined) ?? dataX?.[1] ?? 1;
    }
    if (!(xMax > xMin)) [xMin, xMax] = [xMin - (isDate ? DAY : 1), xMax + (isDate ? DAY : 1)];

    // --- y: view of the app, otherwise automatic from the visible values
    if (p.yView) {
      const y = niceDomain(p.yView.min, p.yView.max, Math.max(2, Math.round(plotH0 / 56)));
      const [lo, hi] = [p.yView.min, p.yView.max];
      return { x: [xMin, xMax], y: [lo, hi], yTicks: y.ticks.filter((t) => t >= lo - 1e-9 && t <= hi + 1e-9) };
    }
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const s of p.series) {
      const st = s.live ? live.get(s.id)?.status : undefined;
      if (st) {
        const w = st.values;
        for (let i = 1; i < w.length; i += 2) {
          const y = w[i]!;
          if (y < yMin) yMin = y;
          if (y > yMax) yMax = y;
        }
      }
      for (const pt of s.points ?? []) {
        if (pt.y === null) continue;
        const x = toNum(pt.x);
        if (xView && (x < xMin || x > xMax)) continue;
        yMin = Math.min(yMin, pt.y);
        yMax = Math.max(yMax, pt.y);
      }
    }
    // Live: the automatic y axis only grows, so that it does not jump with every frame.
    if (hasLive && Number.isFinite(yMin)) {
      const g = liveY.current;
      if (g.key === key) {
        yMin = Math.min(yMin, g.lo);
        yMax = Math.max(yMax, g.hi);
      }
      liveY.current = { key: key, lo: yMin, hi: yMax };
    }
    const y = niceDomain(p.yMin ?? yMin, p.yMax ?? yMax, Math.max(2, Math.round(plotH0 / 56)));
    const lo = p.yMin ?? y.lo;
    const hi = p.yMax ?? y.hi;
    return { x: [xMin, xMax], y: [lo, hi], yTicks: y.ticks.filter((t) => t >= lo - 1e-9 && t <= hi + 1e-9) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.series, p.xMin, p.xMax, p.yMin, p.yMax, p.xView, p.yView, isDate, plotH0, version, key, dataX, liveEnd]);
  const [frozen, setFrozen] = useState<Domain | null>(null);
  const domain = frozen ?? computed;

  // --- Geometry ---------------------------------------------------------------
  const labelW = Math.max(...domain.yTicks.map((t) => fmtY.format(t).length), 1) * 7 + 14;
  const m = { top: 10, right: 16, bottom: 26, left: labelW };
  const pw = Math.max(10, size.w - m.left - m.right);
  const ph = Math.max(10, size.h - m.top - m.bottom);
  const inset = 8; // Do not cut off points at the edge
  const sx = (x: number) => m.left + inset + ((x - domain.x[0]) / (domain.x[1] - domain.x[0] || 1)) * (pw - 2 * inset);
  const sy = (y: number) => m.top + ph - ((y - domain.y[0]) / (domain.y[1] - domain.y[0] || 1)) * ph;
  const invX = (px: number) => domain.x[0] + ((px - m.left - inset) / (pw - 2 * inset)) * (domain.x[1] - domain.x[0]);
  const invY = (py: number) => domain.y[0] + ((m.top + ph - py) / ph) * (domain.y[1] - domain.y[0]);

  // Which part the native reader should deliver: the visible x range, as wide as the plot area.
  // Without a view of the app: all data (edge = null), otherwise the axis would stick to the data.
  const viewWidth = Math.max(1, Math.round(pw));
  useLayoutEffect(() => {
    if (!hasLive) return;
    let visible: View;
    if (xView && "anchor" in xView) {
      // The end is known only after fetching: fetch a bit more to the left.
      visible = { x0: liveEnd === null ? null : liveEnd - xView.width * 1.25, x1: null, columns: viewWidth };
    } else if (xView) {
      visible = { x0: xView.min, x1: xView.max, columns: viewWidth };
    } else {
      visible = { x0: null, x1: null, columns: viewWidth };
    }
    setView(visible, paused);
  });

  const xTicks = useMemo(() => {
    const [a, b] = domain.x;
    const count = Math.max(2, Math.floor(pw / 90));
    if (isDate) {
      const days = (b - a) / DAY;
      const steps = [1, 2, 7, 14, 30, 61, 91, 182, 365];
      const step = (steps.find((s) => days / s <= count) ?? 365) * DAY;
      const out: number[] = [];
      for (let t = a; t <= b + 1; t += step) out.push(t);
      return out;
    }
    const step = niceStep(b - a, count);
    const out: number[] = [];
    for (let t = Math.ceil(a / step) * step; t <= b + step / 1e6; t += step) out.push(Number(t.toFixed(10)));
    return out;
  }, [domain.x, pw, isDate]);

  // Decimal places of the x labels from the step, so that neighboring ticks never have the same name.
  const xTickStep = xTicks.length > 1 ? xTicks[1]! - xTicks[0]! : 1;
  const xTickDecimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(xTickStep) - 1e-9)));
  const fmtXTick = useMemo(
    () => new Intl.NumberFormat(undefined, { minimumFractionDigits: xTickDecimals, maximumFractionDigits: xTickDecimals }),
    [xTickDecimals],
  );

  const seriesColor = (i: number) => {
    const c = p.series[i]?.color;
    return c ? color(c) : `var(--gp-chart-${(i % 8) + 1})`;
  };

  // --- Interaction ------------------------------------------------------------
  const [hover, setHover] = useState<TrendPointRef | null>(null);
  const [hoverSeries, setHoverSeries] = useState<string | null>(null);
  const drag = useRef<DragState | null>(null);
  const [dragging, setDragging] = useState(false);

  const pointAt = (ref: TrendPointRef) => p.series.find((s) => s.id === ref.series)?.points?.[ref.index];
  const pointPayload = (ref: TrendPointRef) => {
    const pt = pointAt(ref);
    return { series: ref.series, index: ref.index, x: pt?.x ?? null, y: pt?.y ?? null };
  };

  const pointerData = (e: ReactPointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    const x = invX(e.clientX - r.left);
    const y = invY(e.clientY - r.top);
    return { x: isDate ? msToIso(Math.round(x / DAY) * DAY) : x, y };
  };

  const onPointEnter = (ref: TrendPointRef) => {
    if (drag.current) return;
    setHover(ref);
    emit(p.onPointHover, pointPayload(ref));
  };
  const onPointLeave = () => {
    if (drag.current) return;
    setHover(null);
    emit(p.onPointHover, { series: null, index: null });
  };

  const onPointDown = (e: ReactPointerEvent, ref: TrendPointRef) => {
    if (e.button !== 0) return;
    if (viewDrag.current || pinch.current) return; // second finger: belongs to zooming
    e.preventDefault();
    e.stopPropagation();
    svgRef.current?.setPointerCapture(e.pointerId);
    drag.current = { ref, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, started: false, frame: 0, last: null };
  };

  const onSvgMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId || !p.onPointDrag) return;
    if (!d.started) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
      d.started = true;
      setFrozen(domain);
      setDragging(true);
      emit(p.onPointDrag, { phase: "start", ...d.ref, ...pointerData(e) });
    }
    d.last = pointerData(e);
    // At most one "move" per frame.
    if (!d.frame) {
      d.frame = requestAnimationFrame(() => {
        d.frame = 0;
        if (drag.current === d && d.last) emit(p.onPointDrag, { phase: "move", ...d.ref, ...d.last });
      });
    }
  };

  const endDrag = (e: ReactPointerEvent, cancelled = false) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    drag.current = null;
    if (d.frame) cancelAnimationFrame(d.frame);
    svgRef.current?.releasePointerCapture(e.pointerId);
    if (d.started) {
      emit(p.onPointDrag, { phase: "end", ...d.ref, ...(d.last ?? pointerData(e)) });
      setFrozen(null);
      setDragging(false);
    } else if (!cancelled) {
      emit(p.onPointClick, pointPayload(d.ref));
    }
  };

  // --- View: mouse wheel, dragging, two fingers, double click (D-021) ------------------------
  // The host does not change the view itself; it reports the gesture with everything the app needs for the
  // calculation, and then shows what the app sends as xView/yView.
  const viewEnabled = p.onViewGesture !== undefined && !isDate;
  const viewDrag = useRef<ViewDrag | null>(null);
  const [draggingView, setDraggingView] = useState(false);

  const areaAt = (px: number, py: number): ViewDrag["area"] | null => {
    if (px >= m.left && px <= m.left + pw && py >= m.top && py <= m.top + ph) return "plot";
    if (px < m.left && py >= m.top && py <= m.top + ph) return "y-axis";
    if (py > m.top + ph && px >= m.left && px <= m.left + pw) return "x-axis";
    return null;
  };
  const dataY = () => {
    const ys: number[] = [];
    for (const s of p.series) {
      const st = s.live ? live.get(s.id)?.status : undefined;
      if (st) for (let i = 1; i < st.values.length; i += 2) ys.push(st.values[i]!);
      for (const pt of s.points ?? []) if (pt.y !== null) ys.push(pt.y);
    }
    return area(ys);
  };
  const location = (clientX: number, clientY: number) => {
    const r = svgRef.current!.getBoundingClientRect();
    const px = clientX - r.left;
    const py = clientY - r.top;
    return {
      pixel: { x: px - m.left, y: py - m.top },
      value: { x: invX(px), y: invY(py) },
    };
  };
  const viewPayload = (clientX: number, clientY: number, area: ViewDrag["area"]) => ({
    area,
    ...location(clientX, clientY),
    plot: { width: pw, height: ph },
    view: { x: domain.x, y: domain.y },
    data: { x: dataX, y: dataY() },
    paused,
  });
  // Current values for the wheel listener (which is registered once).
  const viewRef = useRef({ viewPayload, areaAt, viewEnabled, handler: p.onViewGesture });
  viewRef.current = { viewPayload, areaAt, viewEnabled, handler: p.onViewGesture };
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      const a = viewRef.current;
      if (!a.viewEnabled || !a.handler) return;
      const r = svg.getBoundingClientRect();
      const area = a.areaAt(e.clientX - r.left, e.clientY - r.top);
      if (!area) return;
      e.preventDefault();
      // In notches: pixels (100 per notch), lines (3 per notch) or pages.
      const notch = e.deltaMode === 1 ? e.deltaY / 3 : e.deltaMode === 2 ? e.deltaY : e.deltaY / 100;
      if (notch === 0) return;
      rt.emitHandler(a.handler.$handler, { kind: "wheel", wheel: notch, ...a.viewPayload(e.clientX, e.clientY, area) });
    };
    // passive: false – otherwise the wheel may not keep the page from scrolling.
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [rt]);

  // Two fingers: the second one ends the drag with the first and starts the zoom.
  const pinch = useRef<Pinch | null>(null);
  const pinchPayload = (z: Pinch) => {
    const [a, b] = z.ids.map((id) => z.places.get(id)!) as [{ clientX: number; clientY: number }, { clientX: number; clientY: number }];
    return {
      ...viewPayload((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2, z.area),
      fingers: [location(a.clientX, a.clientY).pixel, location(b.clientX, b.clientY).pixel],
    };
  };
  const beginPinch = (e: ReactPointerEvent): boolean => {
    const d = viewDrag.current;
    if (pinch.current) return true; // third finger: nothing
    if (!d || e.pointerType !== "touch" || d.pointerId === e.pointerId) return false;
    const first = d.last ?? { clientX: d.startX, clientY: d.startY };
    finishDrag(d, first.clientX, first.clientY);
    svgRef.current?.setPointerCapture(e.pointerId);
    const z: Pinch = {
      ids: [d.pointerId, e.pointerId],
      places: new Map([
        [d.pointerId, { clientX: first.clientX, clientY: first.clientY }],
        [e.pointerId, { clientX: e.clientX, clientY: e.clientY }],
      ]),
      frame: 0,
      start: {},
      area: d.area,
    };
    pinch.current = z;
    const payload = pinchPayload(z);
    z.start = (({ pixel, value, view, fingers }) => ({ pixel, value, view, fingers }))(payload);
    emit(p.onViewGesture, { kind: "pinch", phase: "start", start: z.start, ...payload });
    return true;
  };
  const onPinchMove = (e: ReactPointerEvent) => {
    const z = pinch.current;
    if (!z?.places.has(e.pointerId)) return;
    z.places.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
    if (!z.frame) {
      z.frame = requestAnimationFrame(() => {
        z.frame = 0;
        if (pinch.current === z) emit(viewRef.current.handler, { kind: "pinch", phase: "move", start: z.start, ...pinchPayload(z) });
      });
    }
  };
  const pinchEnd = (e: ReactPointerEvent) => {
    const z = pinch.current;
    if (!z?.places.has(e.pointerId)) return;
    pinch.current = null;
    if (z.frame) cancelAnimationFrame(z.frame);
    emit(p.onViewGesture, { kind: "pinch", phase: "end", start: z.start, ...pinchPayload(z) });
  };

  const onSvgDown = (e: ReactPointerEvent) => {
    if (!viewEnabled || e.button !== 0) return;
    if (beginPinch(e)) return;
    const r = svgRef.current!.getBoundingClientRect();
    const area = areaAt(e.clientX - r.left, e.clientY - r.top);
    if (!area) return;
    e.preventDefault();
    svgRef.current?.setPointerCapture(e.pointerId);
    viewDrag.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      started: false,
      frame: 0,
      start: (({ pixel, value, view }) => ({ pixel, value, view }))(viewPayload(e.clientX, e.clientY, area)),
      last: null,
      area,
    };
  };
  const onViewMove = (e: ReactPointerEvent) => {
    const d = viewDrag.current;
    if (!d || e.pointerId !== d.pointerId || !p.onViewGesture) return;
    if (!d.started) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
      d.started = true;
      setDraggingView(true);
      emit(p.onViewGesture, { kind: "drag", phase: "start", start: d.start, ...viewPayload(d.startX, d.startY, d.area) });
    }
    d.last = e.nativeEvent;
    // At most one "move" per frame.
    if (!d.frame) {
      d.frame = requestAnimationFrame(() => {
        d.frame = 0;
        const l = d.last;
        if (viewDrag.current === d && l)
          emit(p.onViewGesture, { kind: "drag", phase: "move", start: d.start, ...viewPayload(l.clientX, l.clientY, d.area) });
      });
    }
  };
  const viewEnd = (e: ReactPointerEvent) => {
    const d = viewDrag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    svgRef.current?.releasePointerCapture(e.pointerId);
    finishDrag(d, e.clientX, e.clientY);
  };
  const finishDrag = (d: ViewDrag, clientX: number, clientY: number) => {
    viewDrag.current = null;
    if (d.frame) cancelAnimationFrame(d.frame);
    if (d.started) {
      emit(p.onViewGesture, { kind: "drag", phase: "end", start: d.start, ...viewPayload(clientX, clientY, d.area) });
      setDraggingView(false);
    }
  };
  const onSvgDoubleClick = (e: React.MouseEvent) => {
    if (!viewEnabled) return;
    const r = svgRef.current!.getBoundingClientRect();
    const area = areaAt(e.clientX - r.left, e.clientY - r.top);
    if (area) emit(p.onViewGesture, { kind: "reset", ...viewPayload(e.clientX, e.clientY, area) });
  };

  // --- Drawing ----------------------------------------------------------------
  const baseY = sy(Math.min(Math.max(0, domain.y[0]), domain.y[1]));
  const lines = p.series.map((s, si) => {
    let line = "";
    let area = "";
    let segStart: number | null = null;
    let prevX = 0;
    (s.points ?? []).forEach((pt, i) => {
      if (pt.y === null) {
        if (segStart !== null) area += ` L ${prevX} ${baseY} Z`;
        segStart = null;
        return;
      }
      const x = sx(toNum(pt.x));
      const y = sy(pt.y);
      if (segStart === null) {
        line += ` M ${x} ${y}`;
        area += ` M ${x} ${baseY} L ${x} ${y}`;
        segStart = i;
      } else {
        line += ` L ${x} ${y}`;
        area += ` L ${x} ${y}`;
      }
      prevX = x;
    });
    if (segStart !== null) area += ` L ${prevX} ${baseY} Z`;
    return { s, si, line, area };
  });

  // --- Live lines on the canvas ------------------------------------------------
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.round(size.w * dpr);
    const bh = Math.round(size.h * dpr);
    if (cv.width !== bw || cv.height !== bh) {
      cv.width = bw;
      cv.height = bh;
    }
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);
    if (!hasLive) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(m.left, m.top, pw, ph);
    ctx.clip();

    const moves: { path: Path2D; surface: Path2D; color: string; dimmed: boolean }[] = [];
    p.series.forEach((s, si) => {
      const st = s.live ? live.get(s.id)?.status : undefined;
      if (!st || st.rows === 0) return;
      // Resolve the color via the canvas (tokens are CSS variables).
      cv.style.color = seriesColor(si);
      const color = getComputedStyle(cv).color;
      const { path, surface } = livePath(st.values, 2, sx, sy, baseY, pw);
      moves.push({ path, surface, color, dimmed: hoverSeries !== null && hoverSeries !== s.id });
    });
    if (p.area !== false && moves.length > 0) {
      for (const z of moves) {
        ctx.globalAlpha = z.dimmed ? 0.08 : 0.28;
        ctx.fillStyle = z.color;
        ctx.fill(z.surface);
      }
      // Fade the area out downwards like the gradient of the fixed lines.
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "destination-out";
      const g = ctx.createLinearGradient(0, m.top, 0, m.top + ph);
      g.addColorStop(0, "rgba(0,0,0,0)");
      g.addColorStop(1, "rgba(0,0,0,1)");
      ctx.fillStyle = g;
      ctx.fillRect(m.left, m.top, pw, ph);
      ctx.globalCompositeOperation = "source-over";
    }
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const z of moves) {
      ctx.globalAlpha = z.dimmed ? 0.3 : 1;
      ctx.strokeStyle = z.color;
      ctx.stroke(z.path);
    }
    ctx.restore();
  });
  const liveError = p.series
    .filter((s) => s.live)
    .map((s) => ({ s, m: live.get(s.id) }))
    .find(({ m }) => m?.error && !m.status);

  const active = hover ?? (dragging ? drag.current?.ref ?? null : null);
  const activePt = active ? pointAt(active) : undefined;
  const draggable = p.onPointDrag !== undefined;
  const clickable = p.onPointClick !== undefined;

  return (
    <div className="gp-trend" style={styleToCss(node.style)}>
      {p.title && <div className="gp-chart__title">{p.title}</div>}
      {p.series.length > 1 && (
        <div className="gp-trend__legend">
          {p.series.map((s, i) => (
            <span key={s.id} className={cls(hoverSeries !== null && hoverSeries !== s.id && "is-dimmed")}>
              <span className="gp-chart__swatch" style={{ background: seriesColor(i) }} />
              {s.label ?? s.id}
            </span>
          ))}
        </div>
      )}
      <div className="gp-trend__plot" ref={boxRef}>
        <svg
          ref={svgRef}
          width={size.w}
          height={size.h}
          className={cls("gp-trend__svg", dragging && "is-dragging", viewEnabled && "is-navigable", draggingView && "is-panning")}
          onPointerDown={onSvgDown}
          onPointerMove={(e) => {
            onSvgMove(e);
            onViewMove(e);
            onPinchMove(e);
          }}
          onPointerUp={(e) => {
            endDrag(e);
            viewEnd(e);
            pinchEnd(e);
          }}
          onPointerCancel={(e) => {
            endDrag(e, true);
            viewEnd(e);
            pinchEnd(e);
          }}
          onDoubleClick={onSvgDoubleClick}
        >
          <defs>
            <clipPath id={`gp-trend-clip-${clipId}`}>
              <rect x={m.left} y={m.top - 6} width={pw} height={ph + 12} />
            </clipPath>
            {p.series.map((s, i) => (
              <linearGradient key={s.id} id={`gp-trend-${node.key ?? "t"}-${i}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" style={{ stopColor: seriesColor(i), stopOpacity: 0.28 }} />
                <stop offset="100%" style={{ stopColor: seriesColor(i), stopOpacity: 0 }} />
              </linearGradient>
            ))}
          </defs>

          {/* Grid and axes */}
          {domain.yTicks.map((t) => (
            <g key={`y${t}`}>
              <line className="gp-trend__grid" x1={m.left} x2={m.left + pw} y1={sy(t)} y2={sy(t)} />
              <text className="gp-trend__tick" x={m.left - 8} y={sy(t)} textAnchor="end" dominantBaseline="central">
                {fmtY.format(t)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={`x${t}`} className="gp-trend__tick" x={sx(t)} y={m.top + ph + 16} textAnchor="middle">
              {isDate ? fmtDateShort.format(t) : fmtXTick.format(t)}
            </text>
          ))}

          {/* Areas and lines */}
          <g clipPath={`url(#gp-trend-clip-${clipId})`}>
          {lines.map(({ s, si, line, area }) => (
            <g key={s.id} className={cls("gp-trend__series", hoverSeries !== null && hoverSeries !== s.id && "is-dimmed")}>
              {p.area !== false && <path className="gp-trend__area" d={area} fill={`url(#gp-trend-${node.key ?? "t"}-${si})`} />}
              <path className="gp-trend__line" d={line} style={{ stroke: seriesColor(si) }} />
              <path
                className={cls("gp-trend__line-hit", p.onSeriesClick && "is-clickable")}
                d={line}
                onPointerEnter={() => {
                  if (drag.current) return;
                  setHoverSeries(s.id);
                  emit(p.onSeriesHover, { series: s.id });
                }}
                onPointerLeave={() => {
                  if (drag.current) return;
                  setHoverSeries(null);
                  emit(p.onSeriesHover, { series: null });
                }}
                onClick={() => emit(p.onSeriesClick, { series: s.id })}
              />
            </g>
          ))}

          {/* Points */}
          {p.series.map((s, si) =>
            (s.points ?? []).map((pt, i) => {
              if (pt.y === null) return null;
              const x = sx(toNum(pt.x));
              const y = sy(pt.y);
              const isActive = active?.series === s.id && active.index === i;
              const isSelected = p.selected?.series === s.id && p.selected.index === i;
              const ref = { series: s.id, index: i };
              return (
                <g key={`${s.id}:${i}`} className={cls("gp-trend__point", isActive && "is-active", isSelected && "is-selected")}>
                  {isSelected && <circle className="gp-trend__ring" cx={x} cy={y} r={9} style={{ stroke: seriesColor(si) }} />}
                  <circle className="gp-trend__dot" cx={x} cy={y} r={isActive || isSelected ? 5 : 3.5} style={{ stroke: seriesColor(si) }} />
                  <circle
                    className={cls("gp-trend__hit", draggable ? "is-draggable" : clickable && "is-clickable")}
                    cx={x}
                    cy={y}
                    r={11}
                    onPointerEnter={() => onPointEnter(ref)}
                    onPointerLeave={onPointLeave}
                    onPointerDown={(e) => onPointDown(e, ref)}
                  />
                </g>
              );
            }),
          )}
          </g>
        </svg>
        <canvas ref={canvasRef} className="gp-trend__live" style={{ width: size.w, height: size.h }} />
        {liveError && (
          <div className="gp-trend__hint">
            {liveError.s.label ?? liveError.s.id}: {liveError.m?.error}
          </div>
        )}
        {p.tooltip !== false && active && activePt && activePt.y !== null && (
          <div
            className={cls("gp-trend__tip", sy(activePt.y) < 56 && "is-below")}
            style={{ left: Math.min(Math.max(sx(toNum(activePt.x)), 70), size.w - 70), top: sy(activePt.y) }}
          >
            <span>{fmtX(activePt.x)}</span>
            <strong>{fmtY.format(activePt.y)}</strong>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Path of a live line. With more rows than screen columns only minimum and maximum are drawn per column – looks the
 * same but costs only as much as the width of the chart. NaN interrupts the line.
 */
export function livePath(
  w: Float64Array,
  dim: number,
  sx: (x: number) => number,
  sy: (y: number) => number,
  baseY: number,
  width: number,
): { path: Path2D; surface: Path2D } {
  const path = new Path2D();
  const surface = new Path2D();
  const rows = w.length / dim;
  const condense = rows > width * 2;
  let opened = false;
  let firstX = 0;
  let lastX = 0;
  const point = (x: number, y: number) => {
    if (!opened) {
      path.moveTo(x, y);
      surface.moveTo(x, baseY);
      surface.lineTo(x, y);
      firstX = x;
      opened = true;
    } else {
      path.lineTo(x, y);
      surface.lineTo(x, y);
    }
    lastX = x;
  };
  const close = () => {
    if (opened) {
      surface.lineTo(lastX, baseY);
      surface.lineTo(firstX, baseY);
      surface.closePath();
    }
    opened = false;
  };
  let column = NaN;
  let lo = 0;
  let hi = 0;
  const columnFrom = () => {
    if (Number.isNaN(column)) return;
    point(column, sy(lo));
    if (hi !== lo) point(column, sy(hi));
  };
  for (let i = 0; i < w.length; i += dim) {
    const x = w[i]!;
    const y = w[i + 1]!;
    if (Number.isNaN(x) || Number.isNaN(y)) {
      columnFrom();
      column = NaN;
      close();
      continue;
    }
    if (!condense) {
      point(sx(x), sy(y));
      continue;
    }
    const s = Math.round(sx(x));
    if (s !== column) {
      columnFrom();
      column = s;
      lo = y;
      hi = y;
    } else {
      if (y < lo) lo = y;
      if (y > hi) hi = y;
    }
  }
  columnFrom();
  close();
  return { path, surface };
}
