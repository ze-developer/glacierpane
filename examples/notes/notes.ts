// Notes – example app in TypeScript: view, edit and save text files in Dropbox without two devices overwriting each
// other; plus syncing a folder with Dropbox.
//
// - glacierpane-cloudstorage/account chooses the provider and logs in (D-058); via cloud.storage the app lists its
//   folder, reads files and writes them conditionally: only if they still have the revision there that the app opened.
// - Folder view: all files, double click opens a file in a tab of its own.
// - Saving: if somebody else has saved in the meantime, the app shows the three-way comparison (TextCompare): your
//   version on the left, the one in Dropbox on the right, compared with the opened version. Below it the result to be
//   saved – what only one side has changed is already taken over, conflicts are marked in it.
// - Sync (glacierpane-foldersync): sync a local folder with Dropbox; if a file was changed on two devices, the app
//   merges it with the same rule (mergeRows). Files other than text stay as a conflict copy.
//
// Dropbox: every app needs an app key of its own (D-080). Create an app at https://www.dropbox.com/developers/apps
// (access “App folder”, permissions files.content.read and files.content.write, under “Redirect URIs”
// http://localhost:53682/dropbox) and name its app key in the environment variable DROPBOX_APP_KEY. In an app of your
// own it is simply in the code; the key is not secret. To try it without an account: start the mock
// glacierpane-dropbox-mock and set
// GLACIERPANE_DROPBOX_BASE (see libraries/cloudstorage/PROTOCOL.md).
//
// Start:  DROPBOX_APP_KEY=<app key> just run notes ts
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  App,
  Button,
  Card,
  Checkbox,
  Column,
  FileField,
  fileName,
  GroupedList,
  Icon,
  Label,
  Row,
  Spacer,
  Status,
  Table,
  Tabs,
  TextCompare,
  TextField,
  token,
  TitleBar,
  Work,
} from "glacierpane";
import { CloudstorageError, type Entry } from "glacierpane-cloudstorage";
import { CloudAccount, type CloudAccountOptions } from "glacierpane-cloudstorage/account";
import {
  DatabaseDamaged,
  type FileState,
  FoldersOverlap,
  Foldersync,
  FoldersyncError,
  LocalFolderMissing,
  ManyFilesMissing,
  RemoteFolderMissing,
  type Report,
  StateDamaged,
  type SyncOptions,
  WrongAccount,
} from "glacierpane-foldersync";

const app = new App({
  id: "eu.glacierpane.examples.notes",
  name: "Notes",
  window: { width: 980, height: 760, minWidth: 560, minHeight: 480 },
  theme: { accent: "#0061fe", density: "compact", mode: "system" },
});

// --- Merging (the business logic of this app) ---------------------------------------

/** Lines including their line ends; the last one may be without. */
const rows = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** Longest common subsequence of two lists of lines: pairs [i, j] with a[i] === b[j]. */
function shared(a: string[], b: string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return []; // too large for this simple calculation: everything counts as changed
  const lcs = new Int32Array((n + 1) * (m + 1));
  const l = (i: number, j: number) => lcs[i * (m + 1) + j]!;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i * (m + 1) + j] = a[i] === b[j] ? l(i + 1, j + 1) + 1 : Math.max(l(i + 1, j), l(i, j + 1));
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (l(i + 1, j) >= l(i, j + 1)) i++;
    else j++;
  }
  return pairs;
}

const withLineEnd = (part: string[]) => (part.length === 0 || part.at(-1)!.endsWith("\n") ? part : [...part.slice(0, -1), `${part.at(-1)!}\n`]);
const equal = (x: string[], y: string[]) => x.length === y.length && x.every((z, k) => z === y[k]);

/** Merge line by line. Returns the lines and the number of conflicts. */
export function threeWays(base: string[], local: string[], removed: string[], marks = ["this device", "other device"]): { rows: string[]; conflicts: number } {
  const toLocal = new Map(shared(base, local));
  const tooFar = new Map(shared(base, removed));
  // Fixed points: base lines that stayed unchanged on both sides.
  const fix = base.map((_, k) => k).filter((k) => toLocal.has(k) && tooFar.has(k));
  const out: string[] = [];
  let conflicts = 0;
  let [i, a, b] = [0, 0, 0];
  for (const k of [...fix, base.length]) {
    const [ka, kb] = k < base.length ? [toLocal.get(k)!, tooFar.get(k)!] : [local.length, removed.length];
    const [tb, tl, te] = [base.slice(i, k), local.slice(a, ka), removed.slice(b, kb)];
    if (equal(tl, tb)) out.push(...te);
    else if (equal(te, tb) || equal(tl, te)) out.push(...tl);
    else if (tb.length === 0) out.push(...withLineEnd(te), ...tl); // both only inserted: keep both
    else {
      conflicts++;
      out.push(`<<<<<<< ${marks[0]}\n`, ...withLineEnd(tl), "=======\n", ...withLineEnd(te), `>>>>>>> ${marks[1]}\n`);
    }
    if (k < base.length) out.push(base[k]!);
    [i, a, b] = [k + 1, ka + 1, kb + 1];
  }
  return { rows: out, conflicts };
}

