// Typed builders for the UI tree. Callbacks stay functions here; only when sending do they become handler ids (see
// app.ts).
import type * as P from "@glacierpane/protocol";
import type { DataBlock } from "./datablock.ts";
import type { TrendView, ViewGesture } from "./view.ts";

export type Callback = (payload: Record<string, unknown>) => unknown;

/** An element of the UI tree (not serialized yet). */
export interface El {
  readonly __gp: true;
  type: P.Node["type"];
  key?: string;
  props?: Record<string, unknown>;
  style?: P.Style;
  children?: El[];
}

export type Child = El | false | null | undefined | Child[];

/** Style properties that can be given directly as an option. */
const STYLE_KEYS = [
  "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight", "grow", "shrink",
  "padding", "gap", "align", "justify", "background", "foreground", "border", "borderBottom",
  "borderTop", "radius", "fontSize", "fontWeight", "overflow",
] as const satisfies readonly (keyof P.Style)[];

/** Common options of all elements. */
export type Common = P.Style & { key?: string; style?: P.Style };

export const token = (name: string): P.TokenRef => ({ $token: name });

/**
 * Something that denotes a buffer (D-020): its name, a `{$buffer}` reference or an object with `bufferName` (e.g.
 * from a library).
 */
export type BufferLike = string | P.BufferRef | { readonly bufferName: string };

const BUFFER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Reference to a buffer; checks the name. */
export function buffer(b: BufferLike): P.BufferRef {
  const name = typeof b === "string" ? b : "$buffer" in b ? b.$buffer : b.bufferName;
  if (!BUFFER_NAME.test(name)) throw new Error(`Invalid buffer name: ${JSON.stringify(name)}`);
  return { $buffer: name };
}

function isEl(v: unknown): v is El {
  return typeof v === "object" && v !== null && (v as El).__gp === true;
}

function flatten(children: Child[]): El[] {
  const out: El[] = [];
  for (const c of children) {
    if (Array.isArray(c)) out.push(...flatten(c));
    else if (isEl(c)) out.push(c);
  }
  return out;
}

function el(type: El["type"], options: object = {}, children?: Child[]): El {
  const opts = options as Record<string, unknown>;
  const props: Record<string, unknown> = {};
  const style: Record<string, unknown> = { ...((opts.style as object) ?? {}) };
  let key: string | undefined;
  for (const [k, v] of Object.entries(opts)) {
    if (v === undefined || k === "style") continue;
    if (k === "key") key = String(v);
    else if ((STYLE_KEYS as readonly string[]).includes(k)) style[k] = v;
    else props[k] = v;
  }
  const node: El = { __gp: true, type };
  if (key !== undefined) node.key = key;
  if (Object.keys(props).length) node.props = props;
  if (Object.keys(style).length) node.style = style as P.Style;
  if (children) node.children = flatten(children);
  return node;
}

/** Container: the first argument may be an options object, the rest are children. */
function container<O extends object = Common>(type: El["type"]) {
  return (...args: (O | Child)[]): El => {
    const [first, ...rest] = args;
    if (first && typeof first === "object" && !Array.isArray(first) && !isEl(first)) {
      return el(type, first as Record<string, unknown>, rest as Child[]);
    }
    return el(type, {}, args as Child[]);
  };
}

const wrap = (fn: ((...a: never[]) => unknown) | undefined, pick: (p: Record<string, unknown>) => unknown) =>
  fn ? ((p: Record<string, unknown>) => (fn as (v: unknown) => unknown)(pick(p))) : undefined;

// --- Structure ------------------------------------------------------------------

export interface ColumnOptions extends Common {
  /** Swiped sideways with the finger (D-072): where the finger went. When paging, "left" means “next”. */
  onSwipe?: (direction: "left" | "right") => unknown;
}
const column = container<Common & { onSwipe?: unknown }>("Column");
export const Column = (...args: (ColumnOptions | Child)[]): El => {
  const [first, ...rest] = args;
  if (!first || typeof first !== "object" || Array.isArray(first) || isEl(first)) return column(...(args as Child[]));
  const { onSwipe, ...opts } = first as ColumnOptions;
  return column({ ...opts, onSwipe: wrap(onSwipe, (p) => p.direction) }, ...(rest as Child[]));
};
export const Row = container("Row");
/** `onClick`: the whole card can be clicked (D-061). */
export const Card = container<Common & { onClick?: () => unknown }>("Card");
export const Spacer = (opts: Common = {}) => el("Spacer", opts);
export const Separator = (opts: Common = {}) => el("Separator", opts);

