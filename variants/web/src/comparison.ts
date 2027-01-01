// Line-by-line comparison of two versions for `TextCompare` (D-050), optionally with the common ancestor (three-way
// comparison, like diff3). Is the same for every variant; lives here until core/ exists (D-016).

/**
 * Kind of a line in the comparison:
 * - `equal`: the same on both sides (and as in the ancestor);
 * - `different`: without an ancestor – the sides differ here;
 * - `left` / `right`: only this side has changed compared to the ancestor;
 * - `both`: both sides have made the same change;
 * - `conflict`: both sides have made different changes.
 */
export type Kind = "equal" | "different" | "left" | "right" | "both" | "conflict";

export interface Row {
  kind: Kind;
  /** Text of the line; `null` = gap (there is no line here on this side). */
  left: string | null;
  right: string | null;
  /** Line numbers from 1; `null` for a gap. */
  nrLeft: number | null;
  nrRight: number | null;
}

/** Lines of a text; a line break at the end does not create an empty last line. */
export function rows(text: string): string[] {
  if (text === "") return [];
  const z = text.replace(/\r\n?/g, "\n").split("\n");
  if (z.at(-1) === "") z.pop();
  return z;
}

/** Above this many cells (lines × lines) the middle part counts as one changed block. */
const LIMIT = 25_000_000;

/** Pairs of equal lines (longest common subsequence), ascending in a and b. */
export function samePairs(a: string[], b: string[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  const n = a.length - start - end;
  const m = b.length - start - end;
  if (n > 0 && m > 0 && n * m <= LIMIT) {
    // Table of the lengths from the back, flat (n+1)×(m+1).
    const w = m + 1;
    const t = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        t[i * w + j] = a[start + i] === b[start + j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        pairs.push([start + i, start + j]);
        i++;
        j++;
      } else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) i++;
      else j++;
    }
  }
  for (let k = end; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

const sameLists = (x: string[], y: string[]) => x.length === y.length && x.every((z, i) => z === y[i]);

/** Comparison of two versions, with `base` as a three-way comparison. */
export function compare(left: string, right: string, base?: string): Row[] {
  const l = rows(left);
  const r = rows(right);
  const out: Row[] = [];
  // One block: lines of both sides next to each other, the shorter side with gaps.
  const block = (kind: Kind, li: number, lz: string[], ri: number, rz: string[]) => {
    for (let k = 0; k < Math.max(lz.length, rz.length); k++)
      out.push({
        kind,
        left: k < lz.length ? lz[k]! : null,
        right: k < rz.length ? rz[k]! : null,
        nrLeft: k < lz.length ? li + k + 1 : null,
        nrRight: k < rz.length ? ri + k + 1 : null,
      });
  };
  const equal = (li: number, ri: number) => out.push({ kind: "equal", left: l[li]!, right: r[ri]!, nrLeft: li + 1, nrRight: ri + 1 });

  if (base === undefined) {
    let i = 0;
    let j = 0;
    for (const [pi, pj] of [...samePairs(l, r), [l.length, r.length] as [number, number]]) {
      if (pi > i || pj > j) block("different", i, l.slice(i, pi), j, r.slice(j, pj));
      if (pi < l.length) equal(pi, pj);
      i = pi + 1;
      j = pj + 1;
    }
    return out;
  }

  // Three ways: a line of the ancestor is stable if it was kept on both sides.
  const b = rows(base);
  const closedLeft = new Map(samePairs(b, l));
  const closedRight = new Map(samePairs(b, r));
  let bi = 0;
  let li = 0;
  let ri = 0;
  for (;;) {
    let k = bi;
    while (k < b.length && !(closedLeft.has(k) && closedRight.has(k))) k++;
    const le = k < b.length ? closedLeft.get(k)! : l.length;
    const re = k < b.length ? closedRight.get(k)! : r.length;
    const bz = b.slice(bi, k);
    const lz = l.slice(li, le);
    const rz = r.slice(ri, re);
    if (lz.length || rz.length || bz.length) {
      const lEqual = sameLists(lz, bz);
      const rEqual = sameLists(rz, bz);
      const kind: Kind = lEqual && rEqual ? "equal" : lEqual ? "right" : rEqual ? "left" : sameLists(lz, rz) ? "both" : "conflict";
      if (lz.length || rz.length) block(kind, li, lz, ri, rz);
    }
    if (k >= b.length) break;
    equal(le, re);
    bi = k + 1;
    li = le + 1;
    ri = re + 1;
  }
  return out;
}
