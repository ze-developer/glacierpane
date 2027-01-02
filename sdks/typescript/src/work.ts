// Work that takes time (D-067): show that something is running, catch errors, redraw.
// Exception to “only translate”, like UndoStack (D-027): the same behavior in all SDKs.
import type { StatusOptions } from "./components.ts";

export interface WorkOptions {
  /** Error → text for the user; null = show nothing (e.g. cancelled by the user). */
  errorText?: (e: unknown) => string | null;
}

/**
 * Runs work without blocking the interface:
 *
 *     const work = new Work(app);
 *     Button({ label: "Open", disabled: !!work.busy, onClick: () => work.start("Opening …", load) });
 *     Status(work);   // bar with text, the error below it
 *
 * If several run at the same time, `busy` shows the text set last until all are done.
 */
export class Work {
  /** Text of the running work, otherwise null. */
  busy: string | null = null;
  /** Progress 0 … 1 of the running work, if known. */
  value: number | undefined;
  /** Last error; the next `start` clears it. */
  error: string | null = null;
  private running = 0;

  constructor(
    private readonly app: { render(): void },
    private readonly options: WorkOptions = {},
  ) {}

  /** Start work. Returns immediately: a handler waiting for it would block all further events. */
  start(text: string, work: () => unknown): void {
    this.running++;
    this.busy = text;
    this.value = undefined;
    this.error = null;
    this.app.render();
    void (async () => {
      try {
        await work();
      } catch (e) {
        this.fail(e);
      } finally {
        if (--this.running === 0) {
          this.busy = null;
          this.value = undefined;
        }
        this.app.render();
      }
    })();
  }

  /** From within the work: new text, new progress. */
  update(text: string, value?: number): void {
    if (this.running === 0) return;
    this.busy = text;
    this.value = value;
    this.app.render();
  }

  /** Show an error (exception or text). */
  fail(e: unknown): void {
    this.error = typeof e === "string" ? e : this.options.errorText ? this.options.errorText(e) : e instanceof Error ? e.message : String(e);
  }

  /** For `Status(work)`. */
  status(): StatusOptions {
    return { busy: this.busy, value: this.value, error: this.error, onDismiss: () => (this.error = null) };
  }
}
