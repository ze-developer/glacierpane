"""Undo and redo (D-027).

An app that wants to offer undo changes its data only through **actions**: objects with ``do``, ``undo`` and
``redo``. ``UndoStack.run(action)`` runs ``do`` and puts the action on the stack; ``undo`` takes the last one back
and moves the pointer one step back, ``redo`` moves it forward again. A new action after an undo discards those
taken back.

Every action may rely on the state before ``undo`` being the one after ``do`` (or ``redo``) and before ``redo``
the one after ``undo`` – as long as all changes go through the stack.

With ``app`` the stack registers the commands ``edit.undo`` (Ctrl+Z) and ``edit.redo`` (Ctrl+Y) and keeps their
state up to date (“Undo: <name>”).
Buttons for that: ``Button(command="edit.undo", icon="undo-2")``.

    stack = UndoStack(app)
    stack.run(Action.of("Add Heroes to hits", do, undo))
"""

from __future__ import annotations

from typing import Any, Callable, Optional

__all__ = ["Action", "UndoStack"]


class Action:
    """A change that can be undone. Subclasses set ``name`` and override ``do`` and ``undo``; without being
    overridden ``redo`` calls ``do``."""

    name: str = ""

    def do(self) -> Any:
        raise NotImplementedError

    def undo(self) -> Any:
        raise NotImplementedError

    def redo(self) -> Any:
        return self.do()

    @staticmethod
    def of(name: str, do: Callable[[], Any], undo: Callable[[], Any],
           redo: Optional[Callable[[], Any]] = None) -> "Action":
        """Action made of functions."""
        return _FunctionAction(name, do, undo, redo)


class _FunctionAction(Action):
    def __init__(self, name: str, do: Callable[[], Any], undo: Callable[[], Any],
                 redo: Optional[Callable[[], Any]]) -> None:
        self.name, self._do, self._undo, self._redo = name, do, undo, redo

    def do(self) -> Any:
        return self._do()

    def undo(self) -> Any:
        return self._undo()

    def redo(self) -> Any:
        return (self._redo or self._do)()


class UndoStack:
    def __init__(
        self,
        app: Any = None,
        *,
        limit: Optional[int] = None,
        undo_command: str = "edit.undo",
        redo_command: str = "edit.redo",
        undo_label: str = "Undo",
        redo_label: str = "Redo",
        undo_shortcut: Optional[str] = "Mod+Z",
        redo_shortcut: Optional[str] = "Mod+Y",
    ) -> None:
        self.actions: list[Action] = []
        # : Number of actions that were run = position of the pointer.
        self.position = 0
        self.limit = limit
        self._app = app
        self._cmd = (undo_command, redo_command)
        self._label = (undo_label, redo_label)
        if app is not None:
            app.command(undo_command, label=undo_label, icon="undo-2", shortcut=undo_shortcut, enabled=False)(self.undo)
            app.command(redo_command, label=redo_label, icon="redo-2", shortcut=redo_shortcut, enabled=False)(self.redo)

    # --- State --------------------------------------------------------------------
    @property
    def can_undo(self) -> bool:
        return self.position > 0

    @property
    def can_redo(self) -> bool:
        return self.position < len(self.actions)

    @property
    def undo_name(self) -> Optional[str]:
        return self.actions[self.position - 1].name if self.can_undo else None

    @property
    def redo_name(self) -> Optional[str]:
        return self.actions[self.position].name if self.can_redo else None

    # --- Use ----------------------------------------------------------------------
    def run(self, action: Action) -> Action:
        """Run ``do`` and put the action on the stack. Actions taken back are dropped. If ``do`` raises an exception,
        the stack stays as it was."""
        action.do()
        del self.actions[self.position:]
        self.actions.append(action)
        if self.limit is not None and len(self.actions) > self.limit:
            del self.actions[: len(self.actions) - self.limit]
        self.position = len(self.actions)
        self._report()
        return action

    def undo(self) -> Optional[Action]:
        """Take back the last action; ``None`` if there is none."""
        if not self.can_undo:
            return None
        a = self.actions[self.position - 1]
        a.undo()
        self.position -= 1
        self._report()
        return a

    def redo(self) -> Optional[Action]:
        """Redo the action taken back last; ``None`` if there is none."""
        if not self.can_redo:
            return None
        a = self.actions[self.position]
        a.redo()
        self.position += 1
        self._report()
        return a

    def clear(self) -> None:
        self.actions.clear()
        self.position = 0
        self._report()

    def _report(self) -> None:
        if self._app is None:
            return
        for cmd, label, name, active in ((self._cmd[0], self._label[0], self.undo_name, self.can_undo),
                                        (self._cmd[1], self._label[1], self.redo_name, self.can_redo)):
            self._app.update_command(cmd, enabled=active, label=f"{label}: {name}" if name else label)
