import { describe, expect, it } from "vitest";
import { parseRegion, regionPixels, samplePoints } from "../assistantRegion";

describe("parseRegion", () => {
  it("takes a window inside the frame as it is", () => {
    expect(parseRegion({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 })).toEqual({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 });
  });

  it("slides a window that hangs off an edge back inside, at its size", () => {
    expect(parseRegion({ x: 0.8, y: -0.2, w: 0.5, h: 0.5 })).toEqual({ x: 0.5, y: 0, w: 0.5, h: 0.5 });
  });

  it("does not shrink below what is worth enlarging", () => {
    const r = parseRegion({ x: 0.5, y: 0.5, w: 0.001, h: 0.001 })!;
    expect(r.w).toBe(0.02);
    expect(r.h).toBe(0.02);
  });

  it("is no region when there is none, it is malformed, or it is the whole frame", () => {
    expect(parseRegion(undefined)).toBeNull();
    expect(parseRegion("0,0,1,1")).toBeNull();
    expect(parseRegion({ x: 0, y: 0, w: 0.5 })).toBeNull();
    expect(parseRegion({ x: 0, y: 0, w: Number.NaN, h: 0.5 })).toBeNull();
    expect(parseRegion({ x: 0, y: 0, w: 1, h: 1 })).toBeNull();
    expect(parseRegion({ x: 0.2, y: 0.2, w: 4, h: 4 })).toBeNull();
  });
});

describe("regionPixels", () => {
  it("maps fractions to whole pixels of the frame", () => {
    expect(regionPixels({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, 4000, 3000)).toEqual({ x: 1000, y: 1500, w: 2000, h: 750 });
  });

  it("stays inside the frame and never comes out empty", () => {
    expect(regionPixels({ x: 0.98, y: 0.98, w: 0.02, h: 0.02 }, 10, 10)).toEqual({ x: 9, y: 9, w: 1, h: 1 });
    expect(regionPixels({ x: 0.5, y: 0, w: 0.5, h: 1 }, 101, 7)).toEqual({ x: 50, y: 0, w: 51, h: 7 });
  });
});

describe("samplePoints", () => {
  // 4 x 2, top row red, bottom row grey — except the last pixel, white.
  const frame = new Uint8ClampedArray([
    255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
    128, 128, 128, 255, 128, 128, 128, 255, 128, 128, 128, 255, 255, 255, 255, 255,
  ]);

  it("reads the pixel under a point when the radius is smaller than one", () => {
    const [top, bottom, corner] = samplePoints(frame, 4, 2, [{ x: 0, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }], 0);
    expect(top).toEqual({ x: 0, y: 0, rgb: [255, 0, 0], luminance: 54, chroma: 1, hue: 29 });
    expect(bottom).toEqual({ x: 0, y: 1, rgb: [128, 128, 128], luminance: 128, chroma: 0, hue: null });
    expect(corner.rgb).toEqual([255, 255, 255]);
  });

  it("averages over the disc around the point", () => {
    // Radius 0.25 of the long edge = one pixel: the point's pixel and its four neighbours inside the frame.
    const [s] = samplePoints(frame, 4, 2, [{ x: 1 / 3, y: 1 }], 0.25);
    // (1,1) grey, (0,1) grey, (2,1) grey, (1,0) red.
    expect(s.rgb).toEqual([160, 96, 96]);
  });

  it("keeps a point outside the frame on its edge", () => {
    const [s] = samplePoints(frame, 4, 2, [{ x: 7, y: 7 }], 0);
    expect(s.rgb).toEqual([255, 255, 255]);
  });
});
