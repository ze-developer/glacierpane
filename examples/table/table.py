"""Tables and charts – example app in Python.

Tab “Distribution”: on the left a table with name and value (both editable), on the right a pie chart that shows
every change immediately.

Tab “Trend”: at the top a trend chart over July 2028, below it a table with date (read only) and value. Values
change in the table or by dragging the points. The host only reports the dragging – that a point moves only
vertically is decided by this app (see ``point_dragged``).

“Save …” writes the values as a CSV file to wherever the user wants.

Start:  scripts/run-example.sh table py
"""

import csv
import io
import math
import os

from glacierpane import (
    App, Button, Card, Chart, Column, DragEvent, Label, PointEvent, Row, Spacer, Table, Tabs, Trend, token,
    write_file, TitleBar,
)

app = App(
    id="eu.glacierpane.examples.table",
    name="Tables and charts",
    window={"width": 1100, "height": 640, "minWidth": 720, "minHeight": 420},
    theme={"accent": "#0d9488", "density": "compact", "mode": "system"},
)

TESTVALUES = [
    ("Rent", 950), ("Groceries", 420), ("Transport", 180), ("Insurance", 140),
    ("Leisure", 220), ("Energy", 95), ("Internet & Phone", 45), ("Other", 130),
]


def test_values():
    return [{"id": f"r{i + 1}", "name": n, "value": w} for i, (n, w) in enumerate(TESTVALUES)]


def julydays():
    """31 days, 2028-07-01 to 2028-07-31, with a slightly wavering rise."""
    return [
        {"id": f"d{t:02d}", "date": f"2028-07-{t:02d}",
         "value": round(100 + 18 * math.sin(t / 3.2) + 1.2 * t, 1)}
        for t in range(1, 32)
    ]


state = {
    "tab": "distribution",
    "rows": test_values(), "kind": "pie",
    "days": julydays(), "selection": None, "hover": None, "message": None,
}

WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def number(x: float, digits: int = 2) -> str:
    return f"{x:,.{digits}f}"


def euro(x: float) -> str:
    return f"€{number(x)}"


def date_long(iso: str) -> str:
    import datetime
    d = datetime.date.fromisoformat(iso)
    return f"{WEEKDAYS[d.weekday()]}, {d.isoformat()}"


def edited(row_id: str, column: str, value):
    for z in state["rows"]:
        if z["id"] == row_id:
            z[column] = value


def reset():
    state["rows"] = test_values()
    state["days"] = julydays()


def toggle_mode():
    app.theme(mode="light" if app.mode == "dark" else "dark")


def titlebar():
    return TitleBar(
        "Charts",
        Tabs(
            [{"id": "distribution", "label": "Distribution", "icon": "chart-pie"},
             {"id": "trend", "label": "Trend", "icon": "chart-line"}],
            active=state["tab"], variant="titlebar",
            on_select=lambda tab: state.update(tab=tab),
        ),
        Spacer(),
        Button("Test values", icon="rotate-ccw", variant="ghost", on_click=reset),
        Button(icon="sun" if app.mode == "dark" else "moon", variant="ghost",
               tooltip="Switch light/dark", on_click=toggle_mode),
        icon="chart-pie",
    )


def total() -> float:
    return sum(z["value"] for z in state["rows"] if isinstance(z["value"], (int, float)))


def save():
    """Save values as CSV; message for the status bar."""
    def chosen(paths):
        if paths is None:
            state["message"] = "Saving does not work here."
        elif paths:
            text = io.StringIO()
            table = csv.writer(text, delimiter=";", lineterminator="\n")
            table.writerow(["Name", "Value"])
            table.writerows([z["name"], "" if z["value"] is None else z["value"]] for z in state["rows"])
            try:
                write_file(paths[0], text.getvalue())
                state["message"] = f"Saved: {os.path.basename(paths[0])}"
            except OSError as e:
                state["message"] = f"Saving does not work: {e}"

    app.open_dialog("save", title="Save values", file_name="values.csv",
                    filters=[("CSV table", ["csv"])], on_result=chosen)


