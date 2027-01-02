"""Collection – example app in Python: grouped list with datasets, progress, dialog, file dialog and playback bar
(protocol 0.2).

The albums go to the host once as a dataset (``app.set_data``); the tree only refers to it. Marking (+/−) sends
only the list of marked ids.

“Manage folders …”: the folders are entirely virtual and live in the app's memory – at the beginning four test
folders. You can delete one or upload a new one; uploading uses the file dialog, then the app reads the files
(``read_folder``, ``read_file``) into memory. It does this the same way in every environment (desktop, web).

Playing: ``ClientAudio`` – the sound plays at the user's place. The bytes come from the app's memory as a data
block (``create_blob``, D-032); the test folders get generated tones for that. If the host cannot play sound, the
player only pretends.

Start:  just run collection py   (on the web: --web)
"""

import re
import time

from glacierpane import (
    Action, App, Button, Column, Dialog, UndoStack, GroupedList, Icon, Label, Player, ProgressBar, Row, Spacer,
    data, read_file, read_folder, token, AudioError, ClientAudio, create_blob, TitleBar,
)

app = App(
    id="eu.glacierpane.examples.collection",
    name="Collection",
    window={"width": 1000, "height": 680, "minWidth": 600, "minHeight": 420},
    theme={"accent": "#0d9488", "density": "compact", "mode": "system"},
)

ALBUMS = [
    ("Sunset Glow", "The Breeze", 1998, ["Morning", "Noon", "Evening", "Night"]),
    ("Blue Hour", "The Breeze", 2003, ["Dusk", "Lantern", "Way Home"]),
    ("Café", "Coffeehouse Trio", 2011, ["Espresso", "Melange", "Café au Lait", "Café Crème", "Cappuccino"]),
    ("Birds of Passage", "Nordwind", 1987, ["Departure", "Above the Sea", "Arrival"]),
]
LENGTH = 10  # Seconds per test song

# --- Folders in memory -------------------------------------------------------
# Folder: {"id", "name", "subtitle", "files": [{"title", "kind", "content": bytes | None}]}
# (content None for the test folders – they have no real files)
folder = [{"id": f"a{ai}", "name": band, "subtitle": f"{album} ({year})",
           "files": [{"title": t, "kind": "Test", "content": None} for t in title]}
          for ai, (album, band, year, title) in enumerate(ALBUMS)]
uploaded = 0
groups = []
songs = {}


def clock(s):
    return f"{s // 60}:{s % 60:02d}"


def setup():
    """Rebuild the list from the folders and send it as a dataset."""
    global groups, songs
    songs, groups = {}, []
    for o in folder:
        items = []
        for ti, d in enumerate(o["files"]):
            iid = f"{o['id']}t{ti}"
            songs[iid] = (d["title"], o["name"])
            items.append({"id": iid, "number": f"{ti + 1}.", "title": d["title"],
                          "meta": [d["kind"] if d["content"] is not None else clock(LENGTH)]})
        name = o["name"]
        groups.append({"id": o["id"], "title": name, "subtitle": o["subtitle"],
                        "index": (name[4] if name.startswith("The ") else name[0]).upper(),
                        "meta": [f"{len(o['files'])} tracks" if any(d["content"] for d in o["files"])
                                 else clock(len(o["files"]) * LENGTH)], "items": items})
    app.set_data("albums", groups)


setup()

state = {"muted": set(), "highlighted": set(), "all_opened": True, "deviating": set(), "selection": None,
         "dialog": False, "manage": False, "message": None, "plays": False, "title": None, "start": 0.0, "pos": 0.0}


def mark(ids, on):
    for i in ids:
        (state["highlighted"].add if on else state["highlighted"].discard)(i)
    app.set_data("highlighted", sorted(state["highlighted"]), kind="ids")


app.set_data("highlighted", [], kind="ids")


def keypress(key, gid, item, _highlighted):
    """Del mutes the selected row, Shift+Del undoes that."""
    if gid is None:
        return
    ids = [item] if item else [i["id"] for i in group(gid)["items"]]
    (state["muted"].update if key == "Delete" else state["muted"].difference_update)(ids)


def group(gid):
    return next(g for g in groups if g["id"] == gid)


# Marking goes through actions: Ctrl+Z takes back, Ctrl+Y redoes (D-027).
stack = UndoStack(app)


def menu(choice, gid, item, highlighted):
    """Context menu (right click): the same as the button or Del/Shift+Del."""
    if choice == "mark":
        action(gid, item, highlighted)
    elif choice in ("dim", "show"):
        keypress("Delete" if choice == "dim" else "Shift+Delete", gid, item, highlighted)


MENU = [("mark", "Mark / unmark", "check"), "-",
         ("dim", "Mute", "eye-off", "Del"), ("show", "Back to normal", "eye", "Shift+Del")]


def action(gid, item, highlighted):
    ids = [item] if item else [i["id"] for i in group(gid)["items"]]
    name = (songs[item][0] if item else group(gid)["subtitle"]) + (" unmark" if highlighted else " mark")
    stack.run(Action.of(name, lambda: mark(ids, not highlighted), lambda: mark(ids, highlighted)))