const text = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(b);

/** Callback for folder sync: bytes → text, or null (then a conflict copy). */
function mergeRows(path: string, base: Uint8Array | null, local: Uint8Array, removed: Uint8Array): string | null {
  if (!state.merge) return null;
  let r: ReturnType<typeof threeWays>;
  try {
    r = threeWays(base ? rows(text(base)) : [], rows(text(local)), rows(text(removed)));
  } catch {
    return null; // not text
  }
  if (r.conflicts) state.hints.push(`${path}: ${r.conflicts} place(s) changed on both devices – marked`);
  return r.rows.join("");
}

/** For the conflict when saving: result (text) and number of conflicts. */
function mergeTexts(base: string, yours: string, dropbox: string): { text: string; conflicts: number } {
  const r = threeWays(rows(base), rows(yours), rows(dropbox), ["your version", "Dropbox"]);
  return { text: r.rows.join(""), conflicts: r.conflicts };
}

// --- State ------------------------------------------------------------------------

/** An opened file. `base`: the version opened or saved last. */
interface Opened {
  path: string;
  text: string;
  base: string;
  revision: string | null;
  conflict: { text: string; revision: string | null; result: string; deleted: boolean } | null;
  saves: boolean;
}

interface Settings {
  local: string;
  removed: string;
  merge: boolean;
}
// App key of your own app at Dropbox (see above); it is not secret. The mock accepts any.
const DROPBOX_APP_KEY = process.env.DROPBOX_APP_KEY || (process.env.GLACIERPANE_DROPBOX_BASE ? "mock" : "");

const remembered = (await app.load<Partial<Settings> & CloudAccountOptions["previous"]>("settings")) ?? {};
const work = new Work(app);
const state = {
  local: remembered.local ?? join(homedir(), "Glacierpane notes"),
  removed: remembered.removed ?? "/Notes",
  merge: remembered.merge ?? true,
  files: [] as FileState[],
  report: null as Report | null,
  hints: [] as string[],
  problem: null as FoldersyncError | null, // of the last sync: the user decides (cardProblem)
  // Folder view and open files
  active: "dropbox",
  list: [] as Entry[],
  listLoading: false,
  newName: "",
  tabs: [] as Opened[],
};
// Account in the cloud: provider, login and access (formerly remembered in the settings of this app).
const cloud = await CloudAccount.open(app, { language: "en", appKeys: { dropbox: DROPBOX_APP_KEY || "missing" }, previous: remembered, onChange: accountChanged });
let fs: Foldersync | null = null; // as soon as it is needed

const remember = () =>
  app.save("settings", {
    local: state.local,
    removed: state.removed,
    merge: state.merge,
  } satisfies Settings);

const WHAT: Record<string, string> = { upload: "uploading", download: "downloading", merge: "merging", "delete-local": "deleting here", "delete-remote": "deleting in Dropbox" };

/** Folder sync; what it has to remember is in the data folder of the app. */
function foldersync(): Foldersync {
  fs ??= new Foldersync({
    base: join(app.folder("data"), "foldersync"),
    merge: mergeRows,
    onProgress: (path, what) => work.update(`${WHAT[what] ?? what}: ${path}`),
  });
  return fs;
}

/**
 * Id of the remote folder for the current settings. If they have changed, it starts over: then both sides only get what
 * they are missing, and nothing is deleted.
 */
