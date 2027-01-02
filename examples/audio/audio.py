"""Audio – example app in Python: listen to an audio file and see wave, spectrum and history live.

The library glacierpane-audio (libraries/audio) decodes (mp3, flac, wav, ogg, m4a …), plays and writes wave,
spectrum and history into buffers (D-020). The app only sends commands and passes the buffer names on to the
charts – the samples never go through Python.

Where the sound plays is decided by the choice of the class (D-030); the rest of the app is the same:
- ClientAudio (default): at the user's place – the host plays.
- ServerAudio (``--server``): on the app's computer, e.g. remote controlled.

“Browse …” opens the file dialog. On the desktop the app plays the chosen file where it is. On the web the dialog
uploads it, and the app puts it into its virtual drive (memory of the app, i.e. on the server).
There it is always called /uploaded; it is played as a data block (D-032).

Start:  just run audio py [file] [--server]   (on the web: --web)
"""

from glacierpane import (
    App, AudioError, Button, ClientAudio, Column, Label, Row, Spacer, Trend, TrendView, create_blob, read_file,
    token, TitleBar,
)
from glacierpane_serveraudio import AudioError as ServerAudioError, ServerAudio

app = App(
    id="eu.glacierpane.examples.audio",
    name="Audio",
    window={"width": 1100, "height": 900, "minWidth": 640, "minHeight": 560},
    theme={"accent": "#db2777", "density": "compact", "mode": "system"},
)

args = [a for a in app.args if a != "--server"]
on_server = "--server" in app.args
state = {"path": args[0] if args else "", "error": None, "views": None}

# Callbacks: redraw afterwards. Both classes have the same interface.
if on_server:
    audio = ServerAudio(on_position=lambda *_: app.render(), on_ended=app.render)
else:
    audio = ClientAudio(app, on_position=lambda *_: app.render(), on_ended=app.render)


def views(rate: int) -> dict:
    """Views (D-021) for an opened file."""
    nyquist = rate / 2
    return {
        # Wave: on the right always what is being heard, 50 ms wide; the wheel zooms the width.
        "wave": TrendView(zoom={"x": True, "plot": "x"}, x_bounds="data", x_follow=0.05),
        # Spectrum: 0 … half the sample rate; y starts at 0.
        "spectrum": TrendView(
            zoom={"x": True, "y": True, "plot": "x"},
            x_bounds={"min": [0, nyquist], "max": [0, nyquist]},
            y_bounds={"min": [0, 0]},
            x_view=(0, nyquist),
        ),
        # History: everything since opening; zoom and move freely even while listening, double click or moving to the
        # end → follows again.
        "history": TrendView(zoom={"x": True, "plot": "x"}, x_bounds="data", x_follow=10, x_follow_free=True),
    }


# --- Choose a file ---------------------------------------------------------------------
# What the audio library can decode (not included: WMA, Opus).
FORMATS = ["mp3", "flac", "wav", "ogg", "oga", "m4a", "mp4", "aac", "aiff", "aif", "caf", "mka", "mp1", "mp2"]
# Virtual drive of the app: path → content. Every upload replaces the previous file.
drive: dict[str, bytes] = {}
UPLOADED = "/uploaded"
block = None


def scan():
    app.open_dialog("file", title="Choose an audio file", filters=[("Audio", FORMATS)], on_result=chosen)


def chosen(paths):
    if paths is None:
        state["error"] = "The host has no file dialog."
        return
    if not paths:
        return  # cancelled
    path = state["path"] = paths[0]
    if "dialog.upload" in app.capabilities:
        try:
            drive[UPLOADED] = read_file(path)
        except OSError as e:
            state["error"] = f"File not readable: {e}"
            return
        state["path"] = UPLOADED
    # Server audio only plays files of the app's computer; the uploaded one is there too.
    open(path if on_server else state["path"])


def open(path):
    global block
    old = block
    try:
        block = create_blob(drive[path]) if path in drive else None
        info = audio.open(block or path)
        state["error"] = None
        state["views"] = views(info["sampleRate"])
        audio.play()
    except (AudioError, ServerAudioError) as e:
        state["error"] = str(e)
    finally:
        if old is not None:
            old.release()


def play():
    audio.pause() if audio.playing else audio.play()


def time(s) -> str:
    if s is None:
        return "–:––"
    return f"{int(s // 60)}:{int(s % 60):02d}"


def titlebar():
    return TitleBar("Audio", icon="audio-lines",
                    subtitle="Sound on the app's computer" if on_server else "Sound at the user's place")


def control():
    opened = audio.wave is not None
    return Row(
        Button("Browse …", icon="folder-open", variant="primary", on_click=scan),
        Button("Pause" if audio.playing else "Play", icon="pause" if audio.playing else "play",
               disabled=not opened, on_click=play),
        Button("Stop", icon="square", disabled=not opened, on_click=audio.stop),
        Spacer(),
        Label(f"{time(audio.seconds)} / {time(audio.duration)}", width=90),
        gap=8, padding=[10, 12], align="center",
    )


def message():
    if not state["error"]:
        return None
    return Label(state["error"], foreground=token("danger"), padding=[0, 16])


def charts():
    a = state["views"]
    if audio.wave is None or a is None:
        return Column(
            Label("Choose an audio file with “Browse …” (mp3, flac, wav, ogg, m4a …).", foreground=token("text-muted")),
            padding=24, grow=1,
        )
    halted = not audio.playing
    output = audio.info.get("output", "")
    return Column(
        Label(f"{state['path']} · {audio.info['sampleRate']} Hz · {audio.info['channels']} channels · output: {output}",
              variant="caption"),
        Trend([{"id": "wave", "label": "Wave", "live": audio.wave}],
              title="Wave – what can be heard right now (the wheel zooms the width)",
              y_min=-1, y_max=1, decimals=2, area=False, paused=halted, view=a["wave"], grow=1),
        Trend([{"id": "spectrum", "label": "Spectrum", "live": audio.spectrum}],
              title="Spectrum – wheel zooms, dragging moves, double click resets",
              y_min=0, paused=halted, view=a["spectrum"], grow=1),
        Trend([{"id": "history", "label": "History", "live": audio.history}],
              title="History – everything heard; zoom/drag even while listening, double click: back to the end",
              y_min=-1, y_max=1, decimals=2, area=False, paused=halted, view=a["history"], grow=1),
        gap=12, padding=[4, 16, 16, 16], grow=1,
    )


@app.window
def view():
    return Column(titlebar(), control(), message(), charts(), grow=1)


app.on_close(lambda: True)


@app.on_ready
def start():
    if state["path"]:
        open(state["path"])


try:
    raise SystemExit(app.run())
finally:
    audio.quit()
