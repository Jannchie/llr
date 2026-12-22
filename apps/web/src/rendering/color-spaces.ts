/**
 * Colour-space constants and GLSL helpers for the scene-referred pipeline.
 *
 * Working space = linear ProPhoto (D50) — the same space Lightroom/ACR edit in.
 * All matrices are row-major (so `M[i]` is row i); `mulMat3` and the generated
 * GLSL `mat3` literals both compute `M · v`. The numbers are produced and
 * round-trip-verified by tmp/compute_color_matrices.py — keep them in sync.
 */

export type Mat3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

/**
 * sRGB transfer function (Display-P3 shares it). Kept here, beside the GLSL
 * `srgbEncode`/`srgbDecode` this file emits, because the two must agree exactly
 * — a copy living anywhere else is invisible to that contract.
 *
 * Unlike the GLSL pair these do not clamp: callers that need it clamp at the
 * call site, and the LUT bake relies on the unclamped form.
 */
export const srgbEncode = (c: number): number =>
  c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
export const srgbDecode = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

// linear ProPhoto(D50) <-> Oklab LMS (pre-multiplied through XYZ-D50→D65→Oklab M1)
export const PROPHOTO_LINEAR_TO_LMS: Mat3 = [
  [0.71538716, 0.35280861, -0.06826407],
  [0.27443421, 0.66782899, 0.05775600],
  [0.10983819, 0.18630312, 0.70419469],
];
export const LMS_TO_PROPHOTO_LINEAR: Mat3 = [
  [1.73857650, -0.98809992, 0.24957729],
  [-0.70716948, 1.93436371, -0.22720334],
  [-0.08408785, -0.35763815, 1.44124286],
];
// Oklab l'm's' <-> Lab
export const OKLAB_M2: Mat3 = [
  [0.21045426, 0.79361779, -0.00407205],
  [1.97799850, -2.42859221, 0.45059371],
  [0.02590404, 0.78277177, -0.80867577],
];
export const OKLAB_M2_INV: Mat3 = [
  [1.00000000, 0.39633779, 0.21580376],
  [1.00000001, -0.10556134, -0.06385417],
  [1.00000005, -0.08948418, -1.29148554],
];
// linear ProPhoto(D50) -> display linear primaries
export const PROPHOTO_TO_SRGB: Mat3 = [
  [2.03407576, -0.72733405, -0.30674175],
  [-0.22881313, 1.23173007, -0.00291686],
  [-0.00856977, -0.15328662, 1.16185641],
];
export const PROPHOTO_TO_P3: Mat3 = [
  [1.63259411, -0.37962593, -0.25284145],
  [-0.15368251, 1.16666920, -0.01300361],
  [0.01038671, -0.06279176, 1.05218759],
];
// linear sRGB/Rec.709 -> linear ProPhoto(D50) — the inverse trip for a stage
// that has to run on Rec.709 primaries (a camera curve defined in sRGB).
export const SRGB_TO_PROPHOTO: Mat3 = [
  [0.52934593, 0.33007277, 0.14058129],
  [0.09837427, 0.87346103, 0.02816463],
  [0.01688318, 0.11767249, 0.86544430],
];
// ProPhoto(D50) luminance weights (Y row of ProPhoto->XYZ-D50)
export const PROPHOTO_Y: readonly [number, number, number] = [0.28804020, 0.71187410, 0.00008570];

/** ProPhoto luminance of a linear ProPhoto triple — TS mirror of the GLSL ppLuma. */
export function ppLuma(v: readonly [number, number, number]): number {
  return PROPHOTO_Y[0] * v[0] + PROPHOTO_Y[1] * v[1] + PROPHOTO_Y[2] * v[2];
}
// Display-linear luminance weights (Y rows of sRGB/Display-P3 -> XYZ-D65).
// Used for equal-luminance gray in gamut compression — must match the gamut
// the values are expressed in, or the "neutral" axis picks up a colour cast.
export const REC709_Y: readonly [number, number, number] = [0.21267290, 0.71515220, 0.07217500];
export const P3_Y: readonly [number, number, number] = [0.22897456, 0.69173852, 0.07928691];

