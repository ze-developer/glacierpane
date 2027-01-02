// Barcodes (D-059): drawn, and read again with an independent reader (zxing-cpp).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import type { BarcodeProps } from "@glacierpane/protocol";
import { barcode } from "../src/barcode.ts";

beforeAll(async () => {
  const wasm = readFileSync(createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm"));
  await prepareZXingModule({ overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer }, fireImmediately: true });
});

/** SVG with paths of rectangles or lines → pixels, 4 per unit, with a light margin. */
function pixel(svg: string): ImageData {
  const [, x0, y0, wide, high] = /viewBox="(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/.exec(svg)!.map(Number) as [number, number, number, number, number];
  const [b, h] = [wide + 2 * x0, high + 2 * y0]; // without the quiet zone; the margin R replaces it
  const M = 4, R = 40;
  const width = Math.ceil(b * M) + 2 * R, height = Math.ceil(h * M) + 2 * R;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const fill = (xa: number, ya: number, x1: number, y1: number) => {
    for (let y = Math.round(ya * M); y < Math.round(y1 * M); y++)
      for (let x = Math.round(xa * M); x < Math.round(x1 * M); x++) data.fill(0, ((y + R) * width + x + R) * 4, ((y + R) * width + x + R) * 4 + 3);
  };
  for (const [path] of svg.matchAll(/<path[^>]*>/g)) {
    const thickness = Number(/stroke-width="([\d.]+)"/.exec(path)?.[1] ?? 0);
    const d = / d="([^"]+)"/.exec(path)![1]!;
    if (thickness) {
      for (const [, x1, y1, x2, y2] of d.matchAll(/M([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)/g)) fill(+x1! - thickness / 2, Math.min(+y1!, +y2!), +x2! + thickness / 2, Math.max(+y1!, +y2!));
      continue;
    }
    // Filled polygons, counted even-odd (right-angled): per pixel row the intersections with the vertical edges.
    const edges = d.split("M").filter(Boolean).flatMap((r) => {
      const p = [...r.matchAll(/([\d.]+)[ ,]([\d.]+)/g)].map((m) => [+m[1]!, +m[2]!] as const);
      return p.map((a, i) => [a, p[(i + 1) % p.length]!] as const).filter(([a, b]) => a[1] !== b[1]);
    });
    for (let y = 0; y < h * M; y++) {
      const py = (y + 0.5) / M;
      const x = edges.filter(([a, b]) => a[1] > py !== b[1] > py).map(([a]) => a[0]).sort((a, b) => a - b);
      for (let i = 0; i + 1 < x.length; i += 2) fill(x[i]!, y / M, x[i + 1]!, (y + 1) / M);
    }
  }
  return { data, width, height, colorSpace: "srgb" } as ImageData;
}

const CASES: [BarcodeProps["format"], string, string?][] = [
  ["qr", "https://example.org/t?id=4711"],
  ["aztec", "TICKET-4711-abc"],
  ["datamatrix", "TICKET-4711"],
  ["pdf417", "M1MUSTER/ANNA         EABC123 ZAGFRALH 1234 123Y012A0001 100"],
  ["code128", "Card-0815"],
  ["code39", "CARD-0815"],
  ["code93", "CARD0815"],
  ["codabar", "A40156B"],
  ["ean13", "4006381333931"],
  ["ean8", "96385074"],
  ["upca", "036000291452"],
  ["itf", "123456"],
  ["itf14", "00012345600012"],
];

describe("Barcodes can be read", () => {
  for (const [format, value, expected = value] of CASES) {
    it(format, async () => {
      const r = await readBarcodes(pixel(barcode({ format, value }).svg), { tryHarder: true });
      expect(r.map((c) => c.text.replace(/^0(?=\d{12}$)/, format === "upca" ? "" : "0"))).toEqual([expected]);
    });
  }

  it("latin1: every character exactly one byte (rail tickets are binary data)", async () => {
    const value = String.fromCharCode(...Array.from({ length: 256 }, (_, i) => i));
    for (const format of ["aztec", "qr", "pdf417"] as const) {
      const [c] = await readBarcodes(pixel(barcode({ format, value, encoding: "latin1" }).svg), { tryHarder: true });
      expect([...c!.bytes], format).toEqual(Array.from({ length: 256 }, (_, i) => i));
    }
  });

  it("utf-8: umlauts as two bytes", async () => {
    const [c] = await readBarcodes(pixel(barcode({ format: "qr", value: "Köln €" }).svg));
    expect(new TextDecoder().decode(c!.bytes)).toBe("Köln €");
  });

  it("wrong check digit and unsuitable characters: an error, the host then shows the text", () => {
    expect(() => barcode({ format: "ean13", value: "4006381333930" })).toThrow();
    expect(() => barcode({ format: "itf", value: "ABC" })).toThrow();
    expect(() => barcode({ format: "qr", value: "€", encoding: "latin1" })).toThrow();
  });
});
