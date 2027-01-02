"""Notes – example app in Python: view, edit and save text files in Dropbox without two devices overwriting each
other; plus syncing a folder with Dropbox.

- ``glacierpane_cloudstorage.account`` chooses the provider and logs in (D-058); via ``cloud.storage`` the app
  lists its folder, reads files and writes them **conditionally**: only if they still have the revision there that
  the app opened.
- **Folder view:** all files, double click opens a file in a tab of its own.
- **Saving:** if somebody else has saved in the meantime, the app shows the three-way comparison
  (``TextCompare``): your version on the left, the one in Dropbox on the right, compared with the opened version.
  Below it the result to be saved – what only one side has changed is already taken over, conflicts are marked in
  it.
- **Sync** (``glacierpane_foldersync``): sync a local folder with Dropbox; if a file what changed on two devices,
  the app merges it with the same rule (``merge_rows``). Files other than text stay as a conflict copy.

Dropbox: every app needs an app key of its own (D-080). Create an app at https://www.dropbox.com/developers/apps
(access “App folder”, permissions files.content.read and files.content.write, under “Redirect URIs”
http://localhost:53682/dropbox) and name its app key in the environment variable DROPBOX_APP_KEY. In an app of your
own it is simply in the code; the key is not secret. To try it without an account: start the mock
``glacierpane-dropbox-mock`` and set
``GLACIERPANE_DROPBOX_BASE`` (see libraries/cloudstorage/PROTOCOL.md).

Start:  DROPBOX_APP_KEY=<app key> just run notes py
"""

import os
import re
from datetime import datetime
from pathlib import Path

from glacierpane import (
    App, Button, Card, Checkbox, Column, FileField, GroupedList, Icon, Label, Row, Spacer, Status, Table, Tabs,
    TextCompare, TextField, TitleBar, Work, file_name, token,
)
from glacierpane_cloudstorage import CloudstorageError
from glacierpane_cloudstorage.account import CloudAccount
from glacierpane_foldersync import (
    DatabaseDamaged, FoldersOverlap, Foldersync, FoldersyncError, LocalFolderMissing, ManyFilesMissing, RemoteFolderMissing, StateDamaged,
    WrongAccount,
)

app = App(
    id="eu.glacierpane.examples.notes",
    name="Notes",
    window={"width": 980, "height": 760, "minWidth": 560, "minHeight": 480},
    theme={"accent": "#0061fe", "density": "compact", "mode": "system"},
)

# --- Merging (the business logic of this app) ---------------------------------------

def rows(text):
    """Lines including their line ends; the last one may be without."""
    return re.findall(r"[^\n]*\n|[^\n]+$", text)


def shared(a, b):
    """Longest common subsequence of two lists of lines: pairs (i, j) with a[i] == b[j]."""
    n, m = len(a), len(b)
    if n * m > 4_000_000:
        return []  # too large for this simple calculation: everything counts as changed
    lcs = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            lcs[i][j] = lcs[i + 1][j + 1] + 1 if a[i] == b[j] else max(lcs[i + 1][j], lcs[i][j + 1])
    pairs, i, j = [], 0, 0
    while i < n and j < m:
        if a[i] == b[j]:
            pairs.append((i, j))
            i, j = i + 1, j + 1
        elif lcs[i + 1][j] >= lcs[i][j + 1]:
            i += 1
        else:
            j += 1
    return pairs


def with_line_end(part):
    return part if not part or part[-1].endswith("\n") else part[:-1] + [part[-1] + "\n"]