// --- Content --------------------------------------------------------------------

export const Label = (text: string, opts: Common & { variant?: P.LabelProps["variant"] } = {}) =>
  el("Label", { ...opts, text });

export const Icon = (name: string, opts: Common & { size?: number } = {}) => el("Icon", { ...opts, name });

// --- Controls ---------------------------------------------------------------------

export interface ButtonOptions extends Common {
  label?: string;
  icon?: string;
  variant?: P.ButtonProps["variant"];
  disabled?: boolean;
  tooltip?: string;
  command?: string;
  onClick?: () => unknown;
}
export const Button = ({ onClick, ...opts }: ButtonOptions) =>
  el("Button", { ...opts, onClick: wrap(onClick, () => undefined) });

export interface TextFieldOptions extends Common {
  value?: string;
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  /** Read only: select and copy, do not change. */
  readOnly?: boolean;
  /** Several lines: Enter makes a new line (no onSubmit); height via height/grow. */
  multiline?: boolean;
  /** Secret (password): hidden, characters of equal width, remembered nowhere. */
  secret?: boolean;
  /** Only with secret: show it (if the app controls that itself; otherwise `revealable`). */
  revealed?: boolean;
  /** Only with secret: an eye in the field with which the user shows and hides the text (D-065). */
  revealable?: boolean;
  /** Focus as soon as the field appears (not if the user is typing elsewhere). */
  autoFocus?: boolean;
  onChange?: (value: string) => unknown;
  onSubmit?: (value: string) => unknown;
}
export const TextField = ({ onChange, onSubmit, ...opts }: TextFieldOptions = {}) =>
  el("TextField", { ...opts, onChange: wrap(onChange, (p) => p.value), onSubmit: wrap(onSubmit, (p) => p.value) });

export interface CheckboxOptions extends Common {
  label?: string;
  checked?: boolean;
  disabled?: boolean;
  onChange?: (checked: boolean) => unknown;
}
export const Checkbox = ({ onChange, ...opts }: CheckboxOptions = {}) =>
  el("Checkbox", { ...opts, onChange: wrap(onChange, (p) => p.checked) });

export interface TabsOptions extends Common {
  items: { id: string; label: string; icon?: string; closable?: boolean }[];
  active?: string;
  variant?: P.TabsProps["variant"];
  onSelect?: (id: string) => unknown;
  onClose?: (id: string) => unknown;
}
export const Tabs = ({ onSelect, onClose, ...opts }: TabsOptions) =>
  el("Tabs", { ...opts, onSelect: wrap(onSelect, (p) => p.id), onClose: wrap(onClose, (p) => p.id) });

// --- Window parts --------------------------------------------------------------

export const DragRegion = (...args: ((Common & { doubleClick?: "maximize" | "none" }) | Child)[]) =>
  container("DragRegion")(...(args as (Common | Child)[]));
export const WindowControls = (opts: Common = {}) => el("WindowControls", opts);

export interface TitleBarOptions extends Common {
  title: string;
  /** Extra text in pale type, e.g. the open file. */
  subtitle?: string;
  icon?: string;
}
/**
 * Title bar (D-065): icon, title, subtitle, own children, window buttons; the window can be dragged by the empty
 * space. Without a Spacer among the children they are on the right.
 */
export const TitleBar = (opts: TitleBarOptions, ...children: Child[]) => el("TitleBar", opts, children);

export interface PanelOptions extends Common {
  title: string;
  /** Extra text in the header, e.g. “12 songs”. */
  info?: string;
  /** Buttons on the right in the header. */
  actions?: Child[];
}
/** Panel with a header (D-065); content without padding, so that lists reach the edge. */
export const Panel = ({ actions, ...opts }: PanelOptions, ...children: Child[]) => {
  const buttons = flatten(actions ?? []);
  return el("Panel", opts, [buttons.length > 0 && el("PanelActions", {}, buttons), ...children]);
};