// XYZ(D50) -> linear ProPhoto(D50), for white-balance gain computation.
export const XYZ_D50_TO_PROPHOTO: Mat3 = [
  [1.34594337, -0.25560752, -0.05111183],
  [-0.54459882, 1.50816730, 0.02053511],
  [0.00000000, 0.00000000, 1.21181275],
];

/** TS mirror of the GLSL builtin — shared by every module with a shader twin. */
/** IEEE half float -> number. */
export function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? Number.NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Row-major M · v. */
export function mulMat3(m: Mat3, v: readonly [number, number, number]): [number, number, number] {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

/** Row-major A · B. */
export function matMul3(a: Mat3, b: Mat3): Mat3 {
  const row = (i: number): [number, number, number] => [
    a[i][0] * b[0][0] + a[i][1] * b[1][0] + a[i][2] * b[2][0],
    a[i][0] * b[0][1] + a[i][1] * b[1][1] + a[i][2] * b[2][1],
    a[i][0] * b[0][2] + a[i][1] * b[1][2] + a[i][2] * b[2][2],
  ];
  return [row(0), row(1), row(2)];
}

/** Row-major matrix inverse (adjugate / determinant). */
/** An angle in degrees on the circle, 0..360. */
export const mod360 = (h: number): number => ((h % 360) + 360) % 360;

type Vec3 = [number, number, number];
/** Linear ProPhoto -> Oklab, and back: the GLSL functions of the same names. */
export function proPhotoToOklab(c: Vec3): Vec3 {
  const lms = mulMat3(PROPHOTO_LINEAR_TO_LMS, [Math.max(c[0], 0), Math.max(c[1], 0), Math.max(c[2], 0)]);
  return mulMat3(OKLAB_M2, [Math.cbrt(lms[0]), Math.cbrt(lms[1]), Math.cbrt(lms[2])]);
}
export function oklabToProPhoto(lab: Vec3): Vec3 {
  const l = mulMat3(OKLAB_M2_INV, lab);
  return mulMat3(LMS_TO_PROPHOTO_LINEAR, [l[0] ** 3, l[1] ** 3, l[2] ** 3]);
}

export function mat3Inverse(m: Mat3): Mat3 {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h, B = c * h - b * i, C = b * f - c * e;
  const D = f * g - d * i, E = a * i - c * g, F = c * d - a * f;
  const G = d * h - e * g, H = b * g - a * h, I = a * e - b * d;
  const det = a * A + b * D + c * G;
  const s = 1 / det;
  return [[A * s, B * s, C * s], [D * s, E * s, F * s], [G * s, H * s, I * s]];
}

// --- White balance (relative temp/tint -> linear-ProPhoto adaptation matrix) ---

/** Planckian locus chromaticity (Kim et al. 2002), valid ~1667–25000 K. */
function planckianXY(kelvin: number): [number, number] {
  const t = Math.min(Math.max(kelvin, 1667), 25000);
  const t2 = t * t;
  const t3 = t2 * t;
  const x = t <= 4000
    ? -0.2661239e9 / t3 - 0.2343589e6 / t2 + 0.8776956e3 / t + 0.179910
    : -3.0258469e9 / t3 + 2.1070379e6 / t2 + 0.2226347e3 / t + 0.240390;
  const x2 = x * x;
  const x3 = x2 * x;
  const y = t <= 2222
    ? -1.1063814 * x3 - 1.34811020 * x2 + 2.18555832 * x - 0.20219683
    : t <= 4000
      ? -0.9549476 * x3 - 1.37418593 * x2 + 2.09137015 * x - 0.16748867
      : 3.0817580 * x3 - 5.87338670 * x2 + 3.75112997 * x - 0.37001483;
  return [x, y];
}

/** CIE daylight locus chromaticity, defined for 4000–25000 K. */
function daylightXY(kelvin: number): [number, number] {
  const t = Math.min(Math.max(kelvin, 4000), 25000);
  const t2 = t * t;
  const t3 = t2 * t;
  const x = t <= 7000
    ? -4.6070e9 / t3 + 2.9678e6 / t2 + 0.09911e3 / t + 0.244063
    : -2.0064e9 / t3 + 1.9018e6 / t2 + 0.24748e3 / t + 0.237040;
  return [x, -3 * x * x + 2.87 * x - 0.275];
}

/**
 * The temperature slider's locus: Planck below 4000 K, the CIE daylight locus
 * above — the scale Lightroom/DNG follow (D65 is a daylight white, not a
 * 6500 K blackbody). Cross-faded over 3700–4300 K so the slider has no step
 * where the loci diverge (Δx ≈ 0.002 at 4000 K).
 */
function locusXY(kelvin: number): [number, number] {
  if (kelvin <= 3700) return planckianXY(kelvin);
  if (kelvin >= 4300) return daylightXY(kelvin);
  const w = (kelvin - 3700) / 600;
  const p = planckianXY(kelvin);
  const d = daylightXY(kelvin);
  return [p[0] + (d[0] - p[0]) * w, p[1] + (d[1] - p[1]) * w];
}

// CIE 1960 uv — the space where tint is defined (DNG isotherms are normals to
// the locus here, and the tint unit is a uv distance).
function xyToUv(xy: readonly [number, number]): [number, number] {
  const d = 12 * xy[1] - 2 * xy[0] + 3;
  return [(4 * xy[0]) / d, (6 * xy[1]) / d];
}
function uvToXy(uv: readonly [number, number]): [number, number] {
  const d = 2 * uv[0] - 8 * uv[1] + 4;
  return [(3 * uv[0]) / d, (2 * uv[1]) / d];
}

/**
 * Slider white point in xy: the locus point stepped along the isotherm (the
 * locus normal in CIE 1960 uv). One tint unit = 1/3000 uv — DNG's kTintScale,
 * so the slider shares Lightroom's scale. Positive tint models a *greener*
 * assumed illuminant; the adaptation below then renders the image magenta,
 * matching the slider label.
 */
function whitePointXY(kelvin: number, tint: number): [number, number] {
  if (tint === 0) return locusXY(kelvin); // skip the normal + uv round-trip
  const uv = xyToUv(locusXY(kelvin));
  // Locus tangent by central difference, normal = tangent rotated 90° onto
  // the green (+v) side of the locus.
  const lo = xyToUv(locusXY(kelvin * 0.99));
  const hi = xyToUv(locusXY(kelvin * 1.01));
  let nu = -(hi[1] - lo[1]);
  let nv = hi[0] - lo[0];
  const len = Math.hypot(nu, nv) || 1;
  nu /= len; nv /= len;
  if (nv < 0) { nu = -nu; nv = -nv; }
  return uvToXy([uv[0] + (tint / 3000) * nu, uv[1] + (tint / 3000) * nv]);
}

// Bradford cone response (Lindbloom / DNG SDK MapWhiteMatrix).
const BRADFORD: Mat3 = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
];
const BRADFORD_INV = mat3Inverse(BRADFORD);
const PROPHOTO_TO_XYZ_D50 = mat3Inverse(XYZ_D50_TO_PROPHOTO);

