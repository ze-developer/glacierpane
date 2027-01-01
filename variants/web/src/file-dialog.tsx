// File dialog in the browser – for interfaces that do not run on the app's computer (web: app on a server) or entirely
// in the browser (web-standalone).
//
// The user can
// - upload files or a folder from their computer (capability "dialog.upload"): with web to the app's computer, with
//   web-standalone into the browser;
// - with web, browse the places the app names (`places`, capability "dialog.places") – only there, nowhere else on the
//   server.
// In every case the app gets paths back (`dialog.open`), as on the desktop.
import type { DialogOpen } from "@glacierpane/protocol";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { IconGlyph } from "./components.tsx";

type Options = Omit<DialogOpen, "op" | "id">;

/** A file to upload with its path relative to the selection (“Album/01.mp3”). */
export interface Upload {
  file: File;
  path: string;
}

/** Where the dialog puts files and where it can browse – per environment. */
export interface FileSource {
  /** Where uploads go (for the hint in the dialog). */
  target: string;
  /** Upload; result: paths the app can read (same order as `files`). */
  upload(files: Upload[], progress: (done: number) => void): Promise<string[]>;
  /** Content of a folder in a place (missing with web-standalone). */
  list?(path: string): Promise<{ folder: string[]; files: string[] }>;
}

interface Opened {
  nr: number;
  options: Options;
  source: FileSource;
  done: (paths: string[]) => void;
}

// --- State: at most one file dialog at a time -------------------------------------------
let opened: Opened | null = null;
let next = 1;
const listener = new Set<() => void>();
const report = () => listener.forEach((f) => f());

/** Show the dialog; result: chosen paths (empty = cancelled). */
export function openFileDialog(options: Options, source: FileSource): Promise<string[]> {
  if (opened) return Promise.reject(new Error("A file dialog is already open."));
  if (options.kind === "save" && !source.list) {
    // web-standalone: on download the browser itself asks for the location (writeFile).
    const extension = options.filters?.[0]?.extensions[0];
    return Promise.resolve([`/browser/download/${options.fileName ?? `Untitled${extension ? `.${extension}` : ""}`}`]);
  }
  if (options.kind === "save" && !options.places?.length) {
    return Promise.reject(new Error("unsupported: here saving only works into a place of the app (places); downloading comes later."));
  }
  return new Promise((resolve) => {
    opened = {
      nr: next++,
      options,
      source,
      done: (paths) => {
        opened = null;
        report();
        resolve(paths);
      },
    };
    report();
  });
}

/** Mount in HostApp: shows the open file dialog. */
export function FileDialogLayer() {
  const o = useSyncExternalStore(
    (f) => {
      listener.add(f);
      return () => listener.delete(f);
    },
    () => opened,
  );
  return o ? <FileDialog key={o.nr} {...o} /> : null;
}

// --- Dialog -------------------------------------------------------------------------------

/**
 * Android turns extensions into MIME types and blocks files it classifies differently (`.wav`: audio/wav instead of
 * audio/x-wav). So show everything there; the check happens after choosing.
 */
const ANDROID = /Android/i.test(navigator.userAgent);

const extension = (name: string) => name.split(".").pop()?.toLowerCase() ?? "";
const merge = (folder: string, name: string) => `${folder.replace(/\/$/, "")}/${name}`;

