// Collection – example app in TypeScript: grouped list with datasets, progress, dialog, file dialog and playback bar
// (protocol 0.2).
//
// The albums go to the host once as a dataset (`app.setData`); the tree only refers to it. Marking (+/−) sends only
// the list of marked ids.
//
// “Manage folders …”: the folders are entirely virtual and live in the app's memory – at the beginning four test
// folders. You can delete one or upload a new one; uploading uses the file dialog, then the app reads the files
// (readFolder, readFile) into memory. It does this the same way in every environment: desktop, web (app on the server)
// and web-standalone (in the browser).
//
// Playing: ClientAudio – the sound plays at the user's place. The bytes come from the app's memory as a data block
// (createBlob, D-032); the test folders get generated tones for that. If the host cannot play sound, the player only
// pretends.
//
// Start:  just run collection ts   (on the web: --web or --web-standalone)
import {
  App, Button, Column, Dialog, UndoStack, GroupedList, Icon, Label, Player, ProgressBar, Row, Spacer, data, token,
  readFile, readFolder, ClientAudio, createBlob, type DataBlock, type MenuEntryInput, TitleBar,
} from "glacierpane";

const app = new App({
  id: "eu.glacierpane.examples.collection",
  name: "Collection",
  window: { width: 1000, height: 680, minWidth: 600, minHeight: 420 },
  theme: { accent: "#0d9488", density: "compact", mode: "system" },
});

const ALBUMS: [string, string, number, string[]][] = [
  ["Sunset Glow", "The Breeze", 1998, ["Morning", "Noon", "Evening", "Night"]],
  ["Blue Hour", "The Breeze", 2003, ["Dusk", "Lantern", "Way Home"]],
  ["Café", "Coffeehouse Trio", 2011, ["Espresso", "Melange", "Café au Lait", "Café Crème", "Cappuccino"]],
  ["Birds of Passage", "Nordwind", 1987, ["Departure", "Above the Sea", "Arrival"]],
];
const LENGTH = 10; // Seconds per test song

// --- Folders in memory --------------------------------------------------------------
interface File {
  title: string;
  kind: string;
  /** Content; null for the test folders (they have no real files). */
  content: Uint8Array | null;
}
interface Folder {
  id: string;
  name: string;
  subtitle: string;
  files: File[];
}
let folder: Folder[] = ALBUMS.map(([album, band, year, title], ai) => ({
  id: `a${ai}`, name: band, subtitle: `${album} (${year})`,
  files: title.map((t) => ({ title: t, kind: "Test", content: null })),
}));
let uploaded = 0;

type Group = { id: string; title: string; subtitle: string; index: string; meta: string[]; items: { id: string; number: string; title: string; meta: string[] }[] };
let songs = new Map<string, [string, string]>();
let groups: Group[] = [];
const time = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
/** Rebuild the list from the folders and send it as a dataset. */
const setup = () => {
  songs = new Map();
  groups = folder.map((o) => ({
    id: o.id, title: o.name, subtitle: o.subtitle, index: (o.name.startsWith("The ") ? o.name[4] : o.name[0])!.toUpperCase(),
    meta: [o.files.some((d) => d.content) ? `${o.files.length} tracks` : time(o.files.length * LENGTH)],
    items: o.files.map((d, ti) => {
      const id = `${o.id}t${ti}`;
      songs.set(id, [d.title, o.name]);
      return { id, number: `${ti + 1}.`, title: d.title, meta: [d.content ? d.kind : time(LENGTH)] };
    }),
  }));
  app.setData("albums", groups);
};
setup();
app.setData("highlighted", [], "ids");

const state = {
  muted: new Set<string>(),
  highlighted: new Set<string>(),
  allOpened: true,
  deviating: new Set<string>(),
  selection: null as { group: string; item: string | null } | null,
  dialog: false,
  manage: false,
  message: null as string | null,
  loading: false,
  plays: false,
  title: null as string | null,
  start: 0,
  pos: 0,
};

