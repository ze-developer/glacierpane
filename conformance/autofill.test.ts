// Autofill (D-052, D-079): both SDKs pass kind and fields on to the app and send the same answers.
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { validateMessage } from "../codegen/typescript/src/index.ts";

const here = import.meta.dirname;
const host = join(here, "autofill-host.mjs");
chmodSync(host, 0o775);

it.each([
  ["python", "python3", "autofill_app.py"],
  ["typescript", join(here, "node_modules/.bin/tsx"), "autofill_app.ts"],
])("%s: offer, card, login", async (_sdk, cmd, file) => {
  const result = join(mkdtempSync(join(tmpdir(), "gp-autofill-")), "out.json");
  await promisify(execFile)(cmd, [join(here, file)], { env: { ...process.env, PYTHONPATH: resolve(here, "../sdks/python"), GLACIERPANE_HOST: host, GP_RESULT: result }, timeout: 20_000 });
  const got = JSON.parse(readFileSync(result, "utf8")) as Record<string, unknown>[];
  expect(got).toEqual([
    { op: "autofill.offer", request: "q1", entries: [{ id: "card-1", title: "First", subtitle: "cardNumber,cardExpiry" }] },
    { op: "autofill.fill", request: "r1", values: { cardNumber: "4111", cardExpiry: "12/29" } },
    // Without `kind` it is a login.
    { op: "autofill.fill", request: "r2", username: "anna", password: "x7" },
  ]);
  for (const m of got) expect(validateMessage("app-to-host", { id: 1, ...m })).toMatchObject({ ok: true });
}, 30_000);
