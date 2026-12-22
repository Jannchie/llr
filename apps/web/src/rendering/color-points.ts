/**
 * The colour mixer's model: control points on the Oklab hue circle. A point
 * says what becomes of one source hue (turn it, scale its chroma, move its
 * lightness), how far to each side that reaches, and how it falls off there.
 *
 * Same pattern as masks.ts: this file is the tested TS mirror, the uniforms are
 * packed here and the GLSL is generated from the same constants.
 *
 * It replaced eight fixed bands (hsl-bands.ts still holds their geometry). With
 * a point on a band's centre and on both neighbours' the weights are the bands'
 * own, so an edit stored as bands converts without a change to the picture
 * (colorPointsFromBands).
 */
import { glslFloat, mod360, smoothstep } from "./color-spaces";
import { HSL_CENTERS, HSL_RIGHT_GAP } from "./hsl-bands";
import { newId } from "../ui";

export type ColorPoint = {
  id: string;
  hue: number;      // source hue, Oklab degrees 0..360
  dH: number;       // hue turn, degrees
  dS: number;       // chroma change: -1 grey, 0 none, 1 double
  dL: number;       // lightness change, in units of COLOR_LUM_STEP
  width: number;    // reach to each side, degrees
  tension: number;  // -1 peaked .. 0 smooth .. 1 flat-topped
};

/** As many as fit in the uniform space the eight bands' three arrays took. */
export const COLOR_POINTS_MAX = 12;
export const COLOR_POINT_RANGE = {
  dH: [-180, 180], dS: [-1, 2], dL: [-2, 2], width: [5, 180], tension: [-1, 1],
} as const;
export const COLOR_POINT_WIDTH = 40;
/** Two points nearer than this are one colour: the second would be all edge. */
export const COLOR_POINT_GAP = 4;
/** Oklab L moved per unit of dL. */
export const COLOR_LUM_STEP = 0.15;
/** Hue turn of a full (±100) band slider, degrees. */
export const BAND_HUE_DEG = 0.5 * 180 / Math.PI;

const DEG = Math.PI / 180;
/** a - b on the hue circle, -180..180. */
export const hueDiff = (a: number, b: number): number => mod360(a - b + 180) - 180;

export const newColorPoint = (hue: number, init: Partial<ColorPoint> = {}): ColorPoint =>
  ({ id: newId(), hue: mod360(hue), dH: 0, dS: 0, dL: 0, width: COLOR_POINT_WIDTH, tension: 0, ...init });
/** The point nearest a hue, if one is within `reach` degrees of it. */
export function pointNear(points: readonly ColorPoint[], hue: number, reach = COLOR_POINT_GAP): ColorPoint | null {
  let best: ColorPoint | null = null;
  for (const p of points) {
    const d = Math.abs(hueDiff(p.hue, hue));
    if (d < reach) { best = p; reach = d; }
  }
  return best;
}

const EDITS = ["dH", "dS", "dL"] as const;
export const isIdlePoint = (p: ColorPoint): boolean => EDITS.every(k => p[k] === 0);
export const colorPointsActive = (points: readonly ColorPoint[]): boolean => points.some(p => !isIdlePoint(p));

/** Reach counter-clockwise and clockwise: `width`, or the neighbour when it is nearer. */
function spans(points: readonly ColorPoint[], p: ColorPoint): [number, number] {
  let up = p.width, down = p.width;
  for (const q of points) {
    if (q === p) continue;
    const gap = mod360(q.hue - p.hue);
    if (gap === 0) continue;
    up = Math.min(up, gap); down = Math.min(down, 360 - gap);
  }
  return [up, down];
}

// How far a peaked point steepens and how much of the reach a flat one holds.
const PEAK = 3, FLAT = 0.85;

/** Each point's share at an Oklab hue (degrees), as a function of the hue. Mirrors the shader's loop. */
function weigher(points: readonly ColorPoint[]): (h: number) => number[] {
  const reach = points.map(p => spans(points, p));
  return (h) => {
    const out = points.map((p, i) => {
      const d = hueDiff(h, p.hue), [up, down] = reach[i]!;
      const u = Math.max(0, 1 - Math.abs(d) / (d >= 0 ? up : down));
      return p.tension < 0 ? smoothstep(0, 1, u ** (1 - PEAK * p.tension)) : smoothstep(0, 1 - FLAT * p.tension, u);
    });
    // Flat-topped neighbours overlap past 1; sharing it out keeps every point's
    // own value exact, since the others weigh nothing there.
    const sum = out.reduce((a, b) => a + b, 0);
    return sum > 1 ? out.map(w => w / sum) : out;
  };
}
export const colorPointWeights = (points: readonly ColorPoint[], h: number): number[] => weigher(points)(h);

export type ColorShift = Pick<ColorPoint, (typeof EDITS)[number]>;
function evaluator(points: readonly ColorPoint[]): (h: number) => ColorShift {
  const weights = weigher(points);
  return (h) => {
    const out = { dH: 0, dS: 0, dL: 0 };
    weights(h).forEach((w, i) => { for (const k of EDITS) out[k] += w * points[i]![k]; });
    return out;
  };
}
export const evaluateColorPoints = (points: readonly ColorPoint[], h: number): ColorShift => evaluator(points)(h);

