#!/usr/bin/env node
// Fake host for conformance tests: behaves like the host binary but draws nothing. Checks every message of the app
// against the schema and plays a fixed scenario:
//   1. wait for window.render + window.show
//   2. trigger the first onClick handler (without “…”) → expects a new window.render
//   3. trigger the first command          → expects a new window.render
//   3b. first table: change the first editable cell (onEdit) → expects a new window.render
//   3c. look for a Trend with onPointDrag (if necessary go through all tabs) and drag
//       a point (start/move/end) → expects a new window.render
//   3d. GroupedList with onAction: action on the first group → expects a new dataset
//       of the marked items (data.set) and a new window.render
//   3e. button whose label ends in “…”: click it (if it opens a dialog of the app, the
//       next “…” button inside it) → expects dialog.open,
//       answers with a path → expects a new window.render
//   1b. app with client audio (D-030): answer audio.open and audio.play, report
//       audio.position → expects a Trend with the wave buffer
//   4. request window.back and window.closing → expects replies with handled and allow
// Result as JSON to $GP_REPORT.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PROTOCOL_VERSION, validateMessage } from "../codegen/typescript/src/index.ts";

const report = { received: 0, errors: [], steps: {}, sdk: null };
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
let renders = 0;
let tree = null;
let shown = false;
const commands = [];
let closingReply = null;
let backReply = null;
const data = new Map();
let dataSteps = 0;
let dialogRequest = null;
const audioCommands = [];

function finish(code) {
  if (process.env.GP_REPORT) writeFileSync(process.env.GP_REPORT, JSON.stringify(report, null, 2));
  process.exit(code);
}
setTimeout(() => {
  report.errors.push("timeout");
  finish(1);
}, 15000).unref();

function findNode(node, pred) {
  if (!node) return null;
  if (pred(node)) return node;
  for (const c of node.children ?? []) {
    const found = findNode(c, pred);
    if (found) return found;
  }
  return null;
}

const waitFor = (cond, what) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - started > 3000) return reject(new Error(`Waiting for ${what} failed`));
      setTimeout(tick, 10);
    };
    tick();
  });

createInterface({ input: process.stdin }).on("line", (line) => {
  report.received++;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    report.errors.push(`Not JSON: ${line}`);
    return;
  }
  const v = validateMessage("app-to-host", msg);
  if (!v.ok) {
    report.errors.push(`${v.message} at ${v.path || "/"}: ${line.slice(0, 200)}`);
    return;
  }
  if (msg.op === "hello") report.sdk = msg.sdk;
  if (msg.op === "dialog.open") dialogRequest = msg;
  else if (msg.op?.startsWith("audio.")) answerAudio(msg);
  else if (typeof msg.id === "number") send({ re: msg.id, ok: true });
  if (msg.op === "data.set") {
    data.set(msg.source, msg.value);
    dataSteps++;
  }
  if (msg.op === "window.render") {
    renders++;
    tree = msg.tree;
  }
  if (msg.op === "commands.register") commands.push(...msg.commands);
  if (msg.op === "window.show") shown = true;
  if ("re" in msg && msg.re === 99) closingReply = msg;
  if ("re" in msg && msg.re === 98) backReply = msg;
});

// Client audio like a host without sound: buffers with fixed names, position after play.
function answerAudio(msg) {
  audioCommands.push(msg.op);
  if (msg.op === "audio.open") {
    send({ re: msg.id, ok: true, result: { sampleRate: 48000, channels: 2, duration: 3, output: "muted (conformance)", buffers: { wave: "k-wave", spectrum: "k-spectrum", history: "k-history" } } });
    return;
  }
  send({ re: msg.id, ok: true });
  if (msg.op === "audio.play") send({ event: "audio.position", seconds: 0.5, duration: 3, playing: true });
}

send({
  event: "hello",
  protocol: PROTOCOL_VERSION,
  host: { version: "0.0.0-fake", backend: "fake", platform: "linux" },
  capabilities: ["audio"],
});

