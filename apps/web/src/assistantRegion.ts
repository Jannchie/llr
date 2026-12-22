// Looking at part of the photo: the window the assistant's inspect tools can
// be pointed at (view_image, compare, view_mask, measure) and the points its
// `sample` tool reads. All in fractions of the frame as the assistant sees
// it — the cropped, oriented output, origin top-left — so a position it reads
// off one picture is the position it asks about in the next.

import { hueOf, sampleOf } from "./rendering/color-samples";
import { SRGB_TO_PROPHOTO, mulMat3, srgbDecode } from "./rendering/color-spaces";
import { lumaBin } from "./rendering/histogram";
import type { ViewWindow } from "./rendering/pipeline-renderer";
import { clamp } from "./ui";

/** A window of the output frame: top-left corner and size, as fractions of it. */
export type Region = { x: number; y: number; w: number; h: number };

/** A window smaller than this enlarges nothing but the pixels. */
export const REGION_MIN = 0.02;

/**
 * The `region` argument of a tool call, kept inside the frame: the size is
 * clamped first and the corner moved to fit it, so a window hanging off an
 * edge is slid back in rather than cut short. Null for none, for one that is
 * not four numbers, and for one that covers the whole frame anyway.
 */
export function parseRegion(arg: unknown): Region | null {
  if (!arg || typeof arg !== "object") return null;
  const { x, y, w, h } = arg as Record<string, unknown>;
  if (![x, y, w, h].every(v => typeof v === "number" && Number.isFinite(v))) return null;
  const rw = clamp(w as number, REGION_MIN, 1), rh = clamp(h as number, REGION_MIN, 1);
  if (rw >= 1 && rh >= 1) return null;
  return { x: clamp(x as number, 0, 1 - rw), y: clamp(y as number, 0, 1 - rh), w: rw, h: rh };
}

/** The most points one `sample` call reads. */
export const SAMPLE_MAX_POINTS = 16;

/** The `points` argument of a `sample` call: the [{x, y}] that are numbers, at most SAMPLE_MAX_POINTS. Throws for none. */
export function parsePoints(arg: unknown): { x: number; y: number }[] {
  const points = (Array.isArray(arg) ? arg as unknown[] : [])
    .filter((p): p is { x: number; y: number } => !!p && typeof p === "object"
      && Number.isFinite((p as { x?: unknown }).x) && Number.isFinite((p as { y?: unknown }).y))
    .slice(0, SAMPLE_MAX_POINTS);
  if (!points.length) throw new Error("Give `points` as [{x, y}], fractions of the picture");
  return points;
}

/** `r` in the pixels of a `width` x `height` frame: whole pixels, never empty, never outside. */
export function regionPixels(r: Region, width: number, height: number): ViewWindow {
  const x = clamp(Math.floor(r.x * width), 0, Math.max(0, width - 1));
  const y = clamp(Math.floor(r.y * height), 0, Math.max(0, height - 1));
  return {
    x, y,
    w: clamp(Math.round(r.w * width), 1, Math.max(1, width - x)),
    h: clamp(Math.round(r.h * height), 1, Math.max(1, height - y)),
  };
}

function srgbHue(rgb: [number, number, number]): number | null {
  const hue = hueOf(sampleOf(mulMat3(SRGB_TO_PROPHOTO, rgb.map(v => srgbDecode(v / 255)) as [number, number, number])));
  return hue === null ? null : Math.round(hue);
}

export type PointSample = { x: number; y: number; rgb: [number, number, number]; luminance: number; chroma: number; hue: number | null };

/**
 * The colour at each point of a top-down RGBA frame: the mean over a disc of
 * `radius` (a fraction of the long edge; at least the one pixel under the
 * point), its luminance on the histogram's weights, and its chroma as
 * (max-min)/255 — 0 is a neutral grey, the same scale `measure` reports. `hue`
 * is its Oklab hue in degrees, the colour mixer's axis; null when it is neutral.
 */
export function samplePoints(
  rgba: Uint8ClampedArray | Uint8Array, w: number, h: number,
  points: readonly { x: number; y: number }[], radius: number,
): PointSample[] {
  const rad = Math.max(0, radius * Math.max(w, h));
  return points.map(p => {
    const px = clamp(p.x, 0, 1) * (w - 1), py = clamp(p.y, 0, 1) * (h - 1);
    const x0 = Math.max(0, Math.floor(px - rad)), x1 = Math.min(w - 1, Math.ceil(px + rad));
    const y0 = Math.max(0, Math.floor(py - rad)), y1 = Math.min(h - 1, Math.ceil(py + rad));
    let r = 0, g = 0, b = 0, n = 0;
    const add = (x: number, y: number): void => { const i = (y * w + x) * 4; r += rgba[i]!; g += rgba[i + 1]!; b += rgba[i + 2]!; n++; };
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) if ((x - px) ** 2 + (y - py) ** 2 <= rad * rad) add(x, y);
    }
    if (!n) add(Math.round(px), Math.round(py));
    const rgb: [number, number, number] = [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
    return {
      x: p.x, y: p.y, rgb,
      luminance: lumaBin(r / n, g / n, b / n),
      chroma: Math.round(((Math.max(...rgb) - Math.min(...rgb)) / 255) * 100) / 100,
      hue: srgbHue(rgb),
    };
  });
}