const WB_REFERENCE_K = 6500;

function xyToXYZ(xy: readonly [number, number]): [number, number, number] {
  const y = Math.max(xy[1], 1e-4);
  return [xy[0] / y, 1, (1 - xy[0] - xy[1]) / y];
}

// Bradford cone response of the 6500 K / 0 reference white — the constant
// adaptation target every slider position maps back to.
const WB_REFERENCE_LMS = mulMat3(BRADFORD, xyToXYZ(locusXY(WB_REFERENCE_K)));

/**
 * White-balance adaptation matrix in linear ProPhoto (row-major). The backend
 * already applied the camera (as-shot) WB, so temp/tint are *relative* nudges:
 * 6500 K / 0 is the identity. Bradford CAT from the slider's assumed white
 * point back to the reference — a diagonal von Kries in Bradford cone space
 * (not in ProPhoto primaries, which skews hue at the extremes) — normalized so
 * white keeps its ProPhoto luminance: neither temperature nor tint drifts
 * overall brightness.
 */
export function computeWbMatrix(temperature: number, tint: number): Mat3 {
  const src = mulMat3(BRADFORD, xyToXYZ(whitePointXY(temperature, tint)));
  const dst = WB_REFERENCE_LMS;
  const scale: Mat3 = [
    [dst[0] / src[0], 0, 0],
    [0, dst[1] / src[1], 0],
    [0, 0, dst[2] / src[2]],
  ];
  const cat = matMul3(BRADFORD_INV, matMul3(scale, BRADFORD));
  const m = matMul3(XYZ_D50_TO_PROPHOTO, matMul3(cat, PROPHOTO_TO_XYZ_D50));
  const k = 1 / Math.max(ppLuma(mulMat3(m, [1, 1, 1])), 1e-6);
  return [
    [m[0][0] * k, m[0][1] * k, m[0][2] * k],
    [m[1][0] * k, m[1][1] * k, m[1][2] * k],
    [m[2][0] * k, m[2][1] * k, m[2][2] * k],
  ];
}