def three_ways(base, local, removed, marks=("this device", "other device")):
    """Merge line by line. Returns (lines, number of conflicts)."""
    to_local = dict(shared(base, local))
    too_far = dict(shared(base, removed))
    # Fixed points: base lines that stayed unchanged on both sides.
    fix = [k for k in range(len(base)) if k in to_local and k in too_far]
    out, conflicts = [], 0
    i = a = b = 0
    for k in fix + [len(base)]:
        ka, kb = (to_local[k], too_far[k]) if k < len(base) else (len(local), len(removed))
        tb, tl, te = base[i:k], local[a:ka], removed[b:kb]
        if tl == tb:
            out += te
        elif te == tb or tl == te:
            out += tl
        elif not tb:
            out += with_line_end(te) + tl  # both only inserted: keep both
        else:
            conflicts += 1
            out += [f"<<<<<<< {marks[0]}\n", *with_line_end(tl), "=======\n", *with_line_end(te), f">>>>>>> {marks[1]}\n"]
        if k < len(base):
            out.append(base[k])
        i, a, b = k + 1, ka + 1, kb + 1
    return out, conflicts


def merge_rows(path, base, local, removed):
    """Callback for folder sync: bytes → bytes, or None (then a conflict copy)."""
    if not state["merge"]:
        return None
    try:
        b = rows(base.decode("utf-8")) if base is not None else []
        result, conflicts = three_ways(b, rows(local.decode("utf-8")), rows(removed.decode("utf-8")))
    except UnicodeDecodeError:
        return None  # not text
    if conflicts:
        state["hints"].append(f"{path}: {conflicts} place(s) changed on both devices – marked")
    return "".join(result).encode("utf-8")


def merge_texts(base, yours, dropbox):
    """For the conflict when saving: result (text) and number of conflicts."""
    result, conflicts = three_ways(rows(base), rows(yours), rows(dropbox), ("your version", "Dropbox"))
    return "".join(result), conflicts


# --- State ------------------------------------------------------------------------

# App key of your own app at Dropbox (see above); it is not secret. The mock accepts any.
DROPBOX_APP_KEY = os.environ.get("DROPBOX_APP_KEY") or ("mock" if os.environ.get("GLACIERPANE_DROPBOX_BASE") else "")

remembered = app.load("settings", {})
work = Work(app)
state = {
    "local": remembered.get("local", str(Path.home() / "Glacierpane notes")),
    "removed": remembered.get("removed", "/Notes"),
    "merge": remembered.get("merge", True),
    "files": [], "report": None, "hints": [],
    "problem": None,  # of the last sync: the user decides (card_problem)
    # Folder view and open files
    "active": "dropbox", "list": [], "list_loading": False, "new_name": "",
    "tabs": [],  # per file: path, text, base (opened/saved version), revision, conflict, saving
}
fs = None  # Folder sync, as soon as it is needed


def account_changed():
    """Logged in: show files. Logged out: forget everything that belonged to the account."""
    global fs
    if cloud.connected:
        reload()
        return
    if fs is not None:
        fs.quit()
        fs = None
    state.update(files=[], report=None, problem=None, items=[], tabs=[], active="dropbox")


# Account in the cloud: provider, login and access (formerly remembered in the settings of this app).
cloud = CloudAccount(app, language="en", app_keys={"dropbox": DROPBOX_APP_KEY or "missing"}, previous=remembered, on_change=account_changed)


def remember():
    app.save("settings", {
        "local": state["local"], "removed": state["removed"], "merge": state["merge"],
    })


def foldersync():
    """Folder sync; what it has to remember is in the data folder of the app."""
    global fs
    if fs is None:
        fs = Foldersync(Path(app.folder("data")) / "foldersync", merge=merge_rows, on_progress=progress)
    return fs


def remote():
    """Id of the remote folder for the current settings. If they have changed, it starts over: then both sides only get
    what they are missing, and nothing is deleted."""
    sync = foldersync()
    folder, path = Path(os.path.abspath(state["local"])), "/".join(p for p in state["removed"].split("/") if p not in ("", "."))
    locals_, remotes = sync.locals(), sync.remotes()
    for id_, r in remotes.items():
        if (locals_.get(r["local"]), r["path"].strip("/"), r["provider"]) == (folder, path, cloud.access["provider"]):
            return id_
    # First add the new one: if the folder is rejected, everything stays as it was.
    local = next((id_ for id_, p in locals_.items() if p == folder), None) or sync.add_local(folder)
    new = sync.add_remote("Notes", local, cloud.access, path)
    forget(remotes, [id_ for id_ in locals_ if id_ != local])
    return new


