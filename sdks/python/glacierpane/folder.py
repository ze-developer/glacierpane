"""Folders of the app on the app's computer (D-068), at the usual place of each system. For values JSON can hold,
``app.load``/``app.save`` are enough; those are in the "data" folder. Same places as in the TypeScript SDK
(``folder.ts``)."""

from __future__ import annotations

import os
import sys
from pathlib import Path

__all__ = ["app_folder"]


def app_folder(app_id: str, kind: str = "data", create: bool = False) -> Path:
    """Folder for an app id: "data" (data), "config" (settings) or "cache" (may vanish at any time). It is only
    created with ``create``. $GLACIERPANE_DATA puts everything into one folder (tests, portable installation)."""
    if kind not in ("data", "config", "cache"):
        raise ValueError(f"unknown folder: {kind!r}")
    e, home = os.environ, Path.home()

    def under(base: "str | Path") -> Path:
        return Path(base) / app_id if kind == "data" else Path(base) / app_id / kind

    if e.get("GLACIERPANE_DATA"):
        folder = under(e["GLACIERPANE_DATA"])
    elif sys.platform == "win32":
        folder = under(e.get("LOCALAPPDATA") or home / "AppData" / "Local") if kind == "cache" \
            else under(e.get("APPDATA") or home / "AppData" / "Roaming")
    elif sys.platform == "darwin":
        folder = home / "Library" / "Caches" / app_id if kind == "cache" else under(home / "Library" / "Application Support")
    else:
        base = {"data": e.get("XDG_DATA_HOME") or home / ".local" / "share",
                 "config": e.get("XDG_CONFIG_HOME") or home / ".config",
                 "cache": e.get("XDG_CACHE_HOME") or home / ".cache"}[kind]
        folder = Path(base) / app_id
    if create:
        folder.mkdir(parents=True, exist_ok=True)
    return folder
