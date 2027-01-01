// Script in every page (D-057): finds login fields, shows the suggestions of the running app when a field is tapped
// (entries, plus “<app> …”) and fills in the chosen values. Filled fields get a friendly green color until the user
// changes something.
//
// Only the background (background.js) talks to the app; there are no passwords here before the user has chosen an
// entry.
"use strict";

(() => {
  if (globalThis.__glacierpaneAutofill) return;
  const api = globalThis.browser ?? globalThis.chrome;

  // --- Finding fields ---------------------------------------------------------------------------

  const TEXT = new Set(["", "text", "email", "tel"]);
  const WORDS = /user|login|e-?mail|account|konto|benutzer|anmeld|identifier/i;

  const isInput = (el) => el instanceof HTMLInputElement && !el.disabled && !el.readOnly;
  const isPassword = (el) => isInput(el) && el.type === "password";
  const isText = (el) => isInput(el) && TEXT.has(el.type) && el.getAttribute("role") !== "search";

  function visible(el) {
    if (!el.isConnected) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    // jsdom has no layout: there only the style counts.
    const r = el.getBoundingClientRect();
    return (r.width > 0 && r.height > 0) || typeof navigator === "undefined" || /jsdom/i.test(navigator.userAgent);
  }

  /** Clearly a user name (even without a password field, e.g. a login in two steps)? */
  function certainUser(el) {
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return ac.includes("username") || ac.split(/\s+/).includes("email") || el.type === "email";
  }

  function probableUser(el) {
    const words = [el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].filter(Boolean).join(" ");
    return certainUser(el) || WORDS.test(words);
  }

  /**
   * For the field `focus`: user name and password field of the same login (form, otherwise page). null if it is not
   * a login field.
   */
  function fields(focus) {
    if (!(isText(focus) || isPassword(focus)) || !visible(focus)) return null;
    const area = focus.form ?? focus.ownerDocument;
    const all = [...area.querySelectorAll("input")].filter((el) => (isText(el) || isPassword(el)) && visible(el));
    const passwords = all.filter(isPassword);
    // Prefer the current password over “new password” (form for changing it).
    const password = isPassword(focus) ? focus : (passwords.find((p) => p.autocomplete !== "new-password") ?? passwords[0] ?? null);
    let user = null;
    if (password) {
      const before = all.slice(0, all.indexOf(password)).filter(isText);
      user = (isText(focus) && before.includes(focus) ? focus : null) ?? before.findLast(probableUser) ?? before.at(-1) ?? null;
      // Focus in a text field after the password (e.g. a search): not a login field.
      if (isText(focus) && focus !== user) return null;
    } else {
      if (!certainUser(focus) && !(focus.form && probableUser(focus) && focus.form.querySelector("button, input[type=submit]"))) return null;
      user = focus;
    }
    const kinds = [user && "username", password && "password"].filter(Boolean);
    return { user, password, kinds };
  }

  // --- Filling in ------------------------------------------------------------------------------

  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;

  /** Set a value as if the user typed it (pages with React & co. would not notice otherwise). */
  function set(el, value) {
    el.focus({ preventScroll: true });
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    color(el);
  }

  const COLOR = [
    ["background-color", "#dcfce7"],
    ["color", "#14532d"],
    ["box-shadow", "inset 0 0 0 2px #4ade80"],
    ["transition", "background-color .25s ease"],
  ];

  /** Green until the user changes something (the size of the field stays the same). */
  function color(el) {
    const before = COLOR.map(([k]) => [k, el.style.getPropertyValue(k), el.style.getPropertyPriority(k)]);
    for (const [k, v] of COLOR) el.style.setProperty(k, v, "important");
    const back = (e) => {
      if (!e.isTrusted) return;
      el.removeEventListener("input", back);
      for (const [k, v, p] of before) v ? el.style.setProperty(k, v, p) : el.style.removeProperty(k);
    };
    el.addEventListener("input", back);
  }

  function fill(f, values) {
    if (f.user && typeof values.username === "string" && values.username) set(f.user, values.username);
    if (f.password && typeof values.password === "string" && values.password) set(f.password, values.password);
  }

  globalThis.__glacierpaneAutofill = { fields, fill };
  if (!api?.runtime?.sendMessage) return; // e.g. in the test

  // --- Suggestions -----------------------------------------------------------------------------

  let list = null; // { host, root, field, f }
  let chosen = -1;

  const ask = (m) => api.runtime.sendMessage(m).catch(() => ({ kind: "none" }));

  function close() {
    list?.host.remove();
    list = null;
    chosen = -1;
  }

  const STYLE = `
    :host { all: initial; }
    .list { position: fixed; z-index: 2147483647; min-width: 240px; max-width: 420px; background: #fff; color: #1f2328;
      border: 1px solid #d0d7de; border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.18); padding: 4px; margin: 0;
      font: 14px/1.3 system-ui, sans-serif; list-style: none; }
    @media (prefers-color-scheme: dark) { .list { background: #22272e; color: #e6edf3; border-color: #444c56; } }
    li { display: flex; align-items: center; gap: 10px; padding: 6px 10px; border-radius: 6px; cursor: pointer; }
    li[aria-selected=true], li:hover { background: rgba(31,127,163,.14); }
    img, .symbol { width: 20px; height: 20px; flex: none; border-radius: 4px; }
    .text { display: flex; flex-direction: column; min-width: 0; }
    .title, .below { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .below { font-size: 12px; opacity: .7; }
    .app { border-top: 1px solid rgba(127,127,127,.25); margin-top: 2px; }
  `;

  function show(field, f, offer) {
    close();
    const app = offer.app ?? {};
    const name = app.title || api.runtime.getManifest().name;
    const rows = [
      ...(offer.entries ?? []).map((e) => ({ title: e.title || "–", under: e.subtitle, entry: e.id })),
      { title: `${name} …`, under: offer.entries?.length ? null : "Unlock or choose an entry", entry: null },
    ];
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    const ul = document.createElement("ul");
    ul.className = "list";
    ul.setAttribute("role", "listbox");
    rows.forEach((z, i) => {
      const li = document.createElement("li");
      li.setAttribute("role", "option");
      if (!z.entry) li.className = "app";
      const image = document.createElement(app.icon ? "img" : "span");
      image.className = "symbol";
      if (app.icon) image.src = app.icon;
      const text = document.createElement("span");
      text.className = "text";
      const t = document.createElement("span");
      t.className = "title";
      t.textContent = z.title;
      text.append(t);
      if (z.under) {
        const u = document.createElement("span");
        u.className = "below";
        u.textContent = z.under;
        text.append(u);
      }
      li.append(image, text);
      // mousedown instead of click: otherwise the field loses focus first and the list closes.
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        choose(i);
      });
      ul.append(li);
    });
    root.append(style, ul);
    document.documentElement.append(host);
    list = { host, ul, field, f, rows };
    place();
  }

  function place() {
    if (!list) return;
    const r = list.field.getBoundingClientRect();
    const ul = list.ul;
    ul.style.left = `${Math.max(4, r.left)}px`;
    ul.style.minWidth = `${Math.max(240, r.width)}px`;
    // Preferably above the field: below it the browser draws its own suggestions (saved logins, earlier input), and
    // those are always on top.
    const height = ul.offsetHeight;
    const top = r.top - height - 4;
    ul.style.top = `${top >= 0 ? top : r.bottom + 4}px`;
  }

  function mark(i) {
    if (!list) return;
    chosen = (i + list.rows.length) % list.rows.length;
    [...list.ul.children].forEach((li, j) => li.setAttribute("aria-selected", String(j === chosen)));
  }

  async function choose(i) {
    if (!list) return;
    const { f, rows } = list;
    const z = rows[i];
    close();
    const reply = await ask({ kind: "request", fields: f.kinds, ...(z.entry ? { entry: z.entry } : {}) });
    if (reply?.kind === "fill") fill(f, reply);
  }

  let last = 0;
  async function showOffer(field) {
    const f = fields(field);
    if (!f) return close();
    const nr = ++last;
    const offer = await ask({ kind: "query", fields: f.kinds });
    // Moved elsewhere in the meantime, or no app: show nothing.
    if (nr !== last || document.activeElement !== field || offer?.kind !== "offer") return;
    show(field, f, offer);
  }

  document.addEventListener("focusin", (e) => void showOffer(e.composedPath()[0]), true);
  document.addEventListener(
    "click",
    (e) => {
      const target = e.composedPath()[0];
      if (!list && target === document.activeElement) void showOffer(target);
    },
    true,
  );
  document.addEventListener("focusout", () => setTimeout(() => list && document.activeElement !== list.field && close(), 0), true);
  document.addEventListener(
    "keydown",
    (e) => {
      if (!list || e.composedPath()[0] !== list.field) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        mark(chosen + (e.key === "ArrowDown" ? 1 : -1));
      } else if (e.key === "Enter" && chosen >= 0) {
        e.preventDefault();
        void choose(chosen);
      } else if (e.key === "Escape") {
        close();
      } else if (e.key.length === 1) {
        close(); // the user is typing
      }
    },
    true,
  );
  addEventListener("scroll", place, true);
  addEventListener("resize", place);
})();
