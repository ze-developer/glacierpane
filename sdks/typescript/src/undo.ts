// Undo and redo (D-027).
//
// An app that wants to offer undo changes its data only through actions: objects with do, undo and (optionally) redo.
// `UndoStack.run(action)` runs do and puts the action on the stack; undo takes the last one back and moves the pointer
// one step back, redo moves it forward again. A new action after an undo discards those taken back.
//
// With `app` the stack registers the commands edit.undo (Ctrl+Z) and edit.redo (Ctrl+Y) and keeps their state up to
// date (“Undo: <name>”).
import type { App } from "./app.ts";

/** A change that can be undone. Without `redo`, `do` is repeated. */
export interface Action {
  name: string;
  do(): unknown;
  undo(): unknown;
  redo?(): unknown;
}

export interface UndoStackOptions {
  limit?: number;
  undoCommand?: string;
  redoCommand?: string;
  undoLabel?: string;
  redoLabel?: string;
  undoShortcut?: string;
  redoShortcut?: string;
}

export class UndoStack {
  readonly actions: Action[] = [];
  /** Number of actions that were run = position of the pointer. */
  position = 0;
  private readonly o: Required<Omit<UndoStackOptions, "limit">> & { limit?: number };

  constructor(
    private readonly app?: App,
    options: UndoStackOptions = {},
  ) {
    this.o = {
      undoCommand: "edit.undo",
      redoCommand: "edit.redo",
      undoLabel: "Undo",
      redoLabel: "Redo",
      undoShortcut: "Mod+Z",
      redoShortcut: "Mod+Y",
      ...options,
    };
    if (app) {
      app.command(this.o.undoCommand, { label: this.o.undoLabel, icon: "undo-2", shortcut: this.o.undoShortcut, enabled: false }, () => this.undo());
      app.command(this.o.redoCommand, { label: this.o.redoLabel, icon: "redo-2", shortcut: this.o.redoShortcut, enabled: false }, () => this.redo());
    }
  }

  get canUndo(): boolean {
    return this.position > 0;
  }
  get canRedo(): boolean {
    return this.position < this.actions.length;
  }
  get undoName(): string | null {
    return this.canUndo ? this.actions[this.position - 1]!.name : null;
  }
  get redoName(): string | null {
    return this.canRedo ? this.actions[this.position]!.name : null;
  }

  /** Run do and put it on the stack. If do throws, the stack stays as it was. */
  run<A extends Action>(action: A): A {
    action.do();
    this.actions.splice(this.position);
    this.actions.push(action);
    if (this.o.limit !== undefined && this.actions.length > this.o.limit) this.actions.splice(0, this.actions.length - this.o.limit);
    this.position = this.actions.length;
    this.report();
    return action;
  }

  /** Take back the last action; null if there is none. */
  undo(): Action | null {
    if (!this.canUndo) return null;
    const a = this.actions[this.position - 1]!;
    a.undo();
    this.position--;
    this.report();
    return a;
  }

  /** Redo the action taken back last; null if there is none. */
  redo(): Action | null {
    if (!this.canRedo) return null;
    const a = this.actions[this.position]!;
    if (a.redo) a.redo();
    else a.do();
    this.position++;
    this.report();
    return a;
  }

  clear(): void {
    this.actions.length = 0;
    this.position = 0;
    this.report();
  }

  private report(): void {
    if (!this.app) return;
    const u = this.undoName;
    const r = this.redoName;
    this.app.updateCommand(this.o.undoCommand, { enabled: this.canUndo, label: u ? `${this.o.undoLabel}: ${u}` : this.o.undoLabel });
    this.app.updateCommand(this.o.redoCommand, { enabled: this.canRedo, label: r ? `${this.o.redoLabel}: ${r}` : this.o.redoLabel });
  }
}
