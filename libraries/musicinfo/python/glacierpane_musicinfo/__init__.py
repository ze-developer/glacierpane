"""Glacierpane music info for Python: a thin wrapper around the program ``glacierpane-musicinfo``.

The program reads details of music files (tags, duration, cover) and looks for covers on the internet too. This
wrapper starts it and sends commands::

    info = Musicinfo()
    tracks = info.scan(["/home/me/Music"], cache="/home/me/.cache/app/music.json",
                       on_progress=lambda found, read: ...)
    image = info.cover([t["path"] for t in album], out="/home/me/.cache/app/cover")
    image = info.cover_online("Santana", "Abraxas", out=...)

All methods block until the reply is there and may be used from several threads at the same time. Protocol:
libraries/musicinfo/PROTOCOL.md.
"""

from __future__ import annotations

import getpass
import json
import os
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

__all__ = ["Musicinfo", "MusicinfoError"]
# : Programs that the packager puts into a package.
__glacierpane_programs__ = ["glacierpane-musicinfo"]


class MusicinfoError(RuntimeError):
    """The program has rejected a command (e.g. no connection to the internet)."""


def _program() -> str:
    """Find the program: $GLACIERPANE_MUSICINFO → app bundle → $GLACIERPANE_TARGET → build folder in the repository."""
    if os.environ.get("GLACIERPANE_MUSICINFO"):
        return os.environ["GLACIERPANE_MUSICINFO"]
    name = "glacierpane-musicinfo.exe" if os.name == "nt" else "glacierpane-musicinfo"
    if os.environ.get("GLACIERPANE_BUNDLE"):
        return str(Path(os.environ["GLACIERPANE_BUNDLE"]) / "glacierpane" / name)
    target = os.environ.get("GLACIERPANE_TARGET") or str(Path(__file__).resolve().parents[4] / "target" / getpass.getuser())
    return str(Path(target) / "release" / name)


class Musicinfo:
    @staticmethod
    def available() -> bool:
        """Does this library exist here (its program is there)?"""
        return Path(_program()).is_file()

    def __init__(self, program: Optional[str] = None) -> None:
        self._lock = threading.Lock()
        self._next = 1
        self._wait: dict[int, tuple[threading.Event, list[Any], Optional[Callable[..., Any]]]] = {}
        self._proc = subprocess.Popen(
            [program or _program()], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            encoding="utf-8", bufsize=1,
        )
        threading.Thread(target=self._read, daemon=True).start()

    # --- Commands ------------------------------------------------------------------
    def read(self, path: str) -> dict[str, Any]:
        """Details of a file (fields: see PROTOCOL.md)."""
        return self._ask({"op": "read", "path": str(path)})

    def scan(
        self,
        roots: Iterable[str],
        *,
        cache: Optional[str] = None,
        on_progress: Optional[Callable[[int, int], Any]] = None,
    ) -> list[dict[str, Any]]:
        """Read all music files below ``roots``. ``cache``: file for the cache (unchanged files are not read again).
        ``on_progress(found, read)`` comes from a thread of its own."""
        msg: dict[str, Any] = {"op": "scan", "roots": [str(r) for r in roots]}
        if cache:
            msg["cache"] = str(cache)
        return self._ask(msg, timeout=None, on_progress=on_progress)["tracks"]

    def cover(self, files: Iterable[str], *, out: str, size: int = 300) -> Optional[str]:
        """Cover for the files of an album (embedded or an image in the folder), scaled down as a JPEG in ``out``.
        ``None`` if there is none."""
        r = self._ask({"op": "cover", "files": [str(f) for f in files], "out": str(out), "size": size}, timeout=120)
        return r.get("file")

    def cover_online(self, artist: str, album: str, *, out: str, size: int = 300) -> Optional[str]:
        """Look for a cover on the internet (MusicBrainz, Cover Art Archive). ``None`` if nothing was found;
        ``MusicinfoError`` on network errors."""
        r = self._ask({"op": "cover.online", "artist": artist, "album": album, "out": str(out), "size": size}, timeout=120)
        return r.get("file")

    def genre_online(self, artist: str, album: str) -> list[str]:
        """Genres of an album from MusicBrainz (at most three, most frequent first); ``[]`` if nothing was found;
        ``MusicinfoError`` on network errors."""
        r = self._ask({"op": "genre.online", "artist": artist, "album": album}, timeout=120)
        return list(r.get("genres", []))

    def quit(self) -> None:
        """End the program (also happens when the app ends)."""
        try:
            assert self._proc.stdin is not None
            self._proc.stdin.close()
        except Exception:
            pass

    # --- internal --------------------------------------------------------------------
    def _ask(self, msg: dict[str, Any], timeout: Optional[float] = 60,
                on_progress: Optional[Callable[..., Any]] = None) -> Any:
        ev: tuple[threading.Event, list[Any], Optional[Callable[..., Any]]] = (threading.Event(), [], on_progress)
        with self._lock:
            id_ = self._next
            self._next += 1
            self._wait[id_] = ev
            assert self._proc.stdin is not None
            try:
                self._proc.stdin.write(json.dumps({"id": id_, **msg}, ensure_ascii=False) + "\n")
                self._proc.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as e:
                self._wait.pop(id_, None)
                raise MusicinfoError(f"The program is not running: {e}") from e
        if not ev[0].wait(timeout):
            raise MusicinfoError(f"no reply to {msg['op']}")
        reply = ev[1][0]
        if not reply.get("ok"):
            raise MusicinfoError(reply.get("error", {}).get("message", "unknown error"))
        return reply.get("result")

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
            elif m.get("event") == "progress":
                ev = self._wait.get(m.get("request"))
                if ev and ev[2]:
                    ev[2](m.get("found", 0), m.get("read", 0))
        # Program ended: release everyone who is waiting.
        for ev in list(self._wait.values()):
            ev[1].append({"ok": False, "error": {"message": "Program ended"}})
            ev[0].set()
        self._wait.clear()
