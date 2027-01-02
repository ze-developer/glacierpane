// Level 0 components of the web backend. Appearance only via tokens (styles.css).
import type {
  ButtonProps,
  CardProps,
  ColumnProps,
  CheckboxProps,
  DragRegionProps,
  Handler,
  IconProps,
  LabelProps,
  Node,
  FileFieldProps,
  PanelProps,
  SettingsPageProps,
  SettingsSectionProps,
  StatusProps,
  TabsProps,
  TextFieldProps,
  ZoomViewProps,
  TitleBarProps,
} from "@glacierpane/protocol";
import { icons, type LucideIcon } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useHostState, useRuntime } from "./context.ts";
import { Dialog, Player, ProgressBar } from "./controls.tsx";
import { dataComponents } from "./data.tsx";
import { GroupedList } from "./list.tsx";
import { Barcode, Image } from "./images.tsx";
import { useSwipe } from "./swipe.ts";
import { Zoom } from "./zoom.tsx";
import { TextCompare } from "./compare-view.tsx";
import { formatShortcut } from "./shortcuts.ts";
import { rowKind } from "./arrangement.ts";
import { styleToCss } from "./style.ts";
import { TEXTS } from "./texts.ts";
import { appInPage } from "./window.ts";

export interface ViewProps {
  node: Node;
}

/**
 * Identity of a child: `key`, otherwise “the nth child of this type”. If a child of another type appears or goes
 * away (e.g. a message above a list), the others are kept – including focus, scroll position and input.
 */
function NodeChildren({ node }: ViewProps): ReactNode {
  const counter = new Map<string, number>();
  return node.children?.map((child) => {
    const n = counter.get(child.type) ?? 0;
    counter.set(child.type, n + 1);
    return <NodeView key={child.key ? `k:${child.key}` : `${child.type}:${n}`} node={child} />;
  });
}

function useEmit() {
  const rt = useRuntime();
  return (h: Handler | undefined, payload: object = {}) => {
    if (h) rt.emitHandler(h.$handler, payload);
  };
}

const cls = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

// --- Structure ------------------------------------------------------------------

function Container({ node, className }: ViewProps & { className: string }) {
  return (
    <div className={className} style={styleToCss(node.style)}>
      <NodeChildren node={node} />
    </div>
  );
}

const Column = ({ node }: ViewProps) => {
  const h = ((node.props ?? {}) as ColumnProps).onSwipe;
  return h ? <SwipeArea node={node} h={h} /> : <Container node={node} className="gp-column" />;
};
function SwipeArea({ node, h }: ViewProps & { h: Handler }) {
  const emit = useEmit();
  const swipe = useSwipe((direction) => emit(h, { direction }));
  return (
    <div className="gp-column" data-swipe="" style={styleToCss(node.style)} {...swipe}>
      <NodeChildren node={node} />
    </div>
  );
}
const Row = ({ node }: ViewProps) => {
  const kind = rowKind(node);
  return <Container node={node} className={cls("gp-row", kind !== null && `gp-row--${kind}`, node.style?.height !== undefined && "gp-row--fixed")} />;
};
/** Operable elements inside a clickable card. */
const OPERABLE = "button, input, textarea, select, a, [tabindex]";
function Card({ node }: ViewProps) {
  const emit = useEmit();
  const h = ((node.props ?? {}) as CardProps).onClick;
  if (!h) return <Container node={node} className="gp-card" />;
  return (
    <div
      className="gp-card is-clickable"
      style={styleToCss(node.style)}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        const inside = (e.target as Element).closest(OPERABLE);
        // Whoever selects text wants to copy it.
        if (inside === e.currentTarget && !getSelection()?.toString()) emit(h);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        emit(h);
      }}
    >
      <NodeChildren node={node} />
    </div>
  );
}
const ZoomView = ({ node }: ViewProps) => (
  <Zoom props={(node.props ?? {}) as ZoomViewProps} style={styleToCss(node.style)}>
    <NodeChildren node={node} />
  </Zoom>
);
const Spacer = ({ node }: ViewProps) => <div className="gp-spacer" style={styleToCss(node.style)} />;
const Separator = ({ node }: ViewProps) => <div role="separator" className="gp-separator" style={styleToCss(node.style)} />;

// --- Content --------------------------------------------------------------------

function Label({ node }: ViewProps) {
  const p = node.props as unknown as LabelProps;
  return (
    <div className={cls("gp-label", `gp-label--${p.variant ?? "body"}`)} style={styleToCss(node.style)}>
      {p.text}
    </div>
  );
}