def collapse(gid, opened):
    (state["deviating"].add if opened != state["all_opened"] else state["deviating"].discard)(gid)


def everything(opened):
    state["all_opened"], state["deviating"] = opened, set()


# --- Play ----------------------------------------------------------------------------------
audio = ClientAudio(app, on_position=lambda *_: app.render(), on_ended=app.render)
blocks = {}  # Song id → data block (created once, released with the folder)


def real_sound():
    return "audio" in app.capabilities and "blobs" in app.capabilities


def test_song(nr):
    """Test song as WAV in memory: a little sequence of tones, slightly different per song (22,050 Hz, mono, 16 bit)."""
    import math
    import struct

    rate, n = 22050, 22050 * LENGTH
    ladder = [0, 2, 4, 7, 9, 12, 9, 7]
    values = bytearray()
    for i in range(n):
        t = i / rate
        note = ladder[(int(t * 2) + nr) % len(ladder)]
        f = 220 * 2 ** ((note + (nr % 5) * 2) / 12)
        phase = (t * 2) % 1
        shell = min(1, phase * 20) * math.exp(-phase * 3)
        values += struct.pack("<h", round(0.3 * shell * math.sin(2 * math.pi * f * t) * 32767))
    header = b"RIFF" + struct.pack("<I", 36 + n * 2) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
    return header + b"data" + struct.pack("<I", n * 2) + bytes(values)


def song_bytes(iid):
    oid, ti = iid.split("t")
    o = next((x for x in folder if x["id"] == oid), None)
    if o is None or int(ti) >= len(o["files"]):
        return None
    d = o["files"][int(ti)]
    return d["content"] if d["content"] is not None else test_song(folder.index(o) * 3 + int(ti))


def position():
    # Without sound at the host: the player only pretends (clock of the app).
    if real_sound():
        return audio.seconds
    return state["pos"] + (time.monotonic() - state["start"] if state["plays"] else 0.0)


def plays():
    return audio.playing if real_sound() else state["plays"]


def play():
    a = state["selection"]
    fresh = a[1] if a and a[1] and state["title"] != a[1] else None
    if fresh:
        state["title"], state["pos"] = fresh, 0.0
    if not state["title"]:
        return
    if not real_sound():
        state["pos"], state["start"], state["plays"] = position(), time.monotonic(), True
        return
    try:
        if fresh or not audio.info:
            block = blocks.get(state["title"])
            if block is None:
                data = song_bytes(state["title"])
                if data is None:
                    return
                block = blocks[state["title"]] = create_blob(data)
            title, band = songs[state["title"]]
            audio.open(block, analysis=False, title=title, subtitle=band)
        audio.play()
        state["message"] = None
    except AudioError as e:
        state["message"] = f"Playing does not work: {e}"


def pause():
    if real_sound():
        try:
            audio.pause()
        except AudioError:
            pass
        return
    state["pos"], state["plays"] = position(), False


def search(s):
    if real_sound():
        try:
            audio.seek(s)
        except AudioError:
            pass
        return
    state["pos"], state["start"] = s, time.monotonic()


# Uploading: choose a folder in the file dialog (desktop: from the computer, web: upload to the server), then read all
# music files into memory. Without music files the example takes all files.
MUSIC = {"mp3", "flac", "ogg", "oga", "opus", "wav", "m4a", "aac", "aiff", "aif", "wma", "mka"}


def extension(n):
    return n.rsplit(".", 1)[-1].lower()


def title_from(file):
    return re.sub(r"^\d+\s*[-.]?\s*", "", re.sub(r"\.[^.]+$", "", file)) or file


def size(b):
    return f"{b} B" if b < 1024 else f"{b / 1024:.1f} KB" if b < 1024 ** 2 else f"{b / 1024 ** 2:.1f} MB"


def bytes_from(o):
    return sum(len(d["content"] or b"") for d in o["files"])


def upload():
    state["message"] = None
    app.open_dialog("folder", title="Upload folder", on_result=read_uploaded)


def read_uploaded(paths):
    global folder, uploaded
    if paths is None:
        state["message"] = "The host has no file dialog."
        return
    if not paths:
        return  # cancelled
    path = paths[0]
    try:
        everything = read_folder(path)
        music = [d for d in everything if extension(d.relative) in MUSIC]
        items = music or everything
        if not items:
            state["message"] = "The folder is empty."
            return
        files = [{"title": title_from(d.relative.split("/")[-1]), "kind": extension(d.relative).upper(),
                    "content": read_file(d.path)} for d in items]
    except OSError as e:
        state["message"] = f"Folder not readable: {e}"
        return
    uploaded += 1
    name = [t for t in path.replace("\\", "/").split("/") if t][-1]
    folder = [*folder, {"id": f"u{uploaded}", "name": name, "files": files,
                        "subtitle": "uploaded" if music else "uploaded · no music, all files"}]
    setup()


