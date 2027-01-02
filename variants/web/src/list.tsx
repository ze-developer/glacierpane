// GroupedList: groups (e.g. albums) with items (e.g. songs).
//
// Only what is in the visible area is drawn – even with tens of thousands of items. For this all heights are fixed
// (from the density of the theme) and the position of every group is computed in advance. The host changes nothing by
// itself: it reports expanding/collapsing, actions and selection, and the app sends the new state (D-019). Only the
// selection is shown immediately, until the app replies.
import type { DataRef, GroupedListGroup, GroupedListItem, GroupedListProps, Handler } from "@glacierpane/protocol";
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FINGER } from "./arrangement.ts";
import type { ViewProps } from "./components.tsx";
import { IconGlyph } from "./components.tsx";
import { useHostState, useRuntime } from "./context.ts";
import { useImage } from "./files.ts";
import { ContextMenu, type MenuPlace } from "./menu.tsx";
import { styleToCss } from "./style.ts";

const cls = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

const isRef = (v: unknown): v is DataRef => typeof v === "object" && v !== null && !Array.isArray(v) && "$data" in v;

/** Value directly or from a dataset (`data.set`). */
export function useData<T>(v: T[] | DataRef | undefined): T[] | undefined {
  const { data } = useHostState();
  if (v === undefined) return undefined;
  if (isRef(v)) return data.get(v.$data) as T[] | undefined;
  return v;
}

function useEmit() {
  const rt = useRuntime();
  return (h: Handler | undefined, payload: object = {}) => {
    if (h) rt.emitHandler(h.$handler, payload);
  };
}

interface Dims {
  row: number;
  header: number;
  image: number;
  gap: number;
  indent: number;
}

function dims(density: "compact" | "comfortable", images: boolean): Dims {
  const row = (density === "compact" ? 24 : 28) * (FINGER ? 1.5 : 1);
  const image = images ? (density === "compact" ? 120 : 140) : 0;
  // Indent of the items: arrow column + image + gap (without images: below the title of the group).
  return { row, header: row + 6, image, gap: 10, indent: images ? 22 + image + 14 : 30 };
}

interface Location {
  /** Top edge of each group. */
  top: Float64Array;
  /** Height of each group. */
  height: Float64Array;
  overall: number;
}

function computePosition(groups: GroupedListGroup[], opened: (g: GroupedListGroup) => boolean, m: Dims): Location {
  const top = new Float64Array(groups.length);
  const height = new Float64Array(groups.length);
  let y = 0;
  groups.forEach((g, i) => {
    top[i] = y;
    const h = opened(g) ? m.header + Math.max(m.image ? m.image + 4 : 0, g.items.length * m.row) + m.gap : m.header;
    height[i] = h;
    y += h;
  });
  return { top, height, overall: y };
}

