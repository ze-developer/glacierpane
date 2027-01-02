// Script in every page (D-057, D-079): finds fields of the kinds the app has chosen, shows the suggestions of the running
// app when a field is tapped (entries, plus “<app> …”) and fills in the values of the entry the user chooses. Filled fields get a friendly green color until the user
// changes something.
//
// Only the background (background.js) talks to the app; there are no values here before the user has chosen an
// entry. Only fields the user can see are filled in.
"use strict";

(() => {
  if (globalThis.__glacierpaneAutofill) return;
  const api = globalThis.browser ?? globalThis.chrome;

  // --- Finding fields ---------------------------------------------------------------------------

  // The kinds of data the app has chosen (`autofill` in App(…), D-079); dev/browser.mjs puts them in.
  const KINDS = "__AUTOFILL_KINDS__";
  const wanted = (kind) => KINDS.startsWith("__") || KINDS.split(",").includes(kind);

  const TEXT = new Set(["", "text", "email", "tel"]);
  const WORDS = /user|login|e-?mail|account|konto|benutzer|anmeld|identifier/i;

  const isInput = (el) => el instanceof HTMLInputElement && !el.disabled && !el.readOnly;
  const isPassword = (el) => isInput(el) && el.type === "password";
  const isText = (el) => isInput(el) && TEXT.has(el.type) && el.getAttribute("role") !== "search";
  const isArea = (el) => el instanceof HTMLTextAreaElement && !el.disabled && !el.readOnly;
  /** Everything that can be filled in at all: text, number, password, several lines. */
  const isField = (el) => isText(el) || isPassword(el) || isArea(el) || (isInput(el) && el.type === "number");

  const parentOf = (el) => el.assignedSlot ?? el.parentElement ?? el.getRootNode().host ?? null;

  /** Can the user see the field (also: not transparent, not outside of the page)? */
  function visible(el) {
    if (!el.isConnected) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility !== "visible" || st.clipPath?.startsWith("inset(100%")) return false;
    let opacity = 1;
    for (let p = el; p; p = parentOf(p)) {
      const o = Number.parseFloat(getComputedStyle(p).opacity);
      if (!Number.isNaN(o)) opacity *= o;
    }
    if (opacity < 0.5) return false;
    // jsdom has no layout: there only the style counts.
    if (typeof navigator === "undefined" || /jsdom/i.test(navigator.userAgent)) return true;
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8 && r.right + scrollX > 0 && r.bottom + scrollY > 0;
  }

  // Values of `autocomplete` (HTML standard) → field of the protocol.
  const TOKENS = {
    "one-time-code": "oneTimeCode",
    name: "name", "given-name": "givenName", "family-name": "familyName", organization: "organization",
    email: "email", tel: "phone", "tel-national": "phone",
    "street-address": "street", "address-line1": "street", "address-line2": "street2",
    "postal-code": "postalCode", "address-level2": "city", "address-level1": "region", country: "country", "country-name": "country",
    "cc-number": "cardNumber", "cc-name": "cardHolder", "cc-exp": "cardExpiry", "cc-exp-month": "cardExpiryMonth", "cc-exp-year": "cardExpiryYear", "cc-csc": "cardCode",
  };
  // Without `autocomplete`: name, id, placeholder and label. The first match counts.
  const NAMES = [
    ["cardCode", /cvc|cvv|security.?code|card.?code/i],
    ["cardNumber", /(?:card|cc).?(?:number|num|no)\b|kartennummer/i],
    ["cardHolder", /card.?holder|name.?on.?card|cc.?name|karteninhaber/i],
    ["cardExpiryMonth", /exp.{0,8}month/i],
    ["cardExpiryYear", /exp.{0,8}year/i],
    ["cardExpiry", /(?:card|cc).?exp|expir|ablaufdatum/i],
    ["oneTimeCode", /one.?time|\botp\b|totp|2fa|verification.?code|einmalcode/i],
    ["givenName", /(?:first|given).?name|vorname/i],
    ["familyName", /(?:last|family).?name|surname|nachname/i],
    ["organization", /company|organi[sz]ation|firma/i],
    ["email", /e-?mail/i],
    ["phone", /phone|mobile|telefon/i],
    ["postalCode", /post(?:al)?.?code|\bzip|postleitzahl|\bplz\b/i],
    ["street2", /address.?(?:line)?.?2/i],
    ["street", /street|address.?(?:line)?.?1|stra(?:ss|\u00df)e/i],
    ["city", /\bcity|\btown\b|wohnort/i],
    ["region", /\bregion|\bprovince|bundesland/i],
    ["country", /\bcountry/i],
    ["name", /full.?name|your.?name/i],
  ];
  const kindOf = (name) => (name === "oneTimeCode" ? "code" : name.startsWith("card") ? "card" : "address");

  /** Field of the protocol (without login): {name, certain} – `certain`: the page says so itself. */
  function classify(el) {
    if (!isField(el)) return null;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    for (const token of ac) if (Object.hasOwn(TOKENS, token)) return { name: TOKENS[token], certain: true };
    if (isPassword(el) && !/cvc|cvv/i.test(`${el.name} ${el.id}`)) return null;
    const words = [el.name, el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label"), el.labels?.[0]?.textContent].filter(Boolean).join(" ").slice(0, 300);
    const name = NAMES.find(([, r]) => r.test(words))?.[0] ?? { email: "email", tel: "phone" }[el.type];
    return name ? { name, certain: false } : null;
  }

  const areaOf = (el) => el.form ?? el.ownerDocument;
  const inArea = (el) => [...areaOf(el).querySelectorAll("input, textarea")].filter((x) => isField(x) && visible(x));

  /** Code, card or address: the visible fields of the same kind in the form. */
  function others(focus) {
    const own = classify(focus);
    if (!own || !wanted(kindOf(own.name))) return null;
    const kind = kindOf(own.name);
    const found = {};
    for (const el of inArea(focus)) {
      const c = el === focus ? own : classify(el);
      if (c && kindOf(c.name) === kind && (el === focus || !found[c.name])) found[c.name] = el;
    }
    // A single word is not enough: a field called “city” alone may be a search.
    const enough = kind === "address" ? Object.keys(found).length >= 2 : kind === "card" ? own.certain || "cardNumber" in found : true;
    return enough ? { kind, fields: found } : null;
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

  /** User name and password field of the same login (form, otherwise page). */
  function login(focus, onlyWithPassword) {
    if (!wanted("login") || !(isText(focus) || isPassword(focus))) return null;
    const all = inArea(focus).filter((el) => isText(el) || isPassword(el));
    const passwords = all.filter((el) => isPassword(el) && !classify(el));
    if (isPassword(focus) && !passwords.includes(focus)) return null;
    // Prefer the current password over “new password” (form for changing it).
    const password = isPassword(focus) ? focus : (passwords.find((p) => p.autocomplete !== "new-password") ?? passwords[0] ?? null);
    let user = null;
    if (password) {
      const before = all.slice(0, all.indexOf(password)).filter(isText);
      user = (isText(focus) && before.includes(focus) ? focus : null) ?? before.findLast(probableUser) ?? before.at(-1) ?? null;
      // Focus in a text field after the password (e.g. a search): not a login field.
      if (isText(focus) && focus !== user) return null;
    } else {
      if (onlyWithPassword) return null;
      if (!certainUser(focus) && !(focus.form && probableUser(focus) && focus.form.querySelector("button, input[type=submit]"))) return null;
      user = focus;
    }
    return { kind: "login", fields: { ...(user ? { username: user } : {}), ...(password ? { password } : {}) } };
  }

  /** Fields that the app's own file `browser/fields.js` names (`glacierpaneFields`, see README.md). */
  function custom(focus) {
    const find = globalThis.glacierpaneFields;
    if (typeof find !== "function" || !wanted("custom")) return null;
    let named;
    try {
      named = find(focus);
    } catch (e) {
      console.error("glacierpaneFields:", e);
      return null;
    }
    const found = {};
    for (const [name, el] of Object.entries(named ?? {})) {
      if (/^[A-Za-z0-9._-]{1,64}$/.test(name) && isField(el) && visible(el)) found[`custom:${name}`] = el;
    }
    return Object.values(found).includes(focus) ? { kind: "custom", fields: found } : null;
  }

  /** What belongs to the field `focus`: {kind, fields: {name: element}}. null if the app has nothing to do with it. */
  function fields(focus) {
    if (!isField(focus) || !visible(focus)) return null;
    const own = custom(focus);
    if (own) return own;
    const c = classify(focus);
    // An e-mail field can belong to a login or to an address: next to a password it is the login.
    if (c && c.name !== "email") {
      const o = others(focus);
      if (o || c.certain) return o;
    }
    return login(focus, true) ?? others(focus) ?? login(focus, false);
  }

  // --- Filling in ------------------------------------------------------------------------------

  const setterOf = (el) => Object.getOwnPropertyDescriptor(isArea(el) ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set;

  /** Set a value as if the user typed it (pages with React & co. would not notice otherwise). */
  function set(el, value) {
    el.focus({ preventScroll: true });
    setterOf(el).call(el, value);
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

  /** Fill in what belongs to the request and is (still) visible. */
  function fill(f, values) {
    for (const [name, el] of Object.entries(f.fields)) {
      const value = values?.[name];
      if (typeof value === "string" && value && isField(el) && visible(el)) set(el, value);
    }
  }

  globalThis.__glacierpaneAutofill = { fields, fill };
  if (!api?.runtime?.sendMessage) return; // e.g. in the test

  // --- Suggestions -----------------------------------------------------------------------------

  let list = null; // { host, ul, home, field, f, rows, since, … }
  let chosen = -1;
  /** The list has to be visible for this long before a choice counts (ms). */
  const DELAY = 500;

  const ask = (m) => api.runtime.sendMessage(m).catch(() => ({ kind: "none" }));

  function close() {
    if (!list) return;
    clearInterval(list.timer);
    list.sight?.disconnect();
    list.changes.disconnect();
    list.host.remove();
    list = null;
    chosen = -1;
  }

  const STYLE = `
    .list { box-sizing: border-box; max-width: 420px; background: #fff; color: #1f2328;
      border: 1px solid #d0d7de; border-radius: 8px; padding: 4px; margin: 0;
      font: 14px/1.3 system-ui, sans-serif; list-style: none; }
    @media (prefers-color-scheme: dark) { .list { background: #22272e; color: #e6edf3; border-color: #444c56; } }
    li { display: flex; align-items: center; gap: 10px; padding: 6px 10px; border-radius: 6px; cursor: pointer; }
    li[aria-selected=true], li[role=option]:hover { background: rgba(31,127,163,.14); }
    img, .symbol { width: 20px; height: 20px; flex: none; border-radius: 4px; }
    .text { display: flex; flex-direction: column; min-width: 0; }
    .title, .below { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .below { font-size: 12px; opacity: .7; }
    .app { border-top: 1px solid rgba(127,127,127,.25); margin-top: 2px; }
    .note { cursor: default; font-size: 12px; white-space: normal; }
  `;

  // What the user reads about the fields that will be filled in.
  const LABELS = {
    oneTimeCode: "code", givenName: "first name", familyName: "last name", postalCode: "postal code", street2: "address line 2",
    cardNumber: "card number", cardHolder: "card holder", cardExpiry: "expiry date", cardExpiryMonth: "expiry month", cardExpiryYear: "expiry year", cardCode: "security code",
  };
  const label = (name) => LABELS[name] ?? name.replace(/^custom:/, "");

  /** Inline and `!important`: the styles of the page do not apply to the list. */
  const style = (el, rules) => {
    for (const [k, v] of Object.entries(rules)) el.style.setProperty(k, v, "important");
  };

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
    const sheet = document.createElement("style");
    sheet.textContent = STYLE;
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
        if (e.isTrusted) choose(i);
      });
      ul.append(li);
    });
    if (f.kind !== "login") {
      const note = document.createElement("li");
      note.className = "app note";
      note.setAttribute("role", "note");
      note.textContent = `Fills in on ${location.hostname}: ${Object.keys(f.fields).map(label).join(", ")}`;
      note.addEventListener("mousedown", (e) => e.preventDefault());
      ul.append(note);
    }
    root.append(sheet, ul);
    style(host, { all: "initial", display: "block", position: "fixed", inset: "auto", margin: "0", padding: "0", border: "0", overflow: "visible", "z-index": "2147483647", "color-scheme": "light dark" });
    // In the top layer, above everything of the page. While a modal dialog is open only its content can be used.
    host.setAttribute("popover", "manual");
    let home = document.documentElement;
    for (let p = field; p; p = parentOf(p)) {
      if (p.matches("dialog:modal")) {
        home = p;
        break;
      }
    }
    home.append(host);
    host.showPopover();
    const now = { host, ul, home, field, f, rows, above: onTop(), since: null, clear: true, start: performance.now() };
    list = now;
    place();
    // Nobody but this script changes the list.
    now.changes = new MutationObserver(() => list === now && close());
    now.changes.observe(host, { attributes: true });
    // Chrome browsers say themselves whether something covers an element.
    if (typeof IntersectionObserverEntry !== "undefined" && "isVisible" in IntersectionObserverEntry.prototype) {
      now.clear = false;
      now.sight = new IntersectionObserver(
        (seen) => {
          now.clear = seen.at(-1).isVisible;
          if (list === now) check();
        },
        { threshold: [0, 0.5, 1], trackVisibility: true, delay: 100 },
      );
      now.sight.observe(ul);
    }
    now.timer = setInterval(check, 100);
    check();
  }

  /** Other elements in the top layer (popovers, modal dialogs, full screen). */
  const onTop = () => [...document.querySelectorAll(":popover-open, :modal, :fullscreen")].filter((el) => el !== list?.host);

  /** Is the list in front of the user as it was drawn: in its place, opaque, not covered? */
  function exposed() {
    const { host, home, ul, above, clear } = list;
    if (!clear || !host.isConnected || host.parentNode !== home || !host.matches(":popover-open")) return false;
    if (onTop().some((el) => el !== host && !above.includes(el))) return false;
    const st = getComputedStyle(host);
    if (st.opacity !== "1" || st.visibility !== "visible" || st.pointerEvents === "none") return false;
    for (const k of ["filter", "transform", "translate", "scale", "rotate", "clipPath", "maskImage"]) if (st[k] && st[k] !== "none") return false;
    if (st.mixBlendMode !== "normal") return false;
    const r = ul.getBoundingClientRect();
    const tree = host.getRootNode();
    return [...ul.children].every((li) => {
      const z = li.getBoundingClientRect();
      // Rows outside of the window cannot be chosen with the mouse anyway.
      const y = z.top + z.height / 2;
      if (y < 0 || y >= innerHeight) return true;
      return [r.left + 8, r.left + r.width / 2, r.right - 8].every((x) => x < 0 || x >= innerWidth || tree.elementFromPoint(x, y) === host);
    });
  }

  /** Runs while the list is open: remembers since when it has been visible; closes it if it stays hidden. */
  function check() {
    if (!list) return;
    const now = performance.now();
    if (exposed() && visible(list.field)) list.since ??= now;
    else {
      const was = list.since;
      list.since = null;
      if (was !== null || now - list.start > 1500) close();
    }
  }

  function place() {
    if (!list) return;
    const r = list.field.getBoundingClientRect();
    const { host, ul } = list;
    ul.style.minWidth = `${Math.min(420, Math.max(240, r.width))}px`;
    // Preferably above the field: below it the browser draws its own suggestions (saved logins, earlier input), and
    // those are always on top.
    const top = r.top - ul.offsetHeight - 4;
    style(host, { left: `${Math.max(4, r.left)}px`, top: `${top >= 0 ? top : r.bottom + 4}px` });
    list.changes?.takeRecords();
  }

  function mark(i) {
    if (!list) return;
    chosen = (i + list.rows.length) % list.rows.length;
    [...list.ul.children].forEach((li, j) => li.setAttribute("aria-selected", String(j === chosen)));
  }

  async function choose(i) {
    check();
    // Too early: the user cannot have read the list yet.
    if (!list || list.since === null || performance.now() - list.since < DELAY) return;
    const { f, rows } = list;
    const z = rows[i];
    close();
    const reply = await ask({ kind: "request", data: f.kind, fields: Object.keys(f.fields), ...(z.entry ? { entry: z.entry } : {}) });
    if (reply?.kind === "fill") fill(f, reply.values);
  }

  let last = 0;
  async function showOffer(field) {
    const f = fields(field);
    if (!f) return close();
    const nr = ++last;
    const offer = await ask({ kind: "query", data: f.kind, fields: Object.keys(f.fields) });
    // Moved elsewhere in the meantime, or no app: show nothing.
    if (nr !== last || focused() !== field || offer?.kind !== "offer") return;
    show(field, f, offer);
  }

  /** The field with the focus, also inside of open shadow roots. */
  function focused() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  document.addEventListener("focusin", (e) => void showOffer(e.composedPath()[0]), true);
  document.addEventListener(
    "click",
    (e) => {
      const target = e.composedPath()[0];
      if (!list && target === focused()) void showOffer(target);
    },
    true,
  );
  document.addEventListener("focusout", () => setTimeout(() => list && focused() !== list.field && close(), 0), true);
  document.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted || !list || e.composedPath()[0] !== list.field) return;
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
