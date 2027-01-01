// Node: start the test signal program glacierpane-buffer-probe (desktop, web).
import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { TestSignal } from "./index.ts";

function program(): string {
  if (process.env.GLACIERPANE_BUFFER_PROBE) return process.env.GLACIERPANE_BUFFER_PROBE;
  const name = process.platform === "win32" ? "glacierpane-buffer-probe.exe" : "glacierpane-buffer-probe";
  if (process.env.GLACIERPANE_BUNDLE) return join(process.env.GLACIERPANE_BUNDLE, "glacierpane", name);
  const target = process.env.GLACIERPANE_TARGET ?? fileURLToPath(new URL(`../../../../target/${userInfo().username}`, import.meta.url));
  return join(target, "release", name);
}

export async function testSignalNode(): Promise<TestSignal> {
  // Runs until its input closes – so until this app ends (or `stop`).
  const probe = spawn(program(), [], { stdio: ["pipe", "pipe", "inherit"] });
  const row = await new Promise<string>((ok, error) => {
    probe.once("error", error);
    createInterface({ input: probe.stdout }).once("line", ok);
  });
  return { names: JSON.parse(row) as TestSignal["names"], stop: () => probe.stdin.end() };
}