// --- GLSL emission (column-major literal so `NAME * v` == row-major M · v) ---

/** Format a number as a GLSL float literal — shared by every TS→GLSL emitter. */
export function glslFloat(x: number): string {
  return Number.isInteger(x) ? x.toFixed(1) : x.toString();
}
const f = glslFloat;

function glslMat3(name: string, m: Mat3): string {
  const col = (j: number) => `${f(m[0][j])}, ${f(m[1][j])}, ${f(m[2][j])}`;
  return `const mat3 ${name} = mat3(${col(0)}, ${col(1)}, ${col(2)});`;
}

const MATRICES: ReadonlyArray<readonly [string, Mat3]> = [
  ["PROPHOTO_LINEAR_TO_LMS", PROPHOTO_LINEAR_TO_LMS],
  ["LMS_TO_PROPHOTO_LINEAR", LMS_TO_PROPHOTO_LINEAR],
  ["OKLAB_M2", OKLAB_M2],
  ["OKLAB_M2_INV", OKLAB_M2_INV],
  ["PROPHOTO_TO_SRGB", PROPHOTO_TO_SRGB],
  ["PROPHOTO_TO_P3", PROPHOTO_TO_P3],
  ["SRGB_TO_PROPHOTO", SRGB_TO_PROPHOTO],
];

/**
 * GLSL chunk: colour-space matrices + Oklab/transfer/gamut helpers.
 * Inject once near the top of a fragment shader.
 */
export const COLOR_GLSL = `
${MATRICES.map(([n, m]) => glslMat3(n, m)).join("\n")}
const vec3 PROPHOTO_Y = vec3(${f(PROPHOTO_Y[0])}, ${f(PROPHOTO_Y[1])}, ${f(PROPHOTO_Y[2])});
const vec3 REC709_Y = vec3(${f(REC709_Y[0])}, ${f(REC709_Y[1])}, ${f(REC709_Y[2])});
const vec3 P3_Y = vec3(${f(P3_Y[0])}, ${f(P3_Y[1])}, ${f(P3_Y[2])});

float ppLuma(vec3 c) { return dot(c, PROPHOTO_Y); }

float cbrt(float x) { return sign(x) * pow(abs(x), 1.0 / 3.0); }

// linear ProPhoto(D50) -> Oklab
vec3 proPhotoToOklab(vec3 c) {
  vec3 lms = PROPHOTO_LINEAR_TO_LMS * max(c, 0.0);
  vec3 lms_ = vec3(cbrt(lms.x), cbrt(lms.y), cbrt(lms.z));
  return OKLAB_M2 * lms_;
}

// Oklab -> linear ProPhoto(D50)
vec3 oklabToProPhoto(vec3 lab) {
  vec3 lms_ = OKLAB_M2_INV * lab;
  vec3 lms = lms_ * lms_ * lms_;
  return LMS_TO_PROPHOTO_LINEAR * lms;
}

// Oklab <-> OkLCh (chroma/hue)
vec3 oklabToOklch(vec3 lab) {
  return vec3(lab.x, length(lab.yz), atan(lab.z, lab.y));
}
vec3 oklchToOklab(vec3 lch) {
  return vec3(lch.x, lch.y * cos(lch.z), lch.y * sin(lch.z));
}

// sRGB / Display-P3 share the sRGB transfer function
float srgbEncode(float c) {
  c = clamp(c, 0.0, 1.0);
  return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}
vec3 srgbEncode(vec3 c) { return vec3(srgbEncode(c.r), srgbEncode(c.g), srgbEncode(c.b)); }
float srgbDecode(float c) {
  c = clamp(c, 0.0, 1.0);
  return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
}
vec3 srgbDecode(vec3 c) { return vec3(srgbDecode(c.r), srgbDecode(c.g), srgbDecode(c.b)); }
`;