def table():
    return Card(
        Label("Values", variant="heading"),
        Label("Click a cell or start typing to change it. Enter applies, Esc cancels.", variant="muted"),
        Table(
            [
                {"id": "name", "label": "Name", "editable": True},
                {"id": "value", "label": "Value", "kind": "number", "editable": True, "decimals": 2, "width": 140},
            ],
            state["rows"],
            on_edit=edited,
            grow=1,
        ),
        Row(Button("Save …", icon="save", on_click=save), Spacer(),
            Label("Total", variant="muted"), Label(euro(total()), variant="heading"), gap=12),
        grow=1, min_width=320,
    )


def chart():
    pieces = [
        (z["name"] or "–", max(0.0, float(z["value"] or 0)))
        for z in state["rows"]
    ]
    return Card(
        Row(
            Label("Distribution", variant="heading"),
            Spacer(),
            Tabs([("pie", "Pie"), ("donut", "Ring")], active=state["kind"], variant="pill",
                 on_select=lambda kind: state.update(kind=kind)),
            align="center",
        ),
        Chart(state["kind"], pieces, decimals=2, grow=1),
        grow=1, min_width=360,
    )


# --- Tab „Trend" ----------------------------------------------------------------

def index_from(row_id):
    return next((i for i, t in enumerate(state["days"]) if t["id"] == row_id), None)


def point_dragged(e: DragEvent):
    """The host reports the mouse position (date, value). This app lets points move only vertically: the date stays,
    only the value follows the mouse (not below 0).
    Another app could do something completely different here."""
    tag = state["days"][e.index]
    state["selection"] = tag["id"]
    if e.phase in ("move", "end"):
        tag["value"] = round(max(0.0, e.y), 1)


def point_hover(p):
    state["hover"] = p.index if p else None


def point_clicked(p: PointEvent):
    state["selection"] = state["days"][p.index]["id"]


def value_edited(row_id: str, column: str, value):
    i = index_from(row_id)
    if i is not None and column == "value":
        state["days"][i]["value"] = value


def trend_tab():
    days = state["days"]
    selection = index_from(state["selection"])
    return Column(
        Card(
            Row(
                Label("Trend July 2028", variant="heading"),
                Spacer(),
                Label("Drag points up or down – or change the values below.", variant="muted"),
                align="center",
            ),
            Trend(
                [{"id": "value", "label": "Value", "points": [(t["date"], t["value"]) for t in days]}],
                x_kind="date", decimals=1,
                selected=("value", selection) if selection is not None else None,
                on_point_hover=point_hover,
                on_point_click=point_clicked,
                on_point_drag=point_dragged,
                grow=1,
            ),
            grow=3, min_height=240,
        ),
        Card(
            Table(
                [
                    {"id": "date", "label": "Date", "kind": "date"},
                    {"id": "value", "label": "Value", "kind": "number", "editable": True, "decimals": 1, "width": 160},
                ],
                [{"id": t["id"], "date": t["date"], "value": t["value"]} for t in days],
                on_edit=value_edited,
                selected=state["selection"],
                on_select=lambda row: state.update(selection=row),
                grow=1,
            ),
            grow=2, min_height=160, padding=12,
        ),
        grow=1, gap=16, padding=20,
    )


def trend_status():
    values = [t["value"] for t in state["days"] if isinstance(t["value"], (int, float))]
    left = "Dragging changes the value, a click selects the row"
    if state["hover"] is not None:
        t = state["days"][state["hover"]]
        left = f"{date_long(t['date'])}: {number(t['value'] or 0, 1)}"
    cut = sum(values) / len(values) if values else 0
    return left, f"Average: {number(cut, 1)} · max: {number(max(values or [0]), 1)}"


@app.window
def view():
    if state["tab"] == "trend":
        content = trend_tab()
        left, right = trend_status()
    else:
        content = Row(table(), chart(), grow=1, gap=16, padding=20, align="stretch")
        left, right = state["message"] or f"{len(state['rows'])} entries", f"Total: {euro(total())}"
    return Column(
        titlebar(),
        content,
        Row(
            Label(left, variant="caption"),
            Spacer(),
            Label(right, variant="caption"),
            height=26, padding=[0, 12], gap=12, align="center",
            background=token("surface-sunken"), border_top=token("border"),
        ),
    )


if __name__ == "__main__":
    raise SystemExit(app.run())