async function remote(): Promise<string> {
  const sync = foldersync();
  const access = cloud.access!;
  const parts = (p: string) => p.split("/").filter((t) => t && t !== ".").join("/");
  const [folder, path] = [resolve(state.local), parts(state.removed)];
  const [locals, remotes] = [await sync.locals(), await sync.remotes()];
  for (const [id, r] of Object.entries(remotes))
    if (locals[r.local] === folder && parts(r.path) === path && r.provider === access.provider) return id;
  // First add the new one: if the folder is rejected, everything stays as it was.
  const local = Object.keys(locals).find((id) => locals[id] === folder) ?? (await sync.addLocal(folder));
  const added = await sync.addRemote({ name: "Notes", local, access, path });
  await forget(Object.keys(remotes), Object.keys(locals).filter((id) => id !== local));
  return added;
}

/** Forget folders; their files stay. */
async function forget(remotes: string[], locals: string[]) {
  for (const id of remotes) await foldersync().removeRemote(id);
  for (const id of locals) await foldersync().removeLocal(id);
}

async function readStatus() {
  if (!cloud.connected || !state.local) return;
  try {
    state.files = await foldersync().status(await remote());
  } catch (e) {
    work.fail(e);
  }
}

// --- Handler ----------------------------------------------------------------------

/** Logged in: show files. Logged out: forget everything that belonged to the account. */
function accountChanged() {
  if (cloud.connected) return reload();
  fs?.quit();
  fs = null;
  Object.assign(state, { files: [], report: null, problem: null, list: [], tabs: [], active: "dropbox" });
}

/** `before`: what the user has decided about the last problem. */
function synchronize(options: SyncOptions = {}, before?: () => Promise<void>) {
  void remember();
  work.start("Syncing …", async () => {
    Object.assign(state, { hints: [], problem: null, report: null });
    try {
      await before?.();
      state.report = await foldersync().sync(await remote(), cloud.access!, options);
    } catch (e) {
      if (!(e instanceof FoldersyncError) || !decisions(e).length) throw e;
      state.problem = e;
      return;
    }
    await readStatus();
  });
}

/** What the user can do about a problem of the sync: label and action. */
function decisions(e: FoldersyncError): [string, () => void][] {
  const again = () => synchronize();
  const startOver = () => synchronize({}, async () => foldersync().resetRemote(await remote()));
  if (e instanceof ManyFilesMissing)
    return [
      ["Delete them on the other side too", () => synchronize({ confirmDeletions: e.paths })],
      ["Bring them back", () => synchronize({ manyMissing: "restore" })],
    ];
  if (e instanceof LocalFolderMissing) return [["Try again", again], ["Download everything again", startOver]];
  if (e instanceof RemoteFolderMissing) return [["Try again", again], ["Upload everything again", startOver]];
  if (e instanceof WrongAccount) return [["Sync with this account", startOver]];
  if (e instanceof StateDamaged && e.details.remote) return [["Start over", startOver]];
  if (e instanceof StateDamaged) return [["Set up the sync again", () => synchronize({}, () => foldersync().resetLists())]];
  if (e instanceof FoldersOverlap) {
    // e.g. a folder inside the one so far
    const forgetAll = async () => forget(Object.keys(await foldersync().remotes()), Object.keys(await foldersync().locals()));
    return [["Forget the folder so far", () => synchronize({}, forgetAll)]];
  }
  if (e instanceof DatabaseDamaged) return [["Start a new log", () => synchronize({}, () => foldersync().resetDatabase())]];
  return [];
}

async function folderChosen(path: string) {
  state.local = path;
  await remember();
  await readStatus();
}

// --- Files in Dropbox: view, edit, save ----------------------------------------------

const tab = (path: string) => state.tabs.find((t) => t.path === path);
const changed = (t: Opened) => t.text !== t.base || t.conflict !== null;

/** All files in the app's folder. */
async function readList() {
  state.listLoading = true;
  app.render();
  try {
    state.list = (await cloud.storage.list("", { recursive: true })).filter((e) => !e.folder);
  } catch (e) {
    work.fail(e);
  } finally {
    state.listLoading = false;
  }
}

const reload = () => work.start("Reading files …", readList);

function open(path: string) {
  if (tab(path)) {
    state.active = path;
    return;
  }
  work.start(`Opening ${fileName(path)} …`, async () => {
    const { data, entry } = await cloud.storage.read(path);
    let content: string;
    try {
      content = text(data);
    } catch {
      work.fail(`${path} is not a text file.`);
      return;
    }
    state.tabs.push({ path, text: content, base: content, revision: entry.revision, conflict: null, saves: false });
    state.active = path;
  });
}

