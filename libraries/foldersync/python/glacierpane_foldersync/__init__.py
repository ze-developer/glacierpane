"""Glacierpane folder sync for Python: a thin wrapper around the program ``glacierpane-foldersync``.

Sync a local folder with a folder in the cloud storage (D-048)::

    def merge(path, base, local, remote):          # bytes; base can be None
        return merged                              # or None → conflict copy

    fs = Foldersync("~/Notes", access, remote="/Notes", merge=merge)
    report = fs.sync()         # {"uploaded", "downloaded", "merged", "conflictCopies", …}
    fs.status()                # [{"path", "state": "synced"|"changed"|"new"|"deleted", "size"}]

``access`` comes from ``glacierpane_cloudstorage`` (``login_finish(code)["access"]``).
Protocol: libraries/foldersync/PROTOCOL.md.
"""

from __future__ import annotations

import base64
import getpass
import json
import os
import queue
import subprocess
import threading
import traceback
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

__all__ = ["Foldersync", "FoldersyncError"]
# : Programs that the packager puts into a package.
__glacierpane_programs__ = ["glacierpane-foldersync"]

Merge = Callable[[str, Optional[bytes], bytes, bytes], Optional[bytes]]


class FoldersyncError(RuntimeError):
    """``code`` as with ``glacierpane_cloudstorage``: ``auth``, ``network``, ``other`` …"""

    def __init__(self, message: str, code: str = "other") -> None:
        super().__init__(message)
        self.code = code


def _program() -> str:
    """Find the program: $GLACIERPANE_FOLDERSYNC → app bundle → $GLACIERPANE_TARGET → build folder in the repository."""
    if os.environ.get("GLACIERPANE_FOLDERSYNC"):
        return os.environ["GLACIERPANE_FOLDERSYNC"]
    name = "glacierpane-foldersync.exe" if os.name == "nt" else "glacierpane-foldersync"
    if os.environ.get("GLACIERPANE_BUNDLE"):
        return str(Path(os.environ["GLACIERPANE_BUNDLE"]) / "glacierpane" / name)
    target = os.environ.get("GLACIERPANE_TARGET") or str(Path(__file__).resolve().parents[4] / "target" / getpass.getuser())
    return str(Path(target) / "release" / name)


class Foldersync:
    @staticmethod
    def available() -> bool:
        """Does this library exist here (its program is there)?"""
        return Path(_program()).is_file()

    def __init__(self, local: str | os.PathLike[str], access: dict[str, Any], remote: str = "/",
                 merge: Optional[Merge] = None, state: Optional[str | os.PathLike[str]] = None,
                 files: Optional[Iterable[str]] = None,
                 on_progress: Optional[Callable[[str, str], Any]] = None, program: Optional[str] = None) -> None:
        """``local``: folder on this device; ``remote``: folder in the cloud storage;
        ``merge(path, base, local, remote)``: merge when both sides have changed a file (return ``None`` or leave
        it out: the local version stays as a conflict copy); ``state``: folder for base and state (default:
        ``local/.foldersync/…``);
        ``files``: only these files (relative); ``on_progress(path, what)``: ``upload``, ``download``, ``merge``,
        ``delete-local``, ``delete-remote``."""
        self.merge = merge
        self.on_progress = on_progress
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
        msg: dict[str, Any] = {"op": "open", "local": str(Path(local).expanduser()), "access": access, "remote": remote}
        if state is not None:
            msg["state"] = str(Path(state).expanduser())
        if files is not None:
            msg["files"] = [str(f) for f in files]
        self.remote = self._ask(msg)["remote"]

    def sync(self, timeout: Optional[float] = None) -> dict[str, Any]:
        """Sync once; blocks until it is done. Returns the report
        ``{"uploaded", "downloaded", "merged", "conflictCopies", "deletedLocal", "deletedRemote",
        "errors": [{"path", "message"}], "unchanged", "aborted": None | {"code", "message"}}``.
        ``aborted``: offline, login required or slowed down – it continues next time."""
        return self._ask({"op": "sync", "merge": self.merge is not None}, timeout=timeout)

    def status(self) -> list[dict[str, Any]]:
        """State of every file without asking the cloud storage."""
        return self._ask({"op": "status"}, timeout=120)["files"]

    def quit(self) -> None:
        try:
            assert self._proc.stdin is not None
            self._proc.stdin.close()
        except Exception:
            pass

    # --- internal --------------------------------------------------------------
    def _write(self, msg: dict[str, Any]) -> None:
        assert self._proc.stdin is not None
        with self._lock:
            self._proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
            self._proc.stdin.flush()

    def _ask(self, msg: dict[str, Any], timeout: Optional[float] = 30) -> Any:
        ev: tuple[threading.Event, list[Any]] = (threading.Event(), [])
        with self._lock:
            id_ = self._next
            self._next += 1
            self._wait[id_] = ev
        try:
            self._write({"id": id_, **msg})
        except (BrokenPipeError, OSError, ValueError) as e:
            raise FoldersyncError(f"The program is not running: {e}") from e
        if not ev[0].wait(timeout):
            self._wait.pop(id_, None)
            raise FoldersyncError(f"no reply to {msg['op']}", "network")
        reply = ev[1][0]
        if not reply.get("ok"):
            f = reply.get("error", {})
            raise FoldersyncError(f.get("message", "unknown error"), f.get("code", "other"))
        return reply.get("result")

    def _merge(self, m: dict[str, Any]) -> None:
        reply: dict[str, Any] = {"op": "merge.result", "request": m["request"]}
        try:
            base = base64.b64decode(m["base"]) if m.get("base") is not None else None
            assert self.merge is not None
            result = self.merge(m["path"], base, base64.b64decode(m["local"]), base64.b64decode(m["remote"]))
            reply["data"] = base64.b64encode(result).decode("ascii") if result is not None else None
        except Exception as e:  # Error of the app: this file stays as it is
            traceback.print_exc()
            reply["error"] = f"{type(e).__name__}: {e}"
        self._write(reply)

    def _call(self) -> None:
        """Callbacks run in a thread of their own, never in the reader thread (see glacierpane_drives)."""
        while True:
            fn, args = self._callbacks.get()
            try:
                fn(*args)
            except Exception:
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
            elif m.get("event") == "merge":
                self._callbacks.put((self._merge, (m,)))
            elif m.get("event") == "progress" and self.on_progress:
                self._callbacks.put((self.on_progress, (m.get("path", ""), m.get("action", ""))))
        for ev in list(self._wait.values()):
            ev[1].append({"ok": False, "error": {"message": "Program ended"}})
            ev[0].set()
