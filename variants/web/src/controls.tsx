// ProgressBar, Dialog and Player. Appearance only via tokens (styles.css).
import type { DialogProps, Handler, Node, PlayerProps, ProgressBarProps } from "@glacierpane/protocol";
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ViewProps } from "./components.tsx";
import { IconGlyph, NodeView } from "./components.tsx";
import { useRuntime } from "./context.ts";
import { useImage } from "./files.ts";
import { color, styleToCss } from "./style.ts";

const cls = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

function useEmit() {
  const rt = useRuntime();
  return (h: Handler | undefined, payload: object = {}) => {
    if (h) rt.emitHandler(h.$handler, payload);
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// --- ProgressBar ------------------------------------------------------------------

export function ProgressBar({ node }: ViewProps) {
  const p = (node.props ?? {}) as ProgressBarProps;
  const segments = p.segments;
  const value = p.value;
  return (
    <div
      className={cls("gp-progress", value === undefined && !segments && "is-indeterminate")}
      style={styleToCss(node.style)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={1}
      aria-valuenow={value}
      title={p.label}
    >
      {segments ? (
        segments.map((s, i) => (
          <div
            key={i}
            className="gp-progress__segment"
            title={s.label}
            style={{ width: `${clamp(s.value, 0, 1) * 100}%`, background: s.color ? color(s.color) : `var(--gp-chart-${(i % 8) + 1})` }}
          />
        ))
      ) : (
        <div
          className={cls("gp-progress__fill", `is-${p.tone ?? "accent"}`)}
          style={value === undefined ? undefined : { transform: `scaleX(${clamp(value, 0, 1)})` }}
        />
      )}
    </div>
  );
}

// --- Dialog -----------------------------------------------------------------------

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])';
let openedDialogs = 0;

interface DialogWindowProps {
  title?: string;
  width?: number;
  style?: CSSProperties;
  /** Escape, click outside, ✕; without onClose there is no ✕. */
  onClose?: () => void;
  children?: ReactNode;
}

/**
 * Modal window: for the Dialog component and for the host's own questions (confirmation.tsx).
 * The element with `data-focus` gets the focus, otherwise the first one in the content.
 */
export function DialogWindow({ title, width, style, onClose, children }: DialogWindowProps) {
  const panel = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    // Everything behind the dialog cannot be operated while it is open.
    const root = document.getElementById("root");
    if (openedDialogs++ === 0) root?.setAttribute("inert", "");
    const before = document.activeElement as HTMLElement | null;
    const first = panel.current?.querySelector<HTMLElement>(`.gp-dialog__body ${FOCUSABLE}`);
    (panel.current?.querySelector<HTMLElement>("[data-focus]") ?? first ?? panel.current)?.focus();
    return () => {
      if (--openedDialogs === 0) root?.removeAttribute("inert");
      before?.focus?.();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose?.();
    } else if (e.key === "Tab" && panel.current) {
      // The focus stays in the dialog.
      const all = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!all.length) return;
      const i = all.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) {
        e.preventDefault();
        all[all.length - 1]!.focus();
      } else if (!e.shiftKey && i === all.length - 1) {
        e.preventDefault();
        all[0]!.focus();
      }
    }
  };

  return createPortal(
    <div
      className="gp-dialog"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="gp-dialog__panel"
        style={{ width: width ?? 440, ...style }}
        onKeyDown={onKeyDown}
      >
        {(title || onClose) && (
          <div className="gp-dialog__header">
            <span className="gp-dialog__title">{title}</span>
            {onClose && (
              <button type="button" className="gp-button gp-button--ghost gp-button--icon" aria-label="Close" onClick={onClose}>
                <IconGlyph name="x" />
              </button>
            )}
          </div>
        )}
        <div className="gp-dialog__body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function Dialog({ node }: ViewProps) {
  const p = (node.props ?? {}) as DialogProps;
  const emit = useEmit();
  return (
    <DialogWindow title={p.title} width={p.width} style={styleToCss(node.style)} onClose={p.onClose && (() => emit(p.onClose))}>
      {node.children?.map((c: Node, i: number) => <NodeView key={c.key ?? `${c.type}:${i}`} node={c} />)}
    </DialogWindow>
  );
}

// --- Player -----------------------------------------------------------------------

