"""Glacierpane PDF for Python: a thin wrapper around the program ``glacierpane-pdf`` (D-062)::

    pdf = Pdf()
    doc = pdf.open(data)               # bytes
    doc.pages                          # [{"width", "height"}] in points
    doc.text(0)                        # [{"text", "x", "y", "width", "size"}]
    doc.codes(0)                       # [{"format", "value", "encoding", …}], as ``Barcode`` draws them
    doc.render(0, 1200)["png"]         # bytes
    doc.close()

Protocol: libraries/pdf/PROTOCOL.md.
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

__all__ = ["Pdf", "PdfDocument", "PdfError"]
# : Programs that the packager puts into a package.
__glacierpane_programs__ = ["glacierpane-pdf"]


class PdfError(RuntimeError):
    """``code``: ``password`` (protected), ``invalid`` (not a readable PDF) or ``other``."""

    def __init__(self, message: str, code: str = "other") -> None:
        super().__init__(message)
        self.code = code


def _program() -> str:
    """Find the program: $GLACIERPANE_PDF → app bundle → $GLACIERPANE_TARGET → build folder in the repository."""
    if os.environ.get("GLACIERPANE_PDF"):
        return os.environ["GLACIERPANE_PDF"]
    name = "glacierpane-pdf.exe" if os.name == "nt" else "glacierpane-pdf"
    if os.environ.get("GLACIERPANE_BUNDLE"):
        return str(Path(os.environ["GLACIERPANE_BUNDLE"]) / "glacierpane" / name)
    target = os.environ.get("GLACIERPANE_TARGET") or str(Path(__file__).resolve().parents[4] / "target" / getpass.getuser())
    return str(Path(target) / "release" / name)


class PdfDocument:
    """An open PDF; pages count from 0."""

    def __init__(self, pdf: "Pdf", doc: int, pages: list[dict[str, float]]) -> None:
        self._pdf, self._doc = pdf, doc
        self.pages = pages

    def text(self, page: int) -> list[dict[str, Any]]:
        return self._pdf._ask({"op": "text", "doc": self._doc, "page": page})["lines"]

    def codes(self, page: int) -> list[dict[str, Any]]:
        """Barcodes of the page, the largest first."""
        return self._pdf._ask({"op": "codes", "doc": self._doc, "page": page})["codes"]

    def render(self, page: int, width: int = 1200) -> dict[str, Any]:
        """Page as PNG (``{"png": bytes, "width", "height"}``), ``width`` in pixels."""
        r = self._pdf._ask({"op": "render", "doc": self._doc, "page": page, "width": width})
        return {**r, "png": base64.b64decode(r["png"])}

    def close(self) -> None:
        self._pdf._ask({"op": "close", "doc": self._doc})


class Pdf:
    """The program; one is enough for many documents. Requests wait for their reply."""

    @staticmethod
    def available() -> bool:
        """Does this library exist here (its program is there)?"""
        return Path(_program()).is_file()

    def __init__(self, program: Optional[str] = None) -> None:
        self._lock = threading.Lock()
        self._next = 1
        self._proc = subprocess.Popen([program or _program()], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      text=True, encoding="utf-8", bufsize=1)

    def open(self, data: bytes) -> PdfDocument:
        r = self._ask({"op": "open", "data": base64.b64encode(data).decode("ascii")})
        return PdfDocument(self, r["doc"], r["pages"])

    def quit(self) -> None:
        with self._lock:
            self._proc.stdin.close()
            self._proc.wait(timeout=10)
            self._proc.stdout.close()

    def _ask(self, msg: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            nr = self._next
            self._next += 1
            try:
                self._proc.stdin.write(json.dumps({"id": nr, **msg}) + "\n")
                self._proc.stdin.flush()
            except (OSError, ValueError) as e:
                raise PdfError(f"Program ended: {e}") from e
            for row in self._proc.stdout:
                m = json.loads(row)
                if m.get("re") == nr:
                    if m["ok"]:
                        return m["result"]
                    raise PdfError(m["error"]["message"], m["error"]["code"])
        raise PdfError("Program ended")
