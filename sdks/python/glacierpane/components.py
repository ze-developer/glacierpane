"""Builders for the UI tree.

Callbacks stay Python functions here; only when sending does the app assign handler ids (see app.py). Style
options are given in snake_case, e.g. ``min_width=200`` or ``border_bottom=token("border")``.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, NamedTuple, Optional, Union

__all__ = [
    "El", "token", "Column", "Row", "Card", "Spacer", "Separator", "Label", "Icon",
    "Button", "TextField", "Checkbox", "Tabs", "DragRegion", "WindowControls",
    "Table", "Chart", "Trend", "PointEvent", "DragEvent", "buffer", "data",
    "GroupedList", "ProgressBar", "Dialog", "Player",
]

_STYLE_KEYS = {
    "width": "width", "height": "height", "min_width": "minWidth", "max_width": "maxWidth",
    "min_height": "minHeight", "max_height": "maxHeight", "grow": "grow", "shrink": "shrink",
    "padding": "padding", "gap": "gap", "align": "align", "justify": "justify",
    "background": "background", "foreground": "foreground", "border": "border",
    "border_bottom": "borderBottom", "border_top": "borderTop", "radius": "radius",
    "font_size": "fontSize", "font_weight": "fontWeight", "overflow": "overflow",
}


@dataclass
class El:
    """An element of the UI tree (not serialized yet)."""

    type: str
    props: dict[str, Any] = field(default_factory=dict)
    style: dict[str, Any] = field(default_factory=dict)
    children: Optional[list["El"]] = None
    key: Optional[str] = None


Child = Union[El, None, bool, Iterable["Child"]]


def token(name: str) -> dict[str, str]:
    """Reference to a theme token, e.g. ``token("accent")``."""
    return {"$token": name}


def _flatten(children: Iterable[Child]) -> list[El]:
    out: list[El] = []
    for c in children:
        if isinstance(c, El):
            out.append(c)
        elif c is None or isinstance(c, bool):
            continue
        elif isinstance(c, Iterable) and not isinstance(c, (str, bytes, dict)):
            out.extend(_flatten(c))
        else:
            raise TypeError(f"Invalid child element: {c!r}")
    return out


def _el(type_: str, props: dict[str, Any], layout: dict[str, Any], children: Optional[Iterable[Child]] = None) -> El:
    key = layout.pop("key", None)
    style = dict(layout.pop("style", None) or {})
    for name, value in layout.items():
        if name not in _STYLE_KEYS:
            raise TypeError(f"{type_}: unknown option '{name}'")
        if value is not None:
            style[_STYLE_KEYS[name]] = value
    return El(
        type=type_,
        props={k: v for k, v in props.items() if v is not None},
        style=style,
        children=_flatten(children) if children is not None else None,
        key=None if key is None else str(key),
    )


def _wrap(fn: Optional[Callable[..., Any]], pick: Callable[[dict[str, Any]], Any]) -> Optional[Callable[[dict[str, Any]], Any]]:
    if fn is None:
        return None
    return lambda payload: fn(pick(payload))


def _call0(fn: Optional[Callable[[], Any]]) -> Optional[Callable[[dict[str, Any]], Any]]:
    if fn is None:
        return None
    return lambda _payload: fn()


# --- Structure ------------------------------------------------------------------

def Column(*children: Child, on_swipe: Optional[Callable[[str], Any]] = None, **layout: Any) -> El:
    """Children one below the other. ``on_swipe(direction)``: swiped sideways with the finger (D-072), ``"left"`` or
    ``"right"`` – where the finger went. When paging, ``"left"`` means “next”."""
    return _el("Column", {"onSwipe": _wrap(on_swipe, lambda p: p["direction"])}, layout, children)


def Row(*children: Child, **layout: Any) -> El:
    return _el("Row", {}, layout, children)


def Card(*children: Child, on_click: Optional[Callable[[], Any]] = None, **layout: Any) -> El:
    """Highlighted panel. With ``on_click`` it can be clicked as a whole (D-061)."""
    return _el("Card", {"onClick": _call0(on_click)}, layout, children)


def Spacer(**layout: Any) -> El:
    return _el("Spacer", {}, layout)


def Separator(**layout: Any) -> El:
    return _el("Separator", {}, layout)


# --- Content --------------------------------------------------------------------

def Label(text: str, *, variant: Optional[str] = None, **layout: Any) -> El:
    return _el("Label", {"text": text, "variant": variant}, layout)


def Icon(name: str, *, size: Optional[float] = None, **layout: Any) -> El:
    return _el("Icon", {"name": name, "size": size}, layout)


# --- Controls ---------------------------------------------------------------------

def Button(
    label: Optional[str] = None,
    *,
    icon: Optional[str] = None,
    variant: Optional[str] = None,
    disabled: Optional[bool] = None,
    tooltip: Optional[str] = None,
    command: Optional[str] = None,
    on_click: Optional[Callable[[], Any]] = None,
    **layout: Any,
) -> El:
    return _el("Button", {
        "label": label, "icon": icon, "variant": variant, "disabled": disabled,
        "tooltip": tooltip, "command": command, "onClick": _call0(on_click),
    }, layout)


def TextField(
    *,
    value: Optional[str] = None,
    placeholder: Optional[str] = None,
    label: Optional[str] = None,
    disabled: Optional[bool] = None,
    read_only: Optional[bool] = None,
    multiline: Optional[bool] = None,
    secret: Optional[bool] = None,
    revealed: Optional[bool] = None,
    revealable: Optional[bool] = None,
    auto_focus: Optional[bool] = None,
    on_change: Optional[Callable[[str], Any]] = None,
    on_submit: Optional[Callable[[str], Any]] = None,
    **layout: Any,
) -> El:
    """Input field. ``read_only``: only select and copy (e.g. a path).
    ``multiline``: several lines, Enter makes a new line (no ``on_submit``); height via ``height``/``grow``.
    ``secret``: password – hidden, characters of equal width, remembered nowhere; ``revealable`` puts on eye into
    the field with which the user shows and hides it (D-065); ``revealed`` shows it if the app controls that
    itself. ``auto_focus``: focus as soon as the field appears (not if the user is typing elsewhere)."""
    return _el("TextField", {
        "value": value, "placeholder": placeholder, "label": label, "disabled": disabled, "readOnly": read_only,
        "multiline": multiline, "secret": secret, "revealed": revealed, "revealable": revealable, "autoFocus": auto_focus,
        "onChange": _wrap(on_change, lambda p: p.get("value", "")),
        "onSubmit": _wrap(on_submit, lambda p: p.get("value", "")),
    }, layout)


def Checkbox(
    label: Optional[str] = None,
    *,
    checked: Optional[bool] = None,
    disabled: Optional[bool] = None,
    on_change: Optional[Callable[[bool], Any]] = None,
    **layout: Any,
) -> El:
    return _el("Checkbox", {
        "label": label, "checked": checked, "disabled": disabled,
        "onChange": _wrap(on_change, lambda p: bool(p.get("checked"))),
    }, layout)


def Tabs(
    items: Iterable[Union[dict[str, Any], tuple[str, str]]],
    *,
    active: Optional[str] = None,
    variant: Optional[str] = None,
    on_select: Optional[Callable[[str], Any]] = None,
    on_close: Optional[Callable[[str], Any]] = None,
    **layout: Any,
) -> El:
    """``items``: list of dicts (id, label, icon, closable) or (id, label) tuples."""
    norm = [dict(i) if isinstance(i, dict) else {"id": i[0], "label": i[1]} for i in items]
    return _el("Tabs", {
        "items": norm, "active": active, "variant": variant,
        "onSelect": _wrap(on_select, lambda p: p.get("id")),
        "onClose": _wrap(on_close, lambda p: p.get("id")),
    }, layout)


# --- Window parts --------------------------------------------------------------

def DragRegion(*children: Child, double_click: Optional[str] = None, **layout: Any) -> El:
    """Area for moving the window (double click maximizes)."""
    return _el("DragRegion", {"doubleClick": double_click}, layout, children)


def WindowControls(**layout: Any) -> El:
    """Minimize, maximize, close – in the style of the platform."""
    return _el("WindowControls", {}, layout)


def TitleBar(title: str, *children: Child, subtitle: Optional[str] = None, icon: Optional[str] = None, **layout: Any) -> El:
    """Title bar (D-065): icon, title, subtitle, own children, window buttons; the window can be dragged by the empty
    space. Without a ``Spacer`` among the children they are on the right."""
    return _el("TitleBar", {"title": title, "subtitle": subtitle, "icon": icon}, layout, children)


def Panel(title: str, *children: Child, info: Optional[str] = None, actions: Iterable[Child] = (), **layout: Any) -> El:
    """Panel with a header (D-065): title, extra text (``info``), buttons on the right (``actions``).
    Content without padding, so that lists reach the edge."""
    buttons = _flatten(actions)
    return _el("Panel", {"title": title, "info": info}, layout,
               [_el("PanelActions", {}, {}, buttons) if buttons else None, *children])


def SettingsPage(title: str, *children: Child, on_back: Optional[Callable[[], Any]] = None, **layout: Any) -> El:
    """Settings page (D-067): heading (with a back button if ``on_back``), below it the scrollable sections
    (``SettingsSection``)."""
    return _el("SettingsPage", {"title": title, "onBack": _call0(on_back)}, layout, children)


def SettingsSection(title: str, *children: Child, text: Optional[str] = None, icon: Optional[str] = None, **layout: Any) -> El:
    """Section of settings (D-067): a card on the page, without a frame in a dialog.
    ``text``: explanation in pale type."""
    return _el("SettingsSection", {"title": title, "text": text, "icon": icon}, layout, children)


def FileField(
    label: Optional[str] = None,
    *,
    value: Optional[str] = None,
    placeholder: Optional[str] = None,
    button_label: Optional[str] = None,
    kind: Optional[str] = None,
    title: Optional[str] = None,
    directory: Optional[str] = None,
    file_name: Optional[str] = None,
    filters: Optional[Iterable[tuple[str, Iterable[str]]]] = None,
    places: Optional[Iterable[tuple[str, str]]] = None,
    clearable: Optional[bool] = None,
    disabled: Optional[bool] = None,
    on_change: Optional[Callable[[str], Any]] = None,
    **layout: Any,
) -> El:
    """Choose a file or folder (D-067): path and button; the host opens the dialog.
    ``kind``: "file" (default), "folder" or "save". ``on_change(path)``; ``clearable``: button ✕, reports ``""``.
    Other details as with ``app.open_dialog``."""
    return _el("FileField", {
        "label": label, "value": value, "placeholder": placeholder, "buttonLabel": button_label, "kind": kind,
        "title": title, "directory": directory, "fileName": file_name,
        "filters": None if filters is None else [{"name": n, "extensions": list(e)} for n, e in filters],
        "places": None if places is None else [{"name": str(n), "path": str(p)} for n, p in places],
        "clearable": clearable, "disabled": disabled, "onChange": _wrap(on_change, lambda p: p["value"]),
    }, layout)


def Status(
    work: Any = None,
    *,
    busy: Optional[str] = None,
    value: Optional[float] = None,
    error: Optional[str] = None,
    on_dismiss: Optional[Callable[[], Any]] = None,
    **layout: Any,
) -> El:
    """What is running (``busy``, with progress ``value``) or went wrong (``error``), D-067; takes no room without
    either. Easiest with ``Work``: ``Status(work)``."""
    if work is not None:
        s = work.status()
        busy, value, error, on_dismiss = s["busy"], s["value"], s["error"], s["on_dismiss"]
    return _el("Status", {"busy": busy or None, "value": value if busy else None, "error": error or None,
                          "onDismiss": _call0(on_dismiss) if error else None}, layout)


# --- Data -----------------------------------------------------------------------

def _norm_row(row: Any) -> dict[str, Any]:
    if isinstance(row, dict) and isinstance(row.get("cells"), dict):
        return {"id": str(row["id"]), "cells": dict(row["cells"])}
    if isinstance(row, dict):
        cells = {k: v for k, v in row.items() if k != "id"}
        return {"id": str(row["id"]), "cells": cells}
    raise TypeError(f"Table: a row must be a dict with 'id': {row!r}")


def _norm_column(col: Any) -> dict[str, Any]:
    if isinstance(col, dict):
        return {k: v for k, v in col.items() if v is not None}
    if isinstance(col, tuple) and len(col) == 2:
        return {"id": col[0], "label": col[1]}
    raise TypeError(f"Table: a column must be a dict or (id, label): {col!r}")


def Table(
    columns: Iterable[Union[dict[str, Any], tuple[str, str]]],
    rows: Iterable[dict[str, Any]],
    *,
    on_edit: Optional[Callable[[str, str, Any], Any]] = None,
    selected: Optional[str] = None,
    on_select: Optional[Callable[[str], Any]] = None,
    **layout: Any,
) -> El:
    """Small table (up to 1000 rows).

    ``columns``: dicts with ``id``, ``label`` and optionally ``kind`` ("text"/"number"), ``editable``, ``width``,
    ``decimals`` – or ``(id, label)`` tuples.
    ``rows``: dicts with ``id`` and one value per column, e.g. ``{"id": "r1", "name": "Rent", "value": 950}``.
    ``on_edit(row_id, column_id, value)``: a cell what changed; for number columns ``value`` is a number or
    ``None``.
    ``selected``: id of the selected row; ``on_select(row_id)``: row chosen.
    Columns with ``kind="date"`` expect values as ``"YYYY-MM-DD"``.
    """
    return _el("Table", {
        "columns": [_norm_column(c) for c in columns],
        "rows": [_norm_row(r) for r in rows],
        "onEdit": _wrap3(on_edit),
        "selected": selected,
        "onSelect": _wrap(on_select, lambda p: str(p.get("row"))),
    }, layout)


def _wrap3(fn: Optional[Callable[[str, str, Any], Any]]) -> Optional[Callable[[dict[str, Any]], Any]]:
    if fn is None:
        return None
    return lambda p: fn(str(p.get("row")), str(p.get("column")), p.get("value"))


def Chart(
    kind: str,
    items: Iterable[Union[dict[str, Any], tuple[str, float]]],
    *,
    title: Optional[str] = None,
    legend: Optional[bool] = None,
    decimals: Optional[int] = None,
    **layout: Any,
) -> El:
    """Chart with a few values (``kind``: "pie" or "donut").

    ``items``: dicts with ``label``, ``value`` and optionally ``color`` – or ``(label, value)`` tuples. Otherwise
    the colors come from the theme.
    """
    norm = [dict(i) if isinstance(i, dict) else {"label": i[0], "value": i[1]} for i in items]
    return _el("Chart", {
        "kind": kind, "items": norm, "title": title, "legend": legend, "decimals": decimals,
    }, layout)


class PointEvent(NamedTuple):
    """Point under the mouse or clicked – with the values of the point."""

    series: str
    index: int
    x: Any
    y: Optional[float]


class DragEvent(NamedTuple):
    """Dragging a point. ``x``/``y`` is the mouse position in data values (with ``x_kind="date"`` the nearest day as
    ``"YYYY-MM-DD"``)."""

    phase: str  # "start" | "move" | "end"
    series: str
    index: int
    x: Any
    y: float


_BUFFER_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def buffer(b: Any) -> dict[str, str]:
    """Reference to a buffer (D-020): from its name, a ``{"$buffer": …}`` reference or on object with ``buffer_name``
    (e.g. from a library). Checks the name."""
    if isinstance(b, str):
        name = b
    elif isinstance(b, dict) and "$buffer" in b:
        name = b["$buffer"]
    elif hasattr(b, "buffer_name"):
        name = b.buffer_name
    else:
        raise TypeError(f"not a buffer: {b!r}")
    if not isinstance(name, str) or not _BUFFER_NAME.match(name):
        raise ValueError(f"invalid buffer name: {name!r}")
    return {"$buffer": name}


def _norm_series(s: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in s.items() if v is not None and k not in ("points", "live", "live_last", "liveLast")}
    out["id"] = str(s["id"])
    if s.get("live") is not None:
        out["live"] = buffer(s["live"])
        last = s.get("live_last", s.get("liveLast"))
        if last is not None:
            out["liveLast"] = int(last)
        return out
    out["points"] = [
        dict(pt) if isinstance(pt, dict) else {"x": pt[0], "y": pt[1]}
        for pt in s.get("points", [])
    ]
    return out


def _point(p: dict[str, Any]) -> Optional[PointEvent]:
    if p.get("series") is None:
        return None
    return PointEvent(str(p["series"]), int(p["index"]), p.get("x"), p.get("y"))


def Trend(
    series: Iterable[dict[str, Any]],
    *,
    x_kind: Optional[str] = None,
    title: Optional[str] = None,
    x_min: Optional[float] = None,
    x_max: Optional[float] = None,
    y_min: Optional[float] = None,
    y_max: Optional[float] = None,
    decimals: Optional[int] = None,
    area: Optional[bool] = None,
    tooltip: Optional[bool] = None,
    selected: Optional[Union[tuple[str, int], dict[str, Any]]] = None,
    paused: Optional[bool] = None,
    view: Optional[Any] = None,
    x_view: Optional[Union[tuple[float, float], dict[str, Any]]] = None,
    y_view: Optional[tuple[float, float]] = None,
    on_view_gesture: Optional[Callable[[dict[str, Any]], Any]] = None,
    on_point_hover: Optional[Callable[[Optional[PointEvent]], Any]] = None,
    on_point_click: Optional[Callable[[PointEvent], Any]] = None,
    on_point_drag: Optional[Callable[[DragEvent], Any]] = None,
    on_series_hover: Optional[Callable[[Optional[str]], Any]] = None,
    on_series_click: Optional[Callable[[str], Any]] = None,
    **layout: Any,
) -> El:
    """Line chart over numbers or days (``x_kind="date"``).

    ``series``: dicts with ``id``, optionally ``label``/``color`` and ``points`` – as dicts ``{"x": …, "y": …}``
    or ``(x, y)`` tuples; ``y=None`` is a gap.
    Instead of ``points`` there is ``live``: a buffer (see :func:`buffer`) from which the host reads the points
    itself (x = dimension 0, y = dimension 1); for a ring ``live_last=n`` shows only the newest n rows.
    ``paused=True`` pauses live lines.

    Zooming and moving: ``view=TrendView(...)`` (default behavior, see ``glacierpane.TrendView``) – or control it
    yourself with ``x_view``/``y_view`` (``(min, max)``; x also ``{"width": w, "anchor": "end"}``) and
    ``on_view_gesture`` (gets the host's gesture as a dict).

    Lines and points report events. If ``on_point_drag`` is set, points can be dragged; the host moves nothing
    itself – the app decides which values change, and redraws.
    """
    sel = None
    if isinstance(selected, tuple):
        sel = {"series": selected[0], "index": selected[1]}
    elif isinstance(selected, dict):
        sel = dict(selected)
    view_props: dict[str, Any] = view.props(bool(paused)) if view is not None else {}
    if x_view is not None:
        view_props["xView"] = dict(x_view) if isinstance(x_view, dict) else {"min": x_view[0], "max": x_view[1]}
    if y_view is not None:
        view_props["yView"] = {"min": y_view[0], "max": y_view[1]}
    gesture = on_view_gesture or (view.handle if view is not None else None)
    return _el("Trend", {
        **view_props,
        "onViewGesture": _wrap(gesture, lambda p: p),
        "series": [_norm_series(s) for s in series],
        "xKind": x_kind, "title": title, "xMin": x_min, "xMax": x_max,
        "yMin": y_min, "yMax": y_max, "decimals": decimals,
        "area": area, "tooltip": tooltip, "selected": sel, "paused": paused,
        "onPointHover": _wrap(on_point_hover, _point),
        "onPointClick": _wrap(on_point_click, _point),
        "onPointDrag": _wrap(on_point_drag, lambda p: DragEvent(
            str(p.get("phase")), str(p.get("series")), int(p.get("index", 0)), p.get("x"), float(p.get("y", 0)))),
        "onSeriesHover": _wrap(on_series_hover, lambda p: p.get("series")),
        "onSeriesClick": _wrap(on_series_click, lambda p: str(p.get("series"))),
    }, layout)


# --- Datasets, lists, controls (protocol 0.2) --------------------------------------

_DATA_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


def data(name: str) -> dict[str, str]:
    """Reference to a dataset the app has sent with ``app.set_data(name, …)`` (D-023). So large data is not in every
    new tree."""
    if not _DATA_NAME.match(name):
        raise ValueError(f"invalid name of a dataset: {name!r}")
    return {"$data": name}


def _action(a: Any) -> Optional[dict[str, Any]]:
    if a is None:
        return None
    if isinstance(a, str):
        return {"icon": a}
    if isinstance(a, tuple):
        return {"icon": a[0], "label": a[1]} if len(a) > 1 else {"icon": a[0]}
    return dict(a)


def _menu(entries: Optional[Iterable[Any]]) -> Optional[list[dict[str, Any]]]:
    """Context menu: ``"-"`` = separator, tuple ``(id, label, icon?, hint?)`` or dict (``disabled`` etc.)."""
    if entries is None:
        return None
    out: list[dict[str, Any]] = []
    for e in entries:
        if e == "-":
            out.append({"separator": True})
        elif isinstance(e, tuple):
            d = {"id": e[0], "label": e[1]}
            if len(e) > 2 and e[2]:
                d["icon"] = e[2]
            if len(e) > 3 and e[3]:
                d["hint"] = e[3]
            out.append(d)
        else:
            out.append({k: v for k, v in dict(e).items() if v is not None})
    return out


def _selection(s: Any) -> Optional[dict[str, Any]]:
    if s is None:
        return None
    if isinstance(s, tuple):
        return {"group": s[0], "item": s[1] if len(s) > 1 else None}
    return dict(s)


def GroupedList(
    groups: Any,
    *,
    marked: Any = None,
    dimmed: Any = None,
    expand_all: Optional[bool] = None,
    toggled: Optional[Iterable[str]] = None,
    selected: Any = None,
    current: Optional[str] = None,
    current_icon: Optional[str] = None,
    action: Any = None,
    marked_action: Any = None,
    meta_widths: Optional[Iterable[float]] = None,
    index_bar: Optional[bool] = None,
    empty: Optional[str] = None,
    group_images: Optional[bool] = None,
    on_toggle: Optional[Callable[[str, bool], Any]] = None,
    on_select: Optional[Callable[[str, Optional[str]], Any]] = None,
    on_action: Optional[Callable[[str, Optional[str], bool], Any]] = None,
    on_activate: Optional[Callable[[str, Optional[str], bool], Any]] = None,
    keys: Optional[Iterable[str]] = None,
    on_key: Optional[Callable[[str, Optional[str], Optional[str], bool], Any]] = None,
    item_menu: Optional[Iterable[Any]] = None,
    group_menu: Optional[Iterable[Any]] = None,
    on_menu: Optional[Callable[[str, str, Optional[str], bool], Any]] = None,
    **layout: Any,
) -> El:
    """List of groups (e.g. albums) with items (e.g. songs).

    ``groups``: list of dicts ``{"id", "title", "subtitle"?, "image"? (path), "meta"? [str], "index"? ("A"),
    "items": [{"id", "number"?, "title", "subtitle"?, "meta"?}]}`` – or with many items ``data("name")`` (dataset,
    see ``App.set_data``). Likewise ``marked``: ids of marked items (list or ``data(…)`` with ``kind="ids"``).

    Open/closed: ``expand_all`` is the basic state, ``toggled`` the groups that differ; the host reports
    ``on_toggle(group, expanded)``, the app sends the new state. ``action``/``marked_action``: button on the
    right, e.g. ``("plus", "Add")``; ``on_action(group, item, marked)`` (``item`` is ``None`` for the header of a
    group). ``on_activate`` = double click/Enter.
    ``selected``: ``(group, item)``; ``on_select(group, item)``.
    ``dimmed``: ids of items shown muted (half transparent), like ``marked``.
    ``group_images=False``: no images for the groups (e.g. folders with files).
    ``keys``: keys the list reports, e.g. ``["Delete", "Shift+Delete"]``; ``on_key(key, group, item, marked)``
    with the selected row.
    ``item_menu``/``group_menu``: context menu (right click, context menu key) of on item or a header, e.g.
    ``[("details", "Details …", "info"), "-", ("hide", "Hide", "eye-off", "Del")]``; ``on_menu(id, group, item,
    marked)``.
    """
    return _el("GroupedList", {
        "groups": groups if isinstance(groups, dict) else [dict(g) for g in groups],
        "marked": marked if (marked is None or isinstance(marked, dict)) else [str(m) for m in marked],
        "dimmed": dimmed if (dimmed is None or isinstance(dimmed, dict)) else [str(m) for m in dimmed],
        "keys": None if keys is None else [str(k) for k in keys],
        "onKey": _wrap2(on_key, lambda p: (str(p.get("key")), p.get("group"), p.get("item"), bool(p.get("marked")))),
        "expandAll": expand_all,
        "toggled": None if toggled is None else [str(x) for x in toggled],
        "selected": _selection(selected), "current": current, "currentIcon": current_icon,
        "action": _action(action), "markedAction": _action(marked_action),
        "metaWidths": None if meta_widths is None else list(meta_widths),
        "indexBar": index_bar, "empty": empty, "groupImages": group_images,
        "onToggle": _wrap2(on_toggle, lambda p: (str(p.get("group")), bool(p.get("expanded")))),
        "onSelect": _wrap2(on_select, lambda p: (str(p.get("group")), p.get("item"))),
        "onAction": _wrap2(on_action, lambda p: (str(p.get("group")), p.get("item"), bool(p.get("marked")))),
        "onActivate": _wrap2(on_activate, lambda p: (str(p.get("group")), p.get("item"), bool(p.get("marked")))),
        "itemMenu": _menu(item_menu), "groupMenu": _menu(group_menu),
        "onMenu": _wrap2(on_menu, lambda p: (str(p.get("id")), str(p.get("group")), p.get("item"), bool(p.get("marked")))),
    }, layout)


def _wrap2(fn: Optional[Callable[..., Any]], pick: Callable[[dict[str, Any]], tuple]) -> Optional[Callable[[dict[str, Any]], Any]]:
    if fn is None:
        return None
    return lambda payload: fn(*pick(payload))


def ProgressBar(
    value: Optional[float] = None,
    *,
    segments: Optional[Iterable[Union[dict[str, Any], tuple]]] = None,
    tone: Optional[str] = None,
    label: Optional[str] = None,
    **layout: Any,
) -> El:
    """Progress ``value`` (0 … 1) or usage in segments ``segments`` (dicts with ``value``, ``label``?, ``color``? –
    or ``(value, label[, color])``).
    Without both: indeterminate progress."""
    segs = None
    if segments is not None:
        segs = []
        for s in segments:
            if isinstance(s, dict):
                segs.append({k: v for k, v in s.items() if v is not None})
            else:
                d: dict[str, Any] = {"value": s[0]}
                if len(s) > 1 and s[1] is not None:
                    d["label"] = s[1]
                if len(s) > 2 and s[2] is not None:
                    d["color"] = s[2]
                segs.append(d)
    return _el("ProgressBar", {"value": value, "segments": segs, "tone": tone, "label": label}, layout)


def Dialog(
    *children: Child,
    title: Optional[str] = None,
    width: Optional[float] = None,
    on_close: Optional[Callable[[], Any]] = None,
    **layout: Any,
) -> El:
    """Modal dialog. It is open as long as it is in the tree; ``on_close`` reports Escape, a click outside and ✕ –
    the app then leaves it out."""
    return _el("Dialog", {"title": title, "width": width, "onClose": _call0(on_close)}, layout, children)


def Player(
    *,
    title: Optional[str] = None,
    subtitle: Optional[str] = None,
    image: Optional[str] = None,
    position: Optional[float] = None,
    duration: Optional[float] = None,
    playing: Optional[bool] = None,
    disabled: Optional[bool] = None,
    on_play: Optional[Callable[[], Any]] = None,
    on_pause: Optional[Callable[[], Any]] = None,
    on_seek: Optional[Callable[[float], Any]] = None,
    on_previous: Optional[Callable[[], Any]] = None,
    on_next: Optional[Callable[[], Any]] = None,
    **layout: Any,
) -> El:
    """Control bar for a playback. The host plays nothing; it reports the buttons and ``on_seek(seconds)``. While
    playing (``playing``) it advances the position itself between two messages."""
    return _el("Player", {
        "title": title, "subtitle": subtitle, "image": image,
        "position": None if position is None else max(0.0, float(position)),
        "duration": None if duration is None else max(0.0, float(duration)),
        "playing": playing, "disabled": disabled,
        "onPlay": _call0(on_play), "onPause": _call0(on_pause),
        "onSeek": _wrap(on_seek, lambda p: float(p.get("seconds", 0))),
        "onPrevious": _call0(on_previous), "onNext": _call0(on_next),
    }, layout)


def TextCompare(
    left: str,
    right: str,
    *,
    base: Optional[str] = None,
    left_title: Optional[str] = None,
    right_title: Optional[str] = None,
    **layout: Any,
) -> El:
    """Two versions of a text side by side, differences highlighted (D-050).
    With ``base`` (common ancestor) a three-way comparison: the host shows who changed what and where both made
    different changes (conflict)."""
    return _el("TextCompare", {
        "left": left, "right": right, "base": base, "leftTitle": left_title, "rightTitle": right_title,
    }, layout)


def Barcode(
    format: str,
    value: str,
    *,
    encoding: Optional[str] = None,
    text: Optional[str] = None,
    bright: Optional[bool] = None,
    **layout: Any,
) -> El:
    """Barcode or matrix code for scanning (D-059), always dark on light. ``format``: qr, aztec, datamatrix, pdf417,
    code128, code39, code93, codabar, ean8, ean13, upca, upce, itf, itf14.
    ``encoding="latin1"``: one byte per character (also binary data). ``bright``: keep the screen bright and awake
    while the code is visible (capability ``display.bright``)."""
    return _el("Barcode", {"format": format, "value": value, "encoding": encoding, "text": text, "bright": bright}, layout)


def Image(
    path: Optional[str] = None,
    *,
    blob: Any = None,
    alt: Optional[str] = None,
    fit: Optional[str] = None,
    bright: Optional[bool] = None,
    **layout: Any,
) -> El:
    """Image from a file (``path``) or from the app's memory (``blob``: ``create_blob(…)``), D-059.
    ``fit``: "contain" (entirely visible) or "cover" (fills the area). Size via ``width``/``height``.
    ``bright``: keep the screen bright and awake while it is visible."""
    return _el("Image", {"path": path, "blob": getattr(blob, "name", blob), "alt": alt, "fit": fit, "bright": bright}, layout)


def ZoomView(
    *children: Child,
    zoom: Union[float, str, None] = None,
    min: Optional[float] = None,
    max: Union[float, str, None] = None,
    on_zoom: Optional[Callable[[float], Any]] = None,
    on_click: Optional[Callable[[], Any]] = None,
    **layout: Any,
) -> El:
    """Content to enlarge, shrink and move (D-061): two fingers, mouse wheel, keys, buttons.
    ``zoom``: magnification (default 1, ``"fit"``: just entirely visible), limits ``min`` 0.25 and ``max`` 8
    (``"fit"``: at most so large that the content is entirely visible). ``on_zoom(zoom)``: the user has changed
    it. ``on_click``: click without dragging, also Enter and Escape."""
    return _el("ZoomView", {
        "zoom": zoom, "min": min, "max": max, "onZoom": _wrap(on_zoom, lambda p: p["zoom"]), "onClick": _call0(on_click),
    }, layout, children)