def forget(remotes, locals_):
    """Forget folders; their files stay."""
    for id_ in remotes:
        foldersync().remove_remote(id_)
    for id_ in locals_:
        foldersync().remove_local(id_)


def progress(path, what):
    work.update({"upload": "uploading", "download": "downloading", "merge": "merging",
                 "delete-local": "deleting here", "delete-remote": "deleting in Dropbox"}.get(what, what) + f": {path}")


def read_status():
    if cloud.connected and state["local"]:
        try:
            state["files"] = foldersync().status(remote())
        except FoldersyncError as e:
            work.fail(e)


# --- Handler ----------------------------------------------------------------------

def synchronize(before=None, **options):
    """``before``: what the user has decided about the last problem; ``options``: for ``Foldersync.sync``."""
    def job():
        state.update(hints=[], problem=None, report=None)
        try:
            if before:
                before()
            state["report"] = foldersync().sync(remote(), cloud.access, **options)
        except FoldersyncError as e:
            if not decisions(e):
                raise
            state["problem"] = e
            return
        read_status()
    remember()
    work.start("Syncing …", job)


def decisions(e):
    """What the user can do about a problem of the sync: label → action."""
    start_over = lambda: synchronize(lambda: foldersync().reset_remote(remote()))
    if isinstance(e, ManyFilesMissing):
        return {"Delete them on the other side too": lambda: synchronize(confirm_deletions=e.paths),
                "Bring them back": lambda: synchronize(many_missing="restore")}
    if isinstance(e, LocalFolderMissing):
        return {"Try again": synchronize, "Download everything again": start_over}
    if isinstance(e, RemoteFolderMissing):
        return {"Try again": synchronize, "Upload everything again": start_over}
    if isinstance(e, WrongAccount):
        return {"Sync with this account": start_over}
    if isinstance(e, StateDamaged) and e.details.get("remote"):
        return {"Start over": start_over}
    if isinstance(e, StateDamaged):
        return {"Set up the sync again": lambda: synchronize(lambda: foldersync().reset_lists())}
    if isinstance(e, FoldersOverlap):  # e.g. a folder inside the one so far
        return {"Forget the folder so far": lambda: synchronize(lambda: forget(foldersync().remotes(), foldersync().locals()))}
    if isinstance(e, DatabaseDamaged):
        return {"Start a new log": lambda: synchronize(lambda: foldersync().reset_database())}
    return {}


def folder_chosen(path):
    state["local"] = path
    remember()
    read_status()


# --- Files in Dropbox: view, edit, save ----------------------------------------------

def tab(path):
    return next((t for t in state["tabs"] if t["path"] == path), None)


def changed(t):
    return t["text"] != t["base"] or t["conflict"] is not None


def read_list():
    """All files in the app's folder (blocks: call it in the background)."""
    state["list_loading"] = True
    app.render()
    try:
        state["list"] = [e for e in cloud.storage.list("", recursive=True) if not e["folder"]]
    except CloudstorageError as e:
        work.fail(e)
    finally:
        state["list_loading"] = False


def reload():
    work.start("Reading files …", read_list)


def open(path):
    if tab(path):
        state["active"] = path
        return

    def job():
        data, entry = cloud.storage.read(path)
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            work.fail(f"{path} is not a text file.")
            return
        state["tabs"].append({"path": path, "text": text, "base": text, "revision": entry["revision"],
                              "conflict": None, "saves": False})
        state["active"] = path
    work.start(f"Opening {file_name(path)} …", job)


def new_note():
    name = state["new_name"].strip().strip("/")
    if not name:
        return
    if "." not in name.rsplit("/", 1)[-1]:
        name += ".txt"
    path = "/" + name
    state["new_name"] = ""
    if any(e["path"].lower() == path.lower() for e in state["list"]):
        return open(path)
    if not tab(path):
        # Not in Dropbox yet: saving creates it (only if it still does not exist then).
        state["tabs"].append({"path": path, "text": "", "base": "", "revision": None, "conflict": None, "saves": False})
    state["active"] = path


