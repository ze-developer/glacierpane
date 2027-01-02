"""Read and write files, no matter where the app runs (D-031).

Today a Python app always runs on a computer with a file system (desktop, web); in the browser (web-standalone,
Pyodide) the same access to the files the user has brought into the browser via the file dialog comes later. Apps
that use ``read_folder``/``read_file`` then need no changes.
"""

from __future__ import annotations

import os
import re
from typing import NamedTuple

__all__ = ["FolderEntry", "read_folder", "read_file", "write_file", "file_name", "safe_file_name"]


class FolderEntry(NamedTuple):
    path: str
    """Path as ``read_file`` and other libraries understand it."""
    relative: str
    """Path relative to the folder that was read, separated by "/"."""
    size: int


def read_folder(folder: str) -> list[FolderEntry]:
    """All files in ``folder`` and its subfolders (except hidden ones), sorted."""
    out: list[FolderEntry] = []
    for root, subfolders, files in os.walk(folder):
        subfolders[:] = [o for o in subfolders if not o.startswith(".")]
        for d in files:
            if d.startswith("."):
                continue
            path = os.path.join(root, d)
            rel = os.path.relpath(path, folder).replace(os.sep, "/")
            out.append(FolderEntry(path, rel, os.path.getsize(path)))
    return sorted(out, key=lambda e: _natural(e.relative))


def read_file(path: str) -> bytes:
    """Content of a file (path from ``open_dialog`` or ``read_folder``)."""
    with open(path, "rb") as f:
        return f.read()


def write_file(path: str, data: "bytes | str") -> None:
    """Write a file (path from ``open_dialog("save")``); an existing one is replaced.

    First write it completely next to it, then rename: after a crash there is never half a file, and whoever reads
    at the same time sees the old or the new version."""
    import os

    fresh = f"{path}.{os.getpid()}.fresh"
    try:
        with open(fresh, "wb") as f:
            f.write(data.encode("utf-8") if isinstance(data, str) else data)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.chmod(fresh, os.stat(path).st_mode & 0o7777)
        except FileNotFoundError:
            pass
        os.replace(fresh, path)
    except BaseException:
        try:
            os.unlink(fresh)
        except FileNotFoundError:
            pass
        raise


def file_name(path: str) -> str:
    """File name at the end of a path (with / or \\): "/a/b.txt" → "b.txt"."""
    return next((t for t in reversed(re.split(r"[\\/]", path)) if t), path)


def safe_file_name(text: str) -> str:
    """Turn any text into a file name that every system allows."""
    n = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", text).strip(" .")
    n = (n or "_")[:100].rstrip(" .")
    return f"_{n}" if re.match(r"(con|prn|aux|nul|com\d|lpt\d)(\.|$)", n, re.I) else n


def _natural(s: str) -> list[object]:
    return [int(t) if t.isdigit() else t.casefold() for t in re.split(r"(\d+)", s)]
