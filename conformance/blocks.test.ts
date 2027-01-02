// Building blocks (D-065, D-067): both SDKs describe them the same way, and a question arrives in the app as yes or
// no.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { PROTOCOL_VERSION, validateMessage } from "../codegen/typescript/src/index.ts";

const repo = resolve(import.meta.dirname, "..");
const folder = mkdtempSync(join(tmpdir(), "gp-blocks-"));
writeFileSync(join(folder, "app.py"), `
from glacierpane import App, Button, Column, FileField, Label, Panel, SettingsPage, SettingsSection, Status, TextField, TitleBar, Work
app = App(id="t.blocks", name="T", places=[("Music", "/srv/music")])
work = Work(app)
work.fail("broken")
s = {"text": "open"}
def question():
    app.confirm("Delete?", "Gone is gone.", confirm_label="Delete", cancel_label="No", danger=True,
                on_confirm=lambda: s.update(text="yes"), on_cancel=lambda: s.update(text="no"))
@app.window
def view():
    return Column(
        TitleBar("T", Button("K"), subtitle="Extra", icon="key-round"),
        Panel("P", Label(s["text"]), info="1", actions=[Button("Question", on_click=question)], grow=1),
        Panel("Empty"),
        TextField(label="Password", secret=True, revealable=True),
        SettingsPage("Settings", SettingsSection("File", FileField("Path", value="/a.txt", kind="save", title="Target", file_name="a.txt",
            filters=[("Text", ["txt"])], button_label="Go", clearable=True, on_change=print), text="Where to", icon="file"), on_back=lambda: None),
        Status(work), Status(busy="Loading", value=0.5), Status(),
    )
app.run()
`);
writeFileSync(join(folder, "app.mts"), `
import { App, Button, Column, FileField, Label, Panel, SettingsPage, SettingsSection, Status, TextField, TitleBar, Work } from ${JSON.stringify(join(repo, "sdks/typescript/src/index.ts"))};
const app = new App({ id: "t.blocks", name: "T", places: [{ name: "Music", path: "/srv/music" }] });
const work = new Work(app);
work.fail("broken");
let text = "open";
const question = async () => {
  text = (await app.confirm({ title: "Delete?", text: "Gone is gone.", confirmLabel: "Delete", cancelLabel: "No", danger: true })) ? "yes" : "no";
};
app.window(() => Column(
  TitleBar({ title: "T", subtitle: "Extra", icon: "key-round" }, Button({ label: "K" })),
  Panel({ title: "P", info: "1", actions: [Button({ label: "Question", onClick: question })], grow: 1 }, Label(text)),
  Panel({ title: "Empty" }),
  TextField({ label: "Password", secret: true, revealable: true }),
  SettingsPage({ title: "Settings", onBack: () => {} }, SettingsSection({ title: "File", text: "Where to", icon: "file" }, FileField({ label: "Path", value: "/a.txt", kind: "save", title: "Target", fileName: "a.txt",
    filters: [{ name: "Text", extensions: ["txt"] }], buttonLabel: "Go", clearable: true, onChange: console.log }))),
  Status(work), Status({ busy: "Loading", value: 0.5 }), Status({}),
));
await app.run();
`);

type Msg = Record<string, any>;

/**
 * Start the app, trigger the question, answer with `yes`; what comes back is the tree, the question and the text
 * afterwards.
 */
function play(cmd: string, args: string[], yes: boolean): Promise<{ tree: Msg; question: Msg; after: string }> {
  const host = join(folder, `host-${cmd}-${yes}.mjs`);
  // The fake host plays the scenario and writes every message of the app to stderr (@@).
  writeFileSync(host, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let tree = null;
createInterface({ input: process.stdin }).on("line", (z) => {
  process.stderr.write("@@" + z + "\\n");
  const m = JSON.parse(z);
  if (m.op === "window.render") {
    if (!tree) { tree = m.tree; send({ event: "handler", handler: tree.children[1].children[0].children[0].props.onClick.$handler, payload: {} }); }
    else if (/"text":"(yes|no)"/.test(JSON.stringify(m.tree))) process.exit(0);
  }
  if (m.op === "dialog.confirm") send({ re: m.id, ok: true, result: { confirmed: ${yes} } });
});
send({ event: "hello", protocol: ${JSON.stringify(PROTOCOL_VERSION)}, host: { version: "0", backend: "fake" }, capabilities: ["dialog.confirm"] });
setTimeout(() => process.exit(1), 10000);
`, { mode: 0o775 });
  return new Promise((ok, error) => {
    const p = spawn(cmd, args, { cwd: join(repo, "examples/hello"), env: { ...process.env, GLACIERPANE_HOST: host, PYTHONPATH: join(repo, "sdks/python") }, stdio: ["ignore", "ignore", "pipe"] });
    const msgs: Msg[] = [];
    const errorText: string[] = [];
    createInterface({ input: p.stderr }).on("line", (z) => (z.startsWith("@@") ? msgs.push(JSON.parse(z.slice(2))) : errorText.push(z)));
    p.on("close", () => {
      try {
        if (!msgs.length) throw new Error(errorText.join("\n"));
        for (const m of msgs) expect(validateMessage("app-to-host", m)).toMatchObject({ ok: true });
        const trees = msgs.filter((m) => m.op === "window.render").map((m) => m.tree);
        // Handler ids are numbered differently in each SDK.
        const tree = JSON.parse(JSON.stringify(trees[0]).replace(/"g\d+\.\d+"/g, '"h"'));
        const { id: _id, ...question } = msgs.find((m) => m.op === "dialog.confirm")!;
        ok({ tree, question, after: trees.at(-1).children[1].children[1].props.text });
      } catch (e) {
        error(e as Error);
      }
    });
  });
}

it("TypeScript and Python: same tree, same question, yes and no arrive", async () => {
  const ts = ["pnpm", ["exec", "tsx", join(folder, "app.mts")]] as const;
  const py = ["python3", [join(folder, "app.py")]] as const;
  const [a, b, c, d] = await Promise.all([play(ts[0], [...ts[1]], true), play(py[0], [...py[1]], true), play(ts[0], [...ts[1]], false), play(py[0], [...py[1]], false)]);
  expect(a!.tree).toEqual(b!.tree);
  expect(a!.question).toEqual(b!.question);
  expect([a, b, c, d].map((x) => x!.after)).toEqual(["yes", "yes", "no", "no"]);
}, 30_000);
