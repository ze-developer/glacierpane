"""Work that takes time (D-067): show that something is running, catch errors, redraw.
Behaves like ``Work`` in the TypeScript SDK; here the work runs in a thread of its own."""

from __future__ import annotations

import threading
from typing import Any, Callable, Optional

__all__ = ["Work"]


class Work:
    """Runs work without blocking the interface::

        work = Work(app)
        Button("Open", disabled=bool(work.busy), on_click=lambda: work.start("Opening …", load))
        Status(work)   # bar with text, the error below it

    If several run at the same time, ``busy`` shows the text set last until all are done.
    ``error_text``: exception → text for the user; ``None`` = show nothing."""

    def __init__(self, app: Any, error_text: Optional[Callable[[Exception], Optional[str]]] = None) -> None:
        self._app = app
        self._error_text = error_text
        self._lock = threading.Lock()
        self._running = 0
        # : Text of the running work, otherwise None.
        self.busy: Optional[str] = None
        # : Progress 0 … 1 of the running work, if known.
        self.value: Optional[float] = None
        # : Last error; the next ``start`` clears it.
        self.error: Optional[str] = None

    def start(self, text: str, work: Callable[[], Any]) -> None:
        """Start work in a thread of its own; returns immediately."""
        with self._lock:
            self._running += 1
            self.busy, self.value, self.error = text, None, None
        self._app.render()
        threading.Thread(target=self._run, args=(work,), daemon=True).start()

    def _run(self, work: Callable[[], Any]) -> None:
        try:
            work()
        except Exception as e:  # noqa: BLE001 – the user should see every error
            self.fail(e)
        finally:
            with self._lock:
                self._running -= 1
                if self._running == 0:
                    self.busy, self.value = None, None
            self._app.render()

    def update(self, text: str, value: Optional[float] = None) -> None:
        """From within the work: new text, new progress."""
        with self._lock:
            if self._running == 0:
                return
            self.busy, self.value = text, value
        self._app.render()

    def fail(self, error: "Exception | str") -> None:
        """Show an error (exception or text)."""
        if isinstance(error, str):
            self.error = error
        else:
            self.error = self._error_text(error) if self._error_text else str(error) or type(error).__name__

    def status(self) -> dict[str, Any]:
        """For ``Status(work)``."""
        return {"busy": self.busy, "value": self.value, "error": self.error, "on_dismiss": self._dismiss}

    def _dismiss(self) -> None:
        self.error = None
