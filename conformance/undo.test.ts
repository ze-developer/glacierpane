// Undo/redo (D-027): Python and TypeScript must produce the same calls and the same state for the same steps. Cases:
// undo.json.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { type Action, UndoStack } from "../sdks/typescript/src/undo.ts";

const repo = resolve(import.meta.dirname, "..");
const file = join(import.meta.dirname, "undo.json");
interface Instance {
  name: string;
  limit?: number;
  steps: string[];
  expected: object;
}
const cases = (JSON.parse(readFileSync(file, "utf8")) as { cases: Instance[] }).cases;

function play(f: Instance) {
  const log: string[] = [];
  const s = new UndoStack(undefined, f.limit === undefined ? {} : { limit: f.limit });
  for (const step of f.steps) {
    const [kind, name = ""] = step.split(" ");
    if (kind === "undo") s.undo();
    else if (kind === "redo") s.redo();
    else {
      const a: Action = {
        name,
        do: () => {
          log.push(`do ${name}`);
          if (kind === "fail") throw new Error(name);
        },
        undo: () => log.push(`undo ${name}`),
        ...(kind === "runr" ? { redo: () => log.push(`redo ${name}`) } : {}),
      };
      try {
        s.run(a);
      } catch {
        // do throws: the stack stays
      }
    }
  }
  return { log, canUndo: s.canUndo, canRedo: s.canRedo, undoName: s.undoName, redoName: s.redoName };
}

describe("Undo: TypeScript", () => {
  for (const f of cases) it(f.name, () => expect(play(f)).toEqual(f.expected));
});

describe("Undo: Python", async () => {
  const { stdout } = await promisify(execFile)("python3", [join(import.meta.dirname, "undo_stack.py"), file], {
    env: { ...process.env, PYTHONPATH: join(repo, "sdks/python") },
  });
  const results = JSON.parse(stdout) as object[];
  cases.forEach((f, i) => it(f.name, () => expect(results[i]).toEqual(f.expected)));
});