def remove(oid):
    global folder
    folder = [o for o in folder if o["id"] != oid]
    way = lambda i: i.startswith(f"{oid}t")  # noqa: E731
    state["highlighted"] = {i for i in state["highlighted"] if not way(i)}
    state["muted"] = {i for i in state["muted"] if not way(i)}
    if state["title"] and way(state["title"]):
        state.update(title=None, plays=False)
        if real_sound():
            try:
                audio.close()
            except AudioError:
                pass
    for i in [i for i in blocks if way(i)]:
        blocks.pop(i).release()
    if state["selection"] and state["selection"][0] == oid:
        state["selection"] = None
    setup()
    app.set_data("highlighted", sorted(state["highlighted"]), kind="ids")


def manage():
    if not state["manage"]:
        return None
    closed = lambda: state.update(manage=False)  # noqa: E731
    rows = [
        Row(
            Icon("folder", size=16, foreground=token("accent")),
            Column(Label(o["name"]),
                   Label(f"{o['subtitle']} · {len(o['files'])} tracks"
                         + (f" · {size(bytes_from(o))}" if bytes_from(o) else ""), variant="caption"),
                   grow=1, gap=0),
            Button("Delete", icon="trash", variant="ghost", on_click=lambda oid=o["id"]: remove(oid)),
            key=o["id"], gap=10, align="center", padding=[4, 0],
        )
        for o in folder
    ] or [Label("No folders.", variant="caption")]
    return Dialog(
        Label("The folders are virtual and live in the app's memory; uploads stay there "
              "until the app ends."),
        Column(*rows, gap=2),
        Label(state["message"], foreground=token("danger")) if state["message"] else None,
        Row(Button("Upload folder …", icon="upload", variant="primary", on_click=upload),
            Spacer(), Button("Close", on_click=closed), gap=8),
        title="Manage folders", width=520, on_close=closed,
    )


def titlebar():
    return TitleBar("Collection", icon="library")


def header():
    n = len(state["highlighted"])
    overall = sum(len(g["items"]) for g in groups)
    return Row(
        Button("Open all", icon="chevrons-down", variant="ghost", on_click=lambda: everything(True)),
        Button("Close all", icon="chevrons-up", variant="ghost", on_click=lambda: everything(False)),
        Button(command="edit.undo", icon="undo-2", variant="ghost"),
        Button(command="edit.redo", icon="redo-2", variant="ghost"),
        Spacer(),
        Label(f"{n} of {overall} marked", variant="caption"),
        # Without folders there is nothing to mark: 0 instead of dividing by 0.
        ProgressBar(n / overall if overall else 0, label=f"{round(100 * n / overall) if overall else 0}%", width=120),
        Button("Manage folders …", icon="folder-cog", on_click=lambda: state.update(manage=True)),
        Button("Info", icon="info", on_click=lambda: state.update(dialog=True)),
        gap=8, padding=[6, 12], align="center", border_bottom=token("border"),
    )


def dialog():
    if not state["dialog"]:
        return None
    closed = lambda: state.update(dialog=False)  # noqa: E731
    return Dialog(
        Label("The albums are in the host once as a dataset; marking only uses a list of ids."),
        ProgressBar(segments=[(0.35, "Music"), (0.2, "Other files"), (0.45, "free", token("surface-sunken"))]),
        Label(f"{len(folder)} folders in memory", variant="caption"),
        Row(Spacer(), Button("Close", variant="primary", on_click=closed), gap=8),
        title="About the collection", width=420, on_close=closed,
    )


def player():
    t = state["title"]
    title, band = songs.get(t, ("Nothing chosen", ""))
    under = state["message"] if state["message"] and not state["manage"] else band
    duration = (audio.duration if real_sound() else LENGTH) if t else None
    return Player(
        title=title, subtitle=under, position=position() if t else 0, duration=duration,
        playing=plays(), disabled=t is None,
        on_play=play, on_pause=pause, on_seek=search,
        padding=[8, 16], border_top=token("border"), background=token("surface-raised"),
    )


@app.window
def view():
    selection = state["selection"]
    return Column(
        titlebar(),
        header(),
        GroupedList(
            data("albums"), marked=data("highlighted"),
            expand_all=state["all_opened"], toggled=sorted(state["deviating"]),
            selected=selection, current=state["title"],
            action=("plus", "Mark"), marked_action=("minus", "Unmark"),
            meta_widths=[56], index_bar=True, empty="No albums",
            on_toggle=collapse, on_action=action, on_activate=action,
            on_select=lambda g, i: state.update(selection=(g, i)),
            dimmed=sorted(state["muted"]), keys=["Delete", "Shift+Delete"], on_key=keypress,
            item_menu=MENU, group_menu=MENU, on_menu=menu,
            grow=1, background=token("surface-raised"), padding=[4, 4, 4, 8],
        ),
        player(),
        dialog(),
        manage(),
        grow=1,
    )


app.on_close(lambda: True)
raise SystemExit(app.run())
