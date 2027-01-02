"""Small app for autofill.test.ts: offers a card and a login."""

from glacierpane import App, Label

app = App(id="eu.glacierpane.conformance", name="Autofill", autofill=["login", "card"])


@app.window
def view():
    return Label("")


@app.on_autofill_query
def query(q):
    return [{"id": f"{q['kind']}-1", "title": "First", "subtitle": ",".join(q["fields"])}]


@app.on_autofill
def fill(r):
    if r["kind"] == "card":
        app.autofill_fill(r["request"], values={"cardNumber": "4111", "cardExpiry": "12/29"})
    else:
        app.autofill_fill(r["request"], "anna", "x7")


app.run()