/** What the points do to every whole degree of the circle. */
export function sweepColorPoints(points: readonly ColorPoint[]): ColorShift[] {
  const at = evaluator(points);
  return Array.from({ length: 360 }, (_, h) => at(h));
}

/** Whether two source hues of a sweep swap order, which can print as a band in a gradient. */
export const huesFold = (sweep: readonly ColorShift[]): boolean =>
  sweep.some((v, h) => 1 + sweep[(h + 1) % sweep.length]!.dH - v.dH < -0.01);

/** The mixer's uniforms: (hue, dH in radians, dS, dL) and (reach up, reach down in radians, tension, -). */
export function packColorPoints(points: readonly ColorPoint[]): { count: number; a: Float32Array; b: Float32Array } {
  const a = new Float32Array(COLOR_POINTS_MAX * 4), b = new Float32Array(COLOR_POINTS_MAX * 4);
  const used = points.slice(0, COLOR_POINTS_MAX);
  used.forEach((p, i) => {
    const [up, down] = spans(used, p);
    a.set([p.hue * DEG, p.dH * DEG, p.dS, p.dL], i * 4);
    b.set([up * DEG, down * DEG, p.tension, 0], i * 4);
  });
  return { count: used.length, a, b };
}

/** An edit's eight band sliders (-100..100 each) as points. */
export function colorPointsFromBands(hue: readonly number[] = [], sat: readonly number[] = [], lum: readonly number[] = []): ColorPoint[] {
  const n = HSL_CENTERS.length;
  const set = HSL_CENTERS.map((_, k) => !!(hue[k] || sat[k] || lum[k]));
  // A band stopped at its neighbours' centres, so an untouched neighbour is
  // kept as a point that changes nothing.
  return HSL_CENTERS.flatMap((c, k) => (set[k] || set[(k + 1) % n] || set[(k + n - 1) % n]) ? [{
    id: `band${k}`, hue: mod360(c / DEG),
    dH: (hue[k] || 0) / 100 * BAND_HUE_DEG, dS: (sat[k] || 0) / 100, dL: (lum[k] || 0) / 100,
    width: Math.max(HSL_RIGHT_GAP[k]!, HSL_RIGHT_GAP[(k + n - 1) % n]!) / DEG, tension: 0,
  }] : []);
}

const within = (v: unknown, [lo, hi]: readonly [number, number], fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

/** Points from outside (a stored edit, the assistant): in range, told apart, no more than fit. */
export function normalizeColorPoints(raw: readonly Partial<ColorPoint>[]): ColorPoint[] {
  const out: ColorPoint[] = [], ids = new Set<string>();
  for (const [i, p] of raw.entries()) {
    if (out.length >= COLOR_POINTS_MAX) break;
    if (typeof p?.hue !== "number" || !Number.isFinite(p.hue)) continue;
    const hue = mod360(p.hue);
    if (out.some(q => Math.abs(hueDiff(q.hue, hue)) < COLOR_POINT_GAP - 1e-6)) continue;
    let id = p.id || `p${i}`;
    while (ids.has(id)) id += "'";
    ids.add(id);
    const R = COLOR_POINT_RANGE;
    out.push({
      id, hue, dH: within(p.dH, R.dH, 0), dS: within(p.dS, R.dS, 0), dL: within(p.dL, R.dL, 0),
      width: within(p.width, R.width, COLOR_POINT_WIDTH), tension: within(p.tension, R.tension, 0),
    });
  }
  return out;
}

/** What a stored record holds of the mixer, as points or as the bands of an older build. */
export type StoredColor = { colorPoints?: unknown; hslHue?: unknown; hslSat?: unknown; hslLum?: unknown };
/** Those as points; undefined when the record says nothing about the mixer. */
export function storedColorPoints(s: StoredColor): ColorPoint[] | undefined {
  if (Array.isArray(s.colorPoints)) return normalizeColorPoints(s.colorPoints);
  const bands = [s.hslHue, s.hslSat, s.hslLum];
  return bands.some(Array.isArray) ? colorPointsFromBands(...bands.map(v => Array.isArray(v) ? v as number[] : [])) : undefined;
}

export const COLOR_POINTS_GLSL = `
const int COLOR_POINTS_MAX = ${COLOR_POINTS_MAX};
const float COLOR_LUM_STEP = ${glslFloat(COLOR_LUM_STEP)};
// One point's weight at signed distance d (radians) from it; b is its
// (reach up, reach down, tension). Mirrors colorPointWeights in color-points.ts.
float colorPointWeight(vec4 b, float d) {
  float u = max(0.0, 1.0 - abs(d) / (d >= 0.0 ? b.x : b.y));
  return b.z < 0.0 ? smoothstep(0.0, 1.0, pow(u, 1.0 - ${glslFloat(PEAK)} * b.z))
                   : smoothstep(0.0, 1.0 - ${glslFloat(FLAT)} * b.z, u);
}
`;