const unknownIcons = new Set<string>();
const pascal = (name: string) => name.replace(/(^|-)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase());

export function IconGlyph({ name, size = 16, style }: { name: string; size?: number; style?: CSSProperties }) {
  const Glyph: LucideIcon | undefined = (icons as Record<string, LucideIcon>)[pascal(name)];
  if (!Glyph) {
    // Warn once per name, not on every redraw.
    if (!unknownIcons.has(name)) {
      unknownIcons.add(name);
      console.warn(`[glacierpane] Unknown icon "${name}"`);
    }
    return <span className="gp-icon gp-icon--missing" style={{ width: size, height: size, ...style }} />;
  }
  return <Glyph className="gp-icon" size={size} strokeWidth={1.75} style={style} aria-hidden />;
}

function Icon({ node }: ViewProps) {
  const p = node.props as unknown as IconProps;
  return <IconGlyph name={p.name} size={p.size} style={styleToCss(node.style)} />;
}

// --- Controls ---------------------------------------------------------------------

function Button({ node }: ViewProps) {
  const p = (node.props ?? {}) as ButtonProps;
  const rt = useRuntime();
  const { commands } = useHostState();
  const emit = useEmit();
  const cmd = p.command ? commands.get(p.command) : undefined;
  const label = p.label ?? cmd?.label;
  const icon = p.icon ?? cmd?.icon;
  const disabled = p.disabled === true || (p.command !== undefined && (!cmd || cmd.enabled === false));
  const iconOnly = !p.label && !!icon && (!cmd || p.icon !== undefined);
  const tooltip =
    p.tooltip ?? (iconOnly ? label : undefined) ?? (cmd?.shortcut ? `${cmd.label} (${formatShortcut(cmd.shortcut, rt.win.platform)})` : undefined);

  const onClick = () => {
    if (p.command) rt.invokeCommand(p.command, "button");
    emit(p.onClick);
  };
  return (
    <button
      type="button"
      className={cls("gp-button", `gp-button--${p.variant ?? "secondary"}`, iconOnly && "gp-button--icon", cmd?.checked && "is-checked")}
      style={styleToCss(node.style)}
      disabled={disabled}
      title={tooltip}
      aria-label={iconOnly ? (label ?? p.tooltip) : undefined}
      aria-pressed={cmd?.checked}
      onClick={onClick}
    >
      {icon && <IconGlyph name={icon} />}
      {!iconOnly && label && <span>{label}</span>}
    </button>
  );
}

/**
 * Keeps the entered value locally, so that typing is never disturbed by late replies of the app. Values from the
 * app that are only an echo of the user's own input are ignored; real changes (e.g. a reset) are taken over.
 */
function useEchoSafeValue<T>(incoming: T | undefined, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(incoming ?? initial);
  const sent = useRef<T[]>([]);
  useEffect(() => {
    if (incoming === undefined) return;
    const idx = sent.current.indexOf(incoming);
    if (idx >= 0) {
      sent.current = sent.current.slice(idx + 1);
      return;
    }
    sent.current = [];
    setValue(incoming);
  }, [incoming]);
  return [
    value,
    (v: T) => {
      sent.current.push(v);
      if (sent.current.length > 50) sent.current.shift();
      setValue(v);
    },
  ];
}