function FileDialog({ options: o, source, done }: Opened) {
  const places = source.list ? (o.places ?? []) : [];
  const [place, setPlace] = useState(places[0] ?? null);
  const [folder, setFolder] = useState(places[0]?.path ?? "");
  const [content, setContent] = useState<{ folder: string[]; files: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [name, setName] = useState(o.fileName ?? "");
  const [load, setLoading] = useState<{ done: number; from: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const extensions = new Set((o.filters ?? []).flatMap((f) => f.extensions.map((e) => e.toLowerCase())));
  const fits = (n: string) => extensions.size === 0 || extensions.has(extension(n));

  useEffect(() => {
    panel.current?.focus();
    const root = document.getElementById("root");
    root?.setAttribute("inert", "");
    return () => root?.removeAttribute("inert");
  }, []);

  useEffect(() => {
    if (!source.list || !folder) return;
    let active = true;
    setContent(null);
    setChosen([]);
    source.list(folder).then(
      (i) => active && (setContent(i), setError(null)),
      (e: unknown) => active && setError((e as Error).message ?? String(e)),
    );
    return () => {
      active = false;
    };
  }, [source, folder]);

  const title = o.title ?? (o.kind === "folder" ? "Choose folder" : o.kind === "save" ? "Save as" : o.multiple ? "Opening files" : "Open file");

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    const list: Upload[] = [...files]
      .map((file) => ({ file, path: file.webkitRelativePath || file.name }))
      .filter((d) => o.kind === "folder" || fits(d.file.name));
    if (!list.length) {
      setError("No matching file chosen.");
      return;
    }
    setLoading({ done: 0, from: list.length });
    try {
      const paths = await source.upload(list, (n) => setLoading({ done: n, from: list.length }));
      if (o.kind === "folder") {
        // Folder: the path of the uploaded top folder.
        const top = list[0]!.path.split("/")[0]!;
        const p0 = paths[0]!;
        done([p0.slice(0, p0.length - list[0]!.path.length) + top]);
      } else {
        done(o.multiple ? paths : paths.slice(0, 1));
      }
    } catch (e) {
      setLoading(null);
      setError(`Upload failed: ${(e as Error).message ?? e}`);
    }
  }

  function confirm() {
    if (o.kind === "save") {
      if (name.trim()) done([merge(folder, name.trim())]);
      return;
    }
    if (o.kind === "folder") {
      done([chosen[0] ? merge(folder, chosen[0]) : folder]);
      return;
    }
    if (chosen.length) done(chosen.map((n) => merge(folder, n)));
  }

  function choose(n: string, multiple: boolean) {
    if (o.kind === "save") setName(n);
    setChosen((g) => (multiple && o.multiple ? (g.includes(n) ? g.filter((x) => x !== n) : [...g, n]) : [n]));
  }

  const placeRoot = place?.path ?? "";
  const relative = folder.slice(placeRoot.length).split("/").filter(Boolean);
  const filesVisible = o.kind === "folder" ? [] : (content?.files.filter(fits) ?? []);
  const button = o.kind === "save" ? "Save" : o.kind === "folder" ? "Choose folder" : "Open";
  const buttonActive = o.kind === "save" ? name.trim() !== "" : o.kind === "folder" ? folder !== "" : chosen.length > 0;

  return createPortal(
    <div className="gp-dialog" onMouseDown={(e) => e.target === e.currentTarget && done([])}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="gp-dialog__panel gp-file-dialog"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            done([]);
          } else if (e.key === "Enter" && buttonActive && !(e.target instanceof HTMLButtonElement)) {
            e.preventDefault();
            confirm();
          }
        }}
      >
        <div className="gp-dialog__header">
          <span className="gp-dialog__title">{title}</span>
          <button type="button" className="gp-button gp-button--ghost gp-button--icon" aria-label="Cancel" onClick={() => done([])}>
            <IconGlyph name="x" />
          </button>
        </div>
        <div className="gp-dialog__body">
          {o.kind !== "save" && (
            <div className="gp-file-dialog__upload">
              <button type="button" className="gp-button gp-button--secondary" disabled={load !== null} onClick={() => input.current?.click()}>
                <IconGlyph name="upload" />
                {o.kind === "folder" ? "Folder from this device …" : o.multiple ? "Files from this device …" : "File from this device …"}
              </button>
              <span className="gp-file-dialog__hint">
                {load ? `Uploading … ${load.done} of ${load.from}` : source.target}
              </span>
              <input
                ref={input}
                type="file"
                hidden
                multiple={o.kind === "folder" || o.multiple === true}
                accept={extensions.size && !ANDROID ? [...extensions].map((e) => `.${e}`).join(",") : undefined}
                {...(o.kind === "folder" ? { webkitdirectory: "" } : {})}
                onChange={(e) => void upload(e.currentTarget.files)}
              />
            </div>
          )}
          {places.length > 0 && (
            <div className="gp-file-dialog__places">
              <div className="gp-file-dialog__side" role="listbox" aria-label="Places">
                {places.map((p) => (
                  <button
                    type="button"
                    key={p.path}
                    role="option"
                    aria-selected={place?.path === p.path}
                    className="gp-file-dialog__entry"
                    onClick={() => {
                      setPlace(p);
                      setFolder(p.path);
                    }}
                  >
                    <IconGlyph name="hard-drive" />
                    <span>{p.name}</span>
                  </button>
                ))}
              </div>
              <div className="gp-file-dialog__main">
                <div className="gp-file-dialog__path">
                  <button type="button" className="gp-button gp-button--ghost" onClick={() => setFolder(placeRoot)}>
                    {place?.name}
                  </button>
                  {relative.map((part, i) => (
                    <span key={i} className="gp-file-dialog__crumb">
                      <IconGlyph name="chevron-right" size={14} />
                      <button
                        type="button"
                        className="gp-button gp-button--ghost"
                        onClick={() => setFolder(merge(placeRoot, relative.slice(0, i + 1).join("/")))}
                      >
                        {part}
                      </button>
                    </span>
                  ))}
                </div>
                <div className="gp-file-dialog__list" role="listbox" aria-multiselectable={o.multiple === true}>
                  {error && <div className="gp-file-dialog__empty">{error}</div>}
                  {!error && !content && <div className="gp-file-dialog__empty">Load …</div>}
                  {content?.folder.map((n) => (
                    <button
                      type="button"
                      key={`o:${n}`}
                      role="option"
                      aria-selected={o.kind === "folder" && chosen.includes(n)}
                      className="gp-file-dialog__entry"
                      onClick={(e) => (o.kind === "folder" ? choose(n, e.ctrlKey || e.metaKey) : setFolder(merge(folder, n)))}
                      onDoubleClick={() => setFolder(merge(folder, n))}
                    >
                      <IconGlyph name="folder" />
                      <span>{n}</span>
                    </button>
                  ))}
                  {filesVisible.map((n) => (
                    <button
                      type="button"
                      key={`d:${n}`}
                      role="option"
                      aria-selected={chosen.includes(n)}
                      className="gp-file-dialog__entry"
                      onClick={(e) => choose(n, e.ctrlKey || e.metaKey)}
                      onDoubleClick={() => (o.kind === "save" ? setName(n) : done([merge(folder, n)]))}
                    >
                      <IconGlyph name="file" />
                      <span>{n}</span>
                    </button>
                  ))}
                  {content && !content.folder.length && !filesVisible.length && <div className="gp-file-dialog__empty">Empty</div>}
                </div>
              </div>
            </div>
          )}
          {o.kind === "save" && (
            <input className="gp-textfield" placeholder="File name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
          )}
          {error && places.length === 0 && <div className="gp-file-dialog__error">{error}</div>}
          <div className="gp-file-dialog__footer">
            <button type="button" className="gp-button gp-button--secondary" onClick={() => done([])}>
              Cancel
            </button>
            {places.length > 0 && (
              <button type="button" className="gp-button gp-button--primary" disabled={!buttonActive} onClick={confirm}>
                {button}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
