// Small app for autofill.test.ts: offers a card and a login.
import { App, Label } from "../sdks/typescript/src/index.ts";

const app = new App({ id: "eu.glacierpane.conformance", name: "Autofill", autofill: ["login", "card"] });
app.window(() => Label(""));
app.onAutofillQuery((q) => [{ id: `${q.kind}-1`, title: "First", subtitle: q.fields.join() }]);
app.onAutofill((r) =>
  r.kind === "card" ? app.autofillFill(r.request, { cardNumber: "4111", cardExpiry: "12/29" }) : app.autofillFill(r.request, { username: "anna", password: "x7" }),
);
await app.run();