/** First group whose bottom edge is below y (binary search). */
function groupAt(l: Location, y: number): number {
  let lo = 0;
  let hi = l.top.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (l.top[mid]! + l.height[mid]! <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "#"];

interface Selection {
  group: string;
  item: string | null;
}
const equal = (a: Selection | null | undefined, b: Selection | null | undefined) =>
  (a?.group ?? null) === (b?.group ?? null) && (a?.item ?? null) === (b?.item ?? null);

function Image({ path, size, small }: { path: string | undefined; size: number; small?: boolean }) {
  const url = useImage(path);
  return (
    <div className={cls("gp-glist__image", small && "is-small")} style={{ width: size, height: size }}>
      {url ? <img src={url} alt="" draggable={false} /> : <IconGlyph name="disc-3" size={small ? 12 : Math.round(size * 0.36)} />}
    </div>
  );
}

function Meta({ values, widths }: { values: string[] | undefined; widths: number[] }) {
  const n = Math.max(values?.length ?? 0, widths.length);
  const cells: ReactNode[] = [];
  for (let i = 0; i < n; i++) {
    cells.push(
      <span key={i} className="gp-glist__meta" style={{ width: widths[i] }}>
        {values?.[i] ?? ""}
      </span>,
    );
  }
  return <>{cells}</>;
}

export function GroupedList({ node }: ViewProps) {
  const p = node.props as unknown as GroupedListProps;
  const emit = useEmit();
  const { theme } = useHostState();
  const images = p.groupImages !== false;
  const m = useMemo(() => dims(theme.density, images), [theme.density, images]);
  const groups = useData<GroupedListGroup>(p.groups) ?? [];
  const highlightedList = useData<string>(p.marked);
  const highlighted = useMemo(() => new Set(highlightedList ?? []), [highlightedList]);
  const mutedList = useData<string>(p.dimmed);
  const muted = useMemo(() => new Set(mutedList ?? []), [mutedList]);
  const groupMuted = (g: GroupedListGroup) => muted.size > 0 && g.items.length > 0 && g.items.every((it) => muted.has(it.id));
  const toggled = useMemo(() => new Set(p.toggled ?? []), [p.toggled]);
  const allOpened = p.expandAll === true;
  const opened = (g: GroupedListGroup) => allOpened !== toggled.has(g.id);
  const location = useMemo(
    () => computePosition(groups, opened, m),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groups, toggled, allOpened, m],
  );
  const indexOfItem = useMemo(() => new Map(groups.map((g, i) => [g.id, i])), [groups]);
  const widths = p.metaWidths ?? [];

  // --- Scrolling and visible area ------------------------------------------------
  const scrollRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setView((s) => (s.top === el.scrollTop && s.height === el.clientHeight ? s : { top: el.scrollTop, height: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, []);

  const scrollInto = (a: Selection) => {
    const el = scrollRef.current;
    const gi = indexOfItem.get(a.group);
    if (!el || gi === undefined) return;
    const g = groups[gi]!;
    const ii = a.item ? g.items.findIndex((it) => it.id === a.item) : -1;
    const top = location.top[gi]! + (ii >= 0 ? m.header + ii * m.row : 0);
    const bottom = top + (ii >= 0 ? m.row : m.header);
    // Headers stay at the top (sticky) – items below need their room.
    const free = ii >= 0 ? m.header : 0;
    if (top - free < el.scrollTop) el.scrollTop = top - free;
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
  };

  // --- Selection: show immediately, the app confirms -------------------------------
  const [selection, setSelection] = useState<Selection | null>(p.selected ? { group: p.selected.group, item: p.selected.item ?? null } : null);
  const fromOutside = p.selected ? `${p.selected.group}\u0000${p.selected.item ?? ""}` : "";
  useEffect(() => {
    const a = p.selected ? { group: p.selected.group, item: p.selected.item ?? null } : null;
    setSelection((old) => (equal(old, a) ? old : a));
    if (a) scrollInto(a);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromOutside]);
  const choose = (a: Selection, scroll = false) => {
    if (scroll) scrollInto(a);
    if (equal(a, selection)) return;
    setSelection(a);
    emit(p.onSelect, a);
  };

  // --- State of a row -----------------------------------------------------------------
  const groupsStatus = (g: GroupedListGroup): { full: boolean; count: number } => {
    if (!highlighted.size) return { full: false, count: 0 };
    let n = 0;
    for (const it of g.items) if (highlighted.has(it.id)) n++;
    return { full: n > 0 && n === g.items.length, count: n };
  };

  const toggle = (g: GroupedListGroup) => emit(p.onToggle, { group: g.id, expanded: !opened(g) });
  const action = (g: GroupedListGroup, it: GroupedListItem | null, isHighlighted: boolean) =>
    emit(p.onAction, { group: g.id, item: it?.id ?? null, marked: isHighlighted });
  const enable = (g: GroupedListGroup, it: GroupedListItem | null, isHighlighted: boolean) =>
    emit(p.onActivate, { group: g.id, item: it?.id ?? null, marked: isHighlighted });

  // --- Context menu (entries from the app) -----------------------------------------
  const [menu, setMenu] = useState<{ place: MenuPlace; group: string; item: string | null; marked: boolean } | null>(null);
  const openMenu = (place: MenuPlace, g: GroupedListGroup, it: GroupedListItem | null, isHighlighted: boolean) => {
    if (!(it ? p.itemMenu : p.groupMenu)?.length) return;
    choose({ group: g.id, item: it?.id ?? null });
    setMenu({ place, group: g.id, item: it?.id ?? null, marked: isHighlighted });
  };

  // --- Keyboard ----------------------------------------------------------------------
  const neighbor = (a: Selection, dir: 1 | -1): Selection | null => {
    const gi = indexOfItem.get(a.group);
    if (gi === undefined) return groups[0] ? { group: groups[0].id, item: null } : null;
    const g = groups[gi]!;
    const ii = a.item ? g.items.findIndex((it) => it.id === a.item) : -1;
    if (dir === 1) {
      if (opened(g) && ii + 1 < g.items.length) return { group: g.id, item: g.items[ii + 1]!.id };
      const n = groups[gi + 1];
      return n ? { group: n.id, item: null } : null;
    }
    if (ii > 0) return { group: g.id, item: g.items[ii - 1]!.id };
    if (ii === 0) return { group: g.id, item: null };
    const v = groups[gi - 1];
    if (!v) return null;
    return opened(v) && v.items.length ? { group: v.id, item: v.items[v.items.length - 1]!.id } : { group: v.id, item: null };
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Context menu key or Shift+F10: menu of the selected row, below it.
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const ag = selection ? groups[indexOfItem.get(selection.group) ?? -1] : undefined;
      const ait = ag && selection?.item ? ag.items.find((x) => x.id === selection.item) ?? null : null;
      const row = scrollRef.current?.querySelector(".gp-glist__row.is-selected")?.getBoundingClientRect();
      if (ag && row) {
        const mk = ait ? highlighted.has(ait.id) : groupsStatus(ag).full;
        openMenu({ x: row.left + 32, y: row.bottom }, ag, ait, mk);
      }
      return;
    }
    // Keys the app wants to handle itself (e.g. Del = hide).
    const name = `${e.ctrlKey || e.metaKey ? "Ctrl+" : ""}${e.altKey ? "Alt+" : ""}${e.shiftKey ? "Shift+" : ""}${e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key}`;
    if ((p.keys as string[] | undefined)?.includes(name)) {
      e.preventDefault();
      const ag = selection ? groups[indexOfItem.get(selection.group) ?? -1] : undefined;
      const isHighlighted = selection?.item ? highlighted.has(selection.item) : ag ? groupsStatus(ag).full : false;
      emit(p.onKey, { key: name, group: selection?.group ?? null, item: selection?.item ?? null, marked: isHighlighted });
      return;
    }
    // Ctrl+↑/↓ (macOS: Cmd): only scroll, the selection stays.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      scrollRef.current?.scrollBy({ top: e.key === "ArrowDown" ? m.row : -m.row });
      return;
    }
    const a = selection ?? (groups[0] ? { group: groups[0].id, item: null } : null);
    if (!a) return;
    const g = groups[indexOfItem.get(a.group) ?? -1];
    const it = g && a.item ? g.items.find((x) => x.id === a.item) ?? null : null;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = selection ? neighbor(a, e.key === "ArrowDown" ? 1 : -1) : a;
      if (n) choose(n, true);
    } else if (g && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      e.preventDefault();
      const on = e.key === "ArrowRight";
      // ← on an item: the selection moves to the group (and that collapses).
      if (!on && it) choose({ group: g.id, item: null }, true);
      if (opened(g) !== on) emit(p.onToggle, { group: g.id, expanded: on });
    } else if (g && e.key === "Enter") {
      e.preventDefault();
      const isHighlighted = it ? highlighted.has(it.id) : groupsStatus(g).full;
      enable(g, it, isHighlighted);
    }
  };

  // --- Jump bar ------------------------------------------------------------------
  const firstWith = useMemo(() => {
    const map = new Map<string, number>();
    groups.forEach((g, i) => {
      const b = g.index?.toUpperCase();
      if (b && !map.has(b)) map.set(b, i);
    });
    return map;
  }, [groups]);
  const jump = (b: string) => {
    const i = firstWith.get(b);
    if (i !== undefined && scrollRef.current) scrollRef.current.scrollTop = location.top[i]!;
  };
  const first = groups.length ? groupAt(location, view.top + 1) : -1;
  const currentLetter = first >= 0 ? groups[first]?.index?.toUpperCase() : undefined;

  // --- Drawing -----------------------------------------------------------------------
  const visible: ReactNode[] = [];
  if (groups.length) {
    const leadin = 200;
    const from = view.top - leadin;
    const to = view.top + view.height + leadin;
    for (let gi = groupAt(location, Math.max(0, from)); gi < groups.length && location.top[gi]! < to; gi++) {
      const g = groups[gi]!;
      const on = opened(g);
      const status = groupsStatus(g);
      const headerChosen = selection?.group === g.id && !selection.item;
      const rows: ReactNode[] = [];
      if (on) {
        const start = location.top[gi]! + m.header;
        const i0 = Math.max(0, Math.floor((from - start) / m.row));
        const i1 = Math.min(g.items.length, Math.ceil((to - start) / m.row));
        for (let ii = i0; ii < i1; ii++) {
          const it = g.items[ii]!;
          const mk = highlighted.has(it.id);
          const chosen = selection?.group === g.id && selection.item === it.id;
          const running = p.current === it.id;
          rows.push(
            <div
              key={it.id}
              role="option"
              aria-selected={chosen}
              data-item={it.id}
              className={cls("gp-glist__row", "gp-glist__item", mk && "is-marked", chosen && "is-selected", running && "is-current", muted.has(it.id) && "is-dimmed")}
              style={{ top: m.header + ii * m.row, height: m.row, left: m.indent - 8 }}
              onClick={() => choose({ group: g.id, item: it.id })}
              onDoubleClick={() => enable(g, it, mk)}
              onContextMenu={(e) => {
                e.preventDefault();
                openMenu({ x: e.clientX, y: e.clientY }, g, it, mk);
              }}
            >
              <span className="gp-glist__num">{running ? <IconGlyph name={p.currentIcon ?? "volume-2"} size={13} /> : it.number}</span>
              <span className="gp-glist__text">
                <span className="gp-glist__title">{it.title}</span>
                {it.subtitle && <span className="gp-glist__sub">{it.subtitle}</span>}
              </span>
              <Meta values={it.meta} widths={widths} />
              <ActionButton highlighted={mk} p={p} onClick={() => action(g, it, mk)} />
            </div>,
          );
        }
      }
      visible.push(
        <div key={g.id} className={cls("gp-glist__group", on && "is-open")} style={{ top: location.top[gi], height: location.height[gi] }}>
          <div
            role="option"
            aria-selected={headerChosen}
            aria-expanded={on}
            data-group={g.id}
            className={cls("gp-glist__row", "gp-glist__head", status.full && "is-marked", headerChosen && "is-selected", groupMuted(g) && "is-dimmed")}
            style={{ height: m.header }}
            onClick={() => choose({ group: g.id, item: null })}
            onDoubleClick={() => enable(g, null, status.full)}
            onContextMenu={(e) => {
              e.preventDefault();
              openMenu({ x: e.clientX, y: e.clientY }, g, null, status.full);
            }}
          >
            <button
              type="button"
              tabIndex={-1}
              className="gp-glist__chev"
              aria-label={on ? "Collapse" : "Expand"}
              onClick={(e) => {
                e.stopPropagation();
                toggle(g);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <IconGlyph name="chevron-right" size={14} />
            </button>
            {images && (
              <span className={cls("gp-glist__thumb", on && "is-hidden")}>
                <Image path={on ? undefined : g.image} size={18} small />
              </span>
            )}
            <span className="gp-glist__text">
              <span className="gp-glist__title">{g.title}</span>
              {g.subtitle && <span className="gp-glist__sub">{g.subtitle}</span>}
            </span>
            <span className={cls("gp-glist__part", !(status.count > 0 && !status.full) && "is-hidden")}>
              {status.count}/{g.items.length}
            </span>
            <Meta values={g.meta} widths={widths} />
            <ActionButton highlighted={status.full} p={p} onClick={() => action(g, null, status.full)} />
          </div>
          {on && images && (
            <div className={cls("gp-glist__kind", groupMuted(g) && "is-dimmed")} style={{ top: m.header + 2, left: 22, height: m.image }}>
              <Image path={g.image} size={m.image} />
            </div>
          )}
          {rows}
        </div>,
      );
    }
  }

  return (
    <div className="gp-glist" style={styleToCss(node.style)}>
      <div ref={scrollRef} className="gp-glist__scroll" role="listbox" tabIndex={0} onKeyDown={onKeyDown}>
        {groups.length ? (
          <div className="gp-glist__content" style={{ height: location.overall }}>
            {visible}
          </div>
        ) : (
          <div className="gp-glist__empty">{p.empty ?? ""}</div>
        )}
      </div>
      {menu && (
        <ContextMenu
          entries={(menu.item ? p.itemMenu : p.groupMenu) ?? []}
          place={menu.place}
          onClose={() => setMenu(null)}
          onChoice={(id) => emit(p.onMenu, { id, group: menu.group, item: menu.item, marked: menu.marked })}
        />
      )}
      {p.indexBar && (
        <div className="gp-glist__index" aria-label="Jump bar">
          {LETTERS.map((b) => (
            <button
              key={b}
              type="button"
              tabIndex={-1}
              disabled={!firstWith.has(b)}
              className={cls("gp-glist__letter", b === currentLetter && "is-current")}
              onClick={() => jump(b)}
            >
              {b}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ActionButton({ highlighted, p, onClick }: { highlighted: boolean; p: GroupedListProps; onClick: () => void }) {
  const a = highlighted ? p.markedAction : p.action;
  // The room is always there (calm layout); only content and opacity change.
  return (
    <span className="gp-glist__act">
      {highlighted && <span className="gp-glist__check"><IconGlyph name="check" size={14} /></span>}
      {a && (
        <button
          type="button"
          tabIndex={-1}
          className="gp-glist__actbtn"
          title={a.label}
          aria-label={a.label}
          onClick={(e) => {
            e.stopPropagation();
            onClick();
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <IconGlyph name={a.icon} size={14} />
        </button>
      )}
    </span>
  );
}
