"""Computes the cases from trend-view.json with the Python SDK and prints the results as JSON (for
trend-view.test.ts)."""

import json
import re
import sys

from glacierpane import TrendView


def snake(k: str) -> str:
    return re.sub(r"([A-Z])", lambda m: "_" + m.group(1).lower(), k)


cases = json.load(open(sys.argv[1], encoding="utf8"))["cases"]
out = []
for f in cases:
    o = {snake(k): (tuple(v) if k in ("xView", "yView") else v) for k, v in f["options"].items()}
    v = TrendView(**o)
    for g in f["gestures"]:
        v.handle(g)
    halted = f.get("halted", False)
    erg = {"props": v.props(halted)}
    if "runningAfter" in f:
        erg["after"] = v.props(False)
    out.append(erg)
print(json.dumps(out))
