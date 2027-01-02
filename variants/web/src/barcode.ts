// Drawing barcodes (`Barcode`, D-059) – without React, so that tests can check them with a real reader.
// The drawing library is large; controls load this file only when a code is to be seen.
import type { BarcodeProps } from "@glacierpane/protocol";
import * as bwip from "bwip-js/browser";

type Encoder = (opts: bwip.RenderOptions, drawing: bwip.DrawingContext<string>) => string;

const KINDS: Record<BarcodeProps["format"], { draw: Encoder; options?: Record<string, unknown>; stroke?: boolean; quiet?: number }> = {
  // quiet: light margin in modules; without it scanners do not find the code (bars: 10, only at the sides). The
  // component's frame adds a bit more.
  qr: { draw: bwip.qrcode, quiet: 2, options: { eclevel: "M" } },
  aztec: { draw: bwip.azteccode },
  datamatrix: { draw: bwip.datamatrix, quiet: 1 },
  pdf417: { draw: bwip.pdf417, quiet: 2 },
  code128: { draw: bwip.code128, stroke: true },
  code39: { draw: bwip.code39ext, stroke: true },
  code93: { draw: bwip.code93, options: { includecheck: true }, stroke: true },
  codabar: { draw: bwip.rationalizedCodabar, stroke: true },
  ean8: { draw: bwip.ean8, stroke: true },
  ean13: { draw: bwip.ean13, stroke: true },
  upca: { draw: bwip.upca, stroke: true },
  upce: { draw: bwip.upce, stroke: true },
  itf: { draw: bwip.interleaved2of5, stroke: true },
  itf14: { draw: bwip.itf14, stroke: true },
};

export interface Barcode {
  /** SVG text; color `currentColor`, surrounded by the quiet zone of the format. */
  svg: string;
  /** Width divided by height. */
  ratio: number;
}

/** Throws if the value cannot be represented in this format. */
export function barcode(p: Pick<BarcodeProps, "format" | "value" | "encoding">): Barcode {
  const kind = KINDS[p.format];
  // code39ext encodes lower-case letters as two characters; what code39 itself can do stays unchanged.
  const bytes = p.encoding === "latin1" ? p.value : String.fromCharCode(...new TextEncoder().encode(p.value));
  // Codabar needs start and stop characters; they are often missing in the data.
  const text = p.format === "codabar" && !/^[A-D].*[A-D]$/i.test(bytes) ? `A${bytes}A` : bytes;
  const svg = kind.draw(
    { bcid: p.format, text, binarytext: true, scale: 1, ...(kind.stroke ? { height: 16 } : {}), ...kind.options } as unknown as bwip.RenderOptions,
    bwip.drawingSVG(),
  );
  const m = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
  if (!m) throw new Error("no image");
  const sideways = kind.stroke ? 10 : (kind.quiet ?? 0);
  const top = kind.stroke ? 0 : sideways;
  const [width, height] = [Number(m[1]) + 2 * sideways, Number(m[2]) + 2 * top];
  return { svg: svg.replace(m[0], `viewBox="${-sideways} ${-top} ${width} ${height}"`).replaceAll("#000000", "currentColor"), ratio: width / height };
}
