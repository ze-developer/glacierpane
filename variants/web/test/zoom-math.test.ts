import { describe, expect, it } from "vitest";
import { limits, zoomTo } from "../src/zoom-math.ts";

const m = { width: 400, height: 600, contentWidth: 400, contentHeight: 300 };
const g = limits();

describe("ZoomView (D-061)", () => {
  it("holds the point under the finger in place", () => {
    const at = { x: 100, y: 0 };
    const a = zoomTo({ z: 1, x: 0, y: 0 }, 2, at, m, g);
    expect(a).toEqual({ z: 2, x: -100, y: 0 });
    // Point in the content under the finger: before (100 - 0) / 1, afterwards the same.
    expect((at.x - a.x) / a.z).toBe(100);
  });
  it("moves only as far as the content extends, and centers it when shrinking", () => {
    expect(zoomTo({ z: 2, x: 9999, y: 50 }, 2, { x: 0, y: 0 }, m, g)).toEqual({ z: 2, x: 200, y: 0 });
    expect(zoomTo({ z: 2, x: 200, y: 0 }, 0.5, { x: 50, y: 50 }, m, g)).toMatchObject({ z: 0.5, x: 0, y: 0 });
  });
  it("fit: entirely visible at most", () => {
    expect(limits(0.3, "fit", { width: 400, height: 600, contentWidth: 320, contentHeight: 320 })).toEqual({ min: 0.3, max: 1.25 });
    expect(limits(0.3, "fit", { width: 400, height: 64, contentWidth: 320, contentHeight: 320 })).toEqual({ min: 0.2, max: 0.2 });
  });
  it("stays within the limits", () => {
    expect(zoomTo({ z: 1, x: 0, y: 0 }, 99, { x: 0, y: 0 }, m, g).z).toBe(8);
    expect(zoomTo({ z: 1, x: 0, y: 0 }, 0.01, { x: 0, y: 0 }, m, limits(0.4, 2)).z).toBe(0.4);
  });
});
