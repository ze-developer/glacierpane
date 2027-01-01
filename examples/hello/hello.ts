// Hello Glacierpane – example app in TypeScript (level 0 “bare” + look from the theme).
// Start:  scripts/run-example.sh hello ts
import {
  App,
  Button,
  Card,
  Checkbox,
  Column,
  Label,
  Row,
  Spacer,
  Tabs,
  TextField,
  token,
  TitleBar,
} from "glacierpane";

const app = new App({
  id: "eu.glacierpane.examples.hello",
  name: "Hello Glacierpane",
  window: { width: 960, height: 640, minWidth: 560, minHeight: 400 },
  theme: { accent: "#7c3aed", density: "compact", mode: "system" },
});

// What the app remembers across restarts (D-047); null the first time.
const remembered = await app.load<{ compact: boolean }>("settings");

const state = { tab: "start", count: 0, name: "", compact: remembered?.compact ?? true };
app.theme({ density: state.compact ? "compact" : "comfortable" });

app.command("counter.increment", { label: "Increase the counter", icon: "plus", shortcut: "Mod+K" }, () => {
  state.count++;
});

const toggleMode = () => app.theme({ mode: app.mode === "dark" ? "light" : "dark" });

const setCompact = (value: boolean) => {
  state.compact = value;
  app.theme({ density: value ? "compact" : "comfortable" });
  return app.save("settings", { compact: value });
};

const titlebar = () =>
  TitleBar(
    { title: "Glacierpane", icon: "layout-dashboard" },
    Tabs({
      items: [
        { id: "start", label: "Start", icon: "house" },
        { id: "form", label: "Form", icon: "pencil" },
        { id: "about", label: "About", icon: "info" },
      ],
      active: state.tab,
      variant: "titlebar",
      onSelect: (tab) => (state.tab = tab),
    }),
    Spacer(),
    Button({ icon: app.mode === "dark" ? "sun" : "moon", variant: "ghost", tooltip: "Switch light/dark", onClick: toggleMode }),
  );

const pageStart = () =>
  Column(
    { gap: 16 },
    Label("Welcome to Glacierpane", { variant: "title" }),
    Label(
      "A TypeScript app describes this interface via the Glacierpane protocol. The host provides windows, components and looks.",
      { variant: "muted", maxWidth: 560 },
    ),
    Row(
      { gap: 8, align: "center" },
      Button({ command: "counter.increment", variant: "primary" }),
      Button({ label: "Reset", icon: "rotate-ccw", disabled: state.count === 0, onClick: () => (state.count = 0) }),
      Label(`Counter: ${state.count}`, { variant: "heading" }),
    ),
    Label("Tip: Ctrl+K also increases the counter.", { variant: "caption" }),
  );

const pageForm = () =>
  Card(
    { maxWidth: 420 },
    Label("Form", { variant: "heading" }),
    TextField({ label: "Name", value: state.name, placeholder: "What is your name?", onChange: (v) => (state.name = v) }),
    Label(state.name ? `Hello, ${state.name}!` : "Hello, stranger!"),
    Checkbox({ label: "Compact display", checked: state.compact, onChange: setCompact }),
  );

const pageAbout = () =>
  Card(
    { maxWidth: 420 },
    Label("About this example", { variant: "heading" }),
    Label("Language: TypeScript"),
    Label("Level: level 0 (bare) with the look from the theme"),
    Label("Protocol: 0.1", { variant: "muted" }),
  );

const statusbar = () =>
  Row(
    { height: 26, padding: [0, 12], gap: 12, align: "center", background: token("surface-sunken"), borderTop: token("border") },
    Label("Ready", { variant: "caption" }),
    Spacer(),
    Label(`Counter: ${state.count}`, { variant: "caption" }),
  );

app.window(() => {
  const page = { start: pageStart, form: pageForm, about: pageAbout }[state.tab] ?? pageStart;
  return Column(titlebar(), Column({ grow: 1, padding: 28, overflow: "scroll" }, page()), statusbar());
});

// Back gesture (Android): from the other pages first to the start page, only from there out of the app.
app.onBack(() => {
  if (state.tab === "start") return false;
  state.tab = "start";
  return true;
});
app.onClose(() => true);

process.exitCode = await app.run();
