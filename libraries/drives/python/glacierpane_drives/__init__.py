"""Glacierpane drives for Python: a thin wrapper around the program ``glacierpane-drives``.

The program detects inserted removable media (USB sticks, memory cards) and reports when one comes or goes::

    drives = Drives(on_change=lambda media: ...)   # callback from a thread of its own
    media = drives.watch()                          # report now and in future
    # media: [{"id", "name", "path", "device", "kind", "filesystem", "total", "free", "readOnly", "canFormat"}]
    # kind: "stick", "card", "disk" (hard disk, SSD) or "folder" (extra)
    fresh = drives.format(media[0]["path"], label="Music")  # quick format (takes a while)

Protocol: libraries/drives/PROTOCOL.md.
"""

from __future__ import annotations

import getpass
import json
import os
import subprocess
import queue
import threading
import traceback
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

__all__ = ["Drives", "DrivesError"]
# : Programs that the packager puts into a package.
__glacierpane_programs__ = ["glacierpane-drives"]


class DrivesError(RuntimeError):
    pass


def _program() -> str:
    """Find the program: $GLACIERPANE_DRIVES → app bundle → $GLACIERPANE_TARGET → build folder in the repository."""
    if os.environ.get("GLACIERPANE_DRIVES"):
        return os.environ["GLACIERPANE_DRIVES"]
    name = "glacierpane-drives.exe" if os.name == "nt" else "glacierpane-drives"
    if os.environ.get("GLACIERPANE_BUNDLE"):
        return str(Path(os.environ["GLACIERPANE_BUNDLE"]) / "glacierpane" / name)
    target = os.environ.get("GLACIERPANE_TARGET") or str(Path(__file__).resolve().parents[4] / "target" / getpass.getuser())
    return str(Path(target) / "release" / name)


class Drives:
    @staticmethod
    def available() -> bool:
        """Does this library exist here (its program is there)?"""
        return Path(_program()).is_file()

    def __init__(self, on_change: Optional[Callable[[list[dict[str, Any]]], Any]] = None,
                 program: Optional[str] = None) -> None:
        self.on_change = on_change
        self._lock = threading.Lock()
        self._next = 1
        self._wait: dict[int, tuple[threading.Event, list[Any]]] = {}
        self._proc = subprocess.Popen(
            [program or _program()], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            encoding="utf-8", bufsize=1,
        )
        self._callbacks: queue.Queue[tuple[Callable[..., Any], tuple[Any, ...]]] = queue.Queue()
        threading.Thread(target=self._call, daemon=True).start()
        threading.Thread(target=self._read, daemon=True).start()

    def list(self, extra: Iterable[str] = ()) -> list[dict[str, Any]]:
        """Inserted removable media; ``extra``: folders that count as a medium (for trying things out)."""
        return self._ask({"op": "list", "extra": [str(e) for e in extra]})["drives"]

    def watch(self, extra: Iterable[str] = (), interval_ms: int = 1000) -> list[dict[str, Any]]:
        """Like ``list``; afterwards ``on_change(media)`` comes as soon as a medium comes or goes."""
        return self._ask({"op": "watch", "extra": [str(e) for e in extra], "interval": interval_ms})["drives"]

    def format(self, path: str, label: Optional[str] = None, filesystem: Optional[str] = None,
               extra: Iterable[str] = (), timeout: float = 600, *, allow_disk: bool = False) -> dict[str, Any]:
        """Quick-format the medium at ``path`` (everything on it is gone afterwards) and give it ``label`` as its
        name (shortened to fit, see ``label_for``).
        ``filesystem``: "vfat" or "exfat", otherwise as before. Hard disks are protected (``canFormat`` is
        ``False``); ``allow_disk=True`` lifts that – warn the user clearly first, backups are often stored there.
        Blocks until it is done; returns the medium afterwards – with a new ``id`` and possibly a new ``path``."""
        return self._ask({"op": "format", "path": str(path), "label": label, "filesystem": filesystem,
                             "allowDisk": allow_disk, "extra": [str(e) for e in extra]}, timeout=timeout)["drive"]

    def label_for(self, path: str, label: str, filesystem: Optional[str] = None,
                  extra: Iterable[str] = ()) -> tuple[str, str]:
        """Which name and which file system ``format`` would result in: e.g. ("SUMMER ROAD", "vfat") – FAT allows
        only 11 characters, upper case."""
        r = self._ask({"op": "label", "path": str(path), "label": label, "filesystem": filesystem,
                          "extra": [str(e) for e in extra]})
        return r["label"], r["filesystem"]

    def quit(self) -> None:
        try:
            assert self._proc.stdin is not None
            self._proc.stdin.close()
        except Exception:
            pass

    def _ask(self, msg: dict[str, Any], timeout: float = 10) -> Any:
        ev: tuple[threading.Event, list[Any]] = (threading.Event(), [])
        with self._lock:
            id_ = self._next
            self._next += 1
            self._wait[id_] = ev
            assert self._proc.stdin is not None
            try:
                self._proc.stdin.write(json.dumps({"id": id_, **msg}, ensure_ascii=False) + "\n")
                self._proc.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as e:
                raise DrivesError(f"The program is not running: {e}") from e
        if not ev[0].wait(timeout):
            raise DrivesError(f"no reply to {msg['op']}")
        reply = ev[1][0]
        if not reply.get("ok"):
            raise DrivesError(reply.get("error", {}).get("message", "unknown error"))
        return reply.get("result")

    def _callback(self, fn: Callable[..., Any], *args: Any) -> None:
        """Callbacks run in a thread of their own, never in the reader thread: a callback that waits (e.g. for
        ``app.render()`` while a handler of the app is waiting for a reply of this program) would otherwise hold
        up the replies."""
        self._callbacks.put((fn, args))

    def _call(self) -> None:
        while True:
            fn, args = self._callbacks.get()
            try:
                fn(*args)
            except Exception:  # a faulty callback must not stop the others
                traceback.print_exc()

    def _read(self) -> None:
        assert self._proc.stdout is not None
        for row in self._proc.stdout:
            try:
                m = json.loads(row)
            except json.JSONDecodeError:
                continue
            if "re" in m:
                ev = self._wait.pop(m["re"], None)
                if ev:
                    ev[1].append(m)
                    ev[0].set()
            elif m.get("event") == "changed" and self.on_change:
                self._callback(self.on_change, m.get("drives", []))
        for ev in list(self._wait.values()):
            ev[1].append({"ok": False, "error": {"message": "Program ended"}})
            ev[0].set()
