// “Open with” (D-060): both SDKs give the host the files from the command line that match `fileTypes` (absolute), and
// pass `files.open` on to the app.
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const repo = resolve(import.meta.dirname, "..");
const host = join(import.meta.dirname, "open-host.mjs");
chmodSync(host, 0o775);

describe("Opening files", () => {
  for (const [sdk, cmd, args] of [
    ["python", "python3", [join(import.meta.dirname, "open_files.py")]],
    ["typescript", join(import.meta.dirname, "node_modules/.bin/tsx"), [join(import.meta.dirname, "open_files.ts")]],
  ] as const) {
    it(sdk, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "gp-open-"));
      const file = join(cwd, "My Concert.PKPASS");
      writeFileSync(file, "x");
      writeFileSync(join(cwd, "other.txt"), "x");
      const env = { ...process.env, PYTHONPATH: join(repo, "sdks/python"), GLACIERPANE_HOST: host, GP_RESULT: join(cwd, "out.json") };
      await run(cmd, [...args, "My Concert.PKPASS", "other.txt", "missing.pkpass"], { cwd, env, timeout: 20000 });
      expect(JSON.parse(readFileSync(join(cwd, "out.json"), "utf8"))).toEqual([file]);
      // Describe mode: the packager learns the file types.
      const description = join(cwd, "details.json");
      await run(cmd, [...args], { cwd, env: { ...env, GLACIERPANE_DESCRIBE: description }, timeout: 20000 });
      expect(JSON.parse(readFileSync(description, "utf8")).fileTypes).toEqual([{ name: "Card", extensions: ["pkpass"], mimeTypes: ["application/x-card"] }]);
    }, 30000);
  }
});
