import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Direction, messageKey, validateMessage } from "../codegen/typescript/src/index.ts";

const lines = readFileSync(new URL("../spec/examples/session.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter((l) => l.trim());

describe("Example messages", () => {
  for (const line of lines) {
    const { dir, msg } = JSON.parse(line) as { dir: Direction; msg: unknown };
    it(`${dir} ${messageKey(msg)}`, () => {
      expect(validateMessage(dir, msg)).toMatchObject({ ok: true });
    });
  }
});

describe("invalid messages", () => {
  it("audio.open needs path or blob, not both", () => {
    expect(validateMessage("app-to-host", { op: "audio.open", id: 1 }).ok).toBe(false);
    expect(validateMessage("app-to-host", { op: "audio.open", id: 1, path: "/a.mp3", blob: "d1-1" }).ok).toBe(false);
    expect(validateMessage("app-to-host", { op: "audio.open", id: 1, blob: "../x" }).ok).toBe(false);
  });

  it("unknown component", () => {
    const r = validateMessage("app-to-host", { op: "window.render", tree: { type: "Blink" } });
    expect(r).toMatchObject({ ok: false, code: "invalid-message", path: "/tree/type" });
  });

  it("unknown prop", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Button", props: { label: "x", css: "color:red" } },
    });
    expect(r).toMatchObject({ ok: false, path: "/tree/props" });
  });

  it("children of a leaf component", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Label", props: { text: "x" }, children: [] },
    });
    expect(r.ok).toBe(false);
  });

  it("CSS in the style is forbidden", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Column", style: { display: "grid" } },
    });
    expect(r).toMatchObject({ ok: false, path: "/tree/style" });
  });

  it("chart with a negative value", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Chart", props: { kind: "pie", items: [{ label: "x", value: -1 }] } },
    });
    expect(r).toMatchObject({ ok: false, path: "/tree/props/items/0/value" });
  });

  it("table cell with an object instead of a value", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Table", props: { columns: [{ id: "a", label: "A" }], rows: [{ id: "r1", cells: { a: { x: 1 } } }] } },
    });
    expect(r).toMatchObject({ ok: false });
  });

  it("Trend: date in the wrong notation", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Trend", props: { xKind: "date", series: [{ id: "a", points: [{ x: "1.7.2028", y: 1 }] }] } },
    });
    expect(r).toMatchObject({ ok: false });
  });

  it("Trend: line with points and a buffer at the same time", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Trend", props: { series: [{ id: "a", points: [], live: { $buffer: "p1" } }] } },
    });
    expect(r).toMatchObject({ ok: false });
  });

  it("Trend: line without points and without a buffer", () => {
    const r = validateMessage("app-to-host", { op: "window.render", tree: { type: "Trend", props: { series: [{ id: "a" }] } } });
    expect(r).toMatchObject({ ok: false });
  });

  it("Trend: buffer name with a path", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Trend", props: { series: [{ id: "a", live: { $buffer: "../etc/passwd" } }] } },
    });
    expect(r).toMatchObject({ ok: false });
  });

  it("Trend: view with width 0", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Trend", props: { series: [], xView: { width: 0, anchor: "end" } } },
    });
    expect(r).toMatchObject({ ok: false });
  });

  it("Trend: the y view cannot follow the end", () => {
    const r = validateMessage("app-to-host", {
      op: "window.render",
      tree: { type: "Trend", props: { series: [], yView: { width: 1, anchor: "end" } } },
    });
    expect(r).toMatchObject({ ok: false });
  });

  it("message in the wrong direction", () => {
    const r = validateMessage("app-to-host", { event: "handler", handler: "h1" });
    expect(r).toMatchObject({ ok: false, code: "unknown-message" });
  });

  it("no op/event/re", () => {
    expect(validateMessage("host-to-app", { hello: 1 })).toMatchObject({ ok: false, code: "invalid-message" });
  });

  it("dataset: group without items", () => {
    const r = validateMessage("app-to-host", { op: "data.set", source: "q", kind: "groups", value: [{ id: "a", title: "A" }] });
    expect(r).toMatchObject({ ok: false, path: "/value/0" });
  });

  it("dataset: ids must be strings", () => {
    const r = validateMessage("app-to-host", { op: "data.set", source: "m", kind: "ids", value: [1] });
    expect(r).toMatchObject({ ok: false, path: "/value/0" });
  });

  it("GroupedList: reference to a dataset with an invalid name", () => {
    const r = validateMessage("app-to-host", { op: "window.render", tree: { type: "GroupedList", props: { groups: { $data: "a b" } } } });
    expect(r.ok).toBe(false);
  });

  it("TextField: readOnly is a boolean", () => {
    const r = validateMessage("app-to-host", { op: "window.render", tree: { type: "TextField", props: { readOnly: "yes" } } });
    expect(r.ok).toBe(false);
  });

  it("context menu: a command needs id and label, a separator only separator", () => {
    const menu = (itemMenu: unknown) => validateMessage("app-to-host", { op: "window.render", tree: { type: "GroupedList", props: { groups: [], itemMenu } } });
    expect(menu([{ id: "a", label: "A" }, { separator: true }])).toMatchObject({ ok: true });
    expect(menu([{ label: "without an id" }]).ok).toBe(false);
    expect(menu([{ separator: true, id: "x" }]).ok).toBe(false);
  });

  it("the file dialog needs an id (reply)", () => {
    const r = validateMessage("app-to-host", { op: "dialog.open", kind: "folder" });
    expect(r.ok).toBe(false);
  });

  it("opening an address: only http(s), with an id", () => {
    // Clipboard (D-054)
    expect(validateMessage("app-to-host", { op: "clipboard.write", id: 1, text: "anna" })).toMatchObject({ ok: true });
    expect(validateMessage("app-to-host", { op: "clipboard.write", id: 1, text: "secret", sensitive: true, clearAfter: 12 })).toMatchObject({ ok: true });
    expect(validateMessage("app-to-host", { op: "clipboard.write", id: 1, text: "x", clearAfter: 0 }).ok).toBe(false);
    expect(validateMessage("app-to-host", { op: "clipboard.write", id: 1 }).ok).toBe(false);
    const url = (u: unknown, id: unknown = 1) => validateMessage("app-to-host", { op: "url.open", id, url: u });
    expect(url("https://www.dropbox.com/oauth2/authorize?x=1")).toMatchObject({ ok: true });
    expect(url("http://localhost:8080/")).toMatchObject({ ok: true });
    expect(url("file:///etc/passwd").ok).toBe(false);
    expect(url("javascript:alert(1)").ok).toBe(false);
    expect(url("https://a b").ok).toBe(false);
    expect(validateMessage("app-to-host", { op: "url.open", url: "https://x" }).ok).toBe(false);
  });

  it("secrets (D-051): name, value, confirmation", () => {
    const on = (m: object) => validateMessage("app-to-host", { id: 1, ...m });
    const prompt = { title: "Unlock", subtitle: "KeeOtter", cancel: "Enter password" };
    expect(on({ op: "secret.check" })).toMatchObject({ ok: true });
    expect(on({ op: "secret.store", name: "master-3f9a", value: "secret", prompt })).toMatchObject({ ok: true });
    expect(on({ op: "secret.load", name: "master-3f9a", prompt: { title: "Unlock" } })).toMatchObject({ ok: true });
    expect(on({ op: "secret.delete", name: "master-3f9a" })).toMatchObject({ ok: true });
    expect(on({ op: "secret.store", name: "a/b", value: "x", prompt }).ok).toBe(false); // name only A–Z, 0–9, . _ -
    expect(on({ op: "secret.store", name: "a", value: "x" }).ok).toBe(false); // not without confirmation
    expect(on({ op: "secret.load", name: "a", prompt: { title: "" } }).ok).toBe(false);
    expect(validateMessage("app-to-host", { op: "secret.check" }).ok).toBe(false); // needs an id
  });

  it("autofill (D-052): request from the host, reply of the app", () => {
    expect(validateMessage("host-to-app", { event: "autofill.request", request: "r1", target: { app: "de.bank.app" }, fields: ["username", "password"] })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "autofill.request", request: "r1", target: { domain: "account.bank.de" }, fields: ["password"] })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "autofill.request", request: "r1", target: { app: "de.bank.app", appName: "My Bank" }, fields: ["password"] })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "autofill.request", request: "r1", target: { app: "de.bank.app", appName: "" }, fields: ["password"] }).ok).toBe(false);
    expect(validateMessage("host-to-app", { event: "autofill.request", request: "r1", target: {}, fields: ["pin"] }).ok).toBe(false);
    // Silent question, offer, choice of an entry (added 2026-12-19)
    expect(validateMessage("host-to-app", { event: "autofill.query", request: "q1", target: { domain: "www.faz.net" }, fields: ["username", "password"] })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "autofill.query", request: "q1", target: {}, fields: ["pin"] }).ok).toBe(false);
    expect(validateMessage("host-to-app", { event: "autofill.request", request: "r2", target: { domain: "www.faz.net" }, fields: ["password"], entry: "e1" })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "autofill.request", request: "r2", target: {}, fields: [], entry: "" }).ok).toBe(false);
    const on = (m: object) => validateMessage("app-to-host", { id: 2, ...m });
    expect(on({ op: "autofill.status" })).toMatchObject({ ok: true });
    expect(on({ op: "autofill.enable" })).toMatchObject({ ok: true });
    expect(on({ op: "autofill.fill", request: "r1", username: "anna", password: "x" })).toMatchObject({ ok: true });
    expect(on({ op: "autofill.cancel", request: "r1" })).toMatchObject({ ok: true });
    expect(on({ op: "autofill.fill", username: "anna" }).ok).toBe(false); // without request
    expect(on({ op: "autofill.offer", request: "q1", entries: [{ id: "e1", title: "FAZ", subtitle: "anna" }] })).toMatchObject({ ok: true });
    expect(on({ op: "autofill.offer", request: "q1", entries: [] })).toMatchObject({ ok: true });
    expect(on({ op: "autofill.offer", request: "q1", entries: [{ id: "e1", title: "FAZ", password: "x" }] }).ok).toBe(false); // no passwords
    expect(on({ op: "autofill.offer", request: "q1" }).ok).toBe(false);
  });

  it("autofill (D-079): kinds, fields and values", () => {
    const ask = (m: object) => validateMessage("host-to-app", { event: "autofill.request", request: "r1", target: { domain: "shop.example.com" }, ...m });
    expect(ask({ kind: "address", fields: ["givenName", "street", "postalCode"] })).toMatchObject({ ok: true });
    expect(ask({ kind: "custom", fields: ["custom:article.no"] })).toMatchObject({ ok: true });
    expect(ask({ kind: "custom", fields: ["custom:"] }).ok).toBe(false);
    expect(ask({ kind: "custom", fields: ["article"] }).ok).toBe(false);
    expect(ask({ kind: "bank", fields: ["username"] }).ok).toBe(false);
    const fill = (values: unknown) => validateMessage("app-to-host", { op: "autofill.fill", id: 1, request: "r1", values });
    expect(fill({ cardNumber: "4111111111111111", "custom:article.no": "7" })).toMatchObject({ ok: true });
    expect(fill({ cardNumber: 4111 }).ok).toBe(false);
    expect(fill({ pin: "1" }).ok).toBe(false);
  });

  it("TextCompare needs left and right, has no children; TextField can have several lines", () => {
    const comparison = (props: unknown, extra: object = {}) => validateMessage("app-to-host", { op: "window.render", tree: { type: "TextCompare", props, ...extra } });
    expect(comparison({ left: "a\n", right: "b\n", base: "c\n", leftTitle: "Yours", rightTitle: "Dropbox" })).toMatchObject({ ok: true });
    expect(comparison({ left: "a" }).ok).toBe(false);
    expect(comparison(undefined).ok).toBe(false);
    expect(comparison({ left: "a", right: "b" }, { children: [] }).ok).toBe(false);
    expect(validateMessage("app-to-host", { op: "window.render", tree: { type: "TextField", props: { multiline: true, value: "x\ny" } } })).toMatchObject({ ok: true });
    expect(validateMessage("app-to-host", { op: "window.render", tree: { type: "TextField", props: { secret: true, revealed: false, value: "secret" } } })).toMatchObject({ ok: true });
    expect(validateMessage("app-to-host", { op: "window.render", tree: { type: "TextField", props: { autoFocus: true } } })).toMatchObject({ ok: true });
    expect(validateMessage("app-to-host", { op: "window.render", tree: { type: "TextField", props: { autoFocus: "yes" } } })).toMatchObject({ ok: false });
    expect(validateMessage("app-to-host", { op: "window.render", tree: { type: "TextField", props: { secret: "yes" } } })).toMatchObject({ ok: false });
  });

  it("Tray: tray.set, tray.select, window.hide (D-055)", () => {
    const on = (m: object) => validateMessage("app-to-host", m);
    expect(on({ op: "tray.set", id: 1, visible: true, tooltip: "KeeOtter", menu: [{ id: "lock", label: "Lock" }, { separator: true }, { id: "quit", label: "Quit", disabled: false }] })).toMatchObject({ ok: true });
    expect(on({ op: "tray.set", visible: false })).toMatchObject({ ok: true });
    expect(on({ op: "tray.set", tooltip: "x" }).ok).toBe(false); // without visible
    expect(on({ op: "tray.set", visible: true, menu: [{ label: "without an id" }] }).ok).toBe(false);
    expect(on({ op: "window.hide" })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "tray.select", id: "lock" })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "tray.select", id: "" }).ok).toBe(false);
  });

  it("Barcode and Image (D-059)", () => {
    const tree = (type: string, props?: object, extra: object = {}) => validateMessage("app-to-host", { op: "window.render", tree: { type, props, ...extra } });
    expect(tree("Barcode", { format: "qr", value: "x", encoding: "latin1", text: "x", bright: true })).toMatchObject({ ok: true });
    expect(tree("Barcode", { format: "qr" }).ok).toBe(false);
    expect(tree("Barcode", { format: "qr", value: "" }).ok).toBe(false);
    expect(tree("Barcode", { format: "PKBarcodeFormatQR", value: "x" }).ok).toBe(false);
    expect(tree("Barcode", { format: "qr", value: "x" }, { children: [] }).ok).toBe(false);
    expect(tree("Image", { path: "/a.png", fit: "cover", bright: true })).toMatchObject({ ok: true });
    expect(tree("Image", { blob: "d1-1", alt: "Logo" })).toMatchObject({ ok: true });
    expect(tree("Image", { blob: "d1-1", path: "/a.png" }).ok).toBe(false);
    expect(tree("Image", {}).ok).toBe(false);
  });

  it("ZoomView and clickable Card (D-061)", () => {
    const tree = (type: string, props?: object) => validateMessage("app-to-host", { op: "window.render", tree: { type, props, children: [{ type: "Label", props: { text: "x" } }] } });
    expect(tree("ZoomView", { zoom: 2, min: 0.5, max: 4, onZoom: { $handler: "h1" }, onClick: { $handler: "h2" } })).toMatchObject({ ok: true });
    expect(tree("ZoomView", { zoom: "fit", max: "fit" })).toMatchObject({ ok: true });
    expect(tree("ZoomView", { max: "large" }).ok).toBe(false);
    expect(tree("ZoomView")).toMatchObject({ ok: true });
    expect(tree("ZoomView", { zoom: 0 }).ok).toBe(false);
    expect(tree("Card", { onClick: { $handler: "h1" } })).toMatchObject({ ok: true });
    expect(tree("Card", { onZoom: { $handler: "h1" } }).ok).toBe(false);
    expect(tree("Column", { onClick: { $handler: "h1" } }).ok).toBe(false);
  });

  it("Column {onSwipe} (D-072)", () => {
    const tree = (type: string, props: object) => validateMessage("app-to-host", { op: "window.render", tree: { type, props } });
    expect(tree("Column", { onSwipe: { $handler: "h1" } })).toMatchObject({ ok: true });
    expect(tree("Column", { onSwipe: "h1" }).ok).toBe(false);
    expect(tree("Row", { onSwipe: { $handler: "h1" } }).ok).toBe(false);
  });

  it("url.opened (D-064)", () => {
    expect(validateMessage("host-to-app", { event: "url.opened", url: "db-abc://2/token?code=1" })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "url.opened", url: "without a scheme" }).ok).toBe(false);
  });

  it("files.open (D-060)", () => {
    expect(validateMessage("host-to-app", { event: "files.open", paths: ["/a.pkpass"] })).toMatchObject({ ok: true });
    expect(validateMessage("host-to-app", { event: "files.open", paths: [] }).ok).toBe(false);
  });

  it("Dialog may have children, Player may not", () => {
    expect(validateMessage("app-to-host", { op: "window.render", tree: { type: "Dialog", children: [] } })).toMatchObject({ ok: true });
    expect(validateMessage("app-to-host", { op: "window.render", tree: { type: "Player", children: [] } }).ok).toBe(false);
  });
});
