// Context menu: the entries come from the app (MenuEntry), the host shows them at the mouse position and reports the
// choice. Operation: arrows, Home/End, Enter, Escape; a click outside, leaving the window or scrolling closes it.
import type { MenuEntry } from "@glacierpane/protocol";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconGlyph } from "./components.tsx";

type Command = Extract<MenuEntry, { id: string }>;
const isCommand = (e: MenuEntry): e is Command => "id" in e;

export interface MenuPlace {
  x: number;
  y: number;
}

export function ContextMenu({ entries, place, onChoice, onClose }: {
  entries: MenuEntry[];
  place: MenuPlace;
  onChoice: (id: string) => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [location, setLocation] = useState<MenuPlace>(place);
  const closedRef = useRef(onClose);
  closedRef.current = onClose;

  // Keep inside the window: too little room on the right/below → open to the left/upwards.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const x = place.x + r.width > window.innerWidth - 4 ? Math.max(4, place.x - r.width) : place.x;
    const y = place.y + r.height > window.innerHeight - 4 ? Math.max(4, place.y - r.height) : place.y;
    setLocation({ x, y });
    el.querySelector<HTMLElement>(".gp-menu__item:not(:disabled)")?.focus();
  }, [place.x, place.y]);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const beside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) closedRef.current();
    };
    const closed = () => closedRef.current();
    document.addEventListener("pointerdown", beside, true);
    document.addEventListener("contextmenu", beside, true);
    window.addEventListener("blur", closed);
    window.addEventListener("resize", closed);
    document.addEventListener("scroll", closed, true);
    return () => {
      document.removeEventListener("pointerdown", beside, true);
      document.removeEventListener("contextmenu", beside, true);
      window.removeEventListener("blur", closed);
      window.removeEventListener("resize", closed);
      document.removeEventListener("scroll", closed, true);
      before?.focus?.();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    const buttons = [...(box.current?.querySelectorAll<HTMLElement>(".gp-menu__item:not(:disabled)") ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => buttons[(n + buttons.length) % buttons.length]?.focus();
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? -1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else if (e.key === "Escape" || e.key === "Tab") onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <div
      ref={box}
      role="menu"
      className="gp-menu"
      style={{ left: location.x, top: location.y }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {entries.map((e, i) =>
        isCommand(e) ? (
          <button
            key={e.id}
            type="button"
            role="menuitem"
            className="gp-menu__item"
            disabled={e.disabled}
            onClick={() => {
              onClose();
              onChoice(e.id);
            }}
          >
            <span className="gp-menu__icon">{e.icon ? <IconGlyph name={e.icon} size={15} /> : null}</span>
            <span className="gp-menu__label">{e.label}</span>
            {e.hint ? <span className="gp-menu__hint">{e.hint}</span> : null}
          </button>
        ) : (
          <div key={`t${i}`} role="separator" className="gp-menu__sep" />
        ),
      )}
    </div>,
    document.body,
  );
}
