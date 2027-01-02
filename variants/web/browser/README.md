# Template for browser extensions of apps (D-057, D-077)

An app with `autofill` can offer its data in the browser of the desktop too. For that it has a browser
extension **of its own** – with its name, its icon and its ids. Everything that is the same for every such app is here;
there is no extension named Glacierpane.

```
Page (content.js) → background.js → Native Messaging → glacierpane-browser → the app's host → app
```

- `content.js`: finds the fields of the kinds the app has chosen, shows the suggestions next to the field, fills in, colors
  green. Always after a choice in the list, and only visible fields.
- `background.js`: talks to the bridge; it takes the address of the page from the browser. Pages have to be encrypted
  or on the same computer.
- `manifest.json`: what all have in common, with the browser-specific details under `firefox`/`chrome`.
- The host registers the bridge (`src-tauri/src/bin/glacierpane-browser.rs`) under the id of the app as soon as the app
  starts (`src-tauri/src/browser.rs`). The bridge only connects an extension to its own app.

## An extension for your app

1. `browser/manifest.json` in the folder of the app:

   ```json
   {
     "name": "My App",
     "version": "0.1.0",
     "description": "Fills in usernames and passwords from My App.",
     "firefox": { "browser_specific_settings": { "gecko": {
       "id": "{a new uuid}", "strict_min_version": "140.0",
       "data_collection_permissions": { "required": ["none"] } } } },
     "chrome": { "key": "public key, base64" }
   }
   ```

   Next to it `icons/32.png` and `icons/128.png`, the icon of the app. Leave out `firefox` or `chrome` if you do not want the extension for that browser. New uuid: `uuidgen`; new key:
   `openssl genrsa 2048 | openssl rsa -pubout -outform DER | base64 -w0`.
2. The same ids in the app: `new App({ …, autofill: ["login"], browserExtension: { firefox: "{…}", chrome: "…" } })`, in
   Python `browser_extension={…}`. The Chrome id follows from the key; the next step names it if it does not match.
3. Only for fields of your own (kind `custom`): `browser/fields.js`, see below.
4. `just extension path/to/app` → `dist/browser/` of the app: a folder and a `.zip` for each browser. `LICENSE`,
   `NOTICE` and `AUTHORS` of the app and the license of Glacierpane are included.

Installing and publishing: see the README of the app that does it; for Firefox, Mozilla has to sign the `.zip`.

The kinds of data are built in. After changing `autofill` in the app build the extension again.

## Fields of your own

`browser/fields.js` decides which fields of which pages the app can fill in, besides the built-in kinds:

```js
globalThis.glacierpaneFields = (field) =>
  location.hostname === "stock.example.com" && field.name === "article" ? { article: field } : null;
```

It is called with the field the user is in and returns the fields that belong together by name (letters, digits, `.`, `_`,
`-`), or `null`. The app gets them as `custom:article`. It needs `"custom"` in `autofill` of the app; the build stops if only
one of the two is there.

**Before publishing read [`docs/AUTOFILL.md`](../../../docs/AUTOFILL.md):** the extension handles personal data, and your app is
responsible for it getting only to where it belongs.

## Testing

```bash
cargo build --bin glacierpane-browser          # in variants/web/src-tauri
node variants/web/dev/browser-test.mjs         # Chromium without a screen, test extension, simulated app
node variants/web/dev/browser-test.mjs path/to/app   # the same with the extension of an app
```