export interface SettingsPageOptions extends Common {
  title: string;
  /** Back button next to the heading; there is none without a handler. */
  onBack?: () => unknown;
}
/** Settings page (D-067): heading, below it the scrollable sections. */
export const SettingsPage = ({ onBack, ...opts }: SettingsPageOptions, ...children: Child[]) =>
  el("SettingsPage", { ...opts, onBack: wrap(onBack, () => undefined) }, children);

export interface SettingsSectionOptions extends Common {
  title: string;
  /** Explanation in pale type. */
  text?: string;
  icon?: string;
}
/** Section of settings (D-067): a card on the page, without a frame in a dialog. */
export const SettingsSection = (opts: SettingsSectionOptions, ...children: Child[]) => el("SettingsSection", opts, children);

export interface FileFieldOptions extends Common {
  label?: string;
  /** Chosen path; empty = nothing chosen. */
  value?: string;
  placeholder?: string;
  buttonLabel?: string;
  /** Open a file (default), choose a folder or a target for saving. */
  kind?: P.FileFieldProps["kind"];
  /** Title of the dialog. */
  title?: string;
  directory?: string;
  /** Only save: suggested file name. */
  fileName?: string;
  filters?: { name: string; extensions: string[] }[];
  /** Places when the interface runs elsewhere (as with `openDialog`). */
  places?: P.FileFieldProps["places"];
  /** Button ✕ for clearing; reports `onChange("")`. */
  clearable?: boolean;
  disabled?: boolean;
  /** Chosen: the path. Cancelling reports nothing. */
  onChange?: (path: string) => unknown;
}
/** Choose a file or folder (D-067): path and button; the host opens the dialog. */
export const FileField = ({ onChange, ...opts }: FileFieldOptions) => el("FileField", { ...opts, onChange: wrap(onChange, (p) => p.value) });

export interface StatusOptions extends Common {
  /** Running at the moment, e.g. “Opening the file …”. */
  busy?: string | null;
  /** Progress 0 … 1 for `busy`. */
  value?: number;
  error?: string | null;
  onDismiss?: () => unknown;
}
/** What is running or went wrong (D-067); takes no room without either. Easiest with `Work`: `Status(work)`. */
export const Status = (status: StatusOptions | { status(): StatusOptions }, opts: Common = {}) => {
  const { busy, error, onDismiss, value, ...rest } = "status" in status ? status.status() : status;
  return el("Status", { ...rest, ...opts, busy: busy || undefined, value: busy ? value : undefined, error: error || undefined, onDismiss: wrap(error ? onDismiss : undefined, () => undefined) });
};

// --- Data -----------------------------------------------------------------------

/** Row: either {id, cells: {...}} or short {id, column: value, ...}. */
export type TableRowInput = P.TableRow | ({ id: string } & Record<string, P.CellValue>);

export interface TableOptions extends Common {
  columns: P.TableColumn[];
  rows: TableRowInput[];
  /** Cell changed: row id, column id, new value (for number columns number or null). */
  onEdit?: (row: string, column: string, value: P.CellValue) => unknown;
  /** Id of the selected row. */
  selected?: string;
  /** Row chosen (click or keyboard). */
  onSelect?: (row: string) => unknown;
}

const normRow = (r: TableRowInput): P.TableRow => {
  if ("cells" in r && typeof r.cells === "object" && r.cells !== null) return r as P.TableRow;
  const { id, ...cells } = r as { id: string } & Record<string, P.CellValue>;
  return { id: String(id), cells };
};

/** Small table (up to 1000 rows). */
export const Table = ({ onEdit, onSelect, rows, ...opts }: TableOptions) =>
  el("Table", {
    ...opts,
    rows: rows.map(normRow),
    onSelect: wrap(onSelect, (p) => String(p.row)),
    onEdit: onEdit
      ? (p: Record<string, unknown>) => onEdit(String(p.row), String(p.column), (p.value ?? null) as P.CellValue)
      : undefined,
  });

export interface ChartOptions extends Common {
  kind: P.ChartProps["kind"];
  items: P.ChartItem[];
  title?: string;
  legend?: boolean;
  decimals?: number;
}

