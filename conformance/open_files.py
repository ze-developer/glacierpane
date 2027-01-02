"""Small app for open-files.test.ts: writes down what was opened."""

import json
import os

from glacierpane import App, Label

app = App(id="de.glacierpane.conformance", name="Open", file_types=[{"name": "Card", "extensions": ["pkpass"], "mimeTypes": ["application/x-card"]}])


@app.window
def view():
    return Label("")


@app.on_open_files
def opened(paths):
    with open(os.environ["GP_RESULT"], "w", encoding="utf-8") as f:
        json.dump(paths, f)
    app.quit()


app.run()
