// Conformance: every app, no matter in which language, must do the same towards the host. The examples of all SDKs run
// against the fake host.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const repo = resolve(import.meta.dirname, "..");
const fakeHost = join(import.meta.dirname, "fake-host.mjs");
chmodSync(fakeHost, 0o775);

// Expected steps per example (see fake-host.mjs).
const examples: Record<string, Record<string, boolean>> = {
  hello: { shown: true, click: true, command: true, back: true, closing: true },
  table: { shown: true, click: true, edit: true, drag: true, dialog: true, back: true, closing: true },
  collection: { shown: true, click: true, command: true, list: true, menu: true, dialog: true, back: true, closing: true },
  // Client audio (D-030): opens the file from the command line in onReady/on_ready.
  audio: { shown: true, audio: true, click: true, dialog: true, back: true, closing: true },
};
const extraArgs: Record<string, string[]> = { audio: ["/tmp/conformance.flac"] };

const apps = Object.keys(examples).flatMap((example) => [
  { sdk: "python", example, cmd: "python3", args: [join(repo, `examples/${example}/${example}.py`), ...(extraArgs[example] ?? [])], cwd: repo,
    env: { PYTHONPATH: [join(repo, "sdks/python"), join(repo, "libraries/audio/python")].join(":"), GP_AUDIO: example === "audio" ? "1" : "" } },
  { sdk: "typescript", example, cmd: "pnpm", args: ["exec", "tsx", `${example}.ts`, ...(extraArgs[example] ?? [])], cwd: join(repo, `examples/${example}`),
    env: { GP_AUDIO: example === "audio" ? "1" : "" } },
]);

describe("Conformance of the SDKs", () => {
  for (const app of apps) {
    it(`${app.sdk}: ${app.example}`, async () => {
      const report = join(mkdtempSync(join(tmpdir(), "gp-conf-")), "report.json");
      await run(app.cmd, app.args, {
        cwd: app.cwd,
        env: { ...process.env, ...app.env, GLACIERPANE_HOST: fakeHost, GP_REPORT: report, GLACIERPANE_DATA: join(report, "../data") },
        timeout: 30000,
      }).catch((e: Error & { stderr?: string }) => {
        const why = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")).errors.join("\n") : "";
        throw new Error(`${e.message}\n${why}\n${e.stderr ?? ""}`);
      });
      const r = JSON.parse(readFileSync(report, "utf8"));
      expect(r.errors).toEqual([]);
      expect(r.sdk.name).toBe(`glacierpane-${app.sdk}`);
      expect(r.steps).toEqual(examples[app.example]);
      // Example “table”: points move only vertically (decision of the app, not of the host).
      if (app.example === "table") expect(r.trendAfterDrag.y).toBe(77.5);
      // … and “Save …” writes the same file in both languages.
      if (app.example === "table") expect(r.saved).toMatch(/^Name;Value\nConformance;950\nGroceries;420\n/);
      // Example “collection”: an action on the first album marks all its 4 songs.
      if (app.example === "collection") expect(r.markedAfterAction).toBe(4);
    }, 40000);
  }
});