/** Chart with a few values; the colors come from the theme (chart-1 … chart-8). */
export const Chart = (opts: ChartOptions) => el("Chart", opts);

/** A point the mouse is over or that was clicked (values of the point). */
export interface TrendPointEvent {
  series: string;
  index: number;
  x: number | string;
  y: number | null;
}

/** Dragging a point: x/y is the mouse position in data values (for dates the nearest day). */
export interface TrendDragEvent {
  phase: "start" | "move" | "end";
  series: string;
  index: number;
  x: number | string;
  y: number;
}

/** Series: points as {x, y} or short as [x, y] – or live from a buffer. */
export type TrendSeriesInput = {
  id: string;
  label?: string;
  color?: P.ColorValue;
} & (
  | { points: (P.TrendPoint | [number | string, number | null])[]; live?: undefined }
  | {
      /** Buffer with x in dimension 0 and y in dimension 1; the host reads it itself. */
      live: BufferLike;
      /** Ring buffer: show only the newest n rows. */
      liveLast?: number;
      points?: undefined;
    }
);

export interface TrendOptions extends Common {
  series: TrendSeriesInput[];
  xKind?: "number" | "date";
  title?: string;
  xMin?: number;
  xMax?: number;
  yMin?: number;
  yMax?: number;
  decimals?: number;
  area?: boolean;
  tooltip?: boolean;
  selected?: P.TrendPointRef;
  /** Pause live lines; the state shown last stays. */
  paused?: boolean;
  /** Default behavior for zooming and moving (D-021). */
  view?: TrendView;
  /** Control the view yourself: x range (or follow the end) … */
  xView?: P.ViewRange | P.ViewFollow;
  /** … and y range. */
  yView?: P.ViewRange;
  /** Handle gestures yourself (instead of `view`). */
  onViewGesture?: (gesture: ViewGesture) => unknown;
  /** Mouse over a point (null: gone again). */
  onPointHover?: (point: TrendPointEvent | null) => unknown;
  onPointClick?: (point: TrendPointEvent) => unknown;
  /** Set → points can be dragged. The app decides what happens then. */
  onPointDrag?: (drag: TrendDragEvent) => unknown;
  onSeriesHover?: (series: string | null) => unknown;
  onSeriesClick?: (series: string) => unknown;
}

/** Line chart over numbers or days; lines and points report events. */
export const Trend = ({ series, view, onViewGesture, onPointHover, onPointClick, onPointDrag, onSeriesHover, onSeriesClick, ...opts }: TrendOptions) =>
  el("Trend", {
    ...(view ? view.props(opts.paused ?? false) : {}),
    ...opts,
    onViewGesture: wrap(onViewGesture ?? (view ? (g: ViewGesture) => view.handle(g) : undefined), (p) => p as unknown as ViewGesture),
    series: series.map((s) =>
      s.live !== undefined
        ? { ...s, live: buffer(s.live) }
        : { ...s, points: s.points.map((pt) => (Array.isArray(pt) ? { x: pt[0], y: pt[1] } : pt)) },
    ),
    onPointHover: wrap(onPointHover, (p) => (p.series === null ? null : (p as unknown as TrendPointEvent))),
    onPointClick: wrap(onPointClick, (p) => p as unknown as TrendPointEvent),
    onPointDrag: wrap(onPointDrag, (p) => p as unknown as TrendDragEvent),
    onSeriesHover: wrap(onSeriesHover, (p) => (p.series ?? null) as string | null),
    onSeriesClick: wrap(onSeriesClick, (p) => String(p.series)),
  });

// --- Datasets, lists, controls (protocol 0.2) --------------------------------------

const DATA_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Reference to a dataset the app has sent with `app.setData(name, …)` (D-023). */
export function data(name: string): P.DataRef {
  if (!DATA_NAME.test(name)) throw new Error(`Invalid name of a dataset: ${JSON.stringify(name)}`);
  return { $data: name };
}

/** Button of a list: icon name, [icon, hint] or {icon, label}. */
export type ListActionInput = string | [string, string] | P.ListAction;
const normAction = (a: ListActionInput | undefined): P.ListAction | undefined =>
  a === undefined ? undefined : typeof a === "string" ? { icon: a } : Array.isArray(a) ? { icon: a[0], label: a[1] } : a;

