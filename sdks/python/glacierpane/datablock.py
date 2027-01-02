"""Data blocks (D-032, spec/datablocks.md): bytes from the app's memory for the host – e.g. an audio file for
``ClientAudio``. Only the name goes through the protocol. They are files in the folder of the data blocks (on
Linux in ``/dev/shm``, i.e. in RAM) and are deleted when the app ends.
"""

from __future__ import annotations

import atexit
import itertools
import os
import re
import tempfile
import threading
from pathlib import Path

__all__ = ["DataBlock", "create_blob"]

_counter = itertools.count(1)
_opened: set[str] = set()
_lock = threading.Lock()
_aufgeraeumt = False


def _folder() -> Path:
    """Like libraries/buffer: $GLACIERPANE_BUFFER_FOLDER, /dev/shm/glacierpane-<user>, <temp>/glacierpane-<user>."""
    if os.environ.get("GLACIERPANE_BUFFER_FOLDER"):
        return Path(os.environ["GLACIERPANE_BUFFER_FOLDER"]) / "data"
    user = re.sub(r"[^A-Za-z0-9_-]", "", os.environ.get("USER") or os.environ.get("USERNAME") or "") or "glacierpane"
    shm = Path("/dev/shm")
    base = shm if os.name == "posix" and shm.is_dir() else Path(tempfile.gettempdir())
    return base / f"glacierpane-{user}" / "data"


class DataBlock:
    """A stored data block; ``name`` goes to the host (e.g. ``audio.open(block)``)."""

    def __init__(self, name: str, path: Path) -> None:
        self.name = name
        self._path = path

    def release(self) -> None:
        """Release it when it is no longer needed (otherwise at the end of the app)."""
        with _lock:
            _opened.discard(self.name)
        self._path.unlink(missing_ok=True)


def create_blob(data: bytes) -> DataBlock:
    """Store bytes as a data block."""
    global _aufgeraeumt
    folder = _folder()
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    with _lock:
        if not _aufgeraeumt:
            _aufgeraeumt = True
            _remove_orphaned(folder)
            atexit.register(_delete_all, folder)
        name = f"d{os.getpid()}-{next(_counter)}"
        _opened.add(name)
    # First write completely, then rename: a reader never sees half a block.
    tmp = folder / f".{name}"
    tmp.write_bytes(data)
    tmp.chmod(0o600)
    tmp.replace(folder / name)
    return DataBlock(name, folder / name)


def _delete_all(folder: Path) -> None:
    for n in list(_opened):
        (folder / n).unlink(missing_ok=True)


def _remove_orphaned(folder: Path) -> None:
    """Remove blocks of processes that are no longer running (only where this can be checked: Linux)."""
    if not Path("/proc").is_dir():
        return
    for p in folder.iterdir():
        m = re.match(r"^\.?d(\d+)-", p.name)
        if m and int(m.group(1)) != os.getpid() and not Path(f"/proc/{m.group(1)}").exists():
            p.unlink(missing_ok=True)
