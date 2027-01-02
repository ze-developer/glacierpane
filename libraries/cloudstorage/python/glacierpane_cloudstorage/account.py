"""Cloud account of an app (D-058): choose a provider, log in, remember the access – including the interface.

Every app that has files in a cloud storage uses this instead of a login of its own. It offers the
providers for which the app names its own app key (D-080); how to get one: libraries/cloudstorage/PROTOCOL.md::

    cloud = CloudAccount(app, app_keys={"dropbox": "…"}, on_change=…)
    …
    cloud.card(Button("…"), note="Keep your files in the cloud.")   # settings
    if cloud.connected:
        cloud.storage.read("/a.txt")

TypeScript: ``glacierpane-cloudstorage/account`` (built the same way).
Protocol: libraries/cloudstorage/PROTOCOL.md.
"""

from __future__ import annotations

import threading
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, urlsplit

from glacierpane import App, Button, Column, Icon, Label, Row, SettingsSection, TextField, token

from . import Cloudstorage, CloudstorageError

__all__ = ["CloudAccount"]

# : Name under which it is stored in the data of the app.
_STORE = "cloud"

_TEXTS = {
    "en": {
        "title": "Cloud",
        "unavailable": "Cloud storage is not available here.",
        "connected": "Connected", "connected_as": "Connected as {}",
        "disconnect": "Disconnect",
        "connect": "Connect to {}…",
        "waiting": "Allow access in the browser window that just opened. Waiting for {}…",
        "open": "Open this page, allow access and paste the code {} shows you:",
        "code": "Code from {}",
        "finish": "Connect",
        "cancel": "Cancel",
        "use_code": "Use a code instead",
        "rejected": "{} did not accept this sign-in. The code may be too old or already used. Please connect again.",
        "denied": "Access was not allowed in {}.",
        "lost": "The app was closed while you were signing in to {}. Please connect again.",
        "offline": "{} cannot be reached. Check your internet connection and connect again.",
    },
}