/** Entry of a context menu: "-" = separator, [id, label, icon?, hint?] or {id, label, icon?, disabled?, hint?}. */
export type MenuEntryInput = "-" | [string, string, string?, string?] | P.MenuEntry;
export const normMenu = (m: MenuEntryInput[] | undefined): P.MenuEntry[] | undefined =>
  m?.map((e) => {
    if (e === "-") return { separator: true as const };
    if (Array.isArray(e)) {
      const [id, label, icon, hint] = e;
      return { id, label, ...(icon ? { icon } : {}), ...(hint ? { hint } : {}) };
    }
    return e;
  });

export interface GroupedListOptions extends Common {
  /** Groups directly (up to 1000) or `data("name")` with `kind: "groups"`. */
  groups: P.GroupedListGroup[] | P.DataRef;
  /** Ids of marked items – directly or `data("name")` with `kind: "ids"`. */
  marked?: string[] | P.DataRef;
  /** Ids of items shown muted (half transparent) – like `marked`. */
  dimmed?: string[] | P.DataRef;
  /** Keys the list reports, e.g. ["Delete", "Shift+Delete"]. */
  keys?: string[];
  /** A key from `keys` was pressed; with the selected row. */
  onKey?: (key: string, group: string | null, item: string | null, marked: boolean) => unknown;
  /** Basic state: all open (true) or closed (false). */
  expandAll?: boolean;
  /** Groups that differ from the basic state. */
  toggled?: string[];
  selected?: { group: string; item?: string | null };
  current?: string;
  currentIcon?: string;
  action?: ListActionInput;
  markedAction?: ListActionInput;
  metaWidths?: number[];
  indexBar?: boolean;
  empty?: string;
  /** false: no images for the groups (e.g. folders with files). */
  groupImages?: boolean;
  /** Opening/closing requested; the app sends the new state. */
  onToggle?: (group: string, expanded: boolean) => unknown;
  onSelect?: (group: string, item: string | null) => unknown;
  /** Button on the right; `item` is null for the header, `marked` the state before the click. */
  onAction?: (group: string, item: string | null, marked: boolean) => unknown;
  /** Double click or Enter. */
  onActivate?: (group: string, item: string | null, marked: boolean) => unknown;
  /** Context menu of an item (right click, context menu key), e.g. [["details", "Details …", "info"], "-", …]. */
  itemMenu?: MenuEntryInput[];
  /** Context menu of a header. */
  groupMenu?: MenuEntryInput[];
  /** An entry from `itemMenu`/`groupMenu` was chosen. */
  onMenu?: (id: string, group: string, item: string | null, marked: boolean) => unknown;
}

/** List of groups (e.g. albums) with items; the host draws only the visible part. */
export const GroupedList = ({ onToggle, onSelect, onAction, onActivate, onKey, onMenu, itemMenu, groupMenu, action, markedAction, ...opts }: GroupedListOptions) =>
  el("GroupedList", {
    ...opts,
    itemMenu: normMenu(itemMenu),
    groupMenu: normMenu(groupMenu),
    onMenu: onMenu
      ? (p: Record<string, unknown>) => onMenu(String(p.id), String(p.group), (p.item ?? null) as string | null, p.marked === true)
      : undefined,
    onKey: onKey
      ? (p: Record<string, unknown>) =>
          onKey(String(p.key), (p.group ?? null) as string | null, (p.item ?? null) as string | null, p.marked === true)
      : undefined,
    action: normAction(action),
    markedAction: normAction(markedAction),
    onToggle: onToggle ? (p: Record<string, unknown>) => onToggle(String(p.group), p.expanded === true) : undefined,
    onSelect: onSelect ? (p: Record<string, unknown>) => onSelect(String(p.group), (p.item ?? null) as string | null) : undefined,
    onAction: onAction
      ? (p: Record<string, unknown>) => onAction(String(p.group), (p.item ?? null) as string | null, p.marked === true)
      : undefined,
    onActivate: onActivate
      ? (p: Record<string, unknown>) => onActivate(String(p.group), (p.item ?? null) as string | null, p.marked === true)
      : undefined,
  });

