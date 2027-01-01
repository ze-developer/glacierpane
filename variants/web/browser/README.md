# Template for browser extensions of apps (D-057, D-077)

An app with `autofill: true` can offer its login data in the browser of the desktop too. For that it has a browser
extension **of its own** – with its name, its icon and its ids. Everything that is the same for every such app is here;
there is no extension named Glacierpane.

```
Page (content.js) → background.js → Native Messaging → glacierpane-browser → the app's host → app
```

- `content.js`: finds login fields, shows the suggestions below the field, fills in, colors green.
- `background.js`: talks to the bridge; it takes the address of the page from the browser.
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
2. The same ids in the app: `new App({ …, autofill: true, browserExtension: { firefox: "{…}", chrome: "…" } })`, in
   Python `browser_extension={…}`. The Chrome id follows from the key; the next step names it if it does not match.
3. `just extension path/to/app` → `dist/browser/` of the app: a folder and a `.zip` for each browser. `LICENSE`,
   `NOTICE` and `AUTHORS` of the app and the license of Glacierpane are included.

Installing and publishing: see the README of the app that does it; for Firefox, Mozilla has to sign the `.zip`.

## Testing

```bash
cargo build --bin glacierpane-browser          # in variants/web/src-tauri
node variants/web/dev/browser-test.mjs         # Chromium without a screen, test extension, simulated app
node variants/web/dev/browser-test.mjs path/to/app   # the same with the extension of an app
```