try {
  await waitFor(() => shown && renders > 0, "window.show");
  report.steps.shown = true;

  if (audioCommands.length || process.env.GP_AUDIO) {
    const wave = () => findNode(tree, (n) => n.type === "Trend" && n.props?.series?.some((s) => s.live?.$buffer === "k-wave"));
    await waitFor(() => audioCommands.includes("audio.play") && wave(), "Trend with the buffer of client audio");
    report.steps.audio = true;
  }

  // Buttons with “…” open a dialog; they come in 3e, where it is answered too.
  const click = findNode(tree, (n) => n.props?.onClick?.$handler && !/…$/.test(n.props.label ?? ""))?.props.onClick.$handler;
  if (click) {
    const before = renders;
    send({ event: "handler", handler: click, payload: {} });
    await waitFor(() => renders > before, "render after click");
    report.steps.click = true;
  }

  if (commands.length) {
    const before = renders;
    send({ event: "command.invoke", command: commands[0].id, source: "shortcut" });
    await waitFor(() => renders > before, "render after command");
    report.steps.command = true;
  }

  const table = findNode(tree, (n) => n.type === "Table" && n.props?.onEdit);
  if (table) {
    const col = table.props.columns.find((c) => c.editable) ?? table.props.columns[0];
    const row = table.props.rows[0];
    const value = col.kind === "number" ? 4242 : "Conformance";
    const before = renders;
    send({ event: "handler", handler: table.props.onEdit.$handler, payload: { row: row.id, column: col.id, value } });
    await waitFor(() => renders > before, "render after edit");
    const after = findNode(tree, (n) => n.type === "Table");
    const cell = after?.props.rows.find((r) => r.id === row.id)?.cells[col.id];
    if (cell !== value) throw new Error(`After editing the table shows ${JSON.stringify(cell)} instead of ${JSON.stringify(value)}`);
    report.steps.edit = true;
  }

  // Look for a Trend, through the tabs if necessary.
  const overTabs = async (there) => {
    const findTabs = () => findNode(tree, (n) => n.type === "Tabs" && n.props?.onSelect);
    for (const item of findTabs()?.props.items ?? []) {
      if (there()) break;
      // Handler ids are valid only for the last two trees – so search anew every time.
      const tabs = findTabs();
      const before = renders;
      send({ event: "handler", handler: tabs.props.onSelect.$handler, payload: { id: item.id } });
      await waitFor(() => renders > before, `render after tab ${item.id}`);
    }
    return there();
  };
  const hasTrend = () => findNode(tree, (n) => n.type === "Trend" && n.props?.onPointDrag);
  await overTabs(hasTrend);
  const trend = hasTrend();
  if (trend) {
    const series = trend.props.series[0];
    const index = Math.min(1, series.points.length - 1);
    const pt = series.points[index];
    const h = trend.props.onPointDrag.$handler;
    const before = renders;
    for (const phase of ["start", "move", "end"]) {
      send({ event: "handler", handler: h, payload: { phase, series: series.id, index, x: pt.x, y: 77.5 } });
    }
    await waitFor(() => renders > before, "render after dragging");
    report.trendAfterDrag = hasTrend()?.props.series[0].points[index] ?? null;
    report.steps.drag = true;
  }

  const list = () => findNode(tree, (n) => n.type === "GroupedList" && n.props?.onAction);
  if (list()) {
    const props = list().props;
    const groups = Array.isArray(props.groups) ? props.groups : data.get(props.groups.$data);
    if (!groups?.length) throw new Error("GroupedList without groups (dataset missing?)");
    const earlier = { renders, dataSteps };
    send({ event: "handler", handler: props.onAction.$handler, payload: { group: groups[0].id, item: null, marked: false } });
    await waitFor(() => renders > earlier.renders && dataSteps > earlier.dataSteps, "dataset and render after action");
    const m = list().props.marked;
    const highlighted = Array.isArray(m) ? m : data.get(m?.$data) ?? [];
    report.markedAfterAction = highlighted.length;
    report.steps.list = true;
    // Context menu: choose the first command of the header → the app redraws.
    const p2 = list().props;
    const command = p2.groupMenu?.find((e) => e.id);
    if (p2.onMenu && command) {
      const before = renders;
      send({ event: "handler", handler: p2.onMenu.$handler, payload: { id: command.id, group: groups[0].id, item: null, marked: true } });
      await waitFor(() => renders > before, "render after a choice in the context menu");
      report.steps.menu = true;
    }
  }

  const button = await overTabs(() => findNode(tree, (n) => n.type === "Button" && n.props?.onClick && /…$/.test(n.props?.label ?? "")));
  if (button) {
    // “…” opens a file dialog – or first a dialog of the app that again contains a “…” button (e.g. “Manage folders …”
    // → “Upload folder …”).
    for (let k = button, depth = 0; k && dialogRequest === null && depth < 3; depth++) {
      const earlier = renders;
      send({ event: "handler", handler: k.props.onClick.$handler, payload: {} });
      await waitFor(() => dialogRequest !== null || renders > earlier, "dialog.open or a dialog of the app");
      const label = k.props.label;
      k = dialogRequest ? null : findNode(tree, (n) => n.type === "Button" && n.props?.onClick && /…$/.test(n.props?.label ?? "") && n.props.label !== label);
    }
    await waitFor(() => dialogRequest !== null, "dialog.open");
    const before = renders;
    // Saving: into a folder of our own, afterwards the file must be there (writeFile/write_file).
    const target = dialogRequest.kind === "save" ? join(dirname(process.env.GP_REPORT), dialogRequest.fileName ?? "file") : "/tmp/conformance";
    send({ re: dialogRequest.id, ok: true, result: { paths: [target] } });
    await waitFor(() => renders > before, "render after the file dialog");
    // The app may redraw while it is still writing; the finished file appears all at once (writeFile/write_file).
    if (dialogRequest.kind === "save") await waitFor(() => existsSync(target), "the saved file");
    if (dialogRequest.kind === "save") report.saved = readFileSync(target, "utf8");
    report.steps.dialog = true;
  }

  // Back (window.back): the app says whether it did something.
  send({ op: "window.back", id: 98 });
  await waitFor(() => backReply !== null, "reply to window.back");
  report.steps.back = typeof backReply.result?.handled === "boolean";

  send({ op: "window.closing", id: 99 });
  await waitFor(() => closingReply !== null, "reply to window.closing");
  report.steps.closing = closingReply.result?.allow;
  finish(report.errors.length ? 1 : 0);
} catch (e) {
  report.errors.push(e.message);
  finish(1);
}
