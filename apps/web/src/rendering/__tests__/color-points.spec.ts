import { describe, expect, it } from "vitest";
import {
  BAND_HUE_DEG, COLOR_POINTS_MAX, colorPointWeights, colorPointsFromBands, evaluateColorPoints, huesFold, normalizeColorPoints, packColorPoints, sweepColorPoints,
  type ColorPoint,
} from "../color-points";
import { colorAt, colorSamples, colorSource } from "../color-samples";
import { oklabToProPhoto, smoothstep } from "../color-spaces";
import { HSL_CENTERS, HSL_RIGHT_GAP } from "../hsl-bands";

// The eight-band mixer the points replaced, as it weighed band k at hue h
// (radians): the reference old edits have to keep rendering to.
function hslBandWeight(k: number, h: number): number {
  const turn = (h - HSL_CENTERS[k]!) / (2 * Math.PI), d = (turn - Math.floor(turn + 0.5)) * 2 * Math.PI;
  return smoothstep(0, 1, 1 - Math.abs(d) / (d >= 0 ? HSL_RIGHT_GAP[k]! : HSL_RIGHT_GAP[(k + 7) % 8]!));
}

const point = (hue: number, over: Partial<ColorPoint> = {}): ColorPoint =>
  ({ id: `h${hue}`, hue, dH: 0, dS: 0, dL: 0, width: 40, tension: 0, ...over });

describe("colour points", () => {
  it("render an edit stored as eight bands exactly as the bands did", () => {
    const cases = [
      [[0, 0, 0, 60, 0, 0, 0, 0], [], []],
      [[-100, 0, 0, 0, 0, 0, 0, 100], [20, 0, 0, 0, 0, 0, 0, 0], []],
      [[5, -20, 30, 60, -80, 100, 7, -9], [1, 2, 3, 4, 5, 6, 7, 8], [-50, 0, 50, 0, 0, 90, 0, 0]],
    ];
    for (const [hue, sat, lum] of cases) {
      const points = colorPointsFromBands(hue, sat, lum);
      for (let h = 0; h < 360; h += 0.5) {
        const w = Array.from({ length: 8 }, (_, k) => hslBandWeight(k, h * Math.PI / 180));
        const sum = (v: number[] = []) => w.reduce((a, x, k) => a + x * (v[k] ?? 0), 0) / 100;
        const got = evaluateColorPoints(points, h);
        expect(got.dH).toBeCloseTo(sum(hue) * BAND_HUE_DEG, 6);
        expect(got.dS).toBeCloseTo(sum(sat), 8);
        expect(got.dL).toBeCloseTo(sum(lum), 8);
      }
    }
    expect(colorPointsFromBands([0, 0], [], [])).toEqual([]);
  });

  it("are exact on their own hue and leave what they do not reach alone", () => {
    for (const tension of [-1, -0.4, 0, 0.6, 1]) {
      const points = [point(100, { dH: 20, tension }), point(120, { dS: 0.5, tension: 1 })];
      expect(evaluateColorPoints(points, 100)).toEqual({ dH: 20, dS: 0, dL: 0 });
      expect(evaluateColorPoints(points, 120).dS).toBeCloseTo(0.5, 9);
      expect(evaluateColorPoints(points, 59.9)).toEqual({ dH: 0, dS: 0, dL: 0 });
      for (let h = 0; h < 360; h++) expect(colorPointWeights(points, h).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1 + 1e-9);
    }
  });

  it("order their falloff by tension, and wrap past 0°", () => {
    const at = (tension: number) => evaluateColorPoints([point(350, { dS: 1, tension })], 10).dS;
    expect(at(-1)).toBeLessThan(at(0));
    expect(at(0)).toBeLessThan(at(1));
    expect(at(0)).toBeCloseTo(0.5, 9);
  });

  it("know when a shift swaps hues", () => {
    expect(huesFold(sweepColorPoints([point(100, { dH: 20 })]))).toBe(false);
    expect(huesFold(sweepColorPoints([point(100, { dH: 60 })]))).toBe(true);
    expect(huesFold(sweepColorPoints([point(100, { dH: 60, width: 120 })]))).toBe(false);
  });

  it("come out of a stored or suggested list in range, distinct and few enough", () => {
    const got = normalizeColorPoints([{ hue: -10, dH: 999, dS: -5, width: 1 }, { hue: 351 }, { hue: NaN }, { id: "x", hue: 90 }, { id: "x", hue: 120 }]);
    expect(got.map(p => p.hue)).toEqual([350, 90, 120]);
    expect(got[0]).toMatchObject({ dH: 180, dS: -1, width: 5, tension: 0 });
    expect(new Set(got.map(p => p.id)).size).toBe(3);
    expect(normalizeColorPoints(Array.from({ length: 40 }, (_, i) => ({ hue: i * 9 })))).toHaveLength(COLOR_POINTS_MAX);
  });

  it("pack the reach the weights use", () => {
    const { count, b } = packColorPoints([point(10, { width: 90 }), point(350)]);
    expect(count).toBe(2);
    expect([b[0], b[1]].map(v => Math.round(v! * 180 / Math.PI))).toEqual([90, 20]);
  });
});

describe("colour samples", () => {
  it("read a colour's Oklab hue from the decode, y down", () => {
    const rgb = oklabToProPhoto([0.6, 0, 0.1]); // hue 90°
    const px = new Float32Array(4 * 4 * 3).fill(0.2);
    for (let i = 0; i < 8; i++) px.set(rgb, i * 3); // the top half
    const src = colorSource(px, 4, 4);
    expect(colorAt(src, 0.5, 0.1, 6500, 0)!.hue).toBeCloseTo(90, 1);
    expect(colorAt(src, 0.5, 0.1, 6500, 0)!.sel).toBe(1);
    expect(colorAt(src, 0.5, 0.9, 6500, 0)!.sel).toBe(0);
    expect(colorAt(src, 1.2, 0.5, 6500, 0)).toBeNull();
    expect(colorSamples(src, 6500, 0)).toHaveLength(16);
  });
});