function newNote() {
  let name = state.newName.trim().replace(/^\/+|\/+$/g, "");
  if (!name) return;
  if (!name.split("/").at(-1)!.includes(".")) name += ".txt";
  const path = `/${name}`;
  state.newName = "";
  if (state.list.some((e) => e.path.toLowerCase() === path.toLowerCase())) return open(path);
  // Not in Dropbox yet: saving creates it (only if it still does not exist then).
  if (!tab(path)) state.tabs.push({ path, text: "", base: "", revision: null, conflict: null, saves: false });
  state.active = path;
}

/** Read the version in Dropbox and merge it with our own (base: the opened one). */
async function fetchConflict(t: Opened) {
  let dropbox = "";
  let revision: string | null = null;
  try {
    const { data, entry } = await cloud.storage.read(t.path);
    dropbox = new TextDecoder().decode(data);
    revision = entry.revision;
  } catch (e) {
    if (!(e instanceof CloudstorageError && e.code === "not_found")) throw e; // otherwise: deleted in the meantime
  }
  t.conflict = { text: dropbox, revision, result: mergeTexts(t.base, t.text, dropbox).text, deleted: revision === null };
}

/** Write conditionally; true if it worked, false on a conflict. */
async function write(t: Opened, content: string, revision: string | null): Promise<boolean> {
  try {
    const e = await cloud.storage.write(t.path, content, revision ? { ifRevision: revision } : { ifAbsent: true });
    Object.assign(t, { text: content, base: content, revision: e.revision, conflict: null });
    return true;
  } catch (e) {
    if (e instanceof CloudstorageError && (e.code === "conflict" || e.code === "not_found")) return false;
    throw e;
  }
}

function save(path = state.active) {
  const t = tab(path);
  if (!t || t.saves || t.conflict || !(changed(t) || t.revision === null)) return;
  work.start("Saving …", async () => {
    t.saves = true;
    try {
      if (!(await write(t, t.text, t.revision))) await fetchConflict(t);
      await readList();
    } finally {
      t.saves = false;
    }
  });
}

function saveResult(t: Opened) {
  const k = t.conflict!;
  work.start("Saving …", async () => {
    t.saves = true;
    try {
      if (!(await write(t, k.result, k.revision))) {
        // Changed again already: the result contains the version we compared with – it is the new base.
        Object.assign(t, { base: k.text, text: k.result });
        await fetchConflict(t);
      }
      await readList();
    } finally {
      t.saves = false;
    }
  });
}

async function closeTab(path: string) {
  const t = tab(path);
  if (t && changed(t)) {
    const name = fileName(path);
    if (!(await app.confirm({ title: "Discard changes?", text: `The changes to ${name} are not saved in Dropbox yet.`, confirmLabel: "Discard", danger: true }))) return;
  }
  state.tabs = state.tabs.filter((x) => x.path !== path);
  if (state.active === path) state.active = state.tabs.at(-1)?.path ?? "dropbox";
}

app.command("save", { label: "Saving", icon: "save", shortcut: "Mod+S" }, () => save());

app.onClose(() => {
  if (!state.tabs.some(changed)) return true;
  return app.confirm({ title: "Unsaved changes", text: "Some files have changes that are not saved in Dropbox yet.", confirmLabel: "Quit without saving", danger: true });
});

// --- Interface --------------------------------------------------------------------

const titlebar = () => TitleBar({ title: "Notes", icon: "refresh-cw" });

const cardCloud = () =>
  DROPBOX_APP_KEY
    ? cloud.card({ note: "The notes are stored in your cloud, with Dropbox in the app's folder (under Apps/)." })
    : Card(
        {},
        Label("Dropbox app key is missing", { variant: "heading" }),
        Label("This example needs an app key of your own. Create an app at https://www.dropbox.com/developers/apps and start the example with DROPBOX_APP_KEY=<app key>. The details are at the top of notes.ts."),
      );

const cardFolder = () =>
  Card(
    {},
    Label("Sync", { variant: "heading" }),
    FileField({ label: "Folder on this device", kind: "folder", title: "Folder for the notes", value: state.local, onChange: folderChosen }),
    TextField({ label: "Folder in Dropbox", value: state.removed, onChange: (v) => (state.removed = v) }),
    Checkbox({
      label: "Merge text files line by line (otherwise a conflict copy)",
      checked: state.merge,
      onChange: (v) => {
        state.merge = v;
        return remember();
      },
    }),
    Row(
      { gap: 8, align: "center" },
      Button({ label: "Sync now", icon: "refresh-cw", variant: "primary", disabled: !cloud.connected || !!work.busy || !state.local, onClick: () => synchronize() }),
      Button({ label: "Show state", icon: "list", disabled: !cloud.connected, onClick: readStatus }),
    ),
  );

