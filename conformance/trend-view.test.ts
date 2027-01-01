// Default view (D-021): Python and TypeScript must deliver the same view for the same gestures. Cases:
// trend-view.json.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { TrendView, type TrendViewOptions, type ViewGesture } from "../sdks/typescript/src/view.ts";

const repo = resolve(import.meta.dirname, "..");
const file = join(import.meta.dirname, "trend-view.json");
interface Instance {
  name: string;
  options: TrendViewOptions;
  gestures: ViewGesture[];
  halted?: boolean;
  expected: object;
  runningAfter?: object;
}
const cases = (JSON.parse(readFileSync(file, "utf8")) as { cases: Instance[] }).cases;

/** Comparison with rounding: Python and JavaScript may differ in the last digit. */
function rounded(v: unknown): unknown {
  if (typeof v === "number") return Math.round(v * 1e9) / 1e9;
  if (Array.isArray(v)) return v.map(rounded);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rounded(x)]));
  return v;
}

describe("Default view: TypeScript", () => {
  for (const f of cases) {
    it(f.name, () => {
      const v = new TrendView(f.options);
      for (const g of f.gestures) v.handle(g);
      expect(rounded(v.props(f.halted ?? false))).toEqual(rounded(f.expected));
      if (f.runningAfter) expect(rounded(v.props(false))).toEqual(rounded(f.runningAfter));
    });
  }
});

describe("Default view: Python", async () => {
  const { stdout } = await promisify(execFile)("python3", [join(import.meta.dirname, "trend_view.py"), file], {
    env: { ...process.env, PYTHONPATH: join(repo, "sdks/python") },
  });
  const results = JSON.parse(stdout) as { props: object; after?: object }[];
  cases.forEach((f, i) => {
    it(f.name, () => {
      expect(rounded(results[i]!.props)).toEqual(rounded(f.expected));
      if (f.runningAfter) expect(rounded(results[i]!.after)).toEqual(rounded(f.runningAfter));
    });
  });
});
