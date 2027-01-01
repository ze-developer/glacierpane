import { describe, expect, it } from "vitest";
import { samePairs, compare, rows } from "../src/comparison.ts";

const kinds = (z: ReturnType<typeof compare>) => z.map((x) => `${x.kind}:${x.left ?? "_"}|${x.right ?? "_"}`);

describe("Comparison (TextCompare)", () => {
  it("Lines: a break at the end does not create an empty line, \\r\\n like \\n", () => {
    expect(rows("")).toEqual([]);
    expect(rows("a\nb\n")).toEqual(["a", "b"]);
    expect(rows("a\r\nb")).toEqual(["a", "b"]);
    expect(rows("a\n\n")).toEqual(["a", ""]);
  });

  it("same pairs: longest common subsequence", () => {
    expect(samePairs(["a", "b", "c", "d"], ["a", "x", "c", "d"])).toEqual([[0, 0], [2, 2], [3, 3]]);
  });

  it("two ways: equal lines at the same height, differences with gaps", () => {
    expect(kinds(compare("Milk\nBread\nEggs\n", "Milk\nCheese\nBread\n"))).toEqual(["equal:Milk|Milk", "different:_|Cheese", "equal:Bread|Bread", "different:Eggs|_"]);
    const z = compare("a\nb\n", "a\nc\n");
    expect(z[1]).toEqual({ kind: "different", left: "b", right: "c", nrLeft: 2, nrRight: 2 });
  });

  it("three ways: who made the change", () => {
    const base = "Milk\nBread\nButter\nSalt\n";
    // left: Bread→Wholegrain (left only); at the end: left kept Salt and added Eggs, right replaced Salt by Eggs – the
    // same place changed differently: conflict (like diff3).
    expect(kinds(compare("Milk\nWholegrain\nButter\nSalt\nEggs\n", "Milk\nBread\nButter\nEggs\n", base))).toEqual([
      "equal:Milk|Milk",
      "left:Wholegrain|Bread",
      "equal:Butter|Butter",
      "conflict:Salt|Eggs",
      "conflict:Eggs|_",
    ]);
    expect(kinds(compare("a\nX\nc\n", "a\nY\nc\n", "a\nb\nc\n"))).toEqual(["equal:a|a", "conflict:X|Y", "equal:c|c"]);
    expect(kinds(compare("a\nX\nc\n", "a\nX\nc\n", "a\nb\nc\n"))).toEqual(["equal:a|a", "both:X|X", "equal:c|c"]);
    expect(kinds(compare("a\nc\n", "a\nb\nc\n", "a\nb\nc\n"))).toEqual(["equal:a|a", "left:_|b", "equal:c|c"]);
    expect(kinds(compare("a\nb\nc\nfresh\n", "a\nb\nc\n", "a\nb\nc\n"))).toEqual(["equal:a|a", "equal:b|b", "equal:c|c", "left:fresh|_"]);
  });
});
