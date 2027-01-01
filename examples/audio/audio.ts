// Audio – example app in TypeScript: listen to an audio file and see wave, spectrum and history live.
//
// The library glacierpane-audio (libraries/audio) decodes (mp3, flac, wav, ogg, m4a …), plays and writes wave,
// spectrum and history into buffers (D-020). The app only sends commands and passes the buffer names on to the charts
// – the samples never go through this app.
//
// Where the sound plays is decided by the choice of the class (D-030); the rest of the app is the same:
// - ClientAudio (default): at the user's place – the host plays.
// - ServerAudio (--server): on the app's computer, e.g. remote controlled.
//
// “Browse …” opens the file dialog. On the desktop and on Android the app plays the chosen file where it is. On the
// web the dialog uploads it, and the app puts it into its virtual drive (memory of the app: web = on the server,
// web-standalone = in the browser). There it is always called /uploaded; it is played as a data block (D-032).
//
// Start:  just run audio ts [file] [--server]   (on the web: --web or --web-standalone)
import {
  App,
  AudioError,
  Button,
  ClientAudio,
  Column,
  createBlob,
  type DataBlock,
  Label,
  readFile,
  Row,
  Spacer,
  token,
  Trend,
  TrendView,
  TitleBar,
} from "glacierpane";

const app = new App({
  id: "eu.glacierpane.examples.audio",
  name: "Audio",
  window: { width: 1100, height: 900, minWidth: 640, minHeight: 560 },
  theme: { accent: "#db2777", density: "compact", mode: "system" },
});

interface Views {
  wave: TrendView;
  spectrum: TrendView;
  history: TrendView;
}
const state: { path: string; error: string | null; views: Views | null } = {
  path: app.args.find((a) => a !== "--server") ?? "",
  error: null,
  views: null,
};

// Callbacks: redraw afterwards. Both classes have the same interface.
const onServer = app.args.includes("--server");
const callbacks = { onPosition: () => app.render(), onEnded: () => app.render() };
// Server audio needs Node (a process of its own); load it only when it is chosen – that way the example also runs
// entirely in the browser (web-standalone).
const server = onServer ? await import("glacierpane-serveraudio") : null;
const audio = server ? new server.ServerAudio(callbacks) : new ClientAudio(app, callbacks);

/** Views (D-021) for an opened file. */
function views(rate: number): Views {
  const nyquist = rate / 2;
  return {
    // Wave: on the right always what is being heard, 50 ms wide; the wheel zooms the width.
    wave: new TrendView({ zoom: { x: true, plot: "x" }, xBounds: "data", xFollow: 0.05 }),
    // Spectrum: 0 … half the sample rate; y starts at 0.
    spectrum: new TrendView({
      zoom: { x: true, y: true, plot: "x" },
      xBounds: { min: [0, nyquist], max: [0, nyquist] },
      yBounds: { min: [0, 0] },
      xView: [0, nyquist],
    }),
    // History: everything since opening; zoom and move freely even while listening, double click or moving to the end
    // → follows again.
    history: new TrendView({ zoom: { x: true, plot: "x" }, xBounds: "data", xFollow: 10, xFollowFree: true }),
  };
}

// --- Choose a file -------------------------------------------------------------------
// What the audio library can decode (not included: WMA, Opus).
const FORMATS = ["mp3", "flac", "wav", "ogg", "oga", "m4a", "mp4", "aac", "aiff", "aif", "caf", "mka", "mp1", "mp2"];
/** Virtual drive of the app: path → content. Every upload replaces the previous file. */
const drive = new Map<string, Uint8Array>();
const UPLOADED = "/uploaded";
let block: DataBlock | null = null;

async function scan() {
  let path: string | undefined;
  try {
    [path] = await app.openDialog({ kind: "file", title: "Choose an audio file", filters: [{ name: "Audio", extensions: FORMATS }] });
  } catch (e) {
    state.error = `FileDialog: ${(e as Error).message}`;
    return;
  }
  if (!path) return; // cancelled
  state.path = path;
  if (app.capabilities.has("dialog.upload")) {
    try {
      drive.set(UPLOADED, await readFile(path));
    } catch (e) {
      state.error = `File not readable: ${(e as Error).message}`;
      return;
    }
    state.path = UPLOADED;
  }
  // Server audio only plays files of the app's computer; the uploaded one is there too.
  await open(server ? path : state.path);
}

async function open(path: string) {
  const old = block;
  const content = drive.get(path);
  try {
    block = content ? await createBlob(content) : null;
    const info = await (server ? (audio as InstanceType<typeof server.ServerAudio>).open(path) : (audio as ClientAudio).open(block ?? path));
    state.error = null;
    state.views = views(info.sampleRate);
    await audio.play();
  } catch (e) {
    if (!(e instanceof AudioError || (server && e instanceof server.AudioError))) throw e;
    state.error = e.message;
  } finally {
    old?.release();
  }
}

const time = (s: number | null) => (s === null ? "–:––" : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`);

const titlebar = () =>
  TitleBar({ title: "Audio", subtitle: onServer ? "Sound on the app's computer" : "Sound at the user's place", icon: "audio-lines" });

const control = () => {
  const opened = audio.wave !== null;
  return Row(
    { gap: 8, padding: [10, 12], align: "center" },
    Button({ label: "Browse …", icon: "folder-open", variant: "primary", onClick: scan }),
    Button({
      label: audio.playing ? "Pause" : "Play",
      icon: audio.playing ? "pause" : "play",
      disabled: !opened,
      onClick: () => (audio.playing ? audio.pause() : audio.play()),
    }),
    Button({ label: "Stop", icon: "square", disabled: !opened, onClick: audio.stop }),
    Spacer(),
    Label(`${time(audio.seconds)} / ${time(audio.duration)}`, { width: 90 }),
  );
};

const message = () => (state.error ? Label(state.error, { foreground: token("danger"), padding: [0, 16] }) : null);

const charts = () => {
  const a = state.views;
  if (!audio.wave || !audio.spectrum || !audio.history || !a || !audio.info) {
    return Column(
      { padding: 24, grow: 1 },
      Label("Choose an audio file with “Browse …” (mp3, flac, wav, ogg, m4a …).", { foreground: token("text-muted") }),
    );
  }
  const halted = !audio.playing;
  return Column(
    { gap: 12, padding: [4, 16, 16, 16], grow: 1 },
    Label(`${state.path} · ${audio.info.sampleRate} Hz · ${audio.info.channels} channels · output: ${audio.info.output}`, { variant: "caption" }),
    Trend({
      series: [{ id: "wave", label: "Wave", live: audio.wave }],
      title: "Wave – what can be heard right now (the wheel zooms the width)",
      yMin: -1,
      yMax: 1,
      decimals: 2,
      area: false,
      paused: halted,
      view: a.wave,
      grow: 1,
    }),
    Trend({
      series: [{ id: "spectrum", label: "Spectrum", live: audio.spectrum }],
      title: "Spectrum – wheel zooms, dragging moves, double click resets",
      yMin: 0,
      paused: halted,
      view: a.spectrum,
      grow: 1,
    }),
    Trend({
      series: [{ id: "history", label: "History", live: audio.history }],
      title: "History – everything heard; zoom/drag even while listening, double click: back to the end",
      yMin: -1,
      yMax: 1,
      decimals: 2,
      area: false,
      paused: halted,
      view: a.history,
      grow: 1,
    }),
  );
};

app.window(() => Column({ grow: 1 }, titlebar(), control(), message(), charts()));
app.onClose(() => true);

app.onReady(async () => {
  if (state.path) await open(state.path);
});
process.exitCode = await app.run();
audio.quit();
