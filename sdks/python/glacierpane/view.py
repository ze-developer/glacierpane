"""Default view for charts (D-021, D-047): zooming with the mouse wheel or two fingers, moving by dragging, double
click resets – within the limits the app sets.

The host never changes the view itself; it only reports gestures (``onViewGesture``).
This class computes the new view from them. For behavior of your own, make a subclass and override ``on_wheel``,
``on_pinch``, ``on_drag`` or ``on_reset``.

The same calculation is in the TypeScript SDK (``view.ts``); ``conformance/trend-view.json`` checks both with the
same cases.

Limits (``x_bounds``/``y_bounds``):
- ``None``: free,
- ``"data"``: only where there is data at the moment,
- ``{"min": [a, b], "max": [c, d]}``: the left/lower edge lies in [a, b],
  the right/upper one in [c, d]; ``None`` instead of a number = open.
  Example spectrum: ``{"min": [0, 24000], "max": [0, 24000]}``;
  y from 0, open at the top: ``{"min": [0, 0]}``.
"""

from __future__ import annotations

import math
from typing import Any, Optional, Union

Range = tuple[float, float]
Bounds = Union[None, str, dict[str, Any]]

__all__ = ["TrendView"]

# Two fingers: how many pixels their distance must change in one direction until the axis joins in.
_PINCH_FROM = 12.0
# Dampens the direction in which the fingers are close together (otherwise a tremble zooms enormously).
_PINCH_QUIET = 48.0


