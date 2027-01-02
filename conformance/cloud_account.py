"""Plays the sequence from cloud-account.test.ts with ``glacierpane_cloudstorage.account``; result as JSON."""

import json
import time
from urllib.parse import parse_qs, urlsplit

from glacierpane_cloudstorage.account import CloudAccount

KEYS = {"dropbox": "mock"}


class Mock:
    """What the account needs from the app."""

    platform = "browser"

    url_schemes = ["db-key1"]

    def __init__(self, data, capabilities=()):
        self.data = data
        self.capabilities = set(capabilities)
        self.opened = ""

    def on_open_url(self, fn):
        self.back = lambda rest: fn("db-key1://2/token?" + rest)

    def open_url(self, url):
        self.opened = url

    def load(self, name):
        return json.loads(self.data[name]) if name in self.data else None

    def save(self, name, value):
        self.data[name] = json.dumps(value)

    def render(self):
        pass


def texts(el):
    props = getattr(el, "props", None) or {}
    out = [props[k] for k in ("title", "text", "label") if props.get(k)]
    for k in getattr(el, "children", None) or []:
        out += texts(k)
    return out


def wait(condition):
    end = time.time() + 10
    while not condition() and time.time() < end:
        time.sleep(0.01)


out = {}
data, change = {}, []
k = CloudAccount(Mock(data), app_keys=KEYS, on_change=lambda: change.append(1))
out["provider"] = [p["id"] for p in k.providers]
out["before"] = [k.connected, k.name, texts(k.card(note="What for"))]
k.connect()
k.finish("wrong")
wait(lambda: k.error)
out["wrong"] = [k.connected, bool(k.error)]
k.finish("mock-code")
wait(lambda: k.connected)
out["connected"] = [k.connected, k.name, texts(k.card(note="What for"))]
k.storage.write("/a.txt", b"x")
k.close()
old = json.loads(data["cloud"])
k = CloudAccount(Mock(data), app_keys=KEYS)
out["restart"] = [k.connected, k.storage.read("/a.txt")[0].decode()]
k.close()
k = CloudAccount(Mock(data), app_keys={"dropbox": "other"})
out["other_id"] = k.connected
k.close()
fresh = {}
k = CloudAccount(Mock(fresh), app_keys=KEYS, previous=old)
out["earlier"] = [k.connected, "cloud" in fresh]
k.disconnect()
k.close()
k = CloudAccount(Mock(fresh), app_keys=KEYS, previous=old)
out["unregistered_stays"] = k.connected
k.close()
out["change"] = len(change)
try:
    CloudAccount(Mock({}), app_keys={})
    out["without_key"] = False
except ValueError as e:
    out["without_key"] = "app key" in str(e)

back = []
a = Mock({}, ["url.open", "url.opened"])
k = CloudAccount(a, app_keys={"dropbox": "key1"})
k.connect()
back.append(["waiting" if any(t.startswith("Allow access") for t in texts(k.card())) else "", "localhost" in a.opened])


def state():
    return parse_qs(urlsplit(a.opened).query)["state"][0]


a.back("code=mock-code&state=foreign")
time.sleep(0.3)
foreign = k.connected or bool(k.error)
a.back("error=access_denied&state=" + state())
wait(lambda: k.error and not k._busy)
back.append([foreign, "not allowed" in (k.error or ""), k.connected])
k.connect()
a.back("code=mock-code&state=" + state())
wait(lambda: k.connected)
back.append([k.connected, bool(k.error)])
k.close()
a = Mock({}, ["url.open", "url.opened"])
k = CloudAccount(a, app_keys={"dropbox": "key1"})
a.back("code=mock-code&state=old")
back.append([k.connected, "closed" in (k.error or "")])
k.close()
out["back"] = back
print(json.dumps(out))
