"""Server audio for Python: a thin wrapper around the program ``glacierpane-audio``.

The sound comes from the computer the app runs on (e.g. a server that is controlled remotely). If the sound should
play at the user's place, ``ClientAudio`` from the SDK is right (D-030); both have the same interface.

The program decodes and plays; it writes wave, spectrum and history into buffers (D-020). This wrapper starts it,
sends commands and reports the position – the samples never go through Python::

    audio = ServerAudio(on_position=lambda s, d, playing: ...)
    info = audio.open("song.mp3")
    Trend([{"id": "wave", "live": audio.wave}], ...)
    audio.play()

Protocol: libraries/audio/PROTOCOL.md.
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
from typing import Any, Callable, NamedTuple, Optional

__all__ = ["ServerAudio", "AudioBuffer", "AudioError"]
# : Programs that the packager puts into a package.
__glacierpane_programs__ = ["glacierpane-audio"]


class AudioError(RuntimeError):
    """The audio program has rejected a command (e.g. file not readable)."""


class AudioBuffer(NamedTuple):
    """A buffer of the audio program; pass it directly as ``live`` to ``Trend``."""

    buffer_name: str


def _program() -> str:
    """Find the program: $GLACIERPANE_AUDIO → app bundle → $GLACIERPANE_TARGET → build folder in the repository."""
    if os.environ.get("GLACIERPANE_AUDIO"):
        return os.environ["GLACIERPANE_AUDIO"]
    name = "glacierpane-audio.exe" if os.name == "nt" else "glacierpane-audio"
    if os.environ.get("GLACIERPANE_BUNDLE"):
        return str(Path(os.environ["GLACIERPANE_BUNDLE"]) / "glacierpane" / name)
    target = os.environ.get("GLACIERPANE_TARGET") or str(Path(__file__).resolve().parents[4] / "target" / getpass.getuser())
    return str(Path(target) / "release" / name)


class ServerAudio:
    """Controls an audio program. Callbacks come from a thread of their own – call ``app.render()`` afterwards to
    redraw."""

    @staticmethod
    def available() -> bool:
        """Does this library exist here (its program is there)?"""
        return Path(_program()).is_file()

    def __init__(
        self,
        on_position: Optional[Callable[[float, Optional[float], bool], Any]] = None,
        on_ended: Optional[Callable[[], Any]] = None,
        program: Optional[str] = None,
    ) -> None:
        self.on_position = on_position
        self.on_ended = on_ended
        self.wave: Optional[AudioBuffer] = None
        self.spectrum: Optional[AudioBuffer] = None
        self.history: Optional[AudioBuffer] = None
        self.info: dict[str, Any] = {}
        self.seconds = 0.0
        self.duration: Optional[float] = None
        self.playing = False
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

    # --- Commands ------------------------------------------------------------------
    def open(self, path: str, *, analysis: bool = True) -> dict[str, Any]:
        """Open a file (the previous one is closed). Returns sample rate, channels, duration, output ("sound" or
        "muted (…)") and the buffer names.
        If opening fails, the previous file is closed too.
        ``analysis=False``: only play, no buffers (``wave`` etc. stay ``None``)."""
        # The program closes the previous file before opening – its buffers are no longer valid.
        self.wave = self.spectrum = self.history = None
        self.info, self.duration, self.seconds, self.playing = {}, None, 0.0, False
        info = self._ask({"op": "open", "path": str(path), "analysis": bool(analysis)})
        b = info.get("buffers")
        if b:
            self.wave, self.spectrum, self.history = (AudioBuffer(b["wave"]), AudioBuffer(b["spectrum"]), AudioBuffer(b["history"]))
        self.info, self.duration = info, info.get("duration")
        return info

    def play(self) -> None:
        self._ask({"op": "play"})

    def pause(self) -> None:
        self._ask({"op": "pause"})

    def stop(self) -> None:
        self._ask({"op": "stop"})

    def seek(self, seconds: float) -> None:
        self._ask({"op": "seek", "seconds": float(seconds)})

    def close(self) -> None:
        self._ask({"op": "close"})
        self.wave = self.spectrum = self.history = None

    def quit(self) -> None:
        """End the program (also happens when the app ends)."""
        try:
            self._ask({"op": "quit"}, timeout=2)
        except Exception:
            pass
        self._proc.terminate()

    # --- internal --------------------------------------------------------------------
    def _ask(self, msg: dict[str, Any], timeout: float = 10) -> Any:
        with self._lock:
            id_ = self._next
            self._next += 1
            ev: tuple[threading.Event, list[Any]] = (threading.Event(), [])
            self._wait[id_] = ev
            assert self._proc.stdin is not None
            self._proc.stdin.write(json.dumps({"id": id_, **msg}) + "\n")
            self._proc.stdin.flush()
        if not ev[0].wait(timeout):
            raise AudioError(f"no reply to {msg['op']}")
        reply = ev[1][0]
        if not reply.get("ok"):
            raise AudioError(reply.get("error", {}).get("message", "unknown error"))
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
            elif m.get("event") == "position":
                self.seconds, self.duration, self.playing = m["seconds"], m.get("duration"), m["playing"]
                if self.on_position:
                    self._callback(self.on_position, self.seconds, self.duration, self.playing)
            elif m.get("event") == "ended":
                self.playing = False
                if self.on_ended:
                    self._callback(self.on_ended)
