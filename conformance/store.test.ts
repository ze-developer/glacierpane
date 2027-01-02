// Permanent data of the app (D-047): both SDKs store it in the same place and in the same form – what one saves, the
// other reads.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { App } from "../sdks/typescript/src/app.ts";

const repo = resolve(import.meta.dirname, "..");
const folder = mkdtempSync(join(tmpdir(), "gp-store-"));
process.env.GLACIERPANE_DATA = folder;
const python = (code: string) =>
  execFileSync("python3", ["-c", `from glacierpane import App\na = App(id="test.store", name="T")\n${code}`], {
    env: { ...process.env, PYTHONPATH: join(repo, "sdks/python") },
    encoding: "utf8",
  });

describe("App data", () => {
  const app = new App({ id: "test.store", name: "T" });
  const value = { text: "Café", num: 1.5, list: [1, null, true] };

  it("is missing at the start", async () => {
    expect(await app.load("a")).toBeNull();
    expect(python('print(a.load("a", "nothing"))').trim()).toBe("nothing");
  });
  it("TypeScript saves, Python reads", async () => {
    await app.save("a", value);
    expect(python('print(a.load("a") == {"text": "Café", "num": 1.5, "list": [1, None, True]})').trim()).toBe("True");
  });
  it("Python saves, TypeScript reads", async () => {
    python('a.save("b", {"text": "Café", "num": 1.5, "list": [1, None, True]})');
    expect(await app.load("b")).toEqual(value);
  });
  it("accepts no paths as names", async () => {
    await expect(app.save("../x", 1)).rejects.toThrow("does not work");
    expect(() => python('a.save("../x", 1)')).toThrow();
  });
  it.skipIf(process.platform === "win32")("only the user may read it (access to a cloud)", async () => {
    await app.save("c", 1);
    python('a.save("d", 1)');
    const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => /^[cd]\.json$/.test(e.name));
    expect(files.map((e) => statSync(join(e.parentPath, e.name)).mode & 0o777)).toEqual([0o600, 0o600]);
  });
});

it("TypeScript: requests before the connection fail instead of waiting forever", async () => {
  const app = new App({ id: "test.early", name: "T" });
  await expect(app.openUrl("https://example.com")).rejects.toThrow("Not connected");
  await expect(app.openDialog({ kind: "file" })).rejects.toThrow("Not connected");
});