def fetch_conflict(t):
    """Read the version in Dropbox and merge it with our own (base: the opened one)."""
    try:
        data, entry = cloud.storage.read(t["path"])
        dropbox, revision = data.decode("utf-8", errors="replace"), entry["revision"]
    except CloudstorageError as e:
        if e.code != "not_found":
            raise
        dropbox, revision = "", None  # deleted in the meantime
    result, conflicts = merge_texts(t["base"], t["text"], dropbox)
    t["conflict"] = {"text": dropbox, "revision": revision, "result": result, "conflicts": conflicts,
                     "deleted": revision is None}


def write(t, text, revision):
    """Write conditionally; True if it worked, False on a conflict."""
    try:
        e = cloud.storage.write(t["path"], text.encode("utf-8"), if_revision=revision, if_absent=revision is None)
    except CloudstorageError as f:
        if f.code in ("conflict", "not_found"):
            return False
        raise
    t.update(text=text, base=text, revision=e["revision"], conflict=None)
    return True


def save(path=None):
    t = tab(path or state["active"])
    if t is None or t["saves"] or t["conflict"] is not None or not (changed(t) or t["revision"] is None):
        return

    def job():
        t["saves"] = True
        try:
            if not write(t, t["text"], t["revision"]):
                fetch_conflict(t)
            read_list()
        finally:
            t["saves"] = False
    work.start("Saving …", job)


def save_result(t):
    k = t["conflict"]

    def job():
        t["saves"] = True
        try:
            if not write(t, k["result"], k["revision"]):
                # Changed again already: the result contains the version we compared with – it is the new base.
                t.update(base=k["text"], text=k["result"])
                fetch_conflict(t)
            read_list()
        finally:
            t["saves"] = False
    work.start("Saving …", job)


def close_tab(path, discard=False):
    t = tab(path)
    if t is not None and changed(t) and not discard:
        app.confirm("Discard changes?",
                    f"The changes to {file_name(path)} are not saved in Dropbox yet.",
                    confirm_label="Discard", danger=True, on_confirm=lambda: close_tab(path, discard=True))
        return
    state["tabs"] = [x for x in state["tabs"] if x["path"] != path]
    if state["active"] == path:
        state["active"] = state["tabs"][-1]["path"] if state["tabs"] else "dropbox"


@app.command("save", label="Saving", icon="save", shortcut="Mod+S")
def save_command():
    save()


@app.on_close
def close_requested():
    if not any(changed(t) for t in state["tabs"]):
        return True
    app.confirm("Unsaved changes",
                "Some files have changes that are not saved in Dropbox yet.",
                confirm_label="Quit without saving", danger=True, on_confirm=app.quit)
    return False


# --- Interface --------------------------------------------------------------------

def titlebar():
    return TitleBar("Notes", icon="refresh-cw")


def card_cloud():
    if not DROPBOX_APP_KEY:
        return Card(
            Label("Dropbox app key is missing", variant="heading"),
            Label("This example needs an app key of your own. Create an app at https://www.dropbox.com/developers/apps and "
                  "start the example with DROPBOX_APP_KEY=<app key>. The details are at the top of notes.py."),
        )
    return cloud.card(note="The notes are stored in your cloud, with Dropbox in the app's folder (under Apps/).")


def card_folder():
    return Card(
        Label("Sync", variant="heading"),
        FileField("Folder on this device", kind="folder", title="Folder for the notes", value=state["local"], on_change=folder_chosen),
        TextField(label="Folder in Dropbox", value=state["removed"], on_change=lambda v: state.update(removed=v)),
        Checkbox("Merge text files line by line (otherwise a conflict copy)", checked=state["merge"],
                 on_change=lambda v: (state.update(merge=v), remember())),
        Row(Button("Sync now", icon="refresh-cw", variant="primary",
                   disabled=not cloud.connected or bool(work.busy) or not state["local"], on_click=lambda: synchronize()),
            Button("Show state", icon="list", disabled=not cloud.connected, on_click=read_status), gap=8, align="center"),
    )


