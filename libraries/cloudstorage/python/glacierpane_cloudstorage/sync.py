"""A single file that several devices or programs change (D-069). The app only provides the merging of two versions.
Behaves like ``CloudFile``/``LocalFile`` in TypeScript and stores the copy in the same form. All methods wait for
network or disk – call them in a thread of their own (``Work``)."""

from __future__ import annotations

import base64
import hashlib
import os
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Optional

from . import CloudstorageError

# : Merge two versions (own, other); None: does not work.
Merge = Callable[[bytes, bytes], Optional[bytes]]


class ConflictError(RuntimeError):
    """Two versions could not be merged. ``saved_as``: our own version lies next to it under this name, the other one
    is open; None: nothing was written."""

    def __init__(self, message: str, saved_as: Optional[str] = None) -> None:
        super().__init__(message)
        self.saved_as = saved_as


def _status(state: str, pending: bool = False, message: Optional[str] = None) -> dict[str, Any]:
    return {"state": state, "at": datetime.now(), "pending": pending, **({"message": message} if message else {})}


def _conflict_name(path: str) -> str:
    """"/a/b.kdbx" → "/a/b (conflict 2027-01-31 1805).kdbx\""""
    point = path.rfind(".")
    since = point if point > path.rfind("/") + 1 else len(path)
    return f"{path[:since]} (conflict {datetime.now():%Y-%m-%d %H%M}){path[since:]}"


class CloudFile:
    """File in the cloud storage with a copy in the data of the app: also works offline. It is always saved here
    first, then conditionally there; if somebody else has saved in the meantime, ``merge(own, other)`` merges
    (D-048). ``copy``: name of the copy, a different one for each file opened at the same time.

    ``status``: ``{"state", "at", "pending", "message"?}`` – ``state``: ``synced``, ``merged``, ``updated``,
    ``offline``, ``auth`` (log in again), ``busy`` (the provider slows down) or ``failed``;
    ``pending``: changes are only here and go up with the next sync."""

    def __init__(self, app: Any, account: Any, path: str, merge: Merge, *, copy: str = "cloud-file") -> None:
        self._app, self._account, self.path, self._merge, self._name = app, account, path, merge, copy
        self._copy: Optional[dict[str, Any]] = None
        self.status: Optional[dict[str, Any]] = None

    @staticmethod
    def create(account: Any, path: str, data: bytes) -> None:
        """Create a new file; if it already exists: ``CloudstorageError`` "conflict"."""
        account.storage.write(path, data, if_absent=True)

    def read(self) -> bytes:
        """Content: from there, offline the copy. Without a copy: ``CloudstorageError``."""
        k = self._app.load(self._name)
        here = self._provider()
        fits = k and k["path"].lower() == self.path.lower() and (not k.get("provider") or not here or k["provider"] == here)
        self._copy = k if fits else None
        if self._copy and self._copy["pending"]:
            return self._upload()  # first catch up on offline changes
        try:
            data, entry = self._account.storage.read(self.path)
        except CloudstorageError as e:
            if e.code == "not_found" or self._copy is None:
                raise
            self._failed(e)
            return self._content()
        self._remember(data, entry["revision"], False)
        self._set("synced")
        return data

    def write(self, data: bytes) -> bytes:
        """Save; may merge and returns the actual content."""
        self._remember(data, self._copy["revision"] if self._copy else None, True)
        return self._upload()

    def sync(self) -> Optional[bytes]:
        """Sync; returns the new content if something has changed here, otherwise None."""
        if self._copy is None:
            return None
        if self._copy["pending"]:
            before = self._content()
            afterwards = self._upload()
            return None if afterwards == before else afterwards
        try:
            cs = self._account.storage
            info = cs.info(self.path)
            if not info or info["revision"] == self._copy["revision"]:
                self._set("synced")
                return None
            data, entry = cs.read(self.path)
        except CloudstorageError as e:
            self._failed(e)
            return None
        self._remember(data, entry["revision"], False)
        self._set("updated")
        return data

    # --- internal --------------------------------------------------------------
    def _provider(self) -> Optional[str]:
        """Provider where the file is stored; a copy is valid only for it."""
        return (getattr(self._account, "access", None) or {}).get("provider")

    def _content(self) -> bytes:
        assert self._copy is not None
        return base64.b64decode(self._copy["data"])

    def _remember(self, data: bytes, revision: Optional[str], pending: bool) -> None:
        provider = self._provider() or (self._copy or {}).get("provider")
        self._copy = {"path": self.path, "revision": revision, "data": base64.b64encode(data).decode("ascii"), "pending": pending,
                       **({"provider": provider} if provider else {})}
        self._app.save(self._name, self._copy)

    def _set(self, state: str, message: Optional[str] = None) -> None:
        self.status = _status(state, bool(self._copy and self._copy["pending"]), message)

    def _failed(self, e: CloudstorageError) -> None:
        state = {"network": "offline", "auth": "auth", "rate_limited": "busy"}.get(e.code, "failed")
        self._set(state, str(e) if state == "failed" else None)

    def _upload(self) -> bytes:
        """Upload a pending copy conditionally; on a conflict merge and try again."""
        for attempt in range(5):
            assert self._copy is not None
            mine, revision = self._content(), self._copy["revision"]
            try:
                cs = self._account.storage
                try:
                    entry = cs.write(self.path, mine, if_revision=revision, if_absent=revision is None)
                    self._remember(mine, entry["revision"], False)
                    self._set("merged" if attempt else "synced")
                    return mine
                except CloudstorageError as e:
                    if e.code != "conflict":
                        raise
                # Somebody else has saved in the meantime: fetch their version and merge.
                there, entry = cs.read(self.path)
                together = self._merge(mine, there)
                if together is None:
                    # Put our own version next to it; only then does the other one count. If that fails, our own stays here.
                    name = _conflict_name(self.path)
                    cs.write(name, mine, if_absent=True)
                    self._remember(there, entry["revision"], False)
                    self._set("updated")
                    raise ConflictError(f"Merging did not work; your own version is next to it as {name}.", name)
                self._remember(together, entry["revision"], True)
            except CloudstorageError as e:
                self._failed(e)
                return self._content()
        self._set("busy")
        return self._content()


class LocalFile:
    """File on the app's computer: if another program has changed it in the meantime, it is merged instead of
    overwritten. ``write_file``: e.g. that of the SDK (writes safely)."""

    def __init__(self, path: "str | os.PathLike[str]", merge: Merge, *, write_file: Callable[[str, bytes], Any]) -> None:
        self.path = str(path)
        self._merge, self._write = merge, write_file
        self._last: Optional[bytes] = None
        self.status: Optional[dict[str, Any]] = None

    def read(self) -> bytes:
        data = Path(self.path).read_bytes()
        self._last = hashlib.sha256(data).digest()
        return data

    def write(self, data: bytes) -> bytes:
        """Save; may merge and returns the actual content."""
        if self._last is not None:
            try:
                now: Optional[bytes] = Path(self.path).read_bytes()
            except OSError:
                now = None
            if now is not None and hashlib.sha256(now).digest() != self._last:
                together = self._merge(data, now)
                if together is None:
                    raise ConflictError("Another program has changed the file, and the versions cannot be merged.")
                data = together
                self.status = _status("merged")
        self._write(self.path, data)
        self._last = hashlib.sha256(data).digest()
        return data

    def sync(self) -> None:
        """As with CloudFile; there is nothing to sync here."""
