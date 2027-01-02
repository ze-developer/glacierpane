// Data components of the web backend: Table (small tables) and Chart.
// Appearance only via tokens (styles.css), chart colors from chart-1 … chart-8.
import type { CellValue, ChartItem, ChartProps, Handler, TableColumn, TableProps } from "@glacierpane/protocol";
import {
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRuntime } from "./context.ts";
import { color, styleToCss } from "./style.ts";
import type { ViewProps } from "./components.tsx";
import { isoToMs } from "./dates.ts";
import { Trend } from "./trend.tsx";

const cls = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

function useEmit() {
  const rt = useRuntime();
  return (h: Handler | undefined, payload: object = {}) => {
    if (h) rt.emitHandler(h.$handler, payload);
  };
}

// --- Numbers --------------------------------------------------------------------

const numberFormat = (decimals?: number) =>
  new Intl.NumberFormat(undefined, {
    minimumFractionDigits: decimals ?? 0,
    maximumFractionDigits: decimals ?? 2,
  });

const separators = (() => {
  const parts = new Intl.NumberFormat(undefined).formatToParts(12345.6);
  return {
    group: parts.find((p) => p.type === "group")?.value ?? ",",
    decimal: parts.find((p) => p.type === "decimal")?.value ?? ".",
  };
})();

const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Reads a number; "" → null, invalid or ambiguous → undefined.
 * First in the system's notation (thousands separators only in correct groups of three), otherwise with a single
 * "," or "." as the decimal point. So "1500,5" is 1500.5 everywhere – never 15005.
 */
export function parseNumber(text: string, seps = separators): number | null | undefined {
  const t = text.trim().replace(/[\s\u00a0\u202f]/g, "");
  if (t === "") return null;
  // Spaces as thousands separators (e.g. French) have already been removed above.
  const group = seps.group.trim().replace(/[\u00a0\u202f]/g, "");
  const grouped = group ? `\\d{1,3}(?:${esc(group)}\\d{3})+|` : "";
  const strict = new RegExp(`^([-+]?)(${grouped}\\d+)(?:${esc(seps.decimal)}(\\d+))?$`).exec(t);
  if (strict) {
    const int = group ? strict[2]!.split(group).join("") : strict[2]!;
    return Number(`${strict[1]}${int}${strict[3] ? `.${strict[3]}` : ""}`);
  }
  const loose = /^([-+]?)(\d*)[.,](\d+)$/.exec(t);
  if (loose) return Number(`${loose[1]}${loose[2] || "0"}.${loose[3]}`);
  return undefined;
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "UTC",
});