export interface ProgressBarOptions extends Common {
  /** Progress 0 … 1. */
  value?: number;
  /** Usage in segments (shares 0 … 1). */
  segments?: P.ProgressSegment[];
  tone?: P.ProgressBarProps["tone"];
  label?: string;
}
/** Progress or usage; indeterminate without value/segments. */
export const ProgressBar = (opts: ProgressBarOptions = {}) => el("ProgressBar", opts);

export interface DialogOptions extends Common {
  title?: string;
  width?: number;
  /** Escape, click outside or ✕ – the app then leaves the dialog out. */
  onClose?: () => unknown;
}
/** Modal dialog; open as long as it is in the tree. First argument: options, then children. */
export const Dialog = (opts: DialogOptions, ...children: Child[]) => {
  const { onClose, ...rest } = opts;
  return el("Dialog", { ...rest, onClose: wrap(onClose, () => undefined) }, children);
};

export interface PlayerOptions extends Common {
  title?: string;
  subtitle?: string;
  /** Path of an image. */
  image?: string;
  position?: number;
  duration?: number;
  playing?: boolean;
  disabled?: boolean;
  onPlay?: () => unknown;
  onPause?: () => unknown;
  onSeek?: (seconds: number) => unknown;
  onPrevious?: () => unknown;
  onNext?: () => unknown;
}
/** Control bar of a playback; the host plays nothing, it reports the use of the controls. */
export const Player = ({ onPlay, onPause, onSeek, onPrevious, onNext, ...opts }: PlayerOptions = {}) =>
  el("Player", {
    ...opts,
    onPlay: wrap(onPlay, () => undefined),
    onPause: wrap(onPause, () => undefined),
    onSeek: wrap(onSeek, (p) => Number(p.seconds)),
    onPrevious: wrap(onPrevious, () => undefined),
    onNext: wrap(onNext, () => undefined),
  });

export interface TextCompareOptions extends Common {
  left: string;
  right: string;
  /** Common ancestor: three-way comparison (who changed what, conflicts). */
  base?: string;
  leftTitle?: string;
  rightTitle?: string;
}
/** Two versions of a text side by side, differences highlighted (D-050). */
export const TextCompare = (opts: TextCompareOptions) => el("TextCompare", { ...opts });

export type BarcodeFormat = P.BarcodeProps["format"];
export interface BarcodeOptions extends Common {
  format: BarcodeFormat;
  value: string;
  /** How the text becomes bytes; "latin1" also for binary data (one byte per character). */
  encoding?: "utf-8" | "latin1";
  /** Line below the code. */
  text?: string;
  /** Keep the screen bright and awake while the code is visible (capability "display.bright"). */
  bright?: boolean;
}
/** Barcode or matrix code for scanning (D-059), always dark on light. */
export const Barcode = (opts: BarcodeOptions) => el("Barcode", { ...opts });

export interface ImageOptions extends Common {
  /** Path of an image file – or `blob`. */
  path?: string;
  /** Data block (`createBlob`) with the bytes of an image. */
  blob?: DataBlock | string;
  alt?: string;
  fit?: "contain" | "cover";
  /** Keep the screen bright and awake while the image is visible. */
  bright?: boolean;
}
/** Image from a file or from the app's memory (D-059); size via `width`/`height`. */
export const Image = ({ blob, ...opts }: ImageOptions) => el("Image", { ...opts, blob: typeof blob === "object" ? blob.name : blob });

export interface ZoomViewOptions extends Common {
  /** Magnification (default 1: natural size); "fit": just entirely visible. */
  zoom?: number | "fit";
  /** Standard 0.25. */
  min?: number;
  /** Default 8; "fit": at most so large that the content is entirely visible. */
  max?: number | "fit";
  /** The user has changed the zoom, e.g. to remember it. */
  onZoom?: (zoom: number) => unknown;
  /** Click without dragging, also Enter and Escape. */
  onClick?: () => unknown;
}
/** Content to enlarge, shrink and move (D-061): two fingers, mouse wheel, keys, buttons. */
export const ZoomView = ({ onZoom, ...opts }: ZoomViewOptions, ...children: Child[]) =>
  el("ZoomView", { ...opts, onZoom: wrap(onZoom, (p) => p.zoom) }, children);
