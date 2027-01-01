// Barcode and Image (D-059). Appearance only via tokens (styles.css).
import type { BarcodeProps, ImageProps } from "@glacierpane/protocol";
import { useEffect, useState } from "react";
import type { ViewProps } from "./components.tsx";
import { useRuntime } from "./context.ts";
import { useImage, useBlobImage } from "./files.ts";
import type { barcode } from "./barcode.ts";
import { styleToCss } from "./style.ts";

/** Once loaded, all further codes are drawn immediately. */
let renderer: typeof barcode | undefined;

// Matrix codes are (almost) square; so their height is known before they are drawn.
const SURFACE = new Set(["qr", "aztec", "datamatrix"]);

export function Barcode({ node }: ViewProps) {
  const p = node.props as unknown as BarcodeProps;
  const rt = useRuntime();
  const [, loaded] = useState(!!renderer);
  useEffect(() => {
    if (renderer) return;
    let active = true;
    void import("./barcode.ts").then((m) => {
      renderer = m.barcode;
      if (active) loaded(true);
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => (p.bright ? rt.keepBright() : undefined), [p.bright, rt]);

  let code: ReturnType<typeof barcode> | null = null;
  let error = false;
  if (renderer) {
    try {
      code = renderer(p);
    } catch (e) {
      console.warn(`[glacierpane] Barcode ${p.format}:`, e);
      error = true;
    }
  }
  const surface = SURFACE.has(p.format);
  return (
    <div className={`gp-barcode ${surface ? "is-surface" : "is-wide"}`} style={styleToCss(node.style)}>
      {error ? (
        <div className="gp-barcode__fallback">{p.value}</div>
      ) : (
        <div
          className="gp-barcode__image"
          role="img"
          aria-label={p.text ?? p.value}
          style={{ aspectRatio: code?.ratio ?? (surface ? 1 : 3) }}
          // Our own SVG from barcode.ts: only paths, no text of the app in it.
          dangerouslySetInnerHTML={{ __html: code?.svg ?? "" }}
        />
      )}
      {p.text && <div className="gp-barcode__text">{p.text}</div>}
    </div>
  );
}

export function Image({ node }: ViewProps) {
  const p = node.props as unknown as ImageProps;
  const rt = useRuntime();
  useEffect(() => (p.bright ? rt.keepBright() : undefined), [p.bright, rt]);
  const file = useImage(p.path);
  const block = useBlobImage(p.blob);
  const url = p.path ? file : block;
  return (
    <div className="gp-image" style={styleToCss(node.style)}>
      {url && <img src={url} alt={p.alt ?? ""} style={{ objectFit: p.fit ?? "contain" }} draggable={false} />}
    </div>
  );
}
