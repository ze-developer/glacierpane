// Live charts from buffers (D-020) – example app in TypeScript.
//
// A test signal (from libraries/buffer) writes a wave (ring over 1 s, 48,000 values/s), a spectrum (complete, ~120
// frames/s) and a recording (growing, nothing is deleted) into buffers.
// The app only passes the names on to the Trend charts – the values themselves never flow through this app.
//
// Start:  just run live ts   (also entirely in the browser: just run live ts --web-standalone)
import { App, Button, Column, Trend, TrendView, TitleBar } from "glacierpane";
import { TestSignal } from "glacierpane-buffer";

// The test signal from libraries/buffer: a program of its own on the computer, the same library as WebAssembly in the
// browser. It runs until the app ends.
const signal = await TestSignal.start();
const names = signal.names;

const app = new App({
  id: "eu.glacierpane.examples.live",
  name: "Live charts",
  window: { width: 1000, height: 900, minWidth: 560, minHeight: 560 },
  theme: { accent: "#2563eb", density: "compact", mode: "system" },
});
const state = { halted: false };

// Views (D-021): the mouse wheel zooms, dragging moves, double click resets.
// The wave always shows the end of the data on the right (50 ms of 1 s in the buffer); only the width is zoomed. While
// paused you can look to the left and right.
const waveView = new TrendView({ zoom: { x: true, plot: "x" }, xBounds: "data", xFollow: 0.05 });
// Spectrum: x only between 0 and 24 kHz; y always starts at 0, open at the top (wheel over the y labels).
const spectrumView = new TrendView({
  zoom: { x: true, y: true, plot: "x" },
  xBounds: { min: [0, 24000], max: [0, 24000] },
  yBounds: { min: [0, 0] },
  xView: [0, 24000],
});
// Recording: keeps growing, nothing is deleted. The end is on the right (1 s wide); zoom and move even while it is
// running – move to the end or double click, and it follows the end again.
const recordingView = new TrendView({ zoom: { x: true, plot: "x" }, xBounds: "data", xFollow: 1, xFollowFree: true });

app.window(() => {
  const halted = state.halted;
  return Column(
    { grow: 1 },
    TitleBar(
      { title: "Live from buffers", icon: "activity" },
      Button({
        label: halted ? "Continue" : "Pause",
        icon: halted ? "play" : "pause",
        variant: "ghost",
        onClick: () => {
          state.halted = !state.halted;
        },
      }),
    ),
    Column(
      { gap: 16, padding: [12, 16], grow: 1 },
      Trend({
      series: [{ id: "wave", label: "Wave", live: names.wave }],
      title: "Wave – ring over 1 s, the wheel zooms the width",
      yMin: -1,
      yMax: 1,
      decimals: 2,
      area: false,
      paused: halted,
      view: waveView,
      grow: 1,
    }),
    Trend({
      series: [{ id: "spectrum", label: "Spectrum", live: names.spectrum }],
      title: "Spectrum – wheel zooms, dragging moves, double click resets",
      yMin: 0,
      paused: halted,
      view: spectrumView,
      grow: 1,
    }),
    Trend({
      series: [{ id: "recording", label: "Recording", live: names.recording }],
      title: "Recording – growing; zoom/drag even while running, double click: back to the end",
      yMin: -1,
      yMax: 1,
      decimals: 2,
      area: false,
      paused: halted,
      view: recordingView,
      grow: 1,
    }),
    ),
  );
});

app.onClose(() => true);

process.exitCode = await app.run();
signal.stop();