const mark = (ids: string[], on: boolean) => {
  for (const i of ids) on ? state.highlighted.add(i) : state.highlighted.delete(i);
  app.setData("highlighted", [...state.highlighted].sort(), "ids");
};
const group = (gid: string) => groups.find((g) => g.id === gid)!;
// Marking goes through actions: Ctrl+Z takes back, Ctrl+Y redoes (D-027).
const stack = new UndoStack(app);
const action = (gid: string, item: string | null, highlighted: boolean) => {
  const ids = item ? [item] : group(gid).items.map((i) => i.id);
  const name = (item ? songs.get(item)![0] : group(gid).subtitle!) + (highlighted ? " unmark" : " mark");
  stack.run({ name, do: () => mark(ids, !highlighted), undo: () => mark(ids, highlighted) });
};
// Del mutes the selected row, Shift+Del undoes that.
// Context menu (right click): the same as the button or Del/Shift+Del.
const MENU: MenuEntryInput[] = [
  ["mark", "Mark / unmark", "check"], "-",
  ["dim", "Mute", "eye-off", "Del"], ["show", "Back to normal", "eye", "Shift+Del"],
];
const menu = (choice: string, gid: string, item: string | null, highlighted: boolean) => {
  if (choice === "mark") action(gid, item, highlighted);
  else if (choice === "dim" || choice === "show") keypress(choice === "dim" ? "Delete" : "Shift+Delete", gid, item);
};

const keypress = (key: string, gid: string | null, item: string | null) => {
  if (gid === null) return;
  for (const id of item ? [item] : group(gid).items.map((i) => i.id)) {
    if (key === "Delete") state.muted.add(id);
    else state.muted.delete(id);
  }
};
const collapse = (gid: string, opened: boolean) =>
  opened !== state.allOpened ? state.deviating.add(gid) : state.deviating.delete(gid);
const all = (opened: boolean) => {
  state.allOpened = opened;
  state.deviating = new Set();
};
// --- Play --------------------------------------------------------------------------------
const audio = new ClientAudio(app, { onPosition: () => app.render(), onEnded: () => app.render() });
const realSound = () => app.capabilities.has("audio") && app.capabilities.has("blobs");
/** Data blocks per song (created once, released with the folder). */
const blocks = new Map<string, DataBlock>();

/** Test song as WAV in memory: a little sequence of tones, slightly different per song (22,050 Hz, mono, 16 bit). */
function testSong(nr: number): Uint8Array {
  const rate = 22050;
  const n = rate * LENGTH;
  const b = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (o: number, t: string) => [...t].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  text(0, "RIFF"); b.setUint32(4, 36 + n * 2, true); text(8, "WAVEfmt ");
  b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, rate, true); b.setUint32(28, rate * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true);
  text(36, "data"); b.setUint32(40, n * 2, true);
  const ladder = [0, 2, 4, 7, 9, 12, 9, 7];
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const note = ladder[(Math.floor(t * 2) + nr) % ladder.length]!;
    const f = 220 * 2 ** ((note + (nr % 5) * 2) / 12);
    const shell = Math.min(1, (t * 2) % 1 * 20) * Math.exp(-((t * 2) % 1) * 3);
    b.setInt16(44 + i * 2, Math.round(0.3 * shell * Math.sin(2 * Math.PI * f * t) * 32767), true);
  }
  return new Uint8Array(b.buffer);
}

const songBytes = (id: string): Uint8Array | null => {
  const [oid, ti] = id.split("t") as [string, string];
  const o = folder.find((x) => x.id === oid);
  const d = o?.files[Number(ti)];
  if (!o || !d) return null;
  return d.content ?? testSong(folder.indexOf(o) * 3 + Number(ti));
};

// Without sound at the host: the player only pretends (clock of the app).
const now = () => performance.now() / 1000;
const position = () => (realSound() ? audio.seconds : state.pos + (state.plays ? now() - state.start : 0));
const plays = () => (realSound() ? audio.playing : state.plays);

