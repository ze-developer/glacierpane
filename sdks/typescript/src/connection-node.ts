// Node: start the host as a child process, protocol via stdin/stdout (D-006).
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { bundleFolder, hostInBundle } from "./bundle-node.ts";
import type { Connection } from "./connection.ts";

export function connectNode(
  hostPath: string | undefined,
  appId: string,
  atRow: (row: string) => void,
  ended: (code: number) => void,
  change: string[] = [],
): Promise<Connection> {
  const host = hostPath ?? process.env.GLACIERPANE_HOST ?? hostInBundle() ?? "glacierpane-host";
  const bundle = bundleFolder();
  return new Promise((resolve, reject) => {
    const child = spawn(host, ["--app-id", appId, ...change], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    child.on("error", (e) =>
      reject(new Error(`Glacierpane host "${host}" could not be started (${e.message}). Set GLACIERPANE_HOST?`)),
    );
    child.on("spawn", () =>
      resolve({
        ...(bundle ? { icon: join(bundle, "icons", "256.png") } : {}),
        send(row) {
          if (!child.stdin.destroyed) child.stdin.write(`${row}\n`);
        },
      }),
    );
    child.on("exit", (code) => ended(code ?? 0));
    child.stdin.on("error", () => {}); // Host ended → ignore write errors
    createInterface({ input: child.stdout }).on("line", atRow);
  });
}
