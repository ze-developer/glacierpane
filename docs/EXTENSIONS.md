# Glacierpane extensions

State: **plan** (D-078, draft). Nothing of it is built yet except what the first row of the next table describes. Not to
be confused with *browser extensions* of apps (D-077).

A Glacierpane extension adds building blocks that are not in Glacierpane: a gauge, a map, a seating plan, a theme. It can
stay private – in the repository of an app or a company – or be published like any other package. An app uses Glacierpane
and any number of extensions.

## 1. What already works, and what is missing

| You want | Way | Today |
|---|---|---|
| A reusable part made of existing components (e.g. an address form) | a function that returns components, in a normal package of your language | ✔ works |
| Something on the computer of the app (reading a device, a format, computing) | a library: a program with a thin wrapper per language (D-020) | ✔ works on the desktop; own programs are not yet packaged for apps outside Glacierpane |
| **A new component that draws and reacts itself** | an extension with a host part | missing – the subject of this plan |
| A theme (colors, spacing, rounding) | an extension with only tokens | `theme.set` works; passing on as a package is missing |
| A new function of the system in the host (e.g. Bluetooth, a new kind of window) | – | not planned for the first version; on the desktop a library can do it |

Whoever finds something that every app needs should propose it for Glacierpane. Nobody has to.

## 2. What an extension consists of

```
acme-charts/
├─ extension.json     id, version, components with their props and events
├─ host/web.js        draws the components; one file, everything it needs is inside
├─ typescript/        typed builders, package for npm        ┐ generated from extension.json,
└─ python/            typed builders, package for PyPI       ┘ only the languages you need
```

```json
{
  "id": "com.acme.charts",
  "version": "1.4.0",
  "api": 1,
  "host": { "web": "host/web.js" },
  "components": {
    "Gauge": {
      "description": "Round gauge with a needle",
      "props": {
        "value": { "type": "number" },
        "max": { "type": "number", "default": 100 }
      },
      "events": { "onPick": { "value": { "type": "number" } } }
    }
  },
  "tokens": { "needle": { "default": { "$token": "accent" } } }
}
```

The app just imports it; there is no list of extensions to maintain:

```ts
import { App, Column, Label } from "glacierpane";
import { Gauge } from "acme-charts";

app.window(() => Column(Label("Pressure"), Gauge({ value: 42, onPick: (v) => … })));
```

The host part knows neither React nor other insides of the host, only a narrow interface:

```ts
import { defineComponents } from "@glacierpane/extension";

export default defineComponents({
  Gauge: (root, host) => {
    // root: an empty area of its own · host: everything an extension may use
    const needle = document.createElement("div");
    root.append(needle);
    return {
      update: (props) => { needle.style.rotate = `${(props.value / props.max) * 180}deg`; },
      destroy: () => {},
    };
  },
});
```

`host` offers: trigger an event, values of tokens and a message when they change, images and datasets of the app, buffers,
and whether the user wants little motion. Components of Glacierpane as children of an extension component are drawn by the
host, in the place the extension names.

## 3. Names: why there can be no conflicts

**Every extension has an id from a domain or an account its author owns** (`com.acme.charts`,
`io.github.someone.maps`) – the same rule as for apps. No central list is needed. **Everything an extension brings along
carries this id**, and the SDK puts it in front by itself; app developers only see `Gauge`.

| What | Name of Glacierpane | Name of an extension |
|---|---|---|
| Component | `Table` | `com.acme.charts@1/Gauge` |
| Token | `accent` | `com.acme.charts@1/needle` |
| Command, dataset, icon | `file.save` | `com.acme.charts@1/reset` |
| Program of a library | `glacierpane-audio` | `com.acme.charts.reader` |
| Files of the extension | folder of the app | `extensions/com.acme.charts/` in it |

- **Against future versions of Glacierpane:** names of Glacierpane never contain a `/`, names of extensions always do. If
  Glacierpane gets a `Gauge` of its own one day, both exist side by side; in the code the import says which one is meant.
  Ids beginning with `eu.glacierpane.` are reserved.
- **Between extensions:** two different `Gauge` have different ids. In the code each comes from its own package; with equal
  names one is renamed while importing (`import { Gauge as MapGauge } …`).
