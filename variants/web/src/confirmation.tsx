// Question with yes or no (`dialog.confirm`, D-065). runtime.ts holds the questions; always the oldest one is shown.
// Looks like the Dialog component.
import { DialogWindow } from "./controls.tsx";
import { useHostState, useRuntime } from "./context.ts";
import { TEXTS } from "./texts.ts";

export function ConfirmationLayer() {
  const rt = useRuntime();
  const question = useHostState().ask[0];
  if (!question) return null;
  const answer = (yes: boolean) => rt.answerQuestion(question.id, yes);
  return (
    <DialogWindow key={question.id} title={question.title} width={420} onClose={() => answer(false)}>
      {question.text && <div className="gp-label gp-confirmation__text">{question.text}</div>}
      <div className="gp-confirmation__buttons">
        <button type="button" className="gp-button gp-button--secondary" onClick={() => answer(false)}>
          <span>{question.cancelLabel ?? TEXTS.cancel}</span>
        </button>
        <button
          type="button"
          className={`gp-button gp-button--${question.danger ? "danger" : "primary"}`}
          data-focus={question.danger ? undefined : ""}
          onClick={() => answer(true)}
        >
          <span>{question.confirmLabel}</span>
        </button>
      </div>
    </DialogWindow>
  );
}