export function timeText(s: number | undefined): string {
  if (s === undefined || !Number.isFinite(s)) return "–:––";
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** Position that keeps advancing between two messages of the app while playing. */
function useRunningPosition(position: number, playing: boolean, duration: number | undefined): number {
  const base = useRef({ pos: position, time: performance.now() });
  const [, setClock] = useState(0);
  useLayoutEffect(() => {
    base.current = { pos: position, time: performance.now() };
  }, [position, playing]);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const step = () => {
      setClock((t) => t + 1);
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  const run = playing ? (performance.now() - base.current.time) / 1000 : 0;
  const pos = base.current.pos + run;
  return duration !== undefined ? Math.min(pos, duration) : pos;
}

function PlayerImage({ path }: { path: string | undefined }) {
  const url = useImage(path);
  return <div className="gp-player__image">{url ? <img src={url} alt="" draggable={false} /> : <IconGlyph name="disc-3" size={18} />}</div>;
}

function Button({ icon, label, onClick, large, disabled }: { icon: string; label: string; onClick: () => void; large?: boolean; disabled?: boolean }) {
  return (
    <button type="button" className={cls("gp-player__button", large && "is-large")} aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <IconGlyph name={icon} size={large ? 18 : 16} />
    </button>
  );
}

export function Player({ node }: ViewProps) {
  const p = (node.props ?? {}) as PlayerProps;
  const emit = useEmit();
  const duration = p.duration;
  const running = useRunningPosition(p.position ?? 0, p.playing === true, duration);
  // While dragging, the bar shows the mouse position; after releasing, the chosen position until the app reports a new
  // one.
  const [drag, setDrag] = useState<number | null>(null);
  const [chosen, setChosen] = useState<number | null>(null);
  useEffect(() => setChosen(null), [p.position]);
  const strip = useRef<HTMLDivElement>(null);
  const operable = !p.disabled && duration !== undefined && duration > 0 && !!p.onSeek;
  const shown = drag ?? chosen ?? running;
  const share = duration ? clamp(shown / duration, 0, 1) : 0;

  const positionAt = (e: PointerEvent) => {
    const r = strip.current!.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1) * (duration ?? 0);
  };
  const search = (s: number) => {
    setChosen(s);
    emit(p.onSeek, { seconds: s });
  };
  const onKey = (e: KeyboardEvent) => {
    if (!operable) return;
    const d = e.key === "ArrowRight" ? 5 : e.key === "ArrowLeft" ? -5 : e.key === "Home" ? -Infinity : e.key === "End" ? Infinity : 0;
    if (!d) return;
    e.preventDefault();
    search(clamp(shown + d, 0, duration!));
  };

  const plays = p.playing === true;
  const buttons: ReactNode[] = [];
  if (p.onPrevious) buttons.push(<Button key="z" icon="skip-back" label="Previous" disabled={p.disabled} onClick={() => emit(p.onPrevious)} />);
  buttons.push(
    <Button
      key="s"
      large
      icon={plays ? "pause" : "play"}
      label={plays ? "Pause" : "Play"}
      disabled={plays ? !p.onPause : !p.onPlay}
      onClick={() => emit(plays ? p.onPause : p.onPlay)}
    />,
  );
  if (p.onNext) buttons.push(<Button key="w" icon="skip-forward" label="Next" disabled={p.disabled} onClick={() => emit(p.onNext)} />);

  return (
    <div className={cls("gp-player", p.disabled && "is-disabled")} style={styleToCss(node.style)}>
      <PlayerImage path={p.image} />
      <div className="gp-player__text">
        <span className="gp-player__title">{p.title ?? ""}</span>
        <span className="gp-player__sub">{p.subtitle ?? ""}</span>
      </div>
      <div className="gp-player__buttons">{buttons}</div>
      <span className="gp-player__time">{timeText(p.disabled ? undefined : shown)}</span>
      <div
        ref={strip}
        className={cls("gp-player__strip", operable && "is-operable", drag !== null && "is-dragging")}
        role="slider"
        tabIndex={operable ? 0 : -1}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={duration ?? 0}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={timeText(shown)}
        onKeyDown={onKey}
        onPointerDown={(e) => {
          if (!operable || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(positionAt(e));
        }}
        onPointerMove={(e) => drag !== null && setDrag(positionAt(e))}
        onPointerUp={(e) => {
          if (drag === null) return;
          setDrag(null);
          search(positionAt(e));
        }}
        onPointerCancel={() => setDrag(null)}
      >
        <div className="gp-player__track">
          <div className="gp-player__fill" style={{ transform: `scaleX(${share})` }} />
        </div>
        {/* Moved by a transform: the position advances, the layout stays calm. */}
        <div className="gp-player__grip-track" style={{ transform: `translateX(${share * 100}%)` }}>
          <div className="gp-player__handle" />
        </div>
      </div>
      <span className="gp-player__time">{timeText(p.disabled ? undefined : duration)}</span>
    </div>
  );
}
