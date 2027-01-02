"""Plays the cases from undo.json with the Python SDK and prints the results as JSON (for undo.test.ts)."""

import json
import sys

from glacierpane import Action, UndoStack


def instance(f):
    log = []
    s = UndoStack(limit=f.get("limit"))
    for step in f["steps"]:
        kind, _, name = step.partition(" ")
        if kind == "undo":
            s.undo()
        elif kind == "redo":
            s.redo()
        else:
            def perform(n=name, error=(kind == "fail")):
                log.append(f"do {n}")
                if error:
                    raise RuntimeError(n)
            redo = (lambda n=name: log.append(f"redo {n}")) if kind == "runr" else None
            try:
                s.run(Action.of(name, perform, lambda n=name: log.append(f"undo {n}"), redo))
            except RuntimeError:
                pass
    return {"log": log, "canUndo": s.can_undo, "canRedo": s.can_redo, "undoName": s.undo_name, "redoName": s.redo_name}


print(json.dumps([instance(f) for f in json.load(open(sys.argv[1], encoding="utf8"))["cases"]]))
