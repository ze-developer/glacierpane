#!/usr/bin/env node
// Fake host for open-files.test.ts: after hello it reports the files from --open=… as files.open.
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
// An app with file types also accepts dragged files (D-063).
if (!process.argv.includes("--drop")) throw new Error("--drop is missing");
const paths = process.argv.filter((a) => a.startsWith("--open=")).map((a) => a.slice(7));
createInterface({ input: process.stdin }).on("line", (z) => {
  const m = JSON.parse(z);
  if (m.op === "hello") send({ event: "files.open", paths });
  if (m.op === "quit") process.exit(0);
});
send({ event: "hello", protocol: "0.2", host: { version: "0", backend: "test", platform: "linux" }, capabilities: ["files.open"] });
