"""Glacierpane cloud storage for Python: a thin wrapper around the program ``glacierpane-cloudstorage``.

Read files in a cloud storage and write them **conditionally** (today Dropbox)::

    cs = Cloudstorage()
    url = cs.login_start(app_key, redirect=True)   # open in the browser (app.open_url)
    r = cs.login_wait()                  # waits until the browser comes back
    # or without a redirect: url = cs.login_start(app_key); r = cs.login_finish(code)
    access = r["access"]                 # remember it (e.g. app.save) – treat it like a password
    # later: Cloudstorage(access)

    data, entry = cs.read("/Notes/a.txt")
    cs.write("/Notes/a.txt", data + b"more", if_revision=entry["revision"])
    # → CloudstorageError with code == "conflict" if somebody else has written in the meantime

Apps with an interface use ``glacierpane_cloudstorage.account`` for this (choosing the provider, login, D-058).

Protocol: libraries/cloudstorage/PROTOCOL.md.
"""

from __future__ import annotations

import base64
import getpass
import json
import os
import subprocess
import threading
from pathlib import Path
from typing import Any, Optional

__all__ = ["Cloudstorage", "CloudstorageError", "CloudFile", "LocalFile", "ConflictError"]
# : Programs that the packager puts into a package.
__glacierpane_programs__ = ["glacierpane-cloudstorage"]


class CloudstorageError(RuntimeError):
    """``code``: ``not_found``, ``conflict``, ``auth`` (log in again), ``network`` (offline), ``rate_limited`` (wait
    ``retry_after`` seconds) or ``other``."""

    def __init__(self, message: str, code: str = "other", retry_after: Optional[int] = None) -> None:
        super().__init__(message)
        self.code = code
        self.retry_after = retry_after


def _program() -> str:
    """Find the program: $GLACIERPANE_CLOUDSTORAGE → app bundle → $GLACIERPANE_TARGET → build folder in the
    repository."""
    if os.environ.get("GLACIERPANE_CLOUDSTORAGE"):
        return os.environ["GLACIERPANE_CLOUDSTORAGE"]
    name = "glacierpane-cloudstorage.exe" if os.name == "nt" else "glacierpane-cloudstorage"
    if os.environ.get("GLACIERPANE_BUNDLE"):
        return str(Path(os.environ["GLACIERPANE_BUNDLE"]) / "glacierpane" / name)
    target = os.environ.get("GLACIERPANE_TARGET") or str(Path(__file__).resolve().parents[4] / "target" / getpass.getuser())
    return str(Path(target) / "release" / name)