function formatCell(col: TableColumn, v: CellValue | undefined): string {
  if (v === null || v === undefined) return "";
  if (col.kind === "number" && typeof v === "number") return numberFormat(col.decimals).format(v);
  if (col.kind === "date" && typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return dateFormat.format(isoToMs(v));
  return String(v);
}

function editText(col: TableColumn, v: CellValue | undefined): string {
  if (v === null || v === undefined) return "";
  if (col.kind === "number" && typeof v === "number") {
    return String(v).replace(".", separators.decimal);
  }
  return String(v);
}

// --- Table ----------------------------------------------------------------------

interface CellPos {
  row: number;
  col: number;
}

function Table({ node }: ViewProps) {
  const p = node.props as unknown as TableProps;
  const emit = useEmit();
  const [editing, setEditing] = useState<{ rowId: string; colId: string; text: string } | null>(null);
  const [focus, setFocus] = useState<CellPos | null>(null);
  // Until the app sends the new tree, the table shows the entered value.
  const [pending, setPending] = useState<Record<string, CellValue>>({});
  const tableRef = useRef<HTMLTableElement>(null);

  useEffect(() => setPending({}), [p.rows]);

  // Selection changed from outside → scroll there (e.g. a click on a chart point).
  const [selected, setSelected] = useState(p.selected);
  useEffect(() => {
    setSelected(p.selected);
    if (p.selected === undefined) return;
    const r = p.rows.findIndex((row) => row.id === p.selected);
    tableRef.current
      ?.querySelector<HTMLElement>(`tbody tr:nth-child(${r + 1})`)
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.selected]);
  const select = (r: number) => {
    const id = p.rows[r]?.id;
    if (id === undefined || id === selected) return;
    setSelected(id);
    emit(p.onSelect, { row: id });
  };

  // Date columns are read-only for now.
  const editable = p.columns.map((c) => c.editable === true && c.kind !== "date");
  const keyOf = (r: number, c: number) => `${p.rows[r]?.id}\u0000${p.columns[c]?.id}`;
  const valueAt = (r: number, c: number): CellValue | undefined => {
    const k = keyOf(r, c);
    if (k in pending) return pending[k];
    const col = p.columns[c];
    return col ? p.rows[r]?.cells[col.id] : undefined;
  };

  const focusCell = (pos: CellPos) => {
    setFocus(pos);
    select(pos.row);
    requestAnimationFrame(() =>
      tableRef.current?.querySelector<HTMLElement>(`[data-cell="${pos.row}:${pos.col}"]`)?.focus(),
    );
  };

  // Editing remembers ids, not positions: the app may insert or delete rows meanwhile.
  const editPos: CellPos = {
    row: editing ? p.rows.findIndex((row) => row.id === editing.rowId) : -1,
    col: editing ? p.columns.findIndex((col) => col.id === editing.colId) : -1,
  };

  const startEdit = (pos: CellPos, initial?: string) => {
    if (!editable[pos.col]) return;
    const col = p.columns[pos.col];
    const row = p.rows[pos.row];
    if (!col || !row) return;
    setFocus(pos);
    setEditing({ rowId: row.id, colId: col.id, text: initial ?? editText(col, valueAt(pos.row, pos.col)) });
  };

  /** Accepts the input. false if it is invalid (editing stays open). */
  const commit = (): boolean => {
    if (!editing) return true;
    const col = p.columns[editPos.col];
    const row = p.rows[editPos.row];
    if (!col || !row) {
      setEditing(null); // the row is gone
      return true;
    }
    let value: CellValue;
    if (col.kind === "number") {
      const n = parseNumber(editing.text);
      if (n === undefined) return false;
      value = n;
    } else {
      value = editing.text;
    }
    setEditing(null);
    if (value !== valueAt(editPos.row, editPos.col)) {
      setPending((prev) => ({ ...prev, [keyOf(editPos.row, editPos.col)]: value }));
      emit(p.onEdit, { row: row.id, column: col.id, value });
    }
    return true;
  };

  /** Next editable cell in reading direction (dir = 1) or backwards (-1). */
  const nextEditable = (pos: CellPos, dir: 1 | -1): CellPos | null => {
    const n = p.columns.length;
    for (let i = pos.row * n + pos.col + dir; i >= 0 && i < p.rows.length * n; i += dir) {
      const c = i % n;
      if (editable[c]) return { row: Math.floor(i / n), col: c };
    }
    return null;
  };

  const onEditorKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!editing) return;
    const pos = editPos;
    if (e.key === "Escape") {
      e.preventDefault();
      setEditing(null);
      focusCell(pos);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!commit()) return;
      const below = { row: e.shiftKey ? pos.row - 1 : pos.row + 1, col: pos.col };
      focusCell(below.row >= 0 && below.row < p.rows.length ? below : pos);
    } else if (e.key === "Tab") {
      e.preventDefault();
      if (!commit()) return;
      const next = nextEditable(pos, e.shiftKey ? -1 : 1);
      if (next) startEdit(next);
      else focusCell(pos);
    }
  };

  const onCellKey = (e: KeyboardEvent<HTMLTableCellElement>, pos: CellPos) => {
    if (editing) return;
    const move = (dr: number, dc: number) => {
      e.preventDefault();
      const row = Math.min(Math.max(pos.row + dr, 0), p.rows.length - 1);
      const col = Math.min(Math.max(pos.col + dc, 0), p.columns.length - 1);
      focusCell({ row, col });
    };
    if (e.key === "ArrowDown") move(1, 0);
    else if (e.key === "ArrowUp") move(-1, 0);
    else if (e.key === "ArrowRight") move(0, 1);
    else if (e.key === "ArrowLeft") move(0, -1);
    else if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startEdit(pos);
    } else if ((e.key === "Delete" || e.key === "Backspace") && editable[pos.col]) {
      e.preventDefault();
      startEdit(pos, "");
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && editable[pos.col]) {
      e.preventDefault();
      startEdit(pos, e.key);
    }
  };

  const invalid =
    editing !== null && p.columns[editPos.col]?.kind === "number" && parseNumber(editing.text) === undefined;

  return (
    <div className="gp-table-wrap" style={styleToCss(node.style)}>
      <table className="gp-table" ref={tableRef}>
        <colgroup>
          {p.columns.map((c) => (
            <col key={c.id} style={c.width !== undefined ? { width: styleToCss({ width: c.width }).width } : undefined} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {p.columns.map((c) => (
              <th key={c.id} scope="col" className={cls(c.kind === "number" && "is-number")}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {p.rows.map((row, r) => (
            <tr key={row.id} className={cls(row.id === selected && "is-selected")}>
              {p.columns.map((col, c) => {
                const isEditing = editing?.rowId === row.id && editing.colId === col.id;
                const isFocus = focus?.row === r && focus.col === c;
                return (
                  <td
                    key={col.id}
                    data-cell={`${r}:${c}`}
                    tabIndex={isFocus || (!focus && r === 0 && c === 0) ? 0 : -1}
                    className={cls(
                      col.kind === "number" && "is-number",
                      col.kind === "date" && "is-date",
                      editable[c] && "is-editable",
                      isEditing && "is-editing",
                      isEditing && invalid && "is-invalid",
                    )}
                    onFocus={() => setFocus({ row: r, col: c })}
                    onClick={() => {
                      select(r);
                      if (!isEditing) startEdit({ row: r, col: c });
                    }}
                    onKeyDown={(e) => onCellKey(e, { row: r, col: c })}
                  >
                    {isEditing ? (
                      <input
                        className="gp-table__editor"
                        autoFocus
                        inputMode={col.kind === "number" ? "decimal" : "text"}
                        value={editing.text}
                        aria-invalid={invalid}
                        onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                        onKeyDown={onEditorKey}
                        onFocus={(e) => e.currentTarget.select()}
                        onBlur={() => {
                          if (!commit()) setEditing(null);
                        }}
                      />
                    ) : (
                      formatCell(col, valueAt(r, c))
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// --- Chart ----------------------------------------------------------------------

const PALETTE = 8;
const itemColor = (item: ChartItem, i: number) => (item.color ? color(item.color) : `var(--gp-chart-${(i % PALETTE) + 1})`);

/** Glides smoothly from the old to the new values (so changes can be followed). */
function useTweened(values: number[], ms = 320): number[] {
  const [shown, setShown] = useState(values);
  const from = useRef(values);
  const current = useRef(values);
  const key = values.join("|");
  useLayoutEffect(() => {
    from.current = current.current;
    const start = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / ms);
      const e = 1 - (1 - t) ** 3;
      const next = values.map((v, i) => (from.current[i] ?? 0) + (v - (from.current[i] ?? 0)) * e);
      current.current = next;
      setShown(next);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return shown.length === values.length ? shown : values;
}

function arcPath(cx: number, cy: number, r: number, inner: number, a0: number, a1: number): string {
  const pt = (wheel: number, a: number) => `${(cx + wheel * Math.sin(a)).toFixed(3)} ${(cy - wheel * Math.cos(a)).toFixed(3)}`;
  const sweep = a1 - a0;
  if (sweep >= Math.PI * 2 - 1e-6) {
    // Full circle: two half arcs.
    const outer = `M ${pt(r, 0)} A ${r} ${r} 0 1 1 ${pt(r, Math.PI)} A ${r} ${r} 0 1 1 ${pt(r, 0)} Z`;
    return inner > 0
      ? `${outer} M ${pt(inner, 0)} A ${inner} ${inner} 0 1 0 ${pt(inner, Math.PI)} A ${inner} ${inner} 0 1 0 ${pt(inner, 0)} Z`
      : outer;
  }
  const large = sweep > Math.PI ? 1 : 0;
  if (inner > 0) {
    return `M ${pt(r, a0)} A ${r} ${r} 0 ${large} 1 ${pt(r, a1)} L ${pt(inner, a1)} A ${inner} ${inner} 0 ${large} 0 ${pt(inner, a0)} Z`;
  }
  return `M ${cx} ${cy} L ${pt(r, a0)} A ${r} ${r} 0 ${large} 1 ${pt(r, a1)} Z`;
}

function Chart({ node }: ViewProps) {
  const p = node.props as unknown as ChartProps;
  const values = useTweened(p.items.map((i) => Math.max(0, i.value)));
  const [hover, setHover] = useState<number | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const legendRef = useRef<HTMLUListElement>(null);
  const [fit, setFit] = useState<{ side: boolean; size: number }>({ side: true, size: 200 });

  // Legend next to or below the chart – wherever the circle gets larger.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const measure = () => {
      const gap = 16;
      const w = body.clientWidth;
      const h = body.clientHeight;
      // Rounded up to 24 px: small changes of the legend's width (e.g. 95.00 → 950.00) should not rescale the circle
      // every time.
      const step = (v: number) => Math.ceil(v / 24) * 24;
      const lw = step(legendRef.current?.offsetWidth ?? 0);
      const lh = step(legendRef.current?.offsetHeight ?? 0);
      const side = Math.min(h, w - (lw ? lw + gap : 0));
      const below = Math.min(w, h - (lh ? lh + gap : 0));
      const next = side >= below ? { side: true, size: side } : { side: false, size: below };
      next.size = Math.max(60, Math.floor(Math.min(next.size, 420)));
      setFit((f) => (f.side === next.side && f.size === next.size ? f : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(body);
    if (legendRef.current) ro.observe(legendRef.current);
    return () => ro.disconnect();
  }, [p.items.length, p.legend]);

  const total = values.reduce((a, b) => a + b, 0);
  const realTotal = p.items.reduce((a, b) => a + Math.max(0, b.value), 0);
  const fmt = useMemo(() => numberFormat(p.decimals), [p.decimals]);
  const pct = useMemo(() => new Intl.NumberFormat(undefined, { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }), []);
  const share = (i: number) => (realTotal > 0 ? Math.max(0, p.items[i]?.value ?? 0) / realTotal : 0);

  const size = 200;
  const c = size / 2;
  const r = c - 8;
  const inner = p.kind === "donut" ? r * 0.6 : 0;

  // Visible slices and mouse areas are separate: the highlighted slice moves outwards, the mouse area stays in place.
  // Otherwise the mouse would lose the slice at the edge, it would jump back, out again … (flicker).
  const slices: ReactNode[] = [];
  const hits: ReactNode[] = [];
  if (total > 0) {
    let a = 0;
    values.forEach((v, i) => {
      if (v <= 0) return;
      const a1 = a + (v / total) * Math.PI * 2;
      const mid = (a + a1) / 2;
      const lift = hover === i ? 4 : 0;
      const d = arcPath(c, c, r, inner, a, a1);
      slices.push(
        <path
          key={i}
          className={cls("gp-chart__slice", hover !== null && hover !== i && "is-dimmed")}
          d={d}
          fill={itemColor(p.items[i] ?? { label: "", value: 0 }, i)}
          style={{ transform: `translate(${(Math.sin(mid) * lift).toFixed(2)}px, ${(-Math.cos(mid) * lift).toFixed(2)}px)` }}
        />,
      );
      hits.push(
        <path
          key={i}
          className="gp-chart__hit"
          d={d}
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => {
            setHover(null);
            setTip(null);
          }}
          onMouseMove={(e: ReactMouseEvent) => {
            const box = boxRef.current?.getBoundingClientRect();
            if (box) setTip({ x: e.clientX - box.left, y: e.clientY - box.top });
          }}
        />,
      );
      a = a1;
    });
  }

  const hovered = hover !== null ? p.items[hover] : undefined;

  return (
    <div className="gp-chart" style={styleToCss(node.style)}>
      {p.title && <div className="gp-chart__title">{p.title}</div>}
      <div className={cls("gp-chart__body", fit.side ? "is-side" : "is-below")} ref={bodyRef}>
        <div className="gp-chart__plot" ref={boxRef} style={{ width: fit.size, height: fit.size }}>
          <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={p.title ?? "Chart"}>
            {total > 0 ? slices : <circle className="gp-chart__empty" cx={c} cy={c} r={r} />}
            {hits}
            {p.kind === "donut" && realTotal > 0 && (
              <text className="gp-chart__center" x={c} y={c} textAnchor="middle" dominantBaseline="central">
                {fmt.format(realTotal)}
              </text>
            )}
          </svg>
          {total === 0 && <div className="gp-chart__empty-text">No Values</div>}
          {hovered && tip && (
            <div className="gp-chart__tip" style={{ left: tip.x, top: tip.y }}>
              <strong>{hovered.label}</strong>
              <span>
                {fmt.format(hovered.value)} · {pct.format(share(hover ?? 0))}
              </span>
            </div>
          )}
        </div>
        {p.legend !== false && (
          <ul className="gp-chart__legend" ref={legendRef}>
            {p.items.map((item, i) => (
              <li
                key={`${i}:${item.label}`}
                className={cls(hover === i && "is-active", hover !== null && hover !== i && "is-dimmed")}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
              >
                <span className="gp-chart__swatch" style={{ background: itemColor(item, i) }} />
                <span className="gp-chart__label">{item.label}</span>
                <span className="gp-chart__value">{fmt.format(item.value)}</span>
                <span className="gp-chart__pct">{pct.format(share(i))}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export const dataComponents = { Table, Chart, Trend };
