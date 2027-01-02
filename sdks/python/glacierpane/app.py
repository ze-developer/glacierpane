"""Connection to the host: starts it, speaks the protocol, calls callbacks."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Iterable, Optional, Union

from . import store, bundle, folder
from .components import El, _menu

if TYPE_CHECKING:  # without an import cycle
    from .audio import ClientAudio

PROTOCOL_VERSION = "0.2"
SDK_VERSION = "0.1.0"

__all__ = ["App", "PROTOCOL_VERSION", "SDK_VERSION"]


def _log(msg: str) -> None:
    print(f"[glacierpane] {msg}", file=sys.stderr, flush=True)


def _beside_app(path: str) -> str:
    """File that belongs to the app: relative to the app's main file, otherwise to the working directory."""
    start = getattr(sys.modules.get("__main__"), "__file__", None)
    beside = Path(start).resolve().parent / path if start else Path(path)
    return str(beside if beside.exists() else Path(path).resolve())


def _describe(id: str, name: str, icon: Optional[str], autofill: Union[bool, list[str]] = False,
                 file_types: Iterable[dict[str, Any]] = (), url_schemes: Iterable[str] = (),
                 browser_extension: Optional[dict[str, str]] = None) -> None:
    """Describe mode (docs/DISTRIBUTION.md, section 2): the packager only wants the app's details. They go into the
    file $GLACIERPANE_DESCRIBE, then the program ends."""
    target = os.environ.get("GLACIERPANE_DESCRIBE")
    if target:
        Path(target).write_text(json.dumps({"id": id, "name": name, "icon": icon, "autofill": autofill,
                                          **({"browserExtension": browser_extension} if browser_extension else {}),
                                          "fileTypes": list(file_types), "urlSchemes": list(url_schemes)}), encoding="utf-8")
        raise SystemExit(0)


_AUTOFILL_KINDS = ("login", "code", "address", "card", "custom")


def _autofill_kinds(autofill: Union[bool, Iterable[str]]) -> Union[bool, list[str]]:
    """The kinds the app has chosen (D-079); an unknown one is a mistake in the app."""
    if isinstance(autofill, bool):
        return autofill
    kinds = [autofill] if isinstance(autofill, str) else list(autofill)
    for k in kinds:
        if k not in _AUTOFILL_KINDS:
            raise ValueError(f"autofill: unknown kind {k!r} (allowed: {', '.join(_AUTOFILL_KINDS)})")
    return kinds or False


def _to_open(types: list[dict[str, Any]]) -> list[str]:
    """Files from the command line that match ``file_types``: to the host as ``--open=<absolute path>``."""
    extensions = {e.lower() for t in types for e in t["extensions"]}
    return [f"--open={os.path.abspath(a)}" for a in sys.argv[1:]
            if a.rsplit(".", 1)[-1].lower() in extensions and os.path.exists(a)]


def _compatible(version: str) -> str:
    """Part of the version that has to be the same: before 1.0 also the second number ("0.2"), then only the first."""
    return ".".join(version.split(".")[: 2 if version.startswith("0.") else 1])