STATUS = {"synced": "synced", "changed": "changed here", "new": "new here", "deleted": "deleted here"}


def card_files():
    rows_ = [{"id": d["path"], "file": d["path"], "status": STATUS.get(d["state"], d["state"]),
                "size": d["size"] if d["size"] is not None else 0} for d in state["files"]]
    return Card(
        Label("Files", variant="heading"),
        Table([{"id": "file", "label": "File"}, {"id": "status", "label": "State", "width": 160},
               {"id": "size", "label": "Bytes", "kind": "number", "width": 100}], rows_, min_height=160)
        if rows_ else Label("No files yet – put text files into the folder and sync.", variant="muted"),
    )


def card_problem():
    e = state["problem"]
    if e is None:
        return None
    paths = e.paths if isinstance(e, ManyFilesMissing) else []
    return Card(
        Label("Your decision is needed", variant="heading"),
        Label(f"{e} " + ("Some files may already be synced." if e.details.get("started") else "Nothing was changed.")),
        *([Label(", ".join(paths[:10]) + (f" and {len(paths) - 10} more" if len(paths) > 10 else ""), variant="muted")] if paths else []),
        Row(*(Button(label, disabled=bool(work.busy), on_click=lambda do=do: do()) for label, do in decisions(e).items()), gap=8),
    )


def card_report():
    b = state["report"]
    if not b:
        return None
    rows_ = []
    for field, text in (("uploaded", "Uploaded"), ("downloaded", "Downloaded"), ("merged", "Merged"),
                       ("conflictCopies", "Conflict copies"), ("deletedLocal", "Deleted here"),
                       ("deletedRemote", "Deleted in Dropbox")):
        if b[field]:
            rows_.append(Label(f"{text}: {', '.join(b[field])}"))
    for f in b["errors"]:
        rows_.append(Label(f"Error at {f['path']}: {f['message']}", foreground=token("danger")))
    if b["aborted"]:
        rows_.append(Label(f"Aborted: {b['aborted']['message']}", foreground=token("danger")))
    for h in state["hints"]:
        rows_.append(Label(h, foreground=token("accent")))
    if not rows_:
        rows_.append(Label(f"Everything up to date ({b['unchanged']} files).", variant="muted"))
    return Card(Label("Last sync", variant="heading"), *rows_)


def size(b):
    return f"{b} B" if b < 1024 else f"{b / 1024:.1f} KB".replace(".", ",") if b < 1024 * 1024 else f"{b / 1048576:.1f} MB".replace(".", ",")


def time(iso):
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M")
    except (AttributeError, ValueError):
        return ""


def folder_view():
    k = cloud.account or {}
    who = " · ".join(x for x in (k.get("name"), k.get("email")) if x) or "registered"
    folder = {}
    for e in sorted(state["list"], key=lambda e: e["path"].lower()):
        top = e["path"].rsplit("/", 1)[0] or "/"
        folder.setdefault(top, []).append(e)
    groups = [{"id": o, "title": "Folder of the app" if o == "/" else o.lstrip("/"),
                "items": [{"id": e["path"], "title": file_name(e["path"]),
                           "meta": [size(e["size"]), time(e["modified"])]} for e in items]}
               for o, items in folder.items()]
    return Column(
        Row(Icon("circle-check", foreground=token("accent")), Label(f"{cloud.name}: {who}", variant="muted"), Spacer(),
            Button("Reload", icon="refresh-cw", variant="ghost", disabled=state["list_loading"], on_click=reload),
            Button("Log out", icon="log-out", variant="ghost", on_click=cloud.disconnect), gap=8, align="center"),
        Row(TextField(value=state["new_name"], placeholder="Name of the new note, e.g. Shopping.txt",
                      on_change=lambda v: state.update(new_name=v), on_submit=lambda _: new_note(), grow=1),
            Button("New note", icon="file-plus", disabled=not state["new_name"].strip(), on_click=new_note),
            gap=8, align="center"),
        GroupedList(groups, expand_all=True, group_images=False, meta_widths=[80, 130], on_activate=lambda g, i, m: i and open(i),
                    empty="Loading …" if state["list_loading"] else "No files yet – create a new note above.",
                    grow=1),
        Label("Double click opens a file.", variant="caption"),
        gap=10, grow=1, padding=16,
    )