const play = async () => {
  const a = state.selection;
  const fresh = a?.item && state.title !== a.item ? a.item : null;
  if (fresh) {
    state.title = fresh;
    state.pos = 0;
  }
  if (!state.title) return;
  if (!realSound()) {
    state.pos = position();
    state.start = now();
    state.plays = true;
    return;
  }
  try {
    if (fresh || !audio.info) {
      let block = blocks.get(state.title);
      if (!block) {
        const bytes = songBytes(state.title);
        if (!bytes) return;
        block = await createBlob(bytes);
        blocks.set(state.title, block);
      }
      const [title, subtitle] = songs.get(state.title)!;
      await audio.open(block, { analysis: false, title, subtitle });
    }
    await audio.play();
    state.message = null;
  } catch (e) {
    state.message = `Playing does not work: ${(e as Error).message}`;
  }
};
const pause = async () => {
  if (realSound()) return audio.pause().catch(() => {});
  state.pos = position();
  state.plays = false;
};
const search = async (s: number) => {
  if (realSound()) return audio.seek(s).catch(() => {});
  state.pos = s;
  state.start = now();
};
// Uploading: choose a folder in the file dialog (desktop: from the computer, web: upload to the server,
// web-standalone: into the browser), then read all music files into memory. Without music files the example takes all
// files.
const MUSIC = new Set(["mp3", "flac", "ogg", "oga", "opus", "wav", "m4a", "aac", "aiff", "aif", "wma", "mka"]);
const extension = (n: string) => n.split(".").pop()!.toLowerCase();
const titleFrom = (file: string) => file.replace(/\.[^.]+$/, "").replace(/^\d+\s*[-.]?\s*/, "") || file;
const size = (b: number) => (b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 ** 2).toFixed(1)} MB`);
const bytes = (o: Folder) => o.files.reduce((a, d) => a + (d.content?.length ?? 0), 0);

const upload = async () => {
  state.message = null;
  let paths: string[];
  try {
    paths = await app.openDialog({ kind: "folder", title: "Upload folder" });
  } catch {
    state.message = "The host has no file dialog.";
    return;
  }
  const path = paths[0];
  if (!path) return; // cancelled
  state.loading = true;
  app.render();
  try {
    const all = await readFolder(path);
    const music = all.filter((d) => MUSIC.has(extension(d.relative)));
    const list = music.length ? music : all;
    if (!list.length) {
      state.message = "The folder is empty.";
      return;
    }
    const files: File[] = [];
    for (const d of list) files.push({ title: titleFrom(d.relative.split("/").pop()!), kind: extension(d.relative).toUpperCase(), content: await readFile(d.path) });
    const name = path.split("/").filter(Boolean).pop() ?? path;
    folder = [...folder, { id: `u${++uploaded}`, name, subtitle: music.length ? "uploaded" : "uploaded · no music, all files", files }];
    setup();
  } catch (e) {
    state.message = `Folder not readable: ${(e as Error).message}`;
  } finally {
    state.loading = false;
  }
};

const remove = (id: string) => {
  folder = folder.filter((o) => o.id !== id);
  const way = (i: string) => i.startsWith(`${id}t`);
  for (const i of [...state.highlighted]) if (way(i)) state.highlighted.delete(i);
  for (const i of [...state.muted]) if (way(i)) state.muted.delete(i);
  if (state.title && way(state.title)) {
    state.title = null;
    state.plays = false;
    if (realSound()) audio.close().catch(() => {});
  }
  for (const [i, b] of blocks) {
    if (!way(i)) continue;
    b.release();
    blocks.delete(i);
  }
  if (state.selection?.group === id) state.selection = null;
  setup();
  app.setData("highlighted", [...state.highlighted].sort(), "ids");
};

const titlebar = () => TitleBar({ title: "Collection", icon: "library" });

const header = () => {
  const n = state.highlighted.size;
  const overall = groups.reduce((a, g) => a + g.items.length, 0);
  return Row(
    { gap: 8, padding: [6, 12], align: "center", borderBottom: token("border") },
    Button({ label: "Open all", icon: "chevrons-down", variant: "ghost", onClick: () => all(true) }),
    Button({ label: "Close all", icon: "chevrons-up", variant: "ghost", onClick: () => all(false) }),
    Button({ command: "edit.undo", icon: "undo-2", variant: "ghost" }),
    Button({ command: "edit.redo", icon: "redo-2", variant: "ghost" }),
    Spacer(),
    Label(`${n} of ${overall} marked`, { variant: "caption" }),
    // Without folders there is nothing to mark: 0 instead of 0/0 (NaN would be null in the protocol).
    ProgressBar({ value: overall ? n / overall : 0, label: `${overall ? Math.round((100 * n) / overall) : 0} %`, width: 120 }),
    Button({ label: "Manage folders …", icon: "folder-cog", onClick: () => (state.manage = true) }),
    Button({ label: "Info", icon: "info", onClick: () => (state.dialog = true) }),
  );
};

const dialog = () => {
  if (!state.dialog) return null;
  const closed = () => (state.dialog = false);
  return Dialog(
    { title: "About the collection", width: 420, onClose: closed },
    Label("The albums are in the host once as a dataset; marking only uses a list of ids."),
    ProgressBar({ segments: [{ value: 0.35, label: "Music" }, { value: 0.2, label: "Other files" }, { value: 0.45, label: "free", color: token("surface-sunken") }] }),
    Label(`${folder.length} folders in memory`, { variant: "caption" }),
    Row({ gap: 8 }, Spacer(), Button({ label: "Close", variant: "primary", onClick: closed })),
  );
};

const manage = () => {
  if (!state.manage) return null;
  const closed = () => (state.manage = false);
  return Dialog(
    { title: "Manage folders", width: 520, onClose: closed },
    Label("The folders are virtual and live in the app's memory; uploads stay there until the app ends."),
    Column(
      { gap: 2 },
      ...folder.map((o) =>
        Row(
          { key: o.id, gap: 10, align: "center", padding: [4, 0] },
          Icon("folder", { size: 16, foreground: token("accent") }),
          Column({ grow: 1, gap: 0 }, Label(o.name), Label(`${o.subtitle} · ${o.files.length} tracks${bytes(o) ? ` · ${size(bytes(o))}` : ""}`, { variant: "caption" })),
          Button({ label: "Delete", icon: "trash", variant: "ghost", onClick: () => remove(o.id) }),
        ),
      ),
      ...(folder.length ? [] : [Label("No folders.", { variant: "caption" })]),
    ),
    ...(state.message ? [Label(state.message, { foreground: token("danger") })] : []),
    Row(
      { gap: 8 },
      Button({ label: state.loading ? "Loading …" : "Upload folder …", icon: "upload", variant: "primary", disabled: state.loading, onClick: upload }),
      Spacer(),
      Button({ label: "Close", onClick: closed }),
    ),
  );
};

const player = () => {
  const t = state.title;
  const [title, band] = (t && songs.get(t)) || ["Nothing chosen", ""];
  const under = !state.manage && state.message ? state.message : band;
  return Player({
    title: title, subtitle: under, position: t ? position() : 0,
    duration: t ? (realSound() ? (audio.duration ?? undefined) : LENGTH) : undefined,
    playing: plays(), disabled: t === null,
    onPlay: play, onPause: pause, onSeek: search,
    padding: [8, 16], borderTop: token("border"), background: token("surface-raised"),
  });
};

app.window(() =>
  Column(
    { grow: 1 },
    titlebar(),
    header(),
    GroupedList({
      groups: data("albums"), marked: data("highlighted"),
      expandAll: state.allOpened, toggled: [...state.deviating].sort(),
      selected: state.selection ?? undefined, current: state.title ?? undefined,
      action: ["plus", "Mark"], markedAction: ["minus", "Unmark"],
      metaWidths: [56], indexBar: true, empty: "No albums",
      onToggle: collapse, onAction: action, onActivate: action,
      onSelect: (group, item) => (state.selection = { group, item }),
      dimmed: [...state.muted].sort(), keys: ["Delete", "Shift+Delete"], onKey: keypress,
      itemMenu: MENU, groupMenu: MENU, onMenu: menu,
      grow: 1, background: token("surface-raised"), padding: [4, 4, 4, 8],
    }),
    player(),
    dialog(),
    manage(),
  ),
);

app.onClose(() => true);
process.exitCode = await app.run();
