#!/usr/bin/env node
// Fake host for autofill.test.ts: asks what matches, chooses the first entry and writes down what the app answers.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const target = { domain: "shop.example.com" };
const fields = ["cardNumber", "cardExpiry"];
const got = [];
createInterface({ input: process.stdin }).on("line", (z) => {
  const m = JSON.parse(z);
  if (m.id !== undefined) send({ re: m.id, ok: true, result: {} });
  if (m.op === "hello") send({ event: "autofill.query", request: "q1", target, kind: "card", fields });
  if (!m.op?.startsWith("autofill.")) return;
  const { id, ...rest } = m;
  got.push(rest);
  if (m.op === "autofill.offer") send({ event: "autofill.request", request: "r1", target, kind: "card", fields, entry: m.entries[0].id });
  if (m.op === "autofill.fill" && m.request === "r1") send({ event: "autofill.request", request: "r2", target, fields: ["username", "password"] });
  if (m.request === "r2") {
    writeFileSync(process.env.GP_RESULT, JSON.stringify(got));
    process.exit(0);
  }
});
send({ event: "hello", protocol: "0.2", host: { version: "0", backend: "test", platform: "linux" }, capabilities: ["autofill"] });