class App:
    """A Glacierpane app.

    Example::

        app = App(id="com.example.hello", name="Hello")

        @app.window
        def view():
            return Column(Label("Hello world"))

        app.run()
    """

    def __init__(
        self,
        *,
        id: str,
        name: str,
        window: Optional[dict[str, Any]] = None,
        theme: Optional[dict[str, Any]] = None,
        host: Optional[str] = None,
        icon: Optional[str] = None,
        places: Optional[Iterable[tuple[str, str]]] = None,
        autofill: Union[bool, Iterable[str]] = False,
        browser_extension: Optional[dict[str, str]] = None,
        single_instance: bool = False,
        file_types: Optional[Iterable[dict[str, Any]]] = None,
        url_schemes: Optional[Iterable[str]] = None,
    ) -> None:
        """``icon``: image (PNG, best 256×256), path relative to the app's main file, e.g. "icon.png" – icon in
        window, taskbar and Alt+Tab (D-028).
        ``places``: places for file dialogs when the app does not run on the user's computer, e.g. ``[("Music",
        "/srv/music")]`` – applies to every ``open_dialog`` without ``places`` of its own.
        ``autofill``: the app fills in fields of other apps (Android: autofill service in the package, D-052;
        desktop: with ``browser_extension``); requests arrive via ``on_autofill``. Name the kinds of data the app
        really offers, e.g. ``["login", "card"]`` (also ``"code"``, ``"address"``, ``"custom"``); it gets no others.
        ``True`` is ``["login"]``. What to watch out for: docs/AUTOFILL.md.
        ``browser_extension``: ids of the app's own browser extension (D-077), only with ``autofill``, e.g.
        ``{"firefox": "{…}", "chrome": "…"}`` – the host answers only these extensions. How to build one:
        variants/web/browser/README.md.
        ``single_instance``: only one instance (D-056) – if the app is started again, the running one shows its
        window (also from the tray) and the new one ends (``run()`` returns right away).
        ``file_types``: files this app opens (D-060), e.g. ``[{"name": "Ticket", "extensions": ["pkpass"],
        "mimeTypes": ["application/vnd.apple.pkpass"]}]`` (with ``"rank": "alternate"`` only under “Open with”,
        never as the default program) – the package registers them with the system (“Open with”, double click), on
        the desktop they can be dragged into the window (D-063); they arrive at ``on_open_files``.
        ``url_schemes``: own schemes for addresses (D-064), e.g. ``["db-abc123"]`` – if another app opens
        ``db-abc123://…``, the address arrives at ``on_open_url`` (today on Android)."""
        self.id = id
        self.name = name
        self._window = dict(window or {})
        self._theme = dict(theme or {})
        self._host = host
        self._single = single_instance
        self._autofill = _autofill_kinds(autofill)
        self._browser_extension = dict(browser_extension or {})
        self._icon = (bundle.icon() or _beside_app(icon)) if icon else None
        self._file_types = list(file_types or [])
        # : The app's own schemes, in lower case.
        self.url_schemes = [s.lower() for s in url_schemes or []]
        _describe(id, name, self._icon, self._autofill, self._file_types, self.url_schemes, self._browser_extension)
        self._places = [(str(n), str(Path(p).resolve())) for n, p in (places or [])]
        self._render_fn: Optional[Callable[[], El]] = None
        self._commands: dict[str, tuple[dict[str, Any], Callable[[], Any]]] = {}
        self._handlers: dict[str, Callable[[dict[str, Any]], Any]] = {}
        self._previous_handlers: dict[str, Callable[[dict[str, Any]], Any]] = {}
        self._generation = 0
        self._next_id = 1
        self._proc: Optional[subprocess.Popen[str]] = None
        self._connected = False
        self._close_handler: Callable[[], bool] = lambda: True
        self._back_handler: Callable[[], bool] = lambda: False
        self._autofill_handler: Optional[Callable[[dict[str, Any]], Any]] = None
        self._open_files_handler: Optional[Callable[[list[str]], Any]] = None
        self._open_url_handlers: list[Callable[[str], Any]] = []
        self._tray_select_handler: Optional[Callable[[str], Any]] = None
        self._autofill_query_handler: Optional[Callable[[dict[str, Any]], list[dict[str, Any]]]] = None
        self._theme_handler: Optional[Callable[[str], Any]] = None
        self._lock = threading.RLock()
        self._data: dict[str, tuple[str, list[Any]]] = {}
        self._pending: dict[int, Callable[[dict[str, Any]], Any]] = {}
        # Requests whose reply a caller is waiting for (e.g. ClientAudio.open): the reader thread accepts the reply,
        # not the thread of the callbacks.
        self._wait: dict[int, tuple[threading.Event, list[dict[str, Any]]]] = {}
        self._ready_handlers: list[Callable[[], Any]] = []
        self._audio: Optional["ClientAudio"] = None
        # : Capabilities of the host (from its hello), e.g. "dialog.open".
        self.capabilities: set[str] = set()
        # : Where the interface runs (from the host's hello): "linux", "windows", "macos",
        # : "android" or "browser" (then possibly on another computer than the app).
        self.platform: Optional[str] = None
        # : Mode actually shown ("light" or "dark").
        self.mode = "light"

    # --- Setup -----------------------------------------------------------------

    def window(self, fn: Callable[[], El]) -> Callable[[], El]:
        """Decorator: content of the window (level 0). Called again after every event."""
        self._render_fn = fn
        return fn

    def command(
        self,
        id: str,
        *,
        label: str,
        icon: Optional[str] = None,
        shortcut: Optional[str] = None,
        enabled: Optional[bool] = None,
        checked: Optional[bool] = None,
    ) -> Callable[[Callable[[], Any]], Callable[[], Any]]:
        """Decorator: register a command (shortcut, button with ``command=id``, later menu)."""
        definition = {k: v for k, v in {
            "id": id, "label": label, "icon": icon, "shortcut": shortcut,
            "enabled": enabled, "checked": checked,
        }.items() if v is not None}

        def register(fn: Callable[[], Any]) -> Callable[[], Any]:
            with self._lock:
                self._commands[id] = (definition, fn)
                if self._connected:
                    self._send({"op": "commands.register", "commands": [definition]})
            return fn

        return register

    def update_command(self, id: str, **patch: Any) -> None:
        """Change the state of a command: ``label``, ``icon``, ``enabled``, ``checked``."""
        allowed = {"label", "icon", "enabled", "checked"}
        if unknown := set(patch) - allowed:
            raise TypeError(f"Unknown fields: {', '.join(sorted(unknown))}")
        with self._lock:
            definition, _ = self._commands[id]
            definition.update(patch)
            if self._connected:
                self._send({"op": "commands.update", "command": id, **patch})

    def theme(self, **options: Any) -> None:
        """Change the theme: ``mode``, ``accent``, ``density``, ``radius``, ``tokens``."""
        with self._lock:
            tokens = {**self._theme.get("tokens", {}), **options.get("tokens", {})}
            self._theme.update(options)
            if tokens:
                self._theme["tokens"] = tokens
            if self._connected:
                self._send({"op": "theme.set", **options})

    def set_data(self, source: str, value: Iterable[Any], *, kind: str = "groups") -> None:
        """Set or replace a dataset (D-023); components refer to it with ``data(source)``. ``kind``: "groups" (groups
        of a GroupedList) or "ids" (e.g. marked items). Send it only if something has changed – the whole value
        goes to the host every time."""
        if kind not in ("groups", "ids"):
            raise ValueError(f"unknown kind of dataset: {kind!r}")
        values = list(value)
        with self._lock:
            self._data[source] = (kind, values)
            if self._connected:
                self._send({"op": "data.set", "source": source, "kind": kind, "value": values})

    def open_dialog(
        self,
        kind: str = "file",
        *,
        title: Optional[str] = None,
        multiple: Optional[bool] = None,
        directory: Optional[str] = None,
        file_name: Optional[str] = None,
        filters: Optional[Iterable[tuple[str, Iterable[str]]]] = None,
        places: Optional[Iterable[tuple[str, str]]] = None,
        on_result: Optional[Callable[[Optional[list[str]]], Any]] = None,
    ) -> None:
        """The system's file dialog (``kind``: "file", "folder" or "save").
        Returns immediately; ``on_result(paths)`` is called when the user has chosen (``[]`` = cancelled, ``None``
        = the host cannot do that). Then it redraws. ``filters``: ``[("Music", ["mp3", "flac"])]``.
        ``file_name``: only "save", suggested file name.
        ``places``: places on the app's computer that the dialog offers when the interface runs elsewhere
        (default: ``App(places=…)``); uploads come back as a path on the app's computer."""
        msg: dict[str, Any] = {"op": "dialog.open", "kind": kind}
        if title is not None:
            msg["title"] = title
        if multiple is not None:
            msg["multiple"] = multiple
        if directory is not None:
            msg["directory"] = str(directory)
        if file_name is not None:
            msg["fileName"] = file_name
        if filters is not None:
            msg["filters"] = [{"name": n, "extensions": list(e)} for n, e in filters]
        all_places = [(str(n), str(Path(p).resolve())) for n, p in places] if places is not None else self._places
        if all_places:
            msg["places"] = [{"name": n, "path": p} for n, p in all_places]

        def reply(reply: dict[str, Any]) -> None:
            if reply.get("ok"):
                paths = [str(p) for p in (reply.get("result") or {}).get("paths", [])]
            else:
                err = reply.get("error") or {}
                _log(f"File dialog: {err.get('code')}: {err.get('message')}")
                paths = None
            if on_result is not None:
                on_result(paths)

        with self._lock:
            self._request(msg, reply)

    def confirm(
        self,
        title: str,
        text: Optional[str] = None,
        *,
        confirm_label: str,
        cancel_label: Optional[str] = None,
        danger: bool = False,
        on_confirm: Callable[[], Any],
        on_cancel: Optional[Callable[[], Any]] = None,
    ) -> None:
        """Ask the user (D-065). Returns immediately; on yes ``on_confirm()`` is called, on no (also Escape, click
        outside) ``on_cancel()``. ``confirm_label``: what will be done, e.g. "Delete"; ``danger``: cannot be
        undone. In ``on_close``: return ``False`` and use ``on_confirm=app.quit``."""
        msg: dict[str, Any] = {"op": "dialog.confirm", "title": title, "confirmLabel": confirm_label}
        if text is not None:
            msg["text"] = text
        if cancel_label is not None:
            msg["cancelLabel"] = cancel_label
        if danger:
            msg["danger"] = True

        def reply(yes: Optional[bool], _error: Optional[str]) -> None:
            if yes:
                on_confirm()
            elif on_cancel is not None:
                on_cancel()

        self._service(msg, reply, lambda r: bool(r.get("confirmed")))

    def open_url(self, url: str, on_result: Optional[Callable[[Optional[str]], Any]] = None) -> None:
        """Open an address (http/https) in the user's browser, e.g. a login page.
        Returns immediately; ``on_result(error)`` is called with ``None`` when the browser has started, otherwise
        with the error code: ``"blocked"`` (pop-up blocker in the browser), ``"unsupported"`` or ``"invalid"``.
        Then show the address yourself."""

        def reply(reply: dict[str, Any]) -> None:
            error = None
            if not reply.get("ok"):
                err = reply.get("error") or {}
                error = str(err.get("code") or "error")
                _log(f"Opening an address: {error}: {err.get('message')}")
            if on_result is not None:
                on_result(error)

        with self._lock:
            self._request({"op": "url.open", "url": url}, reply)

    # --- Secrets (D-051) and autofill (D-052) -----------------------------------------------

    def _service(self, msg: dict[str, Any], on_result: Optional[Callable[..., Any]], result: Callable[[dict[str, Any]], Any]) -> None:
        """Request to a service of the host; ``on_result(value, error)`` with an error code or None."""

        def reply(reply: dict[str, Any]) -> None:
            if reply.get("ok"):
                value, error = result(reply.get("result") or {}), None
            else:
                err = reply.get("error") or {}
                value, error = None, str(err.get("code") or "error")
                _log(f"{msg['op']}: {error}: {err.get('message')}")
            if on_result is not None:
                on_result(value, error)

        with self._lock:
            self._request(msg, reply)

    def clipboard_write(self, text: str, sensitive: bool = False, clear_after: Optional[int] = None, on_result: Optional[Callable[[None, Optional[str]], Any]] = None) -> None:
        """Put text into the user's clipboard (D-054). ``sensitive``: a secret, not into the clipboard history;
        ``clear_after``: clear after this many seconds if the same text is silent in it. Errors: ``unsupported``,
        ``failed``."""
        msg: dict[str, Any] = {"op": "clipboard.write", "text": text}
        if sensitive:
            msg["sensitive"] = True
        if clear_after is not None:
            msg["clearAfter"] = clear_after
        self._service(msg, on_result, lambda r: None)

    def secret_check(self, on_result: Callable[[dict[str, Any], Optional[str]], Any]) -> None:
        """Can this device hand out secrets only after confirmation (fingerprint, face)?
        ``on_result({"available": bool, "reason": …}, error)``."""
        self._service({"op": "secret.check"}, on_result, lambda r: r)

    def secret_store(self, name: str, value: str, prompt: dict[str, str], on_result: Optional[Callable[[None, Optional[str]], Any]] = None) -> None:
        """Store a secret at the user's place; the user confirms (``prompt``: ``title``, ``subtitle``, ``cancel``).
        Errors: ``cancelled``, ``unavailable``, ``unsupported``."""
        self._service({"op": "secret.store", "name": name, "value": value, "prompt": prompt}, on_result, lambda r: None)

    def secret_load(self, name: str, prompt: dict[str, str], on_result: Callable[[Optional[str], Optional[str]], Any]) -> None:
        """Fetch a secret after confirmation: ``on_result(value, error)``; errors ``not_found``, ``invalidated`` (key
        discarded, set up again), ``cancelled``, ``unavailable``, ``unsupported``."""
        self._service({"op": "secret.load", "name": name, "prompt": prompt}, on_result, lambda r: str(r.get("value", "")))

    def secret_delete(self, name: str, on_result: Optional[Callable[[None, Optional[str]], Any]] = None) -> None:
        """Delete a secret (without confirmation)."""
        self._service({"op": "secret.delete", "name": name}, on_result, lambda r: None)

    def on_autofill(self, fn: Callable[[dict[str, Any]], Any]) -> Callable[[dict[str, Any]], Any]:
        """Decorator: another app wants data for its fields (``{"request", "target": {"app", "appName", "domain"},
        "kind", "fields", "entry"?}``). Answer with ``autofill_fill`` or ``autofill_cancel``. Only with
        ``App(autofill=…)``. ``kind``: one of the kinds named there (D-079).
        ``entry``: the user has chosen this entry from ``on_autofill_query`` – fill it in without asking back if
        possible."""
        self._autofill_handler = fn
        return fn

    def on_autofill_query(self, fn: Callable[[dict[str, Any]], list[dict[str, Any]]]) -> Callable[[dict[str, Any]], list[dict[str, Any]]]:
        """Decorator: silently ask which entries match (``{"request", "target", "kind", "fields"}``) as soon as
        the user enters a matching field. Show nothing, quickly return a list (``[{"id", "title", "subtitle"?}]``, only names,
        no passwords; locked: ``[]``). If the user chooses one, ``on_autofill`` is called with ``entry``."""
        self._autofill_query_handler = fn
        return fn

    def autofill_status(self, on_result: Callable[[dict[str, Any], Optional[str]], Any]) -> None:
        """``on_result({"available": bool, "enabled": bool}, error)``."""
        self._service({"op": "autofill.status"}, on_result, lambda r: r)

    def autofill_enable(self, on_result: Optional[Callable[[Optional[bool], Optional[str]], Any]] = None) -> None:
        """Ask the user whether this app may fill data into other apps."""
        self._service({"op": "autofill.enable"}, on_result, lambda r: bool(r.get("enabled")))

    def autofill_fill(self, request: str, username: Optional[str] = None, password: Optional[str] = None, on_result: Optional[Callable[[None, Optional[str]], Any]] = None,
                      *, values: Optional[dict[str, str]] = None) -> None:
        """Reply to a request: fill in these values (error ``expired``: no longer valid). ``values``: by field, e.g.
        ``{"cardNumber": "…", "cardExpiry": "12/29"}``; only requested fields count."""
        msg: dict[str, Any] = {"op": "autofill.fill", "request": request}
        if username is not None:
            msg["username"] = username
        if password is not None:
            msg["password"] = password
        if values:
            msg["values"] = values
        self._service(msg, on_result, lambda r: None)

    def autofill_cancel(self, request: str, on_result: Optional[Callable[[None, Optional[str]], Any]] = None) -> None:
        """Reject a request (fill in nothing)."""
        self._service({"op": "autofill.cancel", "request": request}, on_result, lambda r: None)

    def _request(self, msg: dict[str, Any], on_reply: Callable[[dict[str, Any]], Any]) -> None:
        id_ = self._next_id
        self._next_id += 1
        self._pending[id_] = on_reply
        self._send({**msg, "id": id_})

    def _ask_and_wait(self, msg: dict[str, Any], timeout: float = 30) -> dict[str, Any]:
        """Send a request and wait for the reply (reply as a dict with ``ok``, ``result``, ``error``). Works only
        once the app is connected."""
        if not self._connected:
            raise RuntimeError(
                "Not connected to the host yet – call this in @app.on_ready, a handler or a command."
            )
        ev: threading.Event = threading.Event()
        box: list[dict[str, Any]] = []
        with self._lock:
            id_ = self._next_id
            self._next_id += 1
            self._wait[id_] = (ev, box)
            self._send({**msg, "id": id_})
        if not ev.wait(timeout):
            self._wait.pop(id_, None)
            return {"ok": False, "error": {"code": "timeout", "message": f"no reply to {msg.get('op')}"}}
        return box[0]

    def _register_audio(self, audio: "ClientAudio") -> None:
        if self._audio is not None:
            raise RuntimeError("There is one ClientAudio per app.")
        self._audio = audio

    def on_ready(self, fn: Callable[[], Any]) -> Callable[[], Any]:
        """Decorator: called once as soon as the app is connected to the host and shows the window (e.g. to open a
        file from the command line)."""
        self._ready_handlers.append(fn)
        return fn

    def on_close(self, fn: Callable[[], bool]) -> Callable[[], bool]:
        """Decorator: asked when the window is about to be closed. False = keep it open."""
        self._close_handler = fn
        return fn

    def on_back(self, fn: Callable[[], bool]) -> Callable[[], bool]:
        """Decorator: asked when the user wants to go back (Android: back gesture).
        True = handled, e.g. switched to the previous page; False = as usual in the system.
        The host closes open menus and dialogs itself before that."""
        self._back_handler = fn
        return fn

    @property
    def args(self) -> list[str]:
        """Arguments the app was started with, e.g. files."""
        return sys.argv[1:]

    def folder(self, kind: str = "data") -> Path:
        """Folder of the app (D-068), at the system's usual place and already created: "data", "config" or "cache"
        (may vanish at any time). For simple values ``load`` and ``save`` are enough."""
        return folder.app_folder(self.id, kind, create=True)

    def load(self, name: str, default: Any = None) -> Any:
        """Load a value stored by ``save`` (``default`` if it does not exist).
        Survives restarts (D-047). Works even before ``run()``."""
        return store.load(self.id, name, default)

    def save(self, name: str, value: Any) -> None:
        """Store a value (anything JSON can hold) permanently under ``name``. For data of the app; files of the user:
        ``open_dialog("save")`` and ``write_file``."""
        store.save(self.id, name, value)

    def on_theme_change(self, fn: Callable[[str], Any]) -> Callable[[str], Any]:
        """Decorator: called when light/dark actually changes."""
        self._theme_handler = fn
        return fn

    # --- Runtime -----------------------------------------------------------------

    def render(self) -> None:
        """Send the window content again. This happens automatically after events; call it yourself from other
        threads (timers, background work)."""
        with self._lock:
            if not self._connected or self._render_fn is None:
                return
            self._previous_handlers = self._handlers
            self._handlers = {}
            self._generation += 1
            counter = 0

            def serialize(e: El) -> dict[str, Any]:
                nonlocal counter
                node: dict[str, Any] = {"type": e.type}
                if e.key is not None:
                    node["key"] = e.key
                if e.props:
                    props: dict[str, Any] = {}
                    for name, value in e.props.items():
                        if callable(value):
                            counter += 1
                            hid = f"g{self._generation}.{counter}"
                            self._handlers[hid] = value
                            props[name] = {"$handler": hid}
                        else:
                            props[name] = value
                    node["props"] = props
                # The host opens the dialog itself: pass the app's places along, as with open_dialog.
                if e.type == "FileField" and self._places and not (e.props or {}).get("places"):
                    node["props"] = {**node.get("props", {}), "places": [{"name": n, "path": p} for n, p in self._places]}
                if e.style:
                    node["style"] = e.style
                if e.children is not None:
                    node["children"] = [serialize(c) for c in e.children]
                return node

            self._send({"op": "window.render", "tree": serialize(self._render_fn())})

    def set_tray(self, tooltip: Optional[str] = None, menu: Optional[Iterable[Any]] = None, *, visible: bool = True,
                 on_result: Optional[Callable[[None, Optional[str]], Any]] = None) -> None:
        """Icon in the notification area (tray, capability ``"tray"``): left click shows the window, right click the
        menu (like ``item_menu``: ``"-"``, ``(id, label)`` or dict); the choice arrives at ``on_tray_select``.
        Calling it again replaces text and menu; ``visible=False`` removes it. Error ``"unsupported"`` where this
        does not exist."""
        msg: dict[str, Any] = {"op": "tray.set", "visible": visible}
        if visible and tooltip:
            msg["tooltip"] = tooltip
        if visible and menu is not None:
            msg["menu"] = _menu(menu)
        self._service(msg, on_result, lambda r: None)

    def on_open_files(self, fn: Callable[[list[str]], Any]) -> Callable[[list[str]], Any]:
        """Decorator: the user has opened files with this app (D-060; detail ``file_types``).
        Shared files and files dragged into the window may have other extensions too."""
        self._open_files_handler = fn
        return fn

    def on_open_url(self, fn: Callable[[str], Any]) -> Callable[[str], Any]:
        """Decorator: another app has opened an address with a scheme of this app (D-064; ``url_schemes``).
        Several receivers are possible, each takes only what it knows. Any app can send such addresses: check
        them."""
        self._open_url_handlers.append(fn)
        return fn

    def on_tray_select(self, fn: Callable[[str], Any]) -> Callable[[str], Any]:
        """Decorator: an entry of the tray icon's menu was chosen (``fn(id)``)."""
        self._tray_select_handler = fn
        return fn

    def hide_window(self) -> None:
        """Hide the window, the app keeps running (only with a tray icon; otherwise the host minimizes it)."""
        self._send({"op": "window.hide"})

    def show_window(self) -> None:
        """Show the window and bring it to the front."""
        self._send({"op": "window.show"})

    def quit(self) -> None:
        """Quit app and host."""
        self._send({"op": "quit"})

    def run(self) -> int:
        """Start the host and process events until it ends."""
        host = self._host or os.environ.get("GLACIERPANE_HOST") or bundle.host() or "glacierpane-host"
        try:
            self._proc = subprocess.Popen(
                [host, "--app-id", self.id, *(["--single-instance"] if self._single else []),
                 *(f"--browser-{b}={i}" for b, i in self._browser_extension.items() if self._autofill and i),
                 *([f"--autofill={','.join(self._autofill)}"] if isinstance(self._autofill, list) and any(self._browser_extension.values()) else []),
                 *(["--drop"] if self._file_types else []), *_to_open(self._file_types)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                encoding="utf-8", bufsize=1,
            )
        except OSError as e:
            raise RuntimeError(
                f"Glacierpane host '{host}' could not be started ({e}). Set GLACIERPANE_HOST?"
            ) from e
        assert self._proc.stdout is not None
        # This thread only reads; a separate thread processes events. So a handler can wait for a reply of the host
        # (ClientAudio.open …).
        inbox: queue.Queue[Optional[str]] = queue.Queue()
        distributor = threading.Thread(target=self._distribute, args=(inbox,), daemon=True)
        distributor.start()
        try:
            for line in self._proc.stdout:
                if line.strip() and not self._answer_waiting(line):
                    inbox.put(line)
        except KeyboardInterrupt:
            self.quit()
        finally:
            self._connected = False  # after that nobody waits for replies any more
            for ev, box in list(self._wait.values()):
                box.append({"ok": False, "error": {"code": "closed", "message": "Host ended"}})
                ev.set()
            self._wait.clear()
            inbox.put(None)
        distributor.join(timeout=5)
        return self._proc.wait()

    def _distribute(self, inbox: "queue.Queue[Optional[str]]") -> None:
        while (line := inbox.get()) is not None:
            self._receive(line)

    def _answer_waiting(self, line: str) -> bool:
        """A reply to a request somebody is waiting for? Then hand it over here."""
        if '"re"' not in line or not self._wait:
            return False
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            return False
        if not isinstance(msg, dict) or "op" in msg or "event" in msg:
            return False
        waiting = self._wait.pop(msg.get("re"), None)  # type: ignore[arg-type]
        if waiting is None:
            return False
        waiting[1].append(msg)
        waiting[0].set()
        return True

    def _send(self, msg: dict[str, Any]) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.stdin.closed:
            return
        try:
            with self._lock:
                proc.stdin.write(json.dumps(msg, ensure_ascii=False, separators=(",", ":")) + "\n")
                proc.stdin.flush()
        except (BrokenPipeError, OSError):
            pass  # Host ended

    def _receive(self, line: str) -> None:
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            _log(f"Invalid line from the host: {line!r}")
            return
        event, op = msg.get("event"), msg.get("op")
        try:
            with self._lock:
                if event == "hello":
                    self._on_hello(msg)
                elif event == "handler":
                    hid = msg.get("handler")
                    fn = self._handlers.get(hid) or self._previous_handlers.get(hid)
                    if fn is not None:
                        fn(msg.get("payload") or {})
                        self.render()
                elif event == "command.invoke":
                    entry = self._commands.get(msg.get("command"))
                    if entry is not None:
                        entry[1]()
                        self.render()
                elif event == "tray.select":
                    if self._tray_select_handler is not None:
                        self._tray_select_handler(str(msg.get("id")))
                        self.render()
                elif event == "files.open":
                    if self._open_files_handler is not None:
                        self._open_files_handler([str(p) for p in msg.get("paths", [])])
                        self.render()
                elif event == "url.opened":
                    for fn in self._open_url_handlers:
                        fn(str(msg.get("url", "")))
                    self.render()
                elif event == "theme.changed":
                    self.mode = msg["mode"]
                    if self._theme_handler is not None:
                        self._theme_handler(self.mode)
                    self.render()
                elif event == "autofill.request":
                    if self._autofill_handler is not None:
                        self._autofill_handler({"kind": "login", **{k: msg[k] for k in ("request", "target", "kind", "fields", "entry") if k in msg}})
                        self.render()
                    else:
                        self._request({"op": "autofill.cancel", "request": msg.get("request")}, lambda r: None)
                elif event == "autofill.query":
                    entries: list[dict[str, Any]] = []
                    if self._autofill_query_handler is not None:
                        try:
                            entries = list(self._autofill_query_handler({"kind": "login", **{k: msg[k] for k in ("request", "target", "kind", "fields") if k in msg}}) or [])
                        except Exception as e:  # noqa: BLE001 – the query must not end the app
                            print(f"[glacierpane] on_autofill_query: {e}", file=sys.stderr)
                    # Too late (“expired”) is not an error: the host then offers without the entries.
                    self._request({"op": "autofill.offer", "request": msg.get("request"), "entries": entries[:20]}, lambda r: None)
                elif event in ("audio.position", "audio.ended"):
                    if self._audio is not None:
                        self._audio._event(msg)
                elif event == "error":
                    where = f" (at {msg['path']})" if msg.get("path") else ""
                    _log(f"Host reports {msg.get('code')}: {msg.get('message')}{where}")
                elif op == "window.closing":
                    allow = bool(self._close_handler())
                    self._send({"re": msg["id"], "ok": True, "result": {"allow": allow}})
                elif op == "window.back":
                    handled = bool(self._back_handler())
                    self._send({"re": msg["id"], "ok": True, "result": {"handled": handled}})
                    if handled:
                        self.render()
                elif "re" in msg:
                    fn = self._pending.pop(msg["re"], None)
                    if fn is not None:
                        fn(msg)
                        self.render()
        except Exception as e:  # Errors in callbacks of the app must not end the connection
            import traceback

            traceback.print_exc()
            _log(f"Error in a callback: {e}")

    def _on_hello(self, hello: dict[str, Any]) -> None:
        if self._connected:
            return  # Development host after a reload
        if _compatible(str(hello.get("protocol", ""))) != _compatible(PROTOCOL_VERSION):
            _log(f"The host speaks protocol {hello.get('protocol')}, the SDK {PROTOCOL_VERSION}.")
            self.quit()
            return
        self._connected = True
        self.capabilities = set(hello.get("capabilities") or [])
        self.platform = (hello.get("host") or {}).get("platform")
        self._send({
            "op": "hello", "id": self._next_id, "protocol": PROTOCOL_VERSION,
            "sdk": {"name": "glacierpane-python", "version": SDK_VERSION},
            "app": {"id": self.id, "name": self.name},
        })
        self._next_id += 1
        self._send({"op": "window.configure", "title": self.name, **self._window,
                    **({"icon": self._icon} if self._icon else {}), "structure": "bare", "look": "theme"})
        if self._theme:
            self._send({"op": "theme.set", **self._theme})
        if self._commands:
            self._send({"op": "commands.register", "commands": [d for d, _ in self._commands.values()]})
        for source, (kind, values) in self._data.items():
            self._send({"op": "data.set", "source": source, "kind": kind, "value": values})
        self.render()
        self._send({"op": "window.show"})
        for fn in self._ready_handlers:
            fn()
        if self._ready_handlers:
            self.render()
