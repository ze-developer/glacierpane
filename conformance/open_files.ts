// Small app for open-files.test.ts: writes down what was opened.
import { writeFileSync } from "node:fs";
import { App, Label } from "../sdks/typescript/src/index.ts";

const app = new App({ id: "de.glacierpane.conformance", name: "Open", fileTypes: [{ name: "Card", extensions: ["pkpass"], mimeTypes: ["application/x-card"] }] });
app.window(() => Label(""));
app.onOpenFiles((paths) => {
  writeFileSync(process.env.GP_RESULT!, JSON.stringify(paths));
  app.quit();
});
await app.run();