class TrendView:
    """View of a ``Trend``: pass it to ``Trend(..., view=view)``."""

    def __init__(
        self,
        *,
        zoom: Optional[dict[str, Any]] = None,
        x_bounds: Bounds = None,
        y_bounds: Bounds = None,
        x_view: Optional[Range] = None,
        y_view: Optional[Range] = None,
        x_follow: Optional[float] = None,
        x_follow_free: bool = False,
        factor: float = 1.2,
    ) -> None:
        """
        ``zoom``: ``{"x": bool, "y": bool, "plot": "x" | "y" | "xy"}`` – which axes can be zoomed/moved and what
        the wheel moves over the plot area (over the labels always only that one axis).
        ``x_view``/``y_view``: initial view (``None`` = all data, or automatic).
        ``x_follow``: width – the right side is always the end of the data; only the width is zoomed. While paused
        you can look freely to the left and right.
        ``x_follow_free``: zoom and move freely even while it is running (e.g. a recording that grows); then the
        view no longer follows the end – until you move/zoom to the end or double click.
        ``factor``: zoom per notch of the mouse wheel.
        """
        z = zoom or {}
        self.zoom_x = bool(z.get("x", True))
        self.zoom_y = bool(z.get("y", False))
        self.plot = str(z.get("plot", "x"))
        self.x_bounds = x_bounds
        self.y_bounds = y_bounds
        self.factor = factor
        self._start = (x_view, y_view, x_follow)
        self.x: Optional[Range] = x_view
        self.y: Optional[Range] = y_view
        self.follow: Optional[float] = x_follow
        self.follow_free = x_follow_free
        # Fixed x range while (with follow) the end is not being followed.
        self._fixed_x: Optional[Range] = None
        # Running two-finger gesture: width at the start (if it follows the end), axes that have already joined in.
        self._pinch: Optional[tuple[Optional[float], set[str]]] = None

    # --- for Trend -------------------------------------------------------------
    def props(self, paused: bool = False) -> dict[str, Any]:
        """xView/yView for the Trend (Trend calls this itself)."""
        if not paused and not self.follow_free:
            self._fixed_x = None
        out: dict[str, Any] = {}
        if self.follow is not None and self._fixed_x is None:
            out["xView"] = {"width": self.follow, "anchor": "end"}
        else:
            x = self._fixed_x if self.follow is not None else self.x
            if x is not None:
                out["xView"] = {"min": x[0], "max": x[1]}
        if self.y is not None:
            out["yView"] = {"min": self.y[0], "max": self.y[1]}
        return out

    def handle(self, event: dict[str, Any]) -> None:
        """Process a gesture of the host (handler for ``onViewGesture``)."""
        kind = event.get("kind")
        if kind == "wheel":
            self.on_wheel(event)
        elif kind == "pinch":
            self.on_pinch(event)
        elif kind == "drag":
            self.on_drag(event)
        elif kind == "reset":
            self.on_reset(event)

    # --- can be overridden -----------------------------------------------------
    def on_wheel(self, e: dict[str, Any]) -> None:
        f = self.factor ** float(e["wheel"])
        for axis in self.axes(e["area"]):
            v = float(e["value"][axis])
            a, b = e["view"][axis]
            if axis == "x" and self._follows() and (self.follow_free or not e.get("paused", False)):
                limit = _span(self._bounds("x", e))
                width = self.follow * f  # type: ignore[operator]
                if limit is not None:
                    width = min(width, limit)
                if width > 0:
                    self.follow = width
                continue
            new = _clamp_zoom((v - (v - a) * f, v + (b - v) * f), self._bounds(axis, e))
            if new is not None:
                self._set(axis, new, e)

    def on_pinch(self, e: dict[str, Any]) -> None:
        """Two fingers: x and y are computed separately, depending on how far the fingers move apart in that
        direction. Where on the chart does not matter (unlike the mouse wheel); axes that may not be zoomed stay
        put.
        """
        start = e.get("start") or {}
        if e.get("phase") == "start" or self._pinch is None:
            follows = self._follows() and (self.follow_free or not e.get("paused", False))
            self._pinch = (self.follow if follows else None, set())
        follow_width, active = self._pinch
        if e.get("phase") != "start" and start.get("fingers") and e.get("fingers"):
            for axis in ("x", "y"):
                if not (self.zoom_x if axis == "x" else self.zoom_y):
                    continue
                before = abs(start["fingers"][0][axis] - start["fingers"][1][axis])
                change = abs(e["fingers"][0][axis] - e["fingers"][1][axis]) - before
                now = before + math.copysign(max(0.0, abs(change) - _PINCH_FROM), change)
                if now != before:
                    active.add(axis)
                if axis not in active:
                    continue
                f = math.hypot(before, _PINCH_QUIET) / math.hypot(now, _PINCH_QUIET)
                if axis == "x" and follow_width is not None:
                    limit = _span(self._bounds("x", e))
                    self.follow = follow_width * f if limit is None else min(follow_width * f, limit)
                    continue
                # The value between the fingers stays between the fingers.
                a, b = start["view"][axis]
                size = e["plot"]["width" if axis == "x" else "height"] or 1
                moved = (e["pixel"][axis] - start["pixel"][axis]) / size
                v = start["value"][axis]
                t = (v - a) / (b - a) + (moved if axis == "x" else -moved)
                width = (b - a) * f
                self._set(axis, _clamp_pan((v - t * width, v + (1 - t) * width), self._bounds(axis, e)), e)
        if e.get("phase") == "end":
            self._pinch = None

    def on_drag(self, e: dict[str, Any]) -> None:
        if e.get("phase") not in ("move", "end"):
            return
        start = e["start"]
        for axis in self.axes(e["area"]):
            if axis == "x" and self._follows() and not e.get("paused", False) and not self.follow_free:
                continue  # running: the end stays on the right
            a, b = start["view"][axis]
            size = e["plot"]["width" if axis == "x" else "height"] or 1
            delta = (e["pixel"][axis] - start["pixel"][axis]) / size * (b - a)
            # The content follows the mouse: dragging right shows more of the left; dragging down shows more of the
            # top (pixels count downwards).
            shift = -delta if axis == "x" else delta
            self._set(axis, _clamp_pan((a + shift, b + shift), self._bounds(axis, e)), e)

    def on_reset(self, e: dict[str, Any]) -> None:
        self.x, self.y, self.follow = self._start
        self._fixed_x = None

    # --- Helpers -----------------------------------------------------------------
    def axes(self, area: str) -> list[str]:
        """Which axes a gesture in ``area`` moves."""
        wanted = {"x-axis": "x", "y-axis": "y"}.get(area, self.plot)
        return [a for a in ("x", "y") if a in wanted and (self.zoom_x if a == "x" else self.zoom_y)]

    def _follows(self) -> bool:
        """Is the view currently following the end of the data?"""
        return self.follow is not None and self._fixed_x is None

    def _set(self, axis: str, r: Range, e: dict[str, Any]) -> None:
        if axis == "y":
            self.y = r
        elif self.follow is not None:
            end = ((e.get("data") or {}).get("x") or [None, None])[1]
            if self.follow_free and end is not None and r[1] >= end - 1e-9 * (r[1] - r[0]):
                # Moved/zoomed to the end: follow the end again.
                self.follow = r[1] - r[0]
                self._fixed_x = None
            else:
                self._fixed_x = r
        else:
            self.x = r

    def _bounds(self, axis: str, e: dict[str, Any]) -> list[Optional[float]]:
        """[min_lo, min_hi, max_lo, max_hi] – None = open."""
        b = self.x_bounds if axis == "x" else self.y_bounds
        if b == "data":
            d = (e.get("data") or {}).get(axis)
            return [d[0], d[1], d[0], d[1]] if d else [None, None, None, None]
        if isinstance(b, dict):
            lo = list(b.get("min") or [None, None])
            hi = list(b.get("max") or [None, None])
            return [lo[0], lo[1], hi[0], hi[1]]
        return [None, None, None, None]


def _clip(v: float, lo: Optional[float], hi: Optional[float]) -> float:
    if lo is not None and v < lo:
        v = lo
    if hi is not None and v > hi:
        v = hi
    return v


def _span(g: list[Optional[float]]) -> Optional[float]:
    return None if g[0] is None or g[3] is None else g[3] - g[0]


def _clamp_zoom(r: Range, g: list[Optional[float]]) -> Optional[Range]:
    """Each edge into its limits; too narrow or reversed → no change."""
    a = _clip(r[0], g[0], g[1])
    b = _clip(r[1], g[2], g[3])
    return (a, b) if b > a else None


def _clamp_pan(r: Range, g: list[Optional[float]]) -> Range:
    """Move, keeping the width: as far as possible, but not beyond the limits."""
    a, b = r
    lo = max(x for x in (-float("inf"), None if g[0] is None else g[0] - a, None if g[2] is None else g[2] - b) if x is not None)
    hi = min(x for x in (float("inf"), None if g[1] is None else g[1] - a, None if g[3] is None else g[3] - b) if x is not None)
    if lo > hi:  # does not fit: limit as when zooming
        return _clamp_zoom(r, g) or r
    s = min(max(0.0, lo), hi)
    return (a + s, b + s)
