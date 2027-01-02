"""Data of the app that survives a restart (D-047): settings, recently opened files …
One value per name, as JSON, in the user's folder for app data on the app's computer.
Apps use ``app.load(name)`` and ``app.save(name, value)``.
Same location as in the TypeScript SDK (``store.ts``).
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from .folder import app_folder

__all__: list[str] = []


def _file(app_id: str, name: str) -> Path:
    """In the app's "data" folder."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):
        raise ValueError(f"Name {name!r} does not work (allowed: A–Z a–z 0–9 - _, at most 64 characters).")
    return app_folder(app_id) / f"{name}.json"


def load(app_id: str, name: str, default: Any = None) -> Any:
    try:
        return json.loads(_file(app_id, name).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def save(app_id: str, name: str, value: Any) -> None:
    text = json.dumps(value, ensure_ascii=False)
    target = _file(app_id, name)
    target.parent.mkdir(parents=True, exist_ok=True)
    # First write completely, then rename: after a crash there is never half a file.
    fresh = target.with_name(f"{target.name}.{os.getpid()}.fresh")
    # Only for the user: the access to a cloud is in here too.
    with open(os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
        f.write(text)
    fresh.replace(target)
