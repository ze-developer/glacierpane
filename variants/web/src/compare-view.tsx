// TextCompare (D-050): two versions side by side, differences highlighted, optionally with the ancestor (three-way
// comparison). Appearance only via tokens (styles.css).
import type { TextCompareProps } from "@glacierpane/protocol";
import { useMemo } from "react";
import type { ViewProps } from "./components.tsx";
import { styleToCss } from "./style.ts";
import { type Kind, compare } from "./comparison.ts";

const LEGEND: [Kind, string][] = [
  ["left", "changed only on the left"],
  ["right", "changed only on the right"],
  ["both", "changed the same way on both sides"],
  ["conflict", "changed differently on both sides"],
];

export function TextCompare({ node }: ViewProps) {
  const p = node.props as unknown as TextCompareProps;
  const rows = useMemo(() => compare(p.left, p.right, p.base), [p.left, p.right, p.base]);
  const differences = rows.filter((z) => z.kind !== "equal").length;
  const present = new Set(rows.map((z) => z.kind));
  return (
    <div className="gp-comparison" style={styleToCss(node.style)}>
      {(p.leftTitle || p.rightTitle) && (
        <div className="gp-comparison__header">
          <span>{p.leftTitle}</span>
          <span>{p.rightTitle}</span>
        </div>
      )}
      <div className="gp-comparison__rows" role="table" aria-label={differences ? `${differences} different lines` : "no differences"}>
        {rows.map((z, i) => (
          <div key={i} className={`gp-comparison__row is-${z.kind}`} role="row">
            <span className="gp-comparison__nr">{z.nrLeft ?? ""}</span>
            <span className={z.left === null ? "gp-comparison__text is-gap" : "gp-comparison__text is-left"}>{z.left ?? ""}</span>
            <span className="gp-comparison__nr">{z.nrRight ?? ""}</span>
            <span className={z.right === null ? "gp-comparison__text is-gap" : "gp-comparison__text is-right"}>{z.right ?? ""}</span>
          </div>
        ))}
        {rows.length === 0 && <div className="gp-comparison__empty">Both Versions are empty.</div>}
      </div>
      {p.base !== undefined && LEGEND.some(([a]) => present.has(a)) && (
        <div className="gp-comparison__legend">
          {LEGEND.filter(([a]) => present.has(a)).map(([a, text]) => (
            <span key={a} className={`is-${a}`}>
              <i aria-hidden />
              {text}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