const STATUS: Record<string, string> = { synced: "synced", changed: "changed here", new: "new here", deleted: "deleted here" };

function cardFiles() {
  const rows = state.files.map((d) => ({ id: d.path, file: d.path, status: STATUS[d.state] ?? d.state, size: d.size ?? 0 }));
  return Card(
    {},
    Label("Files", { variant: "heading" }),
    rows.length
      ? Table({
          columns: [
            { id: "file", label: "File" },
            { id: "status", label: "State", width: 160 },
            { id: "size", label: "Bytes", kind: "number", width: 100 },
          ],
          rows,
          minHeight: 160,
        })
      : Label("No files yet – put text files into the folder and sync.", { variant: "muted" }),
  );
}

function cardProblem() {
  const e = state.problem;
  if (!e) return null;
  const paths = e instanceof ManyFilesMissing ? e.paths : [];
  return Card(
    {},
    Label("Your decision is needed", { variant: "heading" }),
    Label(`${e.message} ${e.details.started ? "Some files may already be synced." : "Nothing was changed."}`),
    paths.length ? Label(paths.slice(0, 10).join(", ") + (paths.length > 10 ? ` and ${paths.length - 10} more` : ""), { variant: "muted" }) : null,
    Row({ gap: 8 }, ...decisions(e).map(([label, onClick]) => Button({ label, disabled: !!work.busy, onClick }))),
  );
}

function cardReport() {
  const b = state.report;
  if (!b) return null;
  const parts = [];
  const fields: [keyof Report, string][] = [
    ["uploaded", "Uploaded"],
    ["downloaded", "Downloaded"],
    ["merged", "Merged"],
    ["conflictCopies", "Conflict copies"],
    ["deletedLocal", "Deleted here"],
    ["deletedRemote", "Deleted in Dropbox"],
  ];
  for (const [field, name] of fields) {
    const list = b[field] as string[];
    if (list.length) parts.push(Label(`${name}: ${list.join(", ")}`));
  }
  for (const f of b.errors) parts.push(Label(`Error at ${f.path}: ${f.message}`, { foreground: token("danger") }));
  if (b.aborted) parts.push(Label(`Cancelled: ${b.aborted.message}`, { foreground: token("danger") }));
  for (const h of state.hints) parts.push(Label(h, { foreground: token("accent") }));
  if (!parts.length) parts.push(Label(`Everything up to date (${b.unchanged} files).`, { variant: "muted" }));
  return Card({}, Label("Last sync", { variant: "heading" }), ...parts);
}

