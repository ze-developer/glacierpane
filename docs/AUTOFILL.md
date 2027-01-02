# Autofill: what an app has to take care of

An app can fill in fields of other apps and of web pages: on Android through the autofill of the system, on the desktop
through a browser extension of its own. Decisions: D-052, D-057, D-077, D-079. Messages: [`DESIGN.md`](DESIGN.md),
section “Autofill”. Building the extension: [`variants/web/browser/README.md`](../variants/web/browser/README.md).

## Choosing the kinds of data

Name only what the app really offers. It gets no requests for anything else.

```python
app = App(id="com.example.wallet", name="Wallet", autofill=["login", "card"])
```
```ts
const app = new App({ id: "com.example.wallet", name: "Wallet", autofill: ["login", "card"] });
```

| Kind | Fields |
|---|---|
| `login` | `username`, `password` |
| `code` | `oneTimeCode` |
| `address` | `name`, `givenName`, `familyName`, `organization`, `email`, `phone`, `street`, `street2`, `postalCode`, `city`, `region`, `country` |
| `card` | `cardNumber`, `cardHolder`, `cardExpiry` (“MM/YY”), `cardExpiryMonth`, `cardExpiryYear`, `cardCode` |
| `custom` | `custom:<name>` – fields that the app's browser extension finds itself (only in the browser) |

Pages have to be encrypted (`https`) or on the same computer. Unencrypted pages get nothing, also not in the home network,
e.g. the page of a router.

`autofill: true` is the same as `["login"]`. Only text fields are filled in, no selection lists.

## Answering

1. `onAutofillQuery`: the user is in a matching field. Quickly return the names of matching entries, without values. If the
   app is locked: nothing.
2. `onAutofill`: the user has chosen an entry (`entry`) or the app itself. Answer with `autofillFill(request, values)` or
   `autofillCancel(request)`. Only fields named in `fields` are filled in.

```ts
app.onAutofill(async ({ request, target, kind, entry }) => {
  const e = find(entry, target, kind);
  if (!e) return app.autofillCancel(request);
  await app.autofillFill(request, { cardNumber: e.number, cardExpiry: e.expiry });
});
```

## Your responsibility

Passwords, cards and addresses must never get into the wrong hands. The framework finds the fields and shows the list;
**which data goes where is decided by your app alone.**

- **Match exactly.** Offer a login only for the page (`target.domain`) or app (`target.app`) it was saved for. Compare
  whole host names; if subdomains should count too, compare at the dot and never with “contains”. `target.appName` is only
  for showing.
- **Addresses and cards belong to no page.** Show the user where the data goes. Ask in the window of your app
  (`confirm`) before a page gets a card for the first time, and offer the security code only after that.
- **Names in the list are visible.** Put no secrets into `title` and `subtitle`; for a card the last four digits are enough.
- **Lock.** Name no entries and give out no values while the app is locked. Lock after some time without use.
- **Store safely.** Encrypt personal data on the disk. `app.save` stores plain text and is not meant for it. Write no
  values into logs or error messages.
- **Ask for little.** Choose only the kinds you need, and fill in only what the user has chosen.

## Fields of your own in the browser

With the kind `custom` the extension of your app has a file `browser/fields.js`. It decides alone which fields can be filled
in:

```js
// Called with the field the user is in. Return the fields that belong together, by name – or null.
globalThis.glacierpaneFields = (field) => {
  if (location.hostname !== "stock.example.com" || field.name !== "article") return null;
  return { article: field, amount: field.form.elements.amount };
};
```

The app gets `custom:article` and `custom:amount` and answers with values under the same names. Everything else is as with
the other kinds: the user always chooses in the list; only visible text, number, password and multi-line fields are filled
in.

- Check the page first (`location.hostname`), then the field. Recognize as few pages and fields as possible.
- The file runs in every page. Let it only look for fields: change nothing, send nothing, store nothing, and do not take
  over what a page says without checking it.
- Put no keys, passwords or personal data into the extension. Everyone can read its files.
- The user has to know what the extension does. Describe it in the store and in `description`.
