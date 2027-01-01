// Tables and charts – example app in TypeScript.
//
// Tab “Distribution”: on the left a table with name and value (both editable), on the right a pie chart that shows
// every change immediately.
//
// Tab “Trend”: at the top a trend chart over July 2028, below it a table with date (read only) and value. Values
// change in the table or by dragging the points. The host only reports the dragging – that a point moves only
// vertically is decided by this app (see pointDragged).
// “Save …” writes the values as a CSV file to wherever the user wants.
// Start:  scripts/run-example.sh table ts
import {
  App,
  Button,
  Card,
  Chart,
  Column,
  Label,
  Row,
  Spacer,
  Table,
  Tabs,
  token,
  Trend,
  type TrendDragEvent,
  type TrendPointEvent,
  writeFile,
  TitleBar,
} from "glacierpane";

const app = new App({
  id: "eu.glacierpane.examples.table",
  name: "Tables and charts",
  window: { width: 1100, height: 640, minWidth: 720, minHeight: 420 },
  theme: { accent: "#0d9488", density: "compact", mode: "system" },
});

const TESTVALUES: [string, number][] = [
  ["Rent", 950], ["Groceries", 420], ["Transport", 180], ["Insurance", 140],
  ["Leisure", 220], ["Energy", 95], ["Internet & Phone", 45], ["Other", 130],
];

interface Row {
  id: string;
  name: string;
  value: number | null;
}

const testValues = (): Row[] => TESTVALUES.map(([name, value], i) => ({ id: `r${i + 1}`, name, value }));

interface Tag {
  id: string;
  date: string;
  value: number | null;
}

/** 31 days, 2028-07-01 to 2028-07-31, with a slightly wavering rise. */
const julydays = (): Tag[] =>
  Array.from({ length: 31 }, (_, i) => {
    const t = i + 1;
    const dd = String(t).padStart(2, "0");
    return { id: `d${dd}`, date: `2028-07-${dd}`, value: Math.round((100 + 18 * Math.sin(t / 3.2) + 1.2 * t) * 10) / 10 };
  });

const state: {
  tab: string;
  rows: Row[];
  kind: "pie" | "donut";
  days: Tag[];
  selection: string | null;
  hover: number | null;
  message: string | null;
} = { tab: "distribution", rows: testValues(), kind: "pie", days: julydays(), selection: null, hover: null, message: null };

