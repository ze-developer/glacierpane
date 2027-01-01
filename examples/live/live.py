"""Live charts from buffers (D-020) – example app in Python.

A test signal program (glacierpane-buffer-probe from libraries/buffer) writes a wave (ring over 1 s, 48,000
values/s), a spectrum (complete, ~120 frames/s) and a recording (growing, nothing is deleted) into buffers.
The app only passes the names on to the Trend charts – the values themselves never flow through Python.

Start:  just run live py
"""

import getpass
import json
import os
import subprocess
from pathlib import Path

from glacierpane import App, Button, Column, Trend, TrendView, TitleBar

# Built per user into target/<user>/ (scripts/paths.sh; just run builds it first).
TARGET = os.environ.get("GLACIERPANE_TARGET") or Path(__file__).resolve().parents[2] / "target" / getpass.getuser()
PROBE = Path(TARGET) / "release/glacierpane-buffer-probe"

# The test signal runs until its input closes – i.e. until this app ends.
probe = subprocess.Popen([str(PROBE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
names = json.loads(probe.stdout.readline())

app = App(
    id="eu.glacierpane.examples.live",
    name="Live charts",
    window={"width": 1000, "height": 900, "minWidth": 560, "minHeight": 560},
    theme={"accent": "#2563eb", "density": "compact", "mode": "system"},
)
state = {"halted": False}

# Views (D-021): the mouse wheel zooms, dragging moves, double click resets.
# The wave always shows the end of the data on the right (50 ms of 1 s in the buffer); only the width is zoomed. While
# paused you can look to the left and right.
wave_view = TrendView(zoom={"x": True, "plot": "x"}, x_bounds="data", x_follow=0.05)
# Spectrum: x only between 0 and 24 kHz; y always starts at 0, open at the top (wheel over the y labels).
spectrum_view = TrendView(
    zoom={"x": True, "y": True, "plot": "x"},
    x_bounds={"min": [0, 24000], "max": [0, 24000]},
    y_bounds={"min": [0, 0]},
    x_view=(0, 24000),
)
# Recording: keeps growing, nothing is deleted. The end is on the right (1 s wide); zoom and move even while it is
# running – move to the end or double click, and it follows the end again.
recording_view = TrendView(zoom={"x": True, "plot": "x"}, x_bounds="data", x_follow=1.0, x_follow_free=True)


def toggle():
    state["halted"] = not state["halted"]


@app.window
def view():
    halted = state["halted"]
    return Column(
        TitleBar(
            "Live from buffers",
            Button("Continue" if halted else "Pause", icon="play" if halted else "pause",
                   variant="ghost", on_click=toggle),
            icon="activity",
        ),
        Column(
            Trend([{"id": "wave", "label": "Wave", "live": names["wave"]}],
                  title="Wave – ring over 1 s, the wheel zooms the width", y_min=-1, y_max=1, decimals=2,
                  area=False, paused=halted, view=wave_view, grow=1),
            Trend([{"id": "spectrum", "label": "Spectrum", "live": names["spectrum"]}],
                  title="Spectrum – wheel zooms, dragging moves, double click resets", y_min=0,
                  paused=halted, view=spectrum_view, grow=1),
            Trend([{"id": "recording", "label": "Recording", "live": names["recording"]}],
                  title="Recording – growing; zoom/drag even while running, double click: back to the end",
                  y_min=-1, y_max=1, decimals=2, area=False, paused=halted,
                  view=recording_view, grow=1),
            gap=16, padding=[12, 16], grow=1,
        ),
        grow=1,
    )


app.on_close(lambda: True)
raise SystemExit(app.run())