class Cloudstorage:
    @staticmethod
    def available() -> bool:
        """Does this library exist here (its program is there)?"""
        return Path(_program()).is_file()

    def __init__(self, access: Optional[dict[str, Any]] = None, program: Optional[str] = None) -> None:
        self._lock = threading.Lock()
        self._next = 1
        self._wait: dict[int, tuple[threading.Event, list[Any]]] = {}
        self._proc = subprocess.Popen(
            [program or _program()], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            encoding="utf-8", bufsize=1,
        )
        threading.Thread(target=self._read, daemon=True).start()
        if access:
            self.connect(access)

    # --- Logging in ----------------------------------------------------------
    def providers(self) -> list[dict[str, str]]:
        """Providers to choose from (``{"id", "name", "appKey"}``), the first one is the default.
        Works without a network and without a login."""
        return self._ask({"op": "providers"})["providers"]

    def login_start(self, app_key: Optional[str] = None, provider: Optional[str] = None, redirect: bool = False) -> str:
        """Start a login (without ``app_key`` with Glacierpane's app key): returns the address the user opens in the
        browser.
        ``redirect``: the provider then sends the browser back to this program (``login_wait``); works only if the
        browser runs on this computer. If no port is free: ``CloudstorageError`` – then without ``redirect`` and
        with ``login_finish``."""
        msg: dict[str, Any] = {"op": "login.start", "redirect": redirect}
        if provider:
            msg["provider"] = provider
        if app_key:
            msg["appKey"] = app_key
        return self._ask(msg)["url"]

    def login_start_app(self, app_key: Optional[str] = None, provider: Optional[str] = None) -> dict[str, str]:
        """Login after which the browser opens the app itself: ``{"url", "redirectUri"}`` (D-064). The app must have
        registered the scheme of ``redirectUri`` (``url_schemes``); the address it is opened with
        (``on_open_url``) goes to ``login_finish``."""
        msg: dict[str, Any] = {"op": "login.start", "redirect": "app"}
        if provider:
            msg["provider"] = provider
        if app_key:
            msg["appKey"] = app_key
        return self._ask(msg)

    def login_wait(self) -> dict[str, Any]:
        """After ``login_start(redirect=True)``: waits until the user has agreed in the browser (at most 10 minutes).
        Result like ``login_finish``. Blocks – do not call it in a handler but in a thread of its own."""
        return self._ask({"op": "login.wait"}, timeout=660)

    def login_cancel(self) -> None:
        """End a login that was started; a waiting ``login_wait`` ends with an error."""
        self._ask({"op": "login.cancel"})

    def login_finish(self, code: str) -> dict[str, Any]:
        """Finish with the code the provider has shown to the user.
        Returns ``{"access": access, "account": {"name", "email"} | None}``; connected afterwards."""
        return self._ask({"op": "login.finish", "code": code}, timeout=60)

    def connect(self, access: dict[str, Any]) -> None:
        """Connect with a remembered access (also works offline; errors only with the first request)."""
        self._ask({"op": "connect", "access": access})

    def account(self) -> dict[str, Any]:
        return self._ask({"op": "account"}, timeout=60)

    # --- files ---------------------------------------------------------------
    def info(self, path: str) -> Optional[dict[str, Any]]:
        """``{"path", "folder", "revision", "size", "modified", "hash"}`` or ``None``."""
        return self._ask({"op": "info", "path": path}, timeout=60)["entry"]

    def list(self, path: str = "", recursive: bool = False) -> list[dict[str, Any]]:
        return self._ask({"op": "list", "path": path, "recursive": recursive}, timeout=300)["entries"]

    def read(self, path: str) -> tuple[bytes, dict[str, Any]]:
        r = self._ask({"op": "read", "path": path}, timeout=600)
        return base64.b64decode(r["data"]), r["entry"]

    def download(self, path: str, file: str | os.PathLike[str]) -> dict[str, Any]:
        """Download into a local file (first next to it, then renamed)."""
        return self._ask({"op": "read", "path": path, "file": str(file)}, timeout=600)["entry"]

    def write(self, path: str, data: bytes, if_revision: Optional[str] = None,
              if_absent: bool = False) -> dict[str, Any]:
        """Write a whole file. ``if_revision``: only if it silent has this revision; ``if_absent``: only if it does
        not exist yet. Otherwise ``CloudstorageError("conflict")``."""
        msg = {"op": "write", "path": path, "data": base64.b64encode(data).decode("ascii")}
        return self._ask(self._condition(msg, if_revision, if_absent), timeout=600)["entry"]

    def upload(self, path: str, file: str | os.PathLike[str], if_revision: Optional[str] = None,
               if_absent: bool = False) -> dict[str, Any]:
        msg = {"op": "write", "path": path, "file": str(file)}
        return self._ask(self._condition(msg, if_revision, if_absent), timeout=600)["entry"]

    def delete(self, path: str, if_revision: Optional[str] = None) -> None:
        msg: dict[str, Any] = {"op": "delete", "path": path}
        if if_revision:
            msg["ifRevision"] = if_revision
        self._ask(msg, timeout=60)

    def hash(self, data: bytes) -> Optional[str]:
        """Checksum in the manner of the provider (like ``hash`` of an entry), computed locally."""
        return self._ask({"op": "hash", "data": base64.b64encode(data).decode("ascii")})["hash"]

    def quit(self) -> None:
        try:
            assert self._proc.stdin is not None
            self._proc.stdin.close()
        except Exception:
            pass

    # --- internal --------------------------------------------------------------
    @staticmethod
    def _condition(msg: dict[str, Any], if_revision: Optional[str], if_absent: bool) -> dict[str, Any]:
        if if_revision:
            msg["ifRevision"] = if_revision
        elif if_absent:
            msg["ifAbsent"] = True
        return msg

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
                raise CloudstorageError(f"The program is not running: {e}") from e
        if not ev[0].wait(timeout):
            self._wait.pop(id_, None)
            raise CloudstorageError(f"no reply to {msg['op']}", "network")
        reply = ev[1][0]
        if not reply.get("ok"):
            f = reply.get("error", {})
            raise CloudstorageError(f.get("message", "unknown error"), f.get("code", "other"), f.get("retryAfter"))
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
        for ev in list(self._wait.values()):
            ev[1].append({"ok": False, "error": {"message": "Program ended"}})
            ev[0].set()


from .sync import CloudFile, ConflictError, LocalFile  # noqa: E402  (need the classes above)