const number = (x: number, digits = 2) =>
  x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const euro = (x: number) => `€${number(x)}`;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dateLong = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()}.${d.getUTCMonth() + 1}.${d.getUTCFullYear()}`;
};

const sum = () => state.rows.reduce((s, z) => s + (typeof z.value === "number" ? z.value : 0), 0);

function edited(rowId: string, column: string, value: string | number | null) {
  const z = state.rows.find((z) => z.id === rowId);
  if (!z) return;
  if (column === "name") z.name = String(value ?? "");
  if (column === "value") z.value = typeof value === "number" ? value : null;
}

const titlebar = () =>
  TitleBar(
    { title: "Charts", icon: "chart-pie" },
    Tabs({
      items: [
        { id: "distribution", label: "Distribution", icon: "chart-pie" },
        { id: "trend", label: "Trend", icon: "chart-line" },
      ],
      active: state.tab,
      variant: "titlebar",
      onSelect: (tab) => (state.tab = tab),
    }),
    Spacer(),
    Button({
      label: "Test values",
      icon: "rotate-ccw",
      variant: "ghost",
      onClick: () => {
        state.rows = testValues();
        state.days = julydays();
      },
    }),
    Button({
      icon: app.mode === "dark" ? "sun" : "moon",
      variant: "ghost",
      tooltip: "Switch light/dark",
      onClick: () => app.theme({ mode: app.mode === "dark" ? "light" : "dark" }),
    }),
  );

/** Save values as CSV; message for the status bar. */
async function save() {
  try {
    const [path] = await app.openDialog({
      kind: "save", title: "Save values", fileName: "values.csv", filters: [{ name: "CSV table", extensions: ["csv"] }],
    });
    if (!path) return; // cancelled
    const field = (s: string) => (/[;"\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
    await writeFile(path, ["Name;Value", ...state.rows.map((z) => `${field(z.name)};${z.value ?? ""}`)].join("\n") + "\n");
    state.message = `Saved: ${path.split(/[\\/]/).pop()}`;
  } catch (e) {
    state.message = `Saving does not work: ${(e as Error).message}`;
  }
}

const table = () =>
  Card(
    { grow: 1, minWidth: 320 },
    Label("Values", { variant: "heading" }),
    Label("Click a cell or start typing to change it. Enter applies, Esc cancels.", { variant: "muted" }),
    Table({
      columns: [
        { id: "name", label: "Name", editable: true },
        { id: "value", label: "Value", kind: "number", editable: true, decimals: 2, width: 140 },
      ],
      rows: state.rows.map((z) => ({ id: z.id, name: z.name, value: z.value })),
      onEdit: edited,
      grow: 1,
    }),
    Row({ gap: 12 }, Button({ label: "Save …", icon: "save", onClick: save }), Spacer(), Label("Total", { variant: "muted" }), Label(euro(sum()), { variant: "heading" })),
  );

const chart = () =>
  Card(
    { grow: 1, minWidth: 360 },
    Row(
      { align: "center" },
      Label("Distribution", { variant: "heading" }),
      Spacer(),
      Tabs({
        items: [
          { id: "pie", label: "Pie" },
          { id: "donut", label: "Ring" },
        ],
        active: state.kind,
        variant: "pill",
        onSelect: (kind) => (state.kind = kind === "donut" ? "donut" : "pie"),
      }),
    ),
    Chart({
      kind: state.kind,
      items: state.rows.map((z) => ({ label: z.name || "–", value: Math.max(0, z.value ?? 0) })),
      decimals: 2,
      grow: 1,
    }),
  );

// --- Tab „Trend" ----------------------------------------------------------------

const indexOfItem = (rowId: string | null) => state.days.findIndex((t) => t.id === rowId);

/**
 * The host reports the mouse position (date, value). This app lets points move only vertically: the date stays,
 * only the value follows the mouse (not below 0).
 * Another app could do something completely different here.
 */
function pointDragged(e: TrendDragEvent) {
  const tag = state.days[e.index];
  if (!tag) return;
  state.selection = tag.id;
  if (e.phase === "move" || e.phase === "end") tag.value = Math.round(Math.max(0, e.y) * 10) / 10;
}

const pointHover = (p: TrendPointEvent | null) => (state.hover = p ? p.index : null);
const pointClicked = (p: TrendPointEvent) => (state.selection = state.days[p.index]?.id ?? null);

function valueEdited(rowId: string, column: string, value: string | number | null) {
  const tag = state.days[indexOfItem(rowId)];
  if (tag && column === "value") tag.value = typeof value === "number" ? value : null;
}

function trendTab() {
  const selection = indexOfItem(state.selection);
  return Column(
    { grow: 1, gap: 16, padding: 20 },
    Card(
      { grow: 3, minHeight: 240 },
      Row(
        { align: "center" },
        Label("Trend July 2028", { variant: "heading" }),
        Spacer(),
        Label("Drag points up or down – or change the values below.", { variant: "muted" }),
      ),
      Trend({
        series: [{ id: "value", label: "Value", points: state.days.map((t) => [t.date, t.value] as [string, number | null]) }],
        xKind: "date",
        decimals: 1,
        selected: selection >= 0 ? { series: "value", index: selection } : undefined,
        onPointHover: pointHover,
        onPointClick: pointClicked,
        onPointDrag: pointDragged,
        grow: 1,
      }),
    ),
    Card(
      { grow: 2, minHeight: 160, padding: 12 },
      Table({
        columns: [
          { id: "date", label: "Date", kind: "date" },
          { id: "value", label: "Value", kind: "number", editable: true, decimals: 1, width: 160 },
        ],
        rows: state.days.map((t) => ({ id: t.id, date: t.date, value: t.value })),
        onEdit: valueEdited,
        selected: state.selection ?? undefined,
        onSelect: (row) => (state.selection = row),
        grow: 1,
      }),
    ),
  );
}

function trendStatus(): [string, string] {
  const values = state.days.map((t) => t.value).filter((w): w is number => typeof w === "number");
  let left = "Dragging changes the value, a click selects the row";
  const t = state.hover !== null ? state.days[state.hover] : undefined;
  if (t) left = `${dateLong(t.date)}: ${number(t.value ?? 0, 1)}`;
  const cut = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  return [left, `Durchschnitt: ${number(cut, 1)} · Max: ${number(values.length ? Math.max(...values) : 0, 1)}`];
}

app.window(() => {
  const trend = state.tab === "trend";
  const [left, right] = trend
    ? trendStatus()
    : [state.message ?? `${state.rows.length} entries`, `Sum: ${euro(sum())}`];
  return Column(
    titlebar(),
    trend ? trendTab() : Row({ grow: 1, gap: 16, padding: 20, align: "stretch" }, table(), chart()),
    Row(
      { height: 26, padding: [0, 12], gap: 12, align: "center", background: token("surface-sunken"), borderTop: token("border") },
      Label(left, { variant: "caption" }),
      Spacer(),
      Label(right, { variant: "caption" }),
    ),
  );
});

app.onClose(() => true);

process.exitCode = await app.run();
