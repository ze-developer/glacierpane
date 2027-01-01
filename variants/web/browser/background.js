// Background of an app's browser extension (D-057, D-077): talks via Native Messaging to the bridge
// `glacierpane-browser`, which reaches the running app. dev/browser.mjs replaces the two names.
//
// It takes the address of the page from the browser (`sender.url`), not from the script in the page – that is why a
// page only gets entries meant for itself (like `target` on Android, D-052).
"use strict";

const api = globalThis.browser ?? globalThis.chrome;
const NAME = "__NATIVE_NAME__";
const APP = "__APP_ID__";

let port = null;
let nr = 0;
const waiting = new Map();

function connect() {
  port = api.runtime.connectNative(NAME);
  port.onMessage.addListener((m) => {
    const done = waiting.get(m.nr);
    if (!done) return;
    waiting.delete(m.nr);
    done(m);
  });
  port.onDisconnect.addListener(() => {
    // The bridge is missing (no app with autofill was ever started) or has ended.
    port = null;
    for (const done of waiting.values()) done({ kind: "none" });
    waiting.clear();
  });
}

function send(message) {
  if (!port) connect();
  const n = ++nr;
  return new Promise((done) => {
    waiting.set(n, done);
    try {
      port.postMessage({ ...message, app: APP, nr: n });
    } catch {
      waiting.delete(n);
      done({ kind: "none" });
    }
  });
}

const FIELDS = new Set(["username", "password"]);

async function edit(m, sender) {
  if (!sender.tab || !sender.url) return { kind: "none" };
  let domain;
  try {
    const u = new URL(sender.url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return { kind: "none" };
    domain = u.hostname;
  } catch {
    return { kind: "none" };
  }
  const fields = (Array.isArray(m.fields) ? m.fields : []).filter((f) => FIELDS.has(f)).slice(0, 2);
  if (m.kind === "query") return send({ kind: "query", domain, fields });
  if (m.kind === "request") return send({ kind: "request", domain, fields, ...(typeof m.entry === "string" && m.entry ? { entry: m.entry } : {}) });
  return { kind: "none" };
}

api.runtime.onMessage.addListener((m, sender, answer) => {
  edit(m, sender).then(answer, () => answer({ kind: "none" }));
  return true; // The reply comes later (Chrome)
});
