"""Client audio (D-030): sound where the user is – via the host.

The same interface as the server audio wrapper (``glacierpane_serveraudio``); the only difference is where the
sound plays: server audio starts the audio program on the app's computer, client audio asks the host to do it::

    audio = ClientAudio(app, on_position=lambda s, d, playing: app.render())

    @app.on_ready
    def start():
        info = audio.open("song.mp3")
        audio.play()

    Trend([{"id": "wave", "live": audio.wave}], ...)

Commands wait for the host's reply and only work once the app is connected (in handlers, commands or
``on_ready``). ``app.capabilities`` tells whether the host can play sound ("audio"); otherwise commands fail with
``AudioError`` (``code == "unsupported"``).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Callable, NamedTuple, Optional

from .datablock import DataBlock

if TYPE_CHECKING:
    from .app import App

__all__ = ["ClientAudio", "AudioBuffer", "AudioError"]


class AudioError(RuntimeError):
    """A command was rejected. ``code``: "audio" (e.g. file not readable) or "unsupported" (the host cannot play
    sound here)."""

    def __init__(self, message: str, code: str = "audio") -> None:
        super().__init__(message)
        self.code = code


class AudioBuffer(NamedTuple):
    """A buffer of the playback; pass it directly as ``live`` to ``Trend``."""

    buffer_name: str


class ClientAudio:
    """Plays via the host. Callbacks arrive like other events of the app; call ``app.render()`` afterwards if the
    display should change."""

    def __init__(
        self,
        app: "App",
        on_position: Optional[Callable[[float, Optional[float], bool], Any]] = None,
        on_ended: Optional[Callable[[], Any]] = None,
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
        self._app = app
        app._register_audio(self)

    # --- Commands ------------------------------------------------------------------
    def open(
        self, source: "str | DataBlock", *, analysis: bool = True, title: Optional[str] = None, subtitle: Optional[str] = None
    ) -> dict[str, Any]:
        """Open a file (the previous one is closed, even if opening fails).
        ``source``: path on the app's computer or a data block (``create_blob``) with the bytes from the app's
        memory.
        Returns sample rate, channels, duration, output ("sound" or "muted (…)") and the buffer names.
        ``analysis=False``: only play, no buffers.
        ``title``, ``subtitle``: what the system's media controls show (Android)."""
        self.wave = self.spectrum = self.history = None
        self.info, self.duration, self.seconds, self.playing = {}, None, 0.0, False
        origin = {"blob": source.name} if isinstance(source, DataBlock) else {"path": str(source)}
        texts = {k: v for k, v in {"title": title, "subtitle": subtitle}.items() if v is not None}
        info = self._ask({"op": "audio.open", **origin, **texts, "analysis": bool(analysis)})
        b = info.get("buffers")
        if b:
            self.wave, self.spectrum, self.history = (AudioBuffer(b["wave"]), AudioBuffer(b["spectrum"]), AudioBuffer(b["history"]))
        self.info, self.duration = info, info.get("duration")
        return info

    def play(self) -> None:
        self._ask({"op": "audio.play"})

    def pause(self) -> None:
        self._ask({"op": "audio.pause"})

    def stop(self) -> None:
        self._ask({"op": "audio.stop"})

    def seek(self, seconds: float) -> None:
        self._ask({"op": "audio.seek", "seconds": max(0.0, float(seconds))})

    def close(self) -> None:
        self._ask({"op": "audio.close"})
        self.wave = self.spectrum = self.history = None

    def quit(self) -> None:
        """As with server audio: end the playback. The program belongs to the host and ends with it; only the file is
        closed here."""
        try:
            self.close()
        except Exception:
            pass

    # --- internal --------------------------------------------------------------------
    def _ask(self, msg: dict[str, Any]) -> dict[str, Any]:
        reply = self._app._ask_and_wait(msg)
        if not reply.get("ok"):
            err = reply.get("error") or {}
            raise AudioError(err.get("message", "unknown error"), err.get("code", "audio"))
        return reply.get("result") or {}

    def _event(self, msg: dict[str, Any]) -> None:
        if msg.get("event") == "audio.position":
            self.seconds, self.duration, self.playing = float(msg["seconds"]), msg.get("duration"), bool(msg["playing"])
            if self.on_position:
                self.on_position(self.seconds, self.duration, self.playing)
        elif msg.get("event") == "audio.ended":
            self.playing = False
            if self.on_ended:
                self.on_ended()