function TextField({ node }: ViewProps) {
  const p = (node.props ?? {}) as TextFieldProps;
  const emit = useEmit();
  const [value, setValue] = useEchoSafeValue(p.value, "");
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // Eye (revealable): the host remembers shown/hidden; the app's `revealed` sets the state.
  const [opened, setOpened] = useState(p.revealed === true);
  useEffect(() => setOpened(p.revealed === true), [p.revealed]);
  useEffect(() => {
    // The app has cleared the field (e.g. after locking): hide again. `value` is still the old text here.
    if (p.value === "" && value !== "") setOpened(p.revealed === true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.value]);
  const eye = p.secret === true && p.revealable === true && !p.multiline;
  const show = eye ? opened : p.revealed === true;
  useEffect(() => {
    // Only when appearing, and not if the user is just typing in another field.
    const active = document.activeElement as HTMLElement | null;
    const writes = !!active && active !== field.current && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
    if (p.autoFocus && !writes) field.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const shared = {
    ref: field,
    value,
    placeholder: p.placeholder,
    disabled: p.disabled,
    readOnly: p.readOnly,
    onChange: (e: { target: { value: string } }) => {
      setValue(e.target.value);
      emit(p.onChange, { value: e.target.value });
    },
  };
  const outside = p.label ? undefined : styleToCss(node.style);
  const typed = p.multiline ? (
    <textarea className="gp-textfield gp-textfield--multiline" style={outside} spellCheck={false} {...shared} />
  ) : (
    <input
      className={cls("gp-textfield", p.secret && "gp-textfield--secret")}
      style={eye ? undefined : outside}
      {...shared}
      {...(p.secret
        ? { type: show ? "text" : "password", autoComplete: "new-password", spellCheck: false, autoCapitalize: "off", autoCorrect: "off", "data-lpignore": "true" }
        : {})}
      onKeyDown={(e) => {
        if (e.key === "Enter") emit(p.onSubmit, { value });
      }}
    />
  );
  const input = eye ? (
    <div className="gp-secret-field" style={outside}>
      {typed}
      <button
        type="button"
        className="gp-secret-field__eye"
        title={opened ? TEXTS.cover : TEXTS.show}
        aria-label={opened ? TEXTS.cover : TEXTS.show}
        aria-pressed={opened}
        disabled={p.disabled}
        // The field keeps focus and caret.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault(); // inside the <label>: do not jump into the field
          setOpened(!opened);
        }}
      >
        <IconGlyph name={opened ? "eye-off" : "eye"} />
      </button>
    </div>
  ) : (
    typed
  );
  if (!p.label) return input;
  return (
    <label className={cls("gp-field", p.multiline && "gp-field--multiline")} style={styleToCss(node.style)}>
      <span className="gp-field__label">{p.label}</span>
      {input}
    </label>
  );
}

function Checkbox({ node }: ViewProps) {
  const p = (node.props ?? {}) as CheckboxProps;
  const emit = useEmit();
  const [checked, setChecked] = useEchoSafeValue(p.checked, false);
  return (
    <label className={cls("gp-checkbox", p.disabled && "is-disabled")} style={styleToCss(node.style)}>
      <input
        type="checkbox"
        checked={checked}
        disabled={p.disabled}
        onChange={(e) => {
          setChecked(e.target.checked);
          emit(p.onChange, { checked: e.target.checked });
        }}
      />
      <span className="gp-checkbox__box" aria-hidden>
        <svg viewBox="0 0 16 16">
          <path d="M3.5 8.5l3 3 6-7" />
        </svg>
      </span>
      {p.label && <span>{p.label}</span>}
    </label>
  );
}

function Tabs({ node }: ViewProps) {
  const p = node.props as unknown as TabsProps;
  const emit = useEmit();
  const [active, setActive] = useEchoSafeValue(p.active, p.items[0]?.id ?? "");
  const select = (id: string) => {
    if (id === active) return;
    setActive(id);
    emit(p.onSelect, { id });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const i = p.items.findIndex((t) => t.id === active);
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : -2;
    if (next === -2) return;
    const item = p.items[(next + p.items.length) % p.items.length];
    if (item) {
      e.preventDefault();
      select(item.id);
      (e.currentTarget.querySelector(`[data-tab="${CSS.escape(item.id)}"]`) as HTMLElement | null)?.focus();
    }
  };
  return (
    <div role="tablist" className={cls("gp-tabs", `gp-tabs--${p.variant ?? "line"}`)} style={styleToCss(node.style)} onKeyDown={onKeyDown}>
      {p.items.map((t) => (
        <div
          key={t.id}
          role="tab"
          data-tab={t.id}
          tabIndex={t.id === active ? 0 : -1}
          aria-selected={t.id === active}
          className={cls("gp-tab", t.id === active && "is-active")}
          onMouseDown={(e) => e.button === 1 && t.closable && (e.preventDefault(), emit(p.onClose, { id: t.id }))}
          onClick={() => select(t.id)}
        >
          {t.icon && <IconGlyph name={t.icon} size={15} />}
          <span>{t.label}</span>
          {t.closable && (
            <button
              type="button"
              className="gp-tab__close"
              aria-label={`Close ${t.label}`}
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                emit(p.onClose, { id: t.id });
              }}
            >
              <IconGlyph name="x" size={13} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// --- Window parts --------------------------------------------------------------

const INTERACTIVE = "button, input, textarea, select, a, [role=tab], [contenteditable]";

/** Drag the window by empty space; double click maximizes. */
function useWindowDrag(maximize = true) {
  const rt = useRuntime();
  return (e: MouseEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(INTERACTIVE)) return;
    e.preventDefault();
    if (e.detail === 2) {
      if (maximize) rt.win.toggleMaximize();
    } else {
      rt.win.startDragging();
    }
  };
}

function DragRegion({ node }: ViewProps) {
  const p = (node.props ?? {}) as DragRegionProps;
  const onMouseDown = useWindowDrag(p.doubleClick !== "none");
  return (
    <div className="gp-drag-region" style={styleToCss(node.style)} onMouseDown={onMouseDown}>
      <NodeChildren node={node} />
    </div>
  );
}

function WindowControls({ node }: ViewProps) {
  const rt = useRuntime();
  const { maximized } = useHostState();
  // In a browser tab (web, web-standalone) and on the phone there is no window to minimize or close.
  if (rt.win.environment === "web" || appInPage(rt.win.environment)) return null;
  const style = rt.win.platform === "windows" ? "windows" : "linux";
  return (
    <div className={cls("gp-window-controls", `gp-window-controls--${style}`)} style={styleToCss(node.style)}>
      <button type="button" className="gp-wc" aria-label="Minimize" onClick={() => rt.win.minimize()}>
        <svg viewBox="0 0 10 10">
          <path d="M1 5.5h8" />
        </svg>
      </button>
      <button type="button" className="gp-wc" aria-label={maximized ? "Restore" : "Maximize"} onClick={() => rt.win.toggleMaximize()}>
        {maximized ? (
          <svg viewBox="0 0 10 10">
            <path d="M2.5 3.5h4v4h-4z M3.5 3.5v-1h4v4h-1" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10">
            <path d="M1.5 1.5h7v7h-7z" />
          </svg>
        )}
      </button>
      <button type="button" className="gp-wc gp-wc--close" aria-label="Close" onClick={() => void rt.requestClose()}>
        <svg viewBox="0 0 10 10">
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />
        </svg>
      </button>
    </div>
  );
}

/** Title bar (D-065): icon, title, subtitle, children, window buttons. */
function TitleBar({ node }: ViewProps) {
  const p = node.props as unknown as TitleBarProps;
  const onMouseDown = useWindowDrag();
  const children = node.children ?? [];
  return (
    <div className={cls("gp-titlebar", rowKind(node) === "header" && "gp-row--header")} style={styleToCss(node.style)} onMouseDown={onMouseDown}>
      <div className="gp-titlebar__name">
        {p.icon && <IconGlyph name={p.icon} size={18} style={{ color: "var(--gp-accent)" }} />}
        <span className="gp-titlebar__title">{p.title}</span>
        {p.subtitle && <span className="gp-titlebar__extra">{p.subtitle}</span>}
      </div>
      {!children.some((k) => k.type === "Spacer") && <div className="gp-spacer" />}
      <NodeChildren node={node} />
      <WindowControls node={{ type: "WindowControls" }} />
    </div>
  );
}

// --- Panels ----------------------------------------------------------------------

/** Panel with a header (D-065). The buttons of the header are in the child PanelActions. */
function Panel({ node }: ViewProps) {
  const p = node.props as unknown as PanelProps;
  const buttons = (node.children ?? []).filter((k) => k.type === "PanelActions");
  const content = (node.children ?? []).filter((k) => k.type !== "PanelActions");
  return (
    <section className="gp-panel" aria-label={p.title} style={styleToCss(node.style)}>
      <div className="gp-panel__header">
        <span className="gp-panel__title">{p.title}</span>
        <span className="gp-panel__info">{p.info}</span>
        <NodeChildren node={{ type: "PanelActions", children: buttons }} />
      </div>
      <NodeChildren node={{ type: "Panel", children: content }} />
    </section>
  );
}
/** Settings page (D-067): heading, back, sections in a readable width. */
function SettingsPage({ node }: ViewProps) {
  const p = node.props as unknown as SettingsPageProps;
  const emit = useEmit();
  return (
    <section className="gp-settings" aria-label={p.title} style={styleToCss(node.style)}>
      <div className="gp-settings__column">
        <div className="gp-settings__header">
          {p.onBack && (
            <button type="button" className="gp-button gp-button--ghost gp-button--icon" title={TEXTS.back} aria-label={TEXTS.back} onClick={() => emit(p.onBack)}>
              <IconGlyph name="arrow-left" />
            </button>
          )}
          <div className="gp-label gp-label--title">{p.title}</div>
        </div>
        <NodeChildren node={node} />
      </div>
    </section>
  );
}

/** Section of settings: a card on the page, without a frame in a dialog (styles.css). */
function SettingsSection({ node }: ViewProps) {
  const p = node.props as unknown as SettingsSectionProps;
  return (
    <section className="gp-section" aria-label={p.title} style={styleToCss(node.style)}>
      <div className="gp-section__title">
        {p.icon && <IconGlyph name={p.icon} />}
        <span>{p.title}</span>
      </div>
      {p.text && <div className="gp-label gp-label--muted">{p.text}</div>}
      <NodeChildren node={node} />
    </section>
  );
}

/** What is running or went wrong (D-067). */
function Status({ node }: ViewProps) {
  const p = (node.props ?? {}) as StatusProps;
  const emit = useEmit();
  if (!p.busy && !p.error) return null;
  return (
    <div className="gp-status" style={styleToCss(node.style)}>
      {p.busy && (
        <div className="gp-status__running" role="status">
          <ProgressBar node={{ type: "ProgressBar", props: p.value === undefined ? {} : { value: p.value } }} />
          <div className="gp-label gp-label--caption">{p.busy}</div>
        </div>
      )}
      {p.error && (
        <div className="gp-status__error" role="alert">
          <span>{p.error}</span>
          {p.onDismiss && (
            <button type="button" className="gp-button gp-button--ghost gp-button--icon" title={TEXTS.close} aria-label={TEXTS.close} onClick={() => emit(p.onDismiss)}>
              <IconGlyph name="x" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Choose a file or folder (D-067): path and button; the host opens the dialog itself. */
function FileField({ node }: ViewProps) {
  const p = (node.props ?? {}) as FileFieldProps;
  const rt = useRuntime();
  const emit = useEmit();
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choose = async () => {
    setOpened(true);
    setError(null);
    try {
      const { kind = "file", title, directory, fileName, filters, places } = p;
      const withoutEmpty = Object.fromEntries(Object.entries({ kind, title, directory, fileName, filters, places }).filter(([, v]) => v !== undefined));
      const [path] = await rt.chooseFile(withoutEmpty as unknown as Parameters<typeof rt.chooseFile>[0]);
      if (path) emit(p.onChange, { value: path });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setOpened(false);
    }
  };
  const field = (
    <div className="gp-file-field" style={p.label ? undefined : styleToCss(node.style)}>
      <div className={cls("gp-file-field__path", p.clearable && "gp-secret-field")}>
        <input className="gp-textfield" readOnly value={p.value ?? ""} placeholder={p.placeholder} title={p.value || undefined} disabled={p.disabled} aria-label={p.label ?? p.title} />
        {p.clearable && (
          <button
            type="button"
            className={cls("gp-secret-field__eye", !p.value && "is-invisible")}
            title={TEXTS.clear}
            aria-label={TEXTS.clear}
            disabled={p.disabled || !p.value}
            onClick={() => emit(p.onChange, { value: "" })}
          >
            <IconGlyph name="x" />
          </button>
        )}
      </div>
      <button type="button" className="gp-button gp-button--secondary" disabled={p.disabled || opened || !rt.win.openDialog} onClick={() => void choose()}>
        <IconGlyph name={p.kind === "save" ? "save" : "folder-open"} />
        <span>{p.buttonLabel ?? TEXTS.choose}</span>
      </button>
    </div>
  );
  if (!p.label && !error) return field;
  return (
    <div className="gp-field" style={p.label ? styleToCss(node.style) : undefined}>
      {p.label && <span className="gp-field__label">{p.label}</span>}
      {field}
      {error && <div className="gp-status__error" role="alert">{error}</div>}
    </div>
  );
}

const PanelActions = ({ node }: ViewProps) => <Container node={node} className="gp-panel__buttons" />;

// --- Register -------------------------------------------------------------------

export const registry: Record<Node["type"], (p: ViewProps) => ReactNode> = {
  Column,
  Row,
  Card,
  Spacer,
  Separator,
  Label,
  Icon,
  Button,
  TextField,
  Checkbox,
  Tabs,
  DragRegion,
  WindowControls,
  ...dataComponents,
  GroupedList,
  ProgressBar,
  Dialog,
  Player,
  TextCompare,
  Barcode,
  Image,
  ZoomView,
  TitleBar,
  Panel,
  PanelActions,
  FileField,
  Status,
  SettingsPage,
  SettingsSection,
};

export function NodeView({ node }: ViewProps): ReactNode {
  const View = registry[node.type];
  return <View node={node} />;
}