class CloudAccount:
    """Opening works without a network and before ``app.run()``: asks for the providers and connects a remembered
    access.

    ``app_keys``: the app's own app key per provider (not secret); only these providers are offered;
    ``previous``: ``{"access", "account"}`` that the app used to remember itself (counts as long as nothing is
    remembered here); ``on_change``: after logging in (in a thread of its own) and logging out."""

    def __init__(self, app: App, *, language: str = "en", app_keys: dict[str, str],
                 previous: Optional[dict[str, Any]] = None, on_change: Optional[Callable[[], Any]] = None) -> None:
        if not any((app_keys or {}).values()):
            raise ValueError('CloudAccount: app_keys is missing. Every app needs its own app key at the provider, '
                             'e.g. {"dropbox": "…"} (libraries/cloudstorage/PROTOCOL.md).')
        self._app = app
        self._t = _TEXTS[language]
        self._app_keys = {p: k for p, k in (app_keys or {}).items() if k}
        self._on_change = on_change
        self._login: Optional[dict[str, Any]] = None
        self._busy = False
        self.providers: list[dict[str, str]] = []
        self.access: Optional[dict[str, Any]] = None
        self.account: Optional[dict[str, Any]] = None
        # : Last error when logging in (also shown in the card).
        self.error: Optional[str] = None
        self._cs: Optional[Cloudstorage] = None
        try:
            self._cs = Cloudstorage()
            self.providers = [p for p in self._cs.providers() if p["id"] in self._app_keys]
        except (OSError, CloudstorageError):
            pass  # no program: there is no cloud storage here
        app.on_open_url(self._back)
        remembered = app.load(_STORE) or previous or {}
        access = remembered.get("access")
        # An access is valid only for the app key that was used to log in.
        if access and self._cs and self._key(access.get("provider")) == access.get("appKey"):
            self._cs.connect(access)
            self.access, self.account = access, remembered.get("account")
        # Take over what was remembered earlier – but only if the app keys are known (otherwise the access would be lost).
        if previous and previous.get("access") and self.available:
            self._remember()

    def _key(self, provider: Optional[str]) -> str:
        return self._app_keys.get(provider or "", "")

    @property
    def available(self) -> bool:
        """Is there any cloud storage here at all?"""
        return bool(self.providers)

    @property
    def connected(self) -> bool:
        return self.access is not None

    @property
    def provider(self) -> Optional[dict[str, str]]:
        """The connected provider."""
        return next((p for p in self.providers if self.access and p["id"] == self.access["provider"]), None)

    @property
    def name(self) -> str:
        """Its display name, e.g. “Dropbox” (otherwise “Cloud”)."""
        return self.provider["name"] if self.provider else "Cloud"

    @property
    def storage(self) -> Cloudstorage:
        """Files of the account; without a login every request fails with ``auth``."""
        if self._cs is None:
            raise CloudstorageError("There is no cloud storage here.")
        return self._cs

    def _remember(self) -> None:
        self._app.save(_STORE, {"access": self.access, "account": self.account})

    def _redirect_possible(self) -> bool:
        """Does the browser come back here after agreeing? Only if it runs on this computer (D-049)."""
        return "url.open" in self._app.capabilities and self._app.platform not in ("browser", "android")

    def _start_with_return(self, chosen: dict[str, str]) -> Optional[str]:
        """Does the browser open this app after agreeing (Android, D-064)? Then the address for it."""
        if "url.opened" not in self._app.capabilities or not self._app.url_schemes:
            return None
        r = self.storage.login_start_app(self._key(chosen["id"]), chosen["id"])
        return r["url"] if r["redirectUri"].split(":")[0].lower() in self._app.url_schemes else None

    def _back(self, url: str) -> None:
        """The browser has opened the app after agreeing. Foreign and old replies (another ``state``) do not count."""
        def state(u: str) -> Optional[str]:
            return parse_qs(urlsplit(u).query).get("state", [None])[0]
        if not state(url) or self.connected:
            return
        a = self._login
        if a is None:
            self.error = self._t["lost"].format(self.providers[0]["name"] if self.providers else "Cloud")
        elif state(a["url"]) == state(url):
            self.finish(url)

    def _message(self, e: CloudstorageError, name: str) -> str:
        """Errors when logging in, so that the user knows what to do."""
        text = {"auth": "rejected", "network": "offline"}.get(e.code)
        return self._t[text].format(name) if text else str(e)

    def connect(self, provider: Optional[str] = None, *, code: bool = False) -> None:
        """Start logging in at a provider (default: the first one); opens the browser.
        ``code``: without a return, the provider shows a code."""
        if not self.providers:
            return
        chosen = next((p for p in self.providers if p["id"] == provider), self.providers[0])
        self.error = None

        def start(redirect: bool) -> str:
            return self.storage.login_start(self._key(chosen["id"]), chosen["id"], redirect=redirect)

        pending = not code and self._redirect_possible()
        try:
            back = None if code else self._start_with_return(chosen)
            if back:
                self._login = {"chosen": chosen, "url": back, "code": "", "pending": True}
                self._app.open_url(back)
                return
            try:
                url = start(pending)
            except CloudstorageError:
                if not pending:
                    raise
                pending = False  # no port free: with a code
                url = start(False)
        except CloudstorageError as e:
            self.error = self._message(e, chosen["name"])
            return
        self.error = None  # the end of an earlier wait (switch to the code) is not an error of this login
        a = self._login = {"chosen": chosen, "url": url, "code": "", "pending": pending}
        if "url.open" in self._app.capabilities:
            self._app.open_url(url)
        if not pending:
            return

        def wait() -> None:
            try:
                self._registered(self.storage.login_wait())
            except CloudstorageError as e:
                if self._login is a:  # not cancelled, or logged in with a code in the meantime
                    a["pending"] = False
                    self.error = self._message(e, chosen["name"])
            self._app.render()
        threading.Thread(target=wait, daemon=True).start()

    def finish(self, code: str) -> None:
        """Finish the login with the code (or the whole address) that the provider has shown.
        Returns immediately; the rest runs in a thread of its own."""
        if not code.strip() or self._busy:
            return
        self._busy = True
        self.error = None
        a = self._login

        def work() -> None:
            try:
                self._registered(self.storage.login_finish(code.strip()))
            except CloudstorageError as e:
                name = a["chosen"]["name"] if a else self.name
                rejected = "://" in code and "error" in parse_qs(urlsplit(code).query)
                self.error = self._t["denied"].format(name) if rejected else self._message(e, name)
                # After the return from the browser there is nothing left to correct: from the start.
                if a and a["pending"] and self._login is a:
                    self._login = None
            finally:
                self._busy = False
                self._app.render()
        threading.Thread(target=work, daemon=True).start()

    def _registered(self, r: dict[str, Any]) -> None:
        self.access, self.account = r["access"], r["account"]
        self._login = None
        self.error = None
        self._remember()
        if self._on_change:
            self._on_change()

    def cancel(self) -> None:
        self._login = None
        self.error = None
        try:
            self.storage.login_cancel()
        except CloudstorageError:
            pass

    def disconnect(self) -> None:
        """Log out: forget the access on this device."""
        self.close()
        self._cs = Cloudstorage()
        self.access = self.account = None
        self._remember()
        if self._on_change:
            self._on_change()

    def close(self) -> None:
        """End the program (when closing the app)."""
        if self._cs is not None:
            self._cs.quit()

    def card(self, *children: Any, note: Optional[str] = None) -> Any:
        """Section for the settings (``SettingsSection``, D-067): choose a provider, log in, log out. ``note``
        explains what the app needs the cloud for (only without a login); ``children`` are below as soon as it is
        connected."""
        parts = [self._content(children, note)]
        if self.error:
            parts.append(Label(self.error, key="cloud-error", foreground=token("danger")))
        return SettingsSection(self.name if self.connected else self._t["title"], *parts, icon="cloud", key="cloud")

    def _content(self, children: Any, note: Optional[str]) -> Any:
        t = self._t
        if not self.available:
            return Label(t["unavailable"], variant="muted")
        if self.connected:
            k = self.account or {}
            who = " · ".join(x for x in (k.get("name"), k.get("email")) if x)
            return Column(
                Row(Icon("circle-check", size=16), Label(t["connected_as"].format(who) if who else t["connected"], grow=1),
                    Button(t["disconnect"], icon="log-out", variant="ghost", on_click=self.disconnect), gap=8, align="center"),
                *children, gap=8,
            )
        a = self._login
        if a:
            name = a["chosen"]["name"]
            if a["pending"]:
                return Column(
                    Label(t["waiting"].format(name), variant="muted"),
                    Row(Button(t["cancel"], on_click=self.cancel),
                        Button(t["use_code"], variant="ghost", on_click=lambda: self.connect(a["chosen"]["id"], code=True)), gap=8),
                    gap=8,
                )
            return Column(
                Label(t["open"].format(name), variant="muted"),
                TextField(value=a["url"], read_only=True),
                Row(TextField(label=t["code"].format(name), value=a["code"], on_change=lambda v: a.update(code=v),
                              on_submit=lambda _: self.finish(a["code"]), grow=1),
                    Button(t["finish"], variant="primary", disabled=not a["code"].strip() or self._busy,
                           on_click=lambda: self.finish(a["code"])),
                    Button(t["cancel"], variant="ghost", on_click=self.cancel), gap=8, align="end"),
                gap=8,
            )
        buttons = [
            Button(t["connect"].format(p["name"]), icon="log-in", variant="primary" if i == 0 else "secondary", key=p["id"],
                   on_click=lambda p=p: self.connect(p["id"]))
            for i, p in enumerate(self.providers)
        ]
        return Column(*([Label(note, variant="muted")] if note else []), *buttons, gap=8, align="start")
