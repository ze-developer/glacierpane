"""Glacierpane folder sync for Python: a thin wrapper around the program ``glacierpane-foldersync``.

Sync local folders with folders in the cloud storage (D-048, D-082)::

    def merge(path, base, local, remote):          # bytes; base can be None
        return merged                              # or None → conflict copy

    fs = Foldersync(app.folder("data") / "foldersync", merge=merge)
    if not fs.remotes():
        local = fs.add_local("~/Notes")
        fs.add_remote("My notes", local, access, "/Notes")
    for remote in fs.remotes():
        report = fs.sync(remote, access)   # {"uploaded", "downloaded", "merged", "conflictCopies", …}
        fs.status(remote)                  # [{"path", "state": "synced"|"changed"|"new"|"deleted", "size"}]

The app chooses the base: everything that has to be remembered is there, and nothing in the synced folders.
If something looks like a mistake (``LocalFolderMissing``, ``ManyFilesMissing`` …), nothing is changed and the app
decides; only with ``details["started"]`` it happened in the middle of the sync. ``access`` comes from ``glacierpane_cloudstorage`` (``login_finish(code)["access"]``).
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
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

__all__ = ["Foldersync", "FoldersyncError", "LocalFolderMissing", "RemoteFolderMissing", "ManyFilesMissing", "WrongAccount",
           "FoldersOverlap", "BaseInsideFolder", "DatabaseDamaged", "StateDamaged"]
# : Programs that the packager puts into a package.
__glacierpane_programs__ = ["glacierpane-foldersync"]

Merge = Callable[[str, Optional[bytes], bytes, bytes], Optional[bytes]]


class FoldersyncError(RuntimeError):
    """``code`` as with ``glacierpane_cloudstorage``: ``auth``, ``network``, ``other`` …, also ``busy`` (a sync with this
    base is already running). The classes below are for what the app has to decide; ``details``: see PROTOCOL.md."""

    def __init__(self, message: str, code: str = "other", details: Optional[dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.details = details or {}


class LocalFolderMissing(FoldersyncError):
    """Drive not connected, or the folder was moved (``set_local``) or deleted. ``reset_remote`` and ``sync``: download
    everything again."""


class RemoteFolderMissing(FoldersyncError):
    """Moved (``set_remote``) or deleted. ``reset_remote`` and ``sync``: upload everything again."""


class ManyFilesMissing(FoldersyncError):
    """Many known files are missing. ``sync(…, confirm_deletions=e.paths)``: they were deleted on purpose;
    ``sync(…, many_missing="restore")``: bring them back."""

    @property
    def paths(self) -> list[str]:
        return [*self.details.get("missingLocal", []), *self.details.get("missingRemote", [])]


class WrongAccount(FoldersyncError):
    """So far synced with another account. ``reset_remote``: start over with this one."""


class FoldersOverlap(FoldersyncError):
    """Two local folders are the same, or one is inside the other."""


class BaseInsideFolder(FoldersyncError):
    """The base is inside a local folder."""


class DatabaseDamaged(FoldersyncError):
    """The log cannot be read. ``reset_database``: start an empty one."""


class StateDamaged(FoldersyncError):
    """What is remembered cannot be read. With ``details["remote"]`` it concerns this remote folder: ``reset_remote``, start
    over, nothing is deleted. Without it the lists are damaged: ``reset_lists``, then add the folders again."""


_PROBLEMS: dict[str, type[FoldersyncError]] = {
    "local_folder_missing": LocalFolderMissing, "remote_folder_missing": RemoteFolderMissing,
    "many_files_missing": ManyFilesMissing, "wrong_account": WrongAccount, "folders_overlap": FoldersOverlap,
    "base_inside_folder": BaseInsideFolder, "database_damaged": DatabaseDamaged, "state_damaged": StateDamaged,
}


def _program() -> str:
    """Find the program: $GLACIERPANE_FOLDERSYNC → app bundle → $GLACIERPANE_TARGET → build folder in the repository."""
    if os.environ.get("GLACIERPANE_FOLDERSYNC"):
        return os.environ["GLACIERPANE_FOLDERSYNC"]
    name = "glacierpane-foldersync.exe" if os.name == "nt" else "glacierpane-foldersync"
    if os.environ.get("GLACIERPANE_BUNDLE"):
        return str(Path(os.environ["GLACIERPANE_BUNDLE"]) / "glacierpane" / name)
    target = os.environ.get("GLACIERPANE_TARGET") or str(Path(__file__).resolve().parents[4] / "target" / getpass.getuser())
    return str(Path(target) / "release" / name)


def _absolute(path: str | os.PathLike[str]) -> str:
    return os.path.abspath(Path(path).expanduser())


class Foldersync:
    @staticmethod
    def available() -> bool:
        """Does this library exist here (its program is there)?"""
        return Path(_program()).is_file()

    def __init__(self, base: str | os.PathLike[str], merge: Optional[Merge] = None,
                 on_progress: Optional[Callable[[str, str], Any]] = None, program: Optional[str] = None) -> None:
        """``base``: folder for everything that is remembered, e.g. in the data of the app; not inside a synced folder.
        ``merge(path, base, local, remote)``: merge when both sides have changed a file (return ``None`` or leave
        it out: the local version stays as a conflict copy); ``on_progress(path, what)``: ``upload``, ``download``,
        ``merge``, ``delete-local``, ``delete-remote``."""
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
        self.base = Path(self._ask({"op": "open", "base": _absolute(base)})["base"])

    # --- Folders ---------------------------------------------------------------
    def locals(self) -> dict[str, Path]:
        """Local folders: id → path."""
        return {id_: Path(v["path"]) for id_, v in self._ask({"op": "list"})["locals"].items()}

    def remotes(self) -> dict[str, dict[str, Any]]:
        """Remote folders: id → ``{"name", "local", "provider", "path", "account", "folder"}``; ``local``: id of the local
        folder, ``folder``: what is remembered about it, with all files as last seen in ``remote/``."""
        return self._ask({"op": "list"})["remotes"]

    def add_local(self, path: Optional[str | os.PathLike[str]] = None) -> str:
        """Add a local folder; without ``path`` one in the base. Returns its id."""
        return self._ask({"op": "local.add", **({} if path is None else {"path": _absolute(path)})})["id"]

    def set_local(self, local: str, path: str | os.PathLike[str]) -> None:
        """The folder is somewhere else now. What is known about its files stays."""
        self._ask({"op": "local.set", "local": local, "path": _absolute(path)})

    def remove_local(self, local: str) -> None:
        """Remove the entry; the folder and its files stay. First remove its remote folders."""
        self._ask({"op": "local.remove", "local": local})

    def add_remote(self, name: str, local: str, access: dict[str, Any], path: str = "/") -> str:
        """Connect a local folder with a folder in the cloud storage. ``name``: for the user. Returns its id."""
        return self._ask({"op": "remote.add", "name": name, "local": local, "provider": access["provider"], "path": path})["id"]

    def set_remote(self, remote: str, name: Optional[str] = None, path: Optional[str] = None) -> None:
        """Another name, or the folder has another path there now."""
        self._ask({"op": "remote.set", "remote": remote, "name": name, "path": path})

    def reset_remote(self, remote: str) -> None:
        """Forget what was seen. The next sync is like the first one: both sides only get what they are missing."""
        self._ask({"op": "remote.reset", "remote": remote}, timeout=None)

    def reset_lists(self) -> None:
        """Replace damaged lists with empty ones. Afterwards look at ``locals`` and ``remotes`` and add what is missing. No
        file of the user is deleted."""
        self._ask({"op": "lists.reset"}, timeout=None)

    def remove_remote(self, remote: str) -> None:
        """Remove the entry and delete its ``folder`` in the base. The files here and in the cloud stay."""
        self._ask({"op": "remote.remove", "remote": remote}, timeout=None)

    # --- Sync ------------------------------------------------------------------
    def sync(self, remote: str, access: dict[str, Any], *, files: Optional[Iterable[str]] = None, many_missing: str = "raise",
             confirm_deletions: Iterable[str] = (), timeout: Optional[float] = None) -> dict[str, Any]:
        """Sync once; blocks until it is done. Returns the report
        ``{"uploaded", "downloaded", "merged", "conflictCopies", "deletedLocal", "deletedRemote",
        "errors": [{"path", "message"}], "unchanged", "aborted": None | {"code", "message"}}``.
        ``aborted``: offline, login required or slowed down – it continues next time.

        ``files``: only these (relative). ``many_missing``: what happens if many known files are missing on one side –
        ``"raise"`` (``ManyFilesMissing``), ``"delete"`` (delete them on the other side too) or ``"restore"`` (delete
        nothing, bring every missing file back). ``confirm_deletions``: with ``"raise"``, these may be deleted."""
        msg: dict[str, Any] = {"op": "sync", "remote": remote, "access": access, "merge": self.merge is not None,
                               "manyMissing": many_missing, "confirmDeletions": list(confirm_deletions)}
        if files is not None:
            msg["files"] = [str(f) for f in files]
        return self._ask(msg, timeout=timeout)

    def status(self, remote: str, files: Optional[Iterable[str]] = None) -> list[dict[str, Any]]:
        """State of every file without asking the cloud storage."""
        msg: dict[str, Any] = {"op": "status", "remote": remote}
        if files is not None:
            msg["files"] = [str(f) for f in files]
        return self._ask(msg, timeout=120)["files"]

    def set_limits(self, files: Optional[int] = None, percent: Optional[int] = None) -> None:
        """``ManyFilesMissing`` comes if more than ``files`` and more than ``percent`` of the known files are missing
        (default: 10 and 20), and always if all are missing."""
        self._ask({"op": "limits.set", "files": files, "percent": percent})

    # --- Log -------------------------------------------------------------------
    def changes(self, remote: Optional[str] = None, path: Optional[str] = None, limit: int = 1000) -> list[dict[str, Any]]:
        """What was seen and done, newest first (fields: PROTOCOL.md)."""
        return self._ask({"op": "changes", "remote": remote, "path": path, "limit": limit}, timeout=120)["changes"]

    def delete_changes(self, before: datetime, remote: Optional[str] = None) -> int:
        """Delete older entries of the log. Returns how many. Nothing is ever deleted there by itself."""
        text = before.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        return self._ask({"op": "changes.delete", "before": text, "remote": remote}, timeout=120)["deleted"]

    def reset_database(self) -> None:
        """Delete a damaged log and start an empty one."""
        self._ask({"op": "database.reset"})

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
            code = f.get("code", "other")
            raise _PROBLEMS.get(code, FoldersyncError)(f.get("message", "unknown error"), code, f.get("details"))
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