def editor(t):
    if t["conflict"] is not None:
        return conflict_view(t)
    if t["saves"]:
        status = "Saving …"
    elif t["revision"] is None:
        status = "New – not in Dropbox yet"
    else:
        status = "Changed" if changed(t) else "Saved"
    return Column(
        Row(Label(t["path"], variant="muted"), Spacer(), Label(status, variant="caption"),
            Button("Saving", icon="save", variant="primary", command="save",
                   disabled=t["saves"] or not (changed(t) or t["revision"] is None)),
            gap=8, align="center"),
        TextField(value=t["text"], multiline=True, on_change=lambda v: t.update(text=v), grow=1),
        gap=8, grow=1, padding=16,
    )


def conflict_view(t):
    k = t["conflict"]
    rest = "<<<<<<<" in k["result"]
    return Column(
        Label("Conflict when saving", variant="heading"),
        Label(f"{t['path']} was {'deleted' if k['deleted'] else 'changed'} in Dropbox since you "
              "opened the file. Marked is who changed what compared to the opened version.", variant="muted"),
        TextCompare(t["text"], k["text"], base=t["base"], left_title="Your version",
                    right_title="In Dropbox (deleted)" if k["deleted"] else "In Dropbox", grow=1, min_height=140),
        TextField(label="Result – this will be saved", value=k["result"], multiline=True,
                  on_change=lambda v: k.update(result=v), grow=1),
        Label("What only one side has changed is taken over. Places that both have changed differently "
              "are between <<<<<<< and >>>>>>> – please clean them up." if rest else
              "What only one side has changed is taken over.",
              variant="caption", foreground=token("danger") if rest else None),
        Row(Button("My version", icon="user", variant="ghost", on_click=lambda: k.update(result=t["text"])),
            Button("Version from Dropbox", icon="cloud", variant="ghost", on_click=lambda: k.update(result=k["text"])),
            Button("Merged", icon="git-merge", variant="ghost",
                   on_click=lambda: k.update(result=merge_texts(t["base"], t["text"], k["text"])[0])),
            Spacer(),
            Button("Back to editing", variant="ghost", on_click=lambda: t.update(conflict=None)),
            Button("Save result", icon="save", variant="primary", disabled=t["saves"],
                   on_click=lambda: save_result(t)),
            gap=8, align="center"),
        gap=8, grow=1, padding=16,
    )


def sync():
    cards = [card_folder(), card_problem(), card_report(), card_files()]
    return Column(*[k for k in cards if k is not None], grow=1, padding=16, gap=16, overflow="scroll")


def tab_bar():
    entries = [{"id": "dropbox", "label": "Dropbox", "icon": "folder"},
                 {"id": "sync", "label": "Syncing", "icon": "refresh-cw"}]
    for t in state["tabs"]:
        name = file_name(t["path"])
        entries.append({"id": t["path"], "label": name + (" •" if changed(t) else ""), "icon": "file-text",
                          "closable": True})
    return Tabs(entries, active=state["active"], on_select=lambda i: state.update(active=i), on_close=close_tab,
                padding=[0, 8])


@app.window
def view():
    status = Status(work, padding=[8, 16, 0, 16])
    if not cloud.connected:
        content = Column(card_cloud(), grow=1, padding=24, gap=16, overflow="scroll", max_width=900)
        return Column(titlebar(), status, content)
    t = tab(state["active"])
    page = editor(t) if t else sync() if state["active"] == "sync" else folder_view()
    return Column(titlebar(), tab_bar(), status, page)


@app.on_ready
def ready():
    if cloud.connected:
        reload()
    read_status()
    app.render()


if __name__ == "__main__":
    try:
        raise SystemExit(app.run())
    finally:
        cloud.close()
        if fs is not None:
            fs.quit()
