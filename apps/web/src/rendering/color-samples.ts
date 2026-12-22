// The photo's own colours as the mixer sees them: scene-linear, before every
// adjustment but white balance. Read off a small copy made at decode, so the
// full-size pixels need not stay in memory.
import { PROPHOTO_TO_SRGB, computeWbMatrix, halfToFloat, mod360, mulMat3, oklabToProPhoto, proPhotoToOklab, srgbEncode } from "./color-spaces";
import { hslSelection } from "./hsl-bands";

export type ColorSource = { w: number; h: number; data: Float32Array };
/** One colour of the photo: Oklab, its hue in degrees, and how strongly the mixer takes it. */
export type ColorSample = { L: number; C: number; hue: number; sel: number };

const LONG = 512; // built on every decode, before the first draw: keep it cheap
let halves: Float32Array | null = null;

/** A small copy of a decoded frame (linear ProPhoto, float or half): 2×2 samples averaged per pixel. */
export function colorSource(pixels: Uint16Array | Float32Array, width: number, height: number): ColorSource {
  const k = Math.max(1, Math.max(width, height) / LONG);
  const w = Math.max(1, Math.floor(width / k)), h = Math.max(1, Math.floor(height / k));
  const half = pixels instanceof Uint16Array;
  if (half) halves ??= Float32Array.from({ length: 65536 }, (_, i) => halfToFloat(i));
  const table = halves;
  const data = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 3;
    for (let t = 0; t < 4; t++) {
      const sx = Math.floor((x + (t & 1 ? 0.75 : 0.25)) * k), sy = Math.floor((y + (t & 2 ? 0.75 : 0.25)) * k);
      const i = (Math.min(sy, height - 1) * width + Math.min(sx, width - 1)) * 3;
      for (let c = 0; c < 3; c++) data[o + c]! += (half ? table![pixels[i + c]!]! : pixels[i + c]!) / 4;
    }
  }
  return { w, h, data };
}

/** A linear ProPhoto colour as the mixer sees it. */
export function sampleOf(rgb: [number, number, number]): ColorSample {
  const [L, a, b] = proPhotoToOklab(rgb), C = Math.hypot(a, b);
  return { L, C, hue: mod360(Math.atan2(b, a) * 180 / Math.PI), sel: hslSelection(C, L) };
}
/** Its hue, or null when it is too near neutral to have one worth picking. */
export const hueOf = (s: ColorSample): number | null => s.sel > 0.3 ? s.hue : null;

/** The colour at a point of the source frame (0..1, y down); null outside it. */
export function colorAt(src: ColorSource, u: number, v: number, temperature: number, tint: number): ColorSample | null {
  if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null;
  const i = (Math.min(src.h - 1, Math.floor(v * src.h)) * src.w + Math.min(src.w - 1, Math.floor(u * src.w))) * 3;
  return sampleOf(mulMat3(computeWbMatrix(temperature, tint), [src.data[i]!, src.data[i + 1]!, src.data[i + 2]!]));
}

/** About `count` colours spread evenly over the frame. */
export function colorSamples(src: ColorSource, temperature: number, tint: number, count = 5000): ColorSample[] {
  const wb = computeWbMatrix(temperature, tint), step = Math.max(1, Math.round(Math.sqrt(src.w * src.h / count)));
  const out: ColorSample[] = [];
  for (let y = step >> 1; y < src.h; y += step) for (let x = step >> 1; x < src.w; x += step) {
    const i = (y * src.w + x) * 3;
    out.push(sampleOf(mulMat3(wb, [src.data[i]!, src.data[i + 1]!, src.data[i + 2]!])));
  }
  return out;
}

/** An Oklab colour (hue in degrees) for CSS, clipped to sRGB. */
export function oklchCss(L: number, C: number, hue: number): string {
  const h = hue * Math.PI / 180;
  const rgb = mulMat3(PROPHOTO_TO_SRGB, oklabToProPhoto([L, C * Math.cos(h), C * Math.sin(h)]));
  return `rgb(${rgb.map(v => Math.round(255 * srgbEncode(Math.min(1, Math.max(0, v))))).join(",")})`;
}