- **Between versions of the same extension:** the number after `@` is its main version. If an app needs extension A in
  version 1 and another extension needs A in version 2, both run. Within one main version the newest counts.
- **Names of packages** on npm and PyPI are given by these services. Recommendation: company or author in front
  (`acme-charts`, in Python `acme_charts`). `glacierpane-…` stays for Glacierpane itself, so that everyone sees what comes
  from whom. Two Python packages with the same module name cannot be installed together; the name of the author prevents
  that.

**Style and code cannot get in each other's way either:**
- Each component draws into an area of its own (shadow DOM in the variant `web`): its styles do not reach out, styles of
  the host and of others do not reach in. Tokens do reach in, so that it fits the theme.
- Everything an extension uses is inside its file. Two extensions may use different versions of the same package.
- Extensions register nothing globally (no elements, no global names) and see nothing of each other.

## 4. Living with future versions of Glacierpane

- **The interface for extensions has a number of its own** (`"api": 1`), independent of the version of Glacierpane. It
  only grows. If something has to go, there is `api` 2, and the host supports 1 for at least another year.
- **The interface is small on purpose.** Insides – React, class names, the structure of the page – are not reachable and so
  can change at any time without breaking an extension.
- **Existing components cannot be changed from outside** (no extra property for `Table`): that is where conflicts between
  extensions and new versions would come from. Build a component of your own or propose the change.
- **Checked early, with a clear message:** when building the package, the packager checks whether `api` and host variant
  fit and names extension and version if not. At runtime a faulty extension shows a placeholder in its place and reports
  an `error`; the app keeps running.
- **Test for authors:** `glacierpane check-extension` checks names, props, both themes and that nothing moves on hover
  (“Calm layout”, `DESIGN.md`) – also against a new version before it is released.

## 5. How it gets into the app

- The builders register `extension.json` when they are imported. When starting, the SDK passes the files to the host as a
  start option, like the app id – not as a message, so a message can never load code.
- The finished host loads `host/web.js`; **nobody has to build the host**. Nothing is ever loaded from the network.
- The packager puts the host parts, and programs of the extension, into the package. On Android and in the browser
  (`web-standalone`) they are built into the page.
- `hello` of the host names the loaded extensions. Another variant (later e.g. Qt) needs a host part of its own; if it is
  missing, the component is `unsupported`, as always (D-015). Props and events are the same in all variants.

## 6. Private and published

- **Private:** a folder next to the app or a package in a private registry. Apache-2.0 demands no publication; the license
  of the extension is up to its author. Nothing is reported anywhere.
- **Published:** as an ordinary package on npm/PyPI with the keyword `glacierpane-extension`, so that it can be found.
- **License of the app:** an app under the GPL can only be passed on with extensions whose license allows that.
- **Trust:** the host part runs in the window of the app with the same rights as the host. That is no more than any other
  package an app includes, but it is not a sandbox: only use extensions you trust.

## 7. Steps

1. **Try out the risky part:** the finished host loads a file from outside, on Linux, Windows and Android. Everything else
   depends on it.
2. Specification: names with `/`, `extension.json` with a schema, `extensions` in `hello`, error `extension`.
3. Variant `web`: loading, area of its own, the interface `api` 1, placeholder on errors; also in the development host,
   `web-standalone` and Android.
4. Both SDKs: registration, prefixes, `Extension` for elements without generated builders; then the generator for builders.
5. Packager: host parts and programs of extensions.
6. Two sample extensions in `examples/`, which on purpose use the same names for components, tokens, styles and datasets,
   plus one in two main versions. The conformance tests check that they do not get in each other's way.
7. Template for a new extension, `check-extension`, documentation for authors.

Until then the rule in section 3 already holds: no name of Glacierpane contains a `/`.

## 8. Rejected

- **Names without an id, first come first served** – the first conflict comes with the first popular name.
- **A central list of names** – somebody has to run it, and private extensions would have to register.
- **Building the host anew per app** – every app developer would need Rust and many minutes (against D-018).
- **Writing components in React of the host** – every update of React in Glacierpane would break extensions.
- **Each component in an iframe of its own** – safer, but sizes, keyboard, focus and dragging do not work properly across
  the border, and many components become slow.