const size = (b: number) =>
  b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1).replace(".", ",")} KB` : `${(b / 1048576).toFixed(1).replace(".", ",")} MB`;

function time(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function folderView() {
  const who = [cloud.account?.name, cloud.account?.email].filter(Boolean).join(" · ") || "registered";
  const folder = new Map<string, Entry[]>();
  for (const e of [...state.list].sort((x, y) => (x.path.toLowerCase() < y.path.toLowerCase() ? -1 : 1))) {
    const top = e.path.slice(0, e.path.lastIndexOf("/")) || "/";
    folder.set(top, [...(folder.get(top) ?? []), e]);
  }
  const groups = [...folder].map(([o, list]) => ({
    id: o,
    title: o === "/" ? "Folder of the app" : o.replace(/^\//, ""),
    items: list.map((e) => ({ id: e.path, title: fileName(e.path), meta: [size(e.size), time(e.modified)] as [string, string] })),
  }));
  return Column(
    { gap: 10, grow: 1, padding: 16 },
    Row(
      { gap: 8, align: "center" },
      Icon("circle-check", { foreground: token("accent") }),
      Label(`${cloud.name}: ${who}`, { variant: "muted" }),
      Spacer(),
      Button({ label: "Reload", icon: "refresh-cw", variant: "ghost", disabled: state.listLoading, onClick: reload }),
      Button({ label: "Log out", icon: "log-out", variant: "ghost", onClick: () => cloud.disconnect() }),
    ),
    Row(
      { gap: 8, align: "center" },
      TextField({ value: state.newName, placeholder: "Name of the new note, e.g. Shopping.txt", onChange: (v) => (state.newName = v), onSubmit: newNote, grow: 1 }),
      Button({ label: "New note", icon: "file-plus", disabled: !state.newName.trim(), onClick: newNote }),
    ),
    GroupedList({
      groups: groups,
      expandAll: true,
      groupImages: false,
      metaWidths: [80, 130],
      onActivate: (_g, i) => i && open(i),
      empty: state.listLoading ? "Loading …" : "No files yet – create a new note above.",
      grow: 1,
    }),
    Label("Double click opens a file.", { variant: "caption" }),
  );
}

function editor(t: Opened) {
  if (t.conflict) return conflictView(t);
  const status = t.saves ? "Saving …" : t.revision === null ? "New – not in Dropbox yet" : changed(t) ? "Changed" : "Saved";
  return Column(
    { gap: 8, grow: 1, padding: 16 },
    Row(
      { gap: 8, align: "center" },
      Label(t.path, { variant: "muted" }),
      Spacer(),
      Label(status, { variant: "caption" }),
      Button({ label: "Saving", icon: "save", variant: "primary", command: "save", disabled: t.saves || !(changed(t) || t.revision === null) }),
    ),
    TextField({ value: t.text, multiline: true, onChange: (v) => (t.text = v), grow: 1 }),
  );
}

function conflictView(t: Opened) {
  const k = t.conflict!;
  const rest = k.result.includes("<<<<<<<");
  return Column(
    { gap: 8, grow: 1, padding: 16 },
    Label("Conflict when saving", { variant: "heading" }),
    Label(
      `${t.path} was ${k.deleted ? "deleted" : "changed"} in Dropbox since you opened the file. Marked is who changed what compared to the opened version.`,
      { variant: "muted" },
    ),
    TextCompare({ left: t.text, right: k.text, base: t.base, leftTitle: "Your version", rightTitle: k.deleted ? "In Dropbox (deleted)" : "In Dropbox", grow: 1, minHeight: 140 }),
    TextField({ label: "Result – this will be saved", value: k.result, multiline: true, onChange: (v) => (k.result = v), grow: 1 }),
    Label(
      rest
        ? "What only one side has changed is taken over. Places that both have changed differently are between <<<<<<< and >>>>>>> – please clean them up."
        : "What only one side has changed is taken over.",
      { variant: "caption", ...(rest ? { foreground: token("danger") } : {}) },
    ),
    Row(
      { gap: 8, align: "center" },
      Button({ label: "My version", icon: "user", variant: "ghost", onClick: () => (k.result = t.text) }),
      Button({ label: "Version from Dropbox", icon: "cloud", variant: "ghost", onClick: () => (k.result = k.text) }),
      Button({ label: "Merged", icon: "git-merge", variant: "ghost", onClick: () => (k.result = mergeTexts(t.base, t.text, k.text).text) }),
      Spacer(),
      Button({ label: "Back to editing", variant: "ghost", onClick: () => (t.conflict = null) }),
      Button({ label: "Save result", icon: "save", variant: "primary", disabled: t.saves, onClick: () => saveResult(t) }),
    ),
  );
}

function sync() {
  const cards = [cardFolder(), cardProblem(), cardReport(), cardFiles()].filter((k) => k !== null);
  return Column({ grow: 1, padding: 16, gap: 16, overflow: "scroll" }, ...cards);
}

const tabBar = () =>
  Tabs({
    items: [
      { id: "dropbox", label: "Dropbox", icon: "folder" },
      { id: "sync", label: "Syncing", icon: "refresh-cw" },
      ...state.tabs.map((t) => ({ id: t.path, label: fileName(t.path) + (changed(t) ? " •" : ""), icon: "file-text", closable: true })),
    ],
    active: state.active,
    onSelect: (i) => (state.active = i),
    onClose: closeTab,
    padding: [0, 8],
  });

app.window(() => {
  const status = Status(work, { padding: [8, 16, 0, 16] });
  if (!cloud.connected) {
    const content = Column({ grow: 1, padding: 24, gap: 16, overflow: "scroll", maxWidth: 900 }, cardCloud());
    return Column(titlebar(), status, content);
  }
  const t = tab(state.active);
  const page = t ? editor(t) : state.active === "sync" ? sync() : folderView();
  return Column(titlebar(), tabBar(), status, page);
});

app.onReady(async () => {
  if (cloud.connected) reload();
  await readStatus();
  app.render();
});

function stop() {
  cloud.close();
  fs?.quit();
}

process.exitCode = await app.run();
stop();
