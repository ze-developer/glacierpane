"""Hello Glacierpane – example app in Python (level 0 “bare” + look from the theme).

Start:  scripts/run-example.sh hello py
"""

from glacierpane import (
    App, Button, Card, Checkbox, Column, Label, Row, Spacer, Tabs, TextField, token, TitleBar,
)

app = App(
    id="eu.glacierpane.examples.hello",
    name="Hello Glacierpane",
    window={"width": 960, "height": 640, "minWidth": 560, "minHeight": 400},
    theme={"accent": "#7c3aed", "density": "compact", "mode": "system"},
)

# What the app remembers across restarts (D-047).
remembered = app.load("settings", {})

state = {"tab": "start", "count": 0, "name": "", "compact": remembered.get("compact", True)}
app.theme(density="compact" if state["compact"] else "comfortable")


@app.command("counter.increment", label="Increase the counter", icon="plus", shortcut="Mod+K")
def increment():
    state["count"] += 1


def reset():
    state["count"] = 0


def toggle_mode():
    app.theme(mode="light" if app.mode == "dark" else "dark")


def set_compact(value: bool):
    state["compact"] = value
    app.theme(density="compact" if value else "comfortable")
    app.save("settings", {"compact": value})


def titlebar():
    return TitleBar(
        "Glacierpane",
        Tabs(
            [{"id": "start", "label": "Start", "icon": "house"},
             {"id": "form", "label": "Form", "icon": "pencil"},
             {"id": "about", "label": "About", "icon": "info"}],
            active=state["tab"], variant="titlebar",
            on_select=lambda tab: state.update(tab=tab),
        ),
        Spacer(),
        Button(icon="sun" if app.mode == "dark" else "moon", variant="ghost",
               tooltip="Switch light/dark", on_click=toggle_mode),
        icon="layout-dashboard",
    )


def page_start():
    return Column(
        Label("Welcome to Glacierpane", variant="title"),
        Label("A Python app describes this interface via the Glacierpane protocol. "
              "The host provides windows, components and looks.", variant="muted", max_width=560),
        Row(
            Button(command="counter.increment", variant="primary"),
            Button("Reset", icon="rotate-ccw", disabled=state["count"] == 0, on_click=reset),
            Label(f"Counter: {state['count']}", variant="heading"),
            gap=8, align="center",
        ),
        Label("Tip: Ctrl+K also increases the counter.", variant="caption"),
        gap=16,
    )


def page_form():
    greeting = f"Hello, {state['name']}!" if state["name"] else "Hello, stranger!"
    return Card(
        Label("Form", variant="heading"),
        TextField(label="Name", value=state["name"], placeholder="What is your name?",
                  on_change=lambda v: state.update(name=v)),
        Label(greeting),
        Checkbox("Compact display", checked=state["compact"], on_change=set_compact),
        max_width=420,
    )


def page_about():
    return Card(
        Label("About this example", variant="heading"),
        Label("Language: Python"),
        Label("Level: level 0 (bare) with the look from the theme"),
        Label("Protocol: 0.1", variant="muted"),
        max_width=420,
    )


def statusbar():
    return Row(
        Label("Ready", variant="caption"),
        Spacer(),
        Label(f"Counter: {state['count']}", variant="caption"),
        height=26, padding=[0, 12], gap=12, align="center",
        background=token("surface-sunken"), border_top=token("border"),
    )


@app.window
def view():
    page = {"start": page_start, "form": page_form, "about": page_about}[state["tab"]]
    return Column(
        titlebar(),
        Column(page(), grow=1, padding=28, overflow="scroll"),
        statusbar(),
    )


@app.on_back
def back():
    """Back gesture (Android): from the other pages first to the start page, only from there out of the app."""
    if state["tab"] == "start":
        return False
    state["tab"] = "start"
    return True


@app.on_close
def can_close():
    return True


if __name__ == "__main__":
    raise SystemExit(app.run())
