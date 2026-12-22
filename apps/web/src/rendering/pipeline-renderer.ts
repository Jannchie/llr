/**
 * Single-pass WebGL2 pipeline renderer.
 *
 * All per-pixel operations are fused into one shader.
 * Renders directly to canvas — no FBO ping-pong needed.
 */

import {
  SPICA_GAIN_SCALE,
  SONY_POST_PROGRAMS, type SonyPostProgramName,
  PASSES, PROGRAMS, type ProgramName,
} from "./passes";
import { type MarbleUniforms, type ProfileMarble, marbleUniforms } from "./sony-marble";
import { type LumaNrParams, type ProfileLumaNr, lumaNrParams } from "./sony-lumanr";
import { StaticAsset } from "./static-asset";
import {
  CAMERA_MATCH_C_STEPS, CAMERA_MATCH_H_SECTORS, CAMERA_MATCH_L_STEPS,
  type ProfileCameraMatch, cameraMatchGridTexels,
} from "./camera-match";
import {
  SPICA_CODE_COUNT, SPICA_LUT, SPICA_TABLE_COUNT, SPICA_TAP_COUNT, SPICA_WEIGHTS,
} from "./spica-tables";
import { LENS_IDENTITY, LENS_KNOTS, lensCaFillScale, lensFillScale } from "./lens";
import { LiquifyBuilder, type LiquifyStroke } from "./liquify";
import { colorPointsActive, packColorPoints, type ColorPoint } from "./color-points";
import { computeWbMatrix, halfToFloat, ppLuma } from "./color-spaces";
import { LUT_SIZE, buildToneCurveLUT, defaultToneCurve } from "./curve";
import { LOG2_MID } from "./tonal-model";
import { GROUP_STRIDE, MASK_UBO_BYTES, MASK_USE, imgFromTex } from "./masks";
import { defaultCrop, fitLongEdge, sourceSpan } from "./crop";
import { RELIGHT_MAX_LIGHTS, geometryStats, type RelightGeometry } from "./relight";
import { binRgba, type HistogramBins } from "./histogram";

// Contrast and Blacks are not here: they are display-referred and baked into
// the tone-curve LUT (curve.ts BasicAdjust), not shader uniforms.
export interface EditParams {
  exposure: number; saturation: number;
  temperature: number; tint: number;
  highlights: number; shadows: number;
  vibrance: number; clarity: number; dehaze: number;
  // Colour mixer: its control points, and the index of the one whose reach is
  // shown (a view, never on an export; -1 = none).
  colorPoints: readonly ColorPoint[]; colorReach?: number;
  // Color Grading: per-wheel linear-ProPhoto tint multipliers built by
  // grading.ts gradingTint() ([1,1,1] = identity); blend [0,1], balance [-1,1].
  gradShTint: [number, number, number];
  gradMdTint: [number, number, number];
  gradHlTint: [number, number, number];
  gradBlend: number; gradBalance: number;
  // Display gamut: 0 = sRGB, 1 = P3.
  displayGamut: number;
  // Lens corrections: canonical 16-knot factor tables with the slider amounts
  // already mixed in (all-1 = identity). Built in App.vue from
  // colorProfile.lensCorr via lens.ts. The fill scale is not passed: it depends
  // on the frame's aspect ratio (lens.ts lensFillScale), which only the
  // renderer knows, so it is derived here from lensDist and the texture dims.
  lensDist: number[]; lensVig: number[];
  // Lateral CA tables (lens.ts LensCorr.caR/caB), identity or absent = off.
  // Their fill scale multiplies the distortion's (lens.ts lensCaFillScale).
  lensCaR?: number[]; lensCaB?: number[];
  // Whether to apply the fitted camera-match HueSatMap (1) or show Adobe's
  // uncorrected rendering (0). A parameter rather than a per-image upload
  // because it is a user toggle, and it no longer costs a decode to flip.
  cameraMatch: number;
  // Luminance noise reduction (passes.ts NOISE_LUMA_SHADER), the display-side
  // half beside the worker's RAW-domain stage: the amount 0..100 (0 = the
  // stage is off) and the Detail slider 0..100, 50 neutral, which sets how
  // fine a difference still counts as detail rather than grain.
  nrLuminance: number; nrDetail: number;
  // Masks (masks.ts packMasks): the packed uniform block, how many groups it
  // holds, which blocks they touch, the previewed group's packed index (-1 =
  // no overlay), and the texcoord -> oriented image-norm matrix plus aspect
  // the gradients are evaluated in. Empty block = no masks, and the shader's
  // default path is untouched.
  masks: Float32Array; maskGroups: number; maskUse: number; maskPreview: number;
  imgFromTex: Float32Array; imgAspect: number;
  // Relight (relight.ts packRelight): lights in texcoord space and their
  // ProPhoto radiance, four floats each. Absent or inactive = the stage is off;
  // it also stays off until uploadRelightGeometry has given it a scene.
  relightActive?: number; relightCount?: number;
  relightPos?: Float32Array; relightCol?: Float32Array;
  relightAmbient?: number; relightWrap?: number; relightFalloff?: number; relightShadows?: number;
  // Show the geometry instead of the photo: 0 off, 1 depth, 2 normals. View-only.
  relightView?: number;
  // Depth effects on the relight geometry (inactive without it): fog amount
  // -1..1 (negative removes haze) and where it starts on the 0..1 depth axis;
  // lens blur amount 0..1, the in-focus range 0..1 and the focus point as a
  // source texcoord (negative = the frame's centre).
  fogAmount?: number; fogStart?: number;
  lensBlurAmount?: number; lensBlurRange?: number; lensBlurFocus?: [number, number];
  // Liquify strokes (liquify.ts); the renderer builds the field from them at
  // the source's own shape, so a preview and its export warp alike.
  liquify?: readonly LiquifyStroke[];
  // Defringe: purple and green amounts 0..1.
  defringePurple?: number; defringeGreen?: number;
  // The finish pass (passes.ts FINISH_SHADER): output sharpening (amount 0..1,
  // radius in output px, detail and masking 0..1), the post-crop vignette
  // (amount -1..1, midpoint, feather 0..1, roundness -1..1) and grain (amount
  // 0..1, size in output px, roughness 0..1).
  sharpAmount?: number; sharpRadius?: number; sharpDetail?: number; sharpMasking?: number;
  vigAmount?: number; vigMid?: number; vigFeather?: number; vigRound?: number;
  grainAmount?: number; grainSize?: number; grainRough?: number;
}


/**
 * Scene-linear RGB payload for uploadImage: float32, or IEEE half floats
 * packed in a Uint16Array (the worker's wire format — uploaded as RGB16F).
 */
export type LinearPixels = Float32Array | Uint16Array;

/**
 * A camera profile's tone curve, baked onto the shader's LUT grid. `srgbBasis`
 * says which primaries the per-channel curve is defined on — sRGB/Rec.709 for
 * Sony's MainGamma, the ProPhoto working space for a DCP's own curve. null when
 * the profile carries no curve.
 *
 * `chroma` rides along because Sony's RGB2YCC runs immediately after the curve,
 * on the curve's own output and in the curve's own basis — four cross terms and
 * four gains, plus YGamma's pivot and contrast, which the engine runs between
 * the two chroma halves and which carry the shot's Fade setting (worker
 * sony/chroma.py). Absent for profiles with no such stage, which is every DCP.
 */
export type ProfileChroma = {
  cross: number[];
  gain: number[];
  lumaPivot: number;
  lumaContrast: number;
  // YGamma's table, indexed before that pivot/contrast line: 16384 entries, in
  // and out on the engine's 0..16383 scale. Standard and Neutral carry a
  // highlight knee here (slope 0.90625 above Y=8192) and the other eight looks
  // are near identity, so leaving it out lifts a Standard frame's highlights by
  // 2-3% and clips them (worker sony/chroma.py). Absent for an older response.
  lumaLut?: number[] | null;
  // The pair Imaging Edge's "advanced colour reproduction" swaps in: the same
  // stage, the other dump, and a contrast of 17280/16384 whatever the look's own
  // entry says. They travel with the standard pair because the switch that
  // selects them is a redraw here — it is the same switch that adds the 3-D LUT
  // (setSonyAdvancedColour), which is one setting in Imaging Edge and so is one
  // setting here. Absent for an older response, which leaves the switch as the
  // 3-D LUT alone.
  lumaLutAdvanced?: number[] | null;
  lumaContrastAdvanced?: number | null;
  // Edit's 黑色/白色 sliders, as YGamma applies them between the table and the
  // pivot line: y = (y - lumaBlack) * lumaScale (worker sony/chroma.py
  // luma_levels). (0, 1) is the identity and every camera-shot frame.
  lumaBlack?: number | null;
  lumaScale?: number | null;
  // `gain` arrives already divided by this; the shader multiplies it back after
  // the clamp, which is the shot's Saturation setting.
  saturation: number;
  // Edit's 色相: (Cb, Cr) turned by this many degrees right after that
  // multiply, the result's angle snapped to the engine's 512-step sine table
  // (worker sony/chroma.py rotate_chroma). 0 skips the stage.
  hue?: number | null;
  // ChromaSuppres, which the engine runs between RGB2YCC and YGamma: the
  // mid-tones keep 255/256 of their chroma and the highlights fade out above
  // hiY (worker sony/chromasuppres.py). Engine units, so the shader puts the
  // luma back on the 0..16383 scale before reading them. Absent when the shot
  // carries no such calibration, which leaves the chroma alone.
  suppress?: { hiY: number; loY: number; slopeHi: number; slopeLo: number } | null;
  // Sepia's toning stage, absent for the nine looks that do not tone.
  sepia?: SepiaToning | null;
};
/** Weighted sum of the encoded RGB, then one curve per channel. */
export type SepiaToning = { weights: number[]; lut: number[][] };
/**
 * Sony's DRO, as a gain against log luminance. `lut` is sampled uniformly over
 * [0, logCeiling]; a pixel enters that scale at log2(luma * lumaWhite), which
 * puts normalised white one stop below the top, where the engine's own plane
 * puts it (worker sony/dro.py). Null when the shot has no DRO to apply —
 * which includes the strength being zero, since there is then nothing to send.
 */
export type ProfileDro = {
  lut: number[];
  logCeiling: number;
  lumaWhite: number;
  /**
   * The engine's bilateral grid. When present the tone curve is indexed by the
   * *local* log mean sliced out of it — which is what DRO is — instead of by
   * the pixel's own luminance. `gridLumaWhite` replaces `lumaWhite` on that
   * path; the worker sends the same value for both today, the split is kept
   * for older responses that did not (see sony/dro.py).
   */
  grid?: ProfileDroGrid | null;
  gridLumaWhite?: number;
};
/** num/den flattened row-major over (ny, nx, bins); `uv` is a 2x3 affine map. */
export type ProfileDroGrid = {
  nx: number; ny: number; bins: number;
  num: number[]; den: number[]; uv: number[];
};
/**
 * Sony's in-camera Clarity, as a post-pass on the finished frame. Every number
 * is the body's own calibration (worker sony/clarity.py); `gain` of zero means
 * the setting is off and the whole chain is skipped.
 */
export type ProfileClarity = {
  gain: number;
  downsample: number;
  edgeThreshold: number;
  centerMix: number;
  rolloffKnee: number;
};
/**
 * Sony's in-camera sharpening, the stage immediately before Clarity. `amount`
 * already folds both camera settings and this shot's own calibration together
 * (worker sony/sharpness.py). Unlike Clarity's, the kernel and its dead zone
 * are the operator's own and live in the shader — only this scale travels.
 *
 * Zero is not a camera position: the body has no "off" for sharpening, and the
 * engine only multiplies the stage out when the SharpnessRange tag is missing
 * or off its ladder. It still means "skip the stage" here.
 */
export type ProfileSharpen = {
  amount: number;
  // The two ladder positions the body recorded, as rendered — for the panel,
  // not for the shader. `amount` is a high-pass scale on a 14-bit plane and
  // means nothing on screen; these are what the camera's own menu showed.
  // `range` is -1 when the tag was unreadable, which is the only way either
  // stage ends up off.
  level?: number;
  range?: number;
};
/**
 * Sony's Spica, the fine half of sharpening, which the engine runs between
 * sharpening and Clarity. `amount` is how much of the filtered value survives
 * its blend and `isoGain` scales the detail before it; both come from the
 * worker (sony/spica.py). The classifier, the 100 weight tables and the three
 * gain curves are the operator's own and live in the shader beside sharpening's
 * kernel.
 *
 * `amount` can exceed 1: the two stages are weighted against each other, and
 * the low end of the SharpnessRange ladder sends more than the whole effect
 * here. Zero means the same thing it does for sharpening — nothing readable to
 * reproduce, not a camera position.
 */
export type ProfileSpica = {
  amount: number;
  isoGain: number;
  /** `cfg[0xc4] / 2048` for the shot's ISO; absent on profiles from before the ISO ramps were known. */
  gainScale?: number;
  /** The range trapezoid's a/b offset for the shot's ISO; absent likewise. */
  rangeShift?: number;
};
/** A texture with the framebuffer that renders into it (see makeRenderTarget). */
type RenderTarget = { tex: WebGLTexture; fbo: WebGLFramebuffer };
/** One offscreen program, with its uniform locations resolved once. */
type PostProgram = { prog: WebGLProgram; u: Record<string, WebGLUniformLocation | null> };
/**
 * The scene both stages read, plus Clarity's base layer. `base` is null when
 * only sharpening is on — nothing builds a blur layer then, and the compose
 * skips it. Its grid size travels *inside* it rather than beside it, so there
 * is no way to read the dimensions of a base layer that does not exist.
 */
/** Luminance NR's terms for one draw (renderPass noiseStage), null = off. */
type NoiseStage = { amount: number; sigma: number };

type SonyPostTargets = {
  scene: RenderTarget;
  // Luminance NR, when the stage runs: its terms and its output, which the
  // chain then reads as its scene while `scene` itself is free. Null when
  // the stage is off, or when the render scale leaves it nothing to do
  // (prepareSonyPost).
  noise: (NoiseStage & { target: RenderTarget }) | null;
  base: { pair: [RenderTarget, RenderTarget]; w: number; h: number } | null;
  // The one extra full-resolution buffer Spica needs. Spica reads its
  // neighbours, so it cannot run in the same pass as sharpening — the
  // sharpened frame has to exist first — and it cannot write into the texture
  // it is reading. One buffer is enough for both: the chain alternates between
  // this and `scene`, so whichever it wrote last is the one the compose reads.
  // Null when Spica is off, which is when nothing needs an intermediate.
  // YNR needs it for the same reason and shares it: with either on, the
  // sharpen goes into `mid` first.
  mid: RenderTarget | null;
  // YNR's mix, 0..1; 0 = the pass does not run (prepareSonyPost).
  ynr: number;
  // BSNR_Y's parameters when the pass runs, null otherwise (prepareSonyPost).
  bsnr: LumaNrParams | null;
  // Marble's other half, the chroma cleanup (passes.ts marble* shaders,
  // reference and calibration in worker sony/marble.py). `down`, `mean` and
  // `blur` are the three 1/4-resolution planes the engine's cnr1..cnr3 work on,
  // each holding (Y, C1, C2); `out` is a full-resolution buffer for the *sharpen
  // and Clarity* compose to write into, because marbleCompose has to read a
  // finished frame and cannot read the texture it is writing.
  //
  // Null whenever the stage is off *or* any of the four will not allocate, and
  // then every line below behaves exactly as it did before this existed. That is
  // deliberate: the stage defaults to off, so the path this shares with Clarity
  // and Spica is untouched until someone turns it on.
  marble: {
    down: RenderTarget; mean: RenderTarget; blur: RenderTarget; out: RenderTarget;
    // The 1/f-res grid the first three run on, f the calibration's decimation
    // factor (4 or 8) in *sensor* pixels: ceil(w/cell) x ceil(h/cell), because
    // a partial block at the far edge still gets a texel, as the engine's does.
    // `cell` is f scaled to the render (f at export), which pins the grid to
    // the frame the way Clarity's is — see MARBLE_DOWN_SHADER for why.
    w: number; h: number; cell: number;
  } | null;
  // Camera match (passes.ts CAMERA_MATCH_SHADER), the stage after Marble: it
  // reads the frame the chain finished and writes the destination. Null when
  // the stage is off. `buffer` is the one case where it needs a buffer of its
  // own — sharpening or Clarity on, Spica and Marble off — because the compose
  // then reads `scene` and has nowhere else to land; in every other case the
  // chain has a buffer it is done reading by then (see runSonyPost), and with
  // nothing in front of it the match reads `scene` directly.
  match: { buffer: RenderTarget | null } | null;
  // Render texels per source pixel, capped at 1. Sharpening and Spica step in
  // scene texels, so at a reduced preview scale their kernel reaches across
  // several sensor pixels instead of three and they hit far harder than the
  // camera does; `detailScale` is what corrects for that. See runSonyPost.
  detailScale: number;
};
export type ProfileCurve =
  | {
    lut: Float32Array; srgbBasis: boolean; chroma?: ProfileChroma | null;
    dro?: ProfileDro | null; clarity?: ProfileClarity | null;
    sharpen?: ProfileSharpen | null; spica?: ProfileSpica | null;
    // The median pass Edit adds above amount 50 (passes.ts YNR_SHADER), as the
    // percent of it to mix in: (amount - 50) * 2, so 0 (the default) is off.
    ynr?: number | null;
    // BSNR_Y, the luma NR of an M/S-size (YCbCr) frame (passes.ts BSNR_SHADER):
    // the frame's RawNR tags as the worker sent them plus where the Amount and
    // Edge sliders sit, from which sony-lumanr.ts builds the kernel's numbers.
    // Null — a mosaic frame, or noise reduction off — leaves the chain as it was.
    lumaNr?: (ProfileLumaNr & { amount: number; edge: number }) | null;
    // Marble's chroma cleanup: the shot's ISO and threshold calibration as the
    // worker sent them, plus where Edit's 色彩降噪 control (0..10, 5 = Auto)
    // sits. Everything the four marble* passes need is derived from these by
    // sony-marble.ts; null — the default — leaves the post chain exactly as it
    // was before the stage existed.
    marble?: (ProfileMarble & { slider: number }) | null;
    // Camera match: the residual against the body's own JPEG, fitted per body
    // and look (camera-match.ts). The table alone — whether it runs is the
    // switch (setSonyCameraMatch), which is a per-image edit rather than part
    // of the profile. Null when the worker has no table for this body.
    cameraMatch?: ProfileCameraMatch | null;
  }
  | null;

/**
 * One of a DCP's HueSatMaps, as the worker ships it (dcp.py table_payload):
 * `data` is base64 float16 in the table's own (val, hue, sat, 3) order — which
 * is already the row-major order texImage3D wants for a sat×hue×val texture —
 * holding (hue shift in turns, saturation scale, value scale) per grid point.
 */
export type DcpHueSatTable = {
  dimensions: [number, number, number];   // hue, sat, val counts
  encoding: string;                       // "sRGB" | "Linear"
  data: string;
};

/**
 * The three tables a DCP render can carry, in the order they apply. Adobe's own
 * two come off the profile; `cameraMatch` is the table fitted against the body's
 * JPEG rendering and is the one the Camera Match toggle governs — the toggle is
 * a uniform now, so switching it costs a redraw rather than a decode.
 */
export type DcpTables = {
  hueSatMap: DcpHueSatTable | null;
  lookTable: DcpHueSatTable | null;
  cameraMatch: DcpHueSatTable | null;
};

/**
 * Pull the three HueSatMaps out of a decode's colour profile. Returns null when
 * the render carries none — Sony's engine, or a already-rendered JPEG — which is
 * what switches all three off in the shader.
 *
 * Tolerant by design: a table missing its samples (an older worker, which sent
 * only the dimensions) is dropped rather than thrown on, so the image still
 * renders, just without that stage.
 */
export function parseDcpTables(meta: {
  profileHueSatMap?: unknown; profileLookTable?: unknown; cameraMatch?: unknown;
} | null | undefined): DcpTables | null {
  const one = (raw: unknown): DcpHueSatTable | null => {
    if (!raw || typeof raw !== "object") return null;
    const t = raw as Record<string, unknown>;
    const dims = t["dimensions"];
    if (typeof t["data"] !== "string" || !Array.isArray(dims) || dims.length !== 3) return null;
    if (!dims.every(n => typeof n === "number" && n >= 1)) return null;
    return {
      dimensions: dims as [number, number, number],
      encoding: typeof t["encoding"] === "string" ? t["encoding"] : "Linear",
      data: t["data"],
    };
  };
  const tables: DcpTables = {
    hueSatMap: one(meta?.profileHueSatMap),
    lookTable: one(meta?.profileLookTable),
    cameraMatch: one(meta?.cameraMatch),
  };
  return tables.hueSatMap || tables.lookTable || tables.cameraMatch ? tables : null;
}

/** Shader slot each table binds to, in application order. */
type DcpSlot = "hsm" | "look" | "match";
const DCP_SLOTS: readonly DcpSlot[] = ["hsm", "look", "match"];
const DCP_SAMPLER: Record<DcpSlot, string> = {
  hsm: "u_dcp_hsm", look: "u_dcp_look", match: "u_dcp_match",
};
const DCP_DIMS_UNIFORM: Record<DcpSlot, string> = {
  hsm: "u_dcpHsmDims", look: "u_dcpLookDims", match: "u_dcpMatchDims",
};
// Texture units 0–6 are taken (source, curve, profile curve, mask, sepia, DRO
// LUT, DRO grid); these follow on.
const DCP_TEX_UNIT: Record<DcpSlot, number> = { hsm: 7, look: 8, match: 9 };
/** YGamma's table, on the first unit past the DCP ones. */
const SONY_LUMA_LUT_UNIT = 10;
// 16384 entries laid out as a square rather than a 16384x1 strip: MAX_TEXTURE_SIZE
// is only guaranteed to be 2048 in WebGL2, so the strip would be illegal on a
// conforming device. 128 is a power of two, which keeps the shader's index split
// to a mask and a shift.
const SONY_LUMA_LUT_W = 128;
const SONY_LUMA_LUT_SIZE = SONY_LUMA_LUT_W * SONY_LUMA_LUT_W;
/** Sony's 3-D LUT, on the unit after YGamma's table. */
const SONY_LUT3D_UNIT = 11;
/**
 * YGamma's *advanced* table, which "advanced colour reproduction" swaps in for
 * the one above. A second texture rather than a re-upload of the first: the
 * switch is meant to be flipped back and forth, and holding both costs 64 KB
 * against rebuilding 16384 floats on every flip. Unit 12 of the 16 WebGL2
 * guarantees per stage.
 */
const SONY_LUMA_LUT_ADV_UNIT = 12;
const RELIGHT_GEO_UNIT = 13;
// The aux array (passes.ts u_aux): every per-image layer the main pass reads
// beside the source, in source texcoords, at one fixed size — fixed, not the
// render's, so a preview and its export read the same layers.
const AUX_UNIT = 14;
const AUX_LONG = 1600;
export const AUX_LAYER = { lensBlur: 0, shadow: 1, ai: 2, brush: 3, liquify: 4 } as const;
const AUX_LAYERS = 5;
// The widest circle of confusion the lens blur draws at full amount, as a
// fraction of the aux long edge.
const LENS_BLUR_MAX_FRAC = 0.03;

// 33 per axis, which is well inside WebGL2's guaranteed MAX_3D_TEXTURE_SIZE of
// 256 — checked anyway, because a device that cannot hold it must leave the
// switch inert rather than render something wrong.
const SONY_LUT3D_N = 33;
const SONY_LUT3D_LEN = SONY_LUT3D_N * SONY_LUT3D_N * SONY_LUT3D_N * 3;
/**
 * Sony's static 3-D LUT: 33x33x33 int16 triples, little-endian, in [iu][iv][iy]
 * order with the Y axis fastest (sony_repro/tools/make_lut3d_asset.py writes it
 * from the worker's own table, and passes.ts sonyLut3dPoint documents the fetch
 * coordinate that layout implies). One dump out of the engine reproduces two
 * bodies, two frames and all eleven Creative Looks bit-exactly, so it is an
 * asset rather than something the decode carries.
 */
const SONY_LUT3D = new StaticAsset<Int16Array>("sony-lut3d.bin",
  (buf) => (buf.byteLength === SONY_LUT3D_LEN * 2 ? new Int16Array(buf) : null),
  "Sony advanced colour reproduction");
export const loadSonyLut3d = (): Promise<Int16Array | null> => SONY_LUT3D.load();

/**
 * base64 IEEE half floats -> the Uint16Array texImage3D takes for HALF_FLOAT.
 * The bytes stay untouched: numpy wrote them little-endian and every platform
 * that runs a browser reads them back the same way.
 */
function decodeHalfFloats(b64: string): Uint16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Uint16Array(bytes.buffer);
}

/**
 * Override for the histogram's render window: logical output dims plus the
 * output→source-texcoord transform (see setOutput). Lets the crop editor bin
 * the tight crop box while the canvas shows the padded straighten bbox.
 */
export interface HistogramView {
  width: number;
  height: number;
  texXform: Float32Array;
}

/** A sub-rectangle of the logical output frame, in output-frame pixels. */
export interface ViewWindow { x: number; y: number; w: number; h: number }

// Long-edge cap for the processed image the histogram is binned from. Each
// update re-runs the full pipeline shader at this size, so the cap trades bin
// smoothness/clipping accuracy against per-update GPU cost. The GPU path scatters
// on-device (16 KB read-back regardless of size) so it can afford a denser sample
// than the CPU path (which loops over every pixel in JS after a full read-back).
//
// 1024 to match histogram.ts BIN_IMAGE_LONG, which is what the camera JPEG's
// histogram is binned from: at 512 the render put a quarter as many samples
// into the same 256 bins, and its counts were visibly rougher than the JPEG's
// beside it — a comb that read as the render being noisier than it is.
const HISTO_LONG_GPU = 1024;
const HISTO_LONG_CPU = 256;

// Luminance NR's range sigma at Detail 50, in display-encoded units — about
// six 8-bit steps, the grain of a high-ISO frame after the tone curve. The
// slider moves it two octaves either way (prepareSonyPost). Below this many
// texels of tap spacing the stage is skipped: the resampling has averaged
// the grain away already, and the kernel would be reading one texel.
const NOISE_SIGMA_BASE = 0.025;
const NOISE_MIN_STEP = 0.25;
// The idle refine (PipelineRenderer.scheduleRefine): how long the edit has to
// hold still first, and the preview scale above which it is not worth it —
// close enough to 1:1 that every stage already runs as it does at export.
const REFINE_DELAY_MS = 200;
const REFINE_SKIP_ABOVE = 0.95;
// Long-edge cap for the blurred log-luminance mask (Highlights/Shadows
// locality). Fixed regardless of source size so the blur is a constant
// fraction of the frame and preview/export masks match by construction.
const MASK_LONG = 256;

/** The 90th-percentile luminance (ProPhoto Y) of a frame, from a sparse sample: the fog's airlight. */
function sceneLevel(pixels: LinearPixels, count: number): number {
  const step = Math.max(1, Math.floor(count / 20000));
  const half = pixels instanceof Uint16Array;
  const ys: number[] = [];
  for (let i = 0; i < count; i += step) {
    const r = half ? halfToFloat(pixels[3 * i]!) : pixels[3 * i]!;
    const g = half ? halfToFloat(pixels[3 * i + 1]!) : pixels[3 * i + 1]!;
    const b = half ? halfToFloat(pixels[3 * i + 2]!) : pixels[3 * i + 2]!;
    const y = ppLuma([r, g, b]);
    if (Number.isFinite(y)) ys.push(Math.max(y, 0));
  }
  if (!ys.length) return 0.5;
  ys.sort((a, b) => a - b);
  return Math.max(ys[Math.floor(0.9 * (ys.length - 1))]!, 1e-4);
}

export const DEFAULT_PARAMS: EditParams = {
  exposure: 0, saturation: 1,
  temperature: 6500, tint: 0,
  highlights: 0, shadows: 0,
  vibrance: 1, clarity: 0, dehaze: 0,
  colorPoints: [],
  gradShTint: [1, 1, 1], gradMdTint: [1, 1, 1], gradHlTint: [1, 1, 1],
  gradBlend: 0, gradBalance: 0,
  displayGamut: 0,
  lensDist: [...LENS_IDENTITY], lensVig: [...LENS_IDENTITY],
  cameraMatch: 1,
  nrLuminance: 0, nrDetail: 50,
  masks: new Float32Array(0), maskGroups: 0, maskUse: 0, maskPreview: -1,
  imgFromTex: imgFromTex(defaultCrop()), imgAspect: 1,
};

/**
 * Whether this browser has a wide-gamut drawing buffer. A fact about the
 * browser, not about a context, so it is known before any renderer exists —
 * the export settings are offered from the library, with no photo open.
 */
export const P3_SUPPORTED = typeof WebGL2RenderingContext !== "undefined"
  && "drawingBufferColorSpace" in WebGL2RenderingContext.prototype;

export class PipelineRenderer {
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private vao: WebGLVertexArrayObject;
  // The Masks uniform block (std140, binding 0). Built with the program so an
  // export's one-shot renderer has it too; refilled per draw with bufferSubData.
  private maskUbo: WebGLBuffer;
  private sourceTex: WebGLTexture | null = null;
  // The min/mag filter uploadImage settled on for sourceTex. The histogram read
  // forces NEAREST minification and must put *this* back, not re-derive it:
  // whether LINEAR is even legal depends on the uploaded pixel format.
  private sourceFilter = 0;
  private curveLutTex: WebGLTexture | null = null;
  private profileLutTex: WebGLTexture | null = null;
  private hasProfileCurve = false;
  // Whether that curve is defined on sRGB/Rec.709 primaries (Sony's MainGamma)
  // rather than the ProPhoto working space (a DCP's own curve).
  private profileCurveSrgb = false;
  // Sony's RGB2YCC terms, applied right after the curve. null = no such stage.
  private profileChroma: ProfileChroma | null = null;
  // YGamma's table as a 128x128 R32F texture, read with texelFetch: the engine
  // indexes it with a truncated integer Y, so nothing here may filter.
  private sonyLumaLutTex: WebGLTexture | null = null;
  private sonyLumaLutActive = false;
  // ...and the same table under "advanced colour reproduction", which swaps both
  // the table and the contrast. Held beside the standard one so the switch stays
  // a redraw; the shader picks between them on u_sonyLut3dActive.
  private sonyLumaLutAdvTex: WebGLTexture | null = null;
  private sonyLumaLutAdvActive = false;
  // The arrays the two textures were last filled from (uploadSonyLumaLUT).
  private sonyLumaLutLast: number[] | null = null;
  private sonyLumaLutAdvLast: number[] | null = null;
  // Sony's 3-D LUT (ZcTask3DLut, "advanced colour reproduction"). A user switch
  // and a render-time one: the table is static, so turning it on costs a redraw
  // and never a re-decode. `wanted` is what the user asked for and `Tex` is
  // whether the asset actually arrived — the stage runs only when both hold.
  private sonyLut3dWanted = false;
  private sonyLut3dTex: WebGLTexture | null = null;
  private sonyLut3dLoaded = false;
  private sepiaLutTex: WebGLTexture | null = null;
  private sepiaActive = false;
  // Sony's DRO gain table. null = nothing to apply, which is the common case.
  private droLutTex: WebGLTexture | null = null;
  private droScale: [number, number] = [1, 1];
  private droActive = false;
  // The bilateral grid, as one RG32F texture of (nx*bins) x ny. Sampled with
  // texelFetch and interpolated by hand: num and den have to be interpolated
  // separately and divided at the end, so hardware trilinear on their ratio
  // would be the wrong answer, and float-linear filtering is an extension.
  private droGridTex: WebGLTexture | null = null;
  private droGridDims: [number, number, number] = [0, 0, 0];
  private droGridUV: number[] = [0, 0, 0, 0, 0, 0];
  // The DCP HueSatMaps, as 3D LUTs. Each sampler always has a texture bound —
  // an unbound sampler3D is undefined behaviour on some drivers even when the
  // fetch is branched around — so a missing table gets the 1×1×1 identity and
  // is skipped by its dims (hueCount 0) instead.
  private dcpTableTex: Record<DcpSlot, WebGLTexture | null> = { hsm: null, look: null, match: null };
  private dcpTableDims: Record<DcpSlot, [number, number, number, number]> = {
    hsm: [0, 0, 0, 0], look: [0, 0, 0, 0], match: [0, 0, 0, 0],
  };
  // Relight geometry (relight.ts): normals + depth as RGBA16F, and the ray
  // slopes that turn a texcoord and a depth into a camera-space point.
  private relightGeoTex: WebGLTexture | null = null;
  private relightK: [number, number] = [1, 1];
  private relightDepthRef = 1;
  // Per-light shadow visibility (RGBA8, one light per channel), the two
  // targets its blur ping-pongs between, the programs, and what it was last
  // computed for — rebuilt only when the geometry or a light's position moves.
  // The aux array, a framebuffer per layer, and two 2D scratch targets of the
  // same size the passes that end in a layer go through. Null until a pass
  // needs it; a 1x1 stand-in stays bound meanwhile (an unbound array sampler
  // is undefined behaviour even when the read is branched around).
  private aux: { tex: WebGLTexture; fbos: WebGLFramebuffer[]; a: RenderTarget; b: RenderTarget; w: number; h: number } | null = null;
  private auxDummy: WebGLTexture | null = null;
  private auxCopyProg: WebGLProgram | null = null;
  private shadowReady = false;
  // What each aux layer was last filled from — the masks handed over from
  // outside (AI mattes, rasterised brushes, RGBA8 rows top-down) and the
  // liquify field built here (RG float rows bottom-up) — kept so a remade aux
  // array (another size) can be refilled without asking again.
  private auxLayerData = new Map<number, { data: Uint8Array | Float32Array; w: number; h: number }>();
  private relightShadowProg: WebGLProgram | null = null;
  private relightBlurProg: WebGLProgram | null = null;
  private relightShadowKey = "";
  private relightGeoSerial = 0;
  // The geometry's depth span: (log near, 1 / log span) for the masks' axis.
  private relightDepthLog: [number, number] = [0, 1];
  // A bright level of the scene (90th percentile luminance, pre-WB), the fog's airlight.
  private sceneLevel = 0.5;
  private sourceSerial = 0;
  private lensBlurProgs: { down: WebGLProgram; gather: WebGLProgram } | null = null;
  private lensBlurKey = "";
  private lensBlurReady = false;
  // The finish pass: its program and the frame it reads.
  private finishProg: WebGLProgram | null = null;
  private finishTargets = new Map<string, RenderTarget>();
  private texWidth = 0;
  private texHeight = 0;
  // This image's liquify field (liquify.ts), and the revision last written
  // into its aux layer.
  private liquify: LiquifyBuilder | null = null;
  private liquifyRev = -1;
  private liquifyActive = false;
  // Output (canvas / render) dimensions — equal to the texture dims for an
  // un-cropped frame, but the crop box / straighten bbox otherwise.
  private outWidth = 0;
  private outHeight = 0;
  // Preview render scale (0–1): the canvas drawing buffer is rendered at this
  // fraction of the logical output size and CSS-upscaled to fit. 1 = full res;
  // off-screen / export renderers never shrink it.
  private previewScale = 1;
  // Sub-rectangle of the output frame the canvas covers; null = the whole frame.
  // Only the canvas honours it — histogram and export always see everything.
  private viewWindow: ViewWindow | null = null;
  // The idle refine (see draw): a full-resolution render of what the canvas
  // shows, mipmapped and drawn over the reduced-scale preview once the sliders
  // stop. `target` is that frame, reused while the output size holds.
  private refineTimer = 0;
  private refineTarget: (RenderTarget & { w: number; h: number }) | null = null;
  private refineProg: WebGLProgram | null = null;
  private refineEnabled = true;
  // Affine output→source-texcoord map (crop / straighten / flip / rotate) and
  // the workspace fill used for out-of-image areas in the crop editor.
  private texXform: Float32Array = new Float32Array([1, 0, 0, 0, -1, 0, 0, 1, 1]); // identity (full frame)
  private bgColor: [number, number, number] = [0.08, 0.08, 0.09];
  private lastParams: EditParams = DEFAULT_PARAMS;
  // Offscreen target holding the processed, display-encoded image the histogram
  // is computed from (RGBA8).
  private histoFbo: WebGLFramebuffer | null = null;
  private histoTex: WebGLTexture | null = null;
  private histoW = 0;
  private histoH = 0;
  private histoFmt = 0;
  // GPU histogram: a 256×4 float accumulation target (rows = R,G,B,L) plus the
  // scatter program that bins every pixel into it. Built lazily on first use.
  private histoBinFbo: WebGLFramebuffer | null = null;
  private histoBinTex: WebGLTexture | null = null;
  private histoProgram: WebGLProgram | null = null;
  private histoVao: WebGLVertexArrayObject | null = null;
  private histoUniforms: {
    u_src: WebGLUniformLocation | null;
    u_srcW: WebGLUniformLocation | null;
  } | null = null;
  /** Whether a float render target we can additively blend into is available. */
  private histoGpuSupported = false;
  // Blurred log2-luminance mask (see MASK_* shaders): built once per
  // uploadImage; per-frame WB/exposure shifts are applied additively in the
  // main shader via u_maskShift. Null when unsupported -> u_hasMask = 0 and
  // the shader falls back to per-pixel region weights.
  private maskTex: WebGLTexture | null = null;
  private maskProgDown: WebGLProgram | null = null;
  private maskProgBlur: WebGLProgram | null = null;
  private maskBlurDir: WebGLUniformLocation | null = null;
  /** Whether R16F render targets are available for the mask pre-pass. */
  private maskSupported = false;
  /** The shared full-screen quad for every offscreen pass; see unitQuadVao. */
  private quadVao0: WebGLVertexArrayObject | null = null;
  // Sony's two post stages on the finished frame: sharpening and then Clarity,
  // which is the order the engine runs them in. Clarity is named apart from
  // EditParams.clarity, this editor's own presence slider and an unrelated
  // number — renderPass has both in scope. Both null (or zero) means renderPass
  // draws straight to its target as before.
  private sonyClarity: ProfileClarity | null = null;
  private sonySharpen: ProfileSharpen | null = null;
  private sonySpica: ProfileSpica | null = null;
  // Marble's chroma cleanup: every number its four passes need, resolved from
  // the profile and the colour-NR slider once per profile rebuild rather than
  // per frame. Null — the default — means the chain below is unchanged.
  private sonyMarble: MarbleUniforms | null = null;
  // YNR's percent, 0..100 (passes.ts YNR_SHADER); 0 = off.
  private sonyYnr = 0;
  // BSNR_Y's numbers for the current sliders (passes.ts BSNR_SHADER); null = off.
  private sonyBsnr: LumaNrParams | null = null;
  // Camera match: the table the profile carries, and whether the switch is
  // on. Both have to hold for the stage to run (cameraMatchOn); the table
  // stays put while the switch is off so flipping it back is a redraw.
  private sonyCameraMatch: ProfileCameraMatch | null = null;
  private sonyCameraMatchWanted = false;
  // The table as the shader reads it (uploadCameraMatchTables): the dL/cr
  // grid as one RG32F texture and the hue sectors as an R32F row. Textures
  // rather than uniform arrays because the grid is 21 x 19 x 2 numbers.
  private cameraMatchGridTex: WebGLTexture | null = null;
  private cameraMatchHueTex: WebGLTexture | null = null;
  // Its four buffers, cached together under one size key as
  // [down, mean, blur, out]. One entry rather than four maps because they are
  // allocated and dropped as a unit, and stored as an array so evictOldest frees
  // them without a special case. Not cachedMidTarget: that hands back the *same*
  // target for the same size, and marbleCompose would end up reading the texture
  // the compose before it is writing.
  private sonyMarbleTargets = new Map<string, RenderTarget[]>();
  // Spica's two constant tables, uploaded once and shared by every draw. They
  // are the operator's shape rather than anything per-shot, so unlike the other
  // stages' numbers they are textures instead of uniforms — 2500 weights will
  // not fit in a uniform array.
  private spicaWeightTex: WebGLTexture | null = null;
  private spicaLutTex: WebGLTexture | null = null;
  // Compiled lazily and separately: `compose` runs for either stage, the other
  // three are Clarity's alone. A shot with Clarity off — the common case, since
  // the camera's default is 0 — never builds them, and a driver that chokes on
  // one of them cannot take sharpening down with it.
  private sonyPostProgs = new Map<SonyPostProgramName, PostProgram>();
  // The scene target is keyed by output size and the base pair by their own,
  // because the two move independently: the histogram renders at its own
  // dimensions between preview draws, and dragging a crop handle changes the
  // output size every frame while the base grid stays put. Each holds two
  // entries so the preview and the histogram stop evicting each other.
  private sonySceneTargets = new Map<string, RenderTarget>();
  private sonyBaseTargets = new Map<string, [RenderTarget, RenderTarget]>();
  // Spica's intermediate, keyed the same way as the scene it alternates with.
  private sonyMidTargets = new Map<string, RenderTarget>();
  private noiseTargets = new Map<string, RenderTarget>();

  /** Cleared once a compile or a framebuffer check fails, so it is never retried. */
  private sonyPostSupported = false;
  /** Whether float textures are LINEAR-filterable (OES_texture_float_linear). */
  private floatLinear = false;
  // RGBA16 (unsigned normalised 16-bit, EXT_texture_norm16) when the driver
  // has it, else 0: the format every full-resolution post-chain buffer holds
  // a display-encoded frame in. See frameTarget for why not 16F.
  private rgba16 = 0;
  // Async histogram read-back: persistent PIXEL_PACK buffer + the in-flight
  // read (only one at a time; concurrent callers share it).
  private histoPbo: WebGLBuffer | null = null;
  private histoPending: Promise<HistogramBins> | null = null;
  private quadBuffers: WebGLBuffer[] = [];
  private destroyed = false;
  /** Whether the uploaded curve LUT differs from the identity (see uploadCurveLUT). */
  private curveActive = false;
  // WB matrix cache: setUniforms runs every draw but temp/tint only change
  // while their sliders move — skip the locus/Bradford math otherwise. Stored
  // row-major; uniformMatrix3fv transposes on upload.
  private wbTemp = Number.NaN;
  private wbTint = Number.NaN;
  private readonly wbMat = new Float32Array(9);
  /** Whether the browser exposes a wide-gamut drawing buffer. */
  readonly p3Supported = P3_SUPPORTED;

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      premultipliedAlpha: false, alpha: false, antialias: false,
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error("WebGL2 not available");
    this.gl = gl;
    // Full-image GPU histogram needs a float colour buffer we can additively
    // blend into. Calling getExtension also enables it. Where unavailable,
    // readHistogram() falls back to the CPU read-back path.
    const floatRenderable = !!gl.getExtension("EXT_color_buffer_float");
    this.histoGpuSupported = floatRenderable && !!gl.getExtension("EXT_float_blend");
    this.maskSupported = floatRenderable;
    // Same gate as the mask: without float render targets Clarity's base layer
    // has nowhere to live, and sharpening has no 16-bit scene to read. Seeding
    // it here means a device that cannot do this never compiles the four
    // programs to find out.
    this.sonyPostSupported = floatRenderable;
    this.floatLinear = !!gl.getExtension("OES_texture_float_linear");
    const norm16 = gl.getExtension("EXT_texture_norm16") as { RGBA16_EXT: number } | null;
    this.rgba16 = norm16?.RGBA16_EXT ?? 0;

    const pass = PASSES[0];
    this.program = this.link(pass.name);
    for (const name of pass.uniforms) this.uniforms[name] = gl.getUniformLocation(this.program, name);
    this.uniforms["u_input"] = gl.getUniformLocation(this.program, "u_input");
    this.uniforms["u_curve_lut"] = gl.getUniformLocation(this.program, "u_curve_lut");
    this.uniforms["u_profile_lut"] = gl.getUniformLocation(this.program, "u_profile_lut");
    this.uniforms["u_dro_lut"] = gl.getUniformLocation(this.program, "u_dro_lut");
    this.uniforms["u_mask_lum"] = gl.getUniformLocation(this.program, "u_mask_lum");
    this.vao = this.createFullScreenQuad();
    this.maskUbo = gl.createBuffer()!;
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.maskUbo);
    gl.bufferData(gl.UNIFORM_BUFFER, MASK_UBO_BYTES, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.maskUbo);
    gl.uniformBlockBinding(this.program, gl.getUniformBlockIndex(this.program, "Masks"), 0);

    // Upload identity LUTs as defaults (user tone curve + DCP profile curve).
    // The curve default comes from the real bake so the RGBA layout has a
    // single owner (curve.ts) instead of a hand-rolled copy here.
    const identity = new Float32Array(LUT_SIZE);
    for (let i = 0; i < LUT_SIZE; i++) identity[i] = i / (LUT_SIZE - 1);
    this.uploadCurveLUT(buildToneCurveLUT(defaultToneCurve()));
    this.profileLutTex = this.makeLutTexture(identity);

    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (info) console.log("[pipeline] GPU:", gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  }

  /** The relight stage's scene (worker relight.py); null drops it, which turns the stage off. */
  uploadRelightGeometry(geo: RelightGeometry | null): void {
    const gl = this.gl;
    if (this.relightGeoTex) gl.deleteTexture(this.relightGeoTex);
    this.relightGeoTex = null;
    this.relightGeoSerial++;
    if (!geo) return;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // Rows arrive top-down like the source's, and are flipped the same way, so
    // the shader reads both at the same texcoord.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, geo.width, geo.height, 0, gl.RGBA, gl.HALF_FLOAT, geo.data);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.relightGeoTex = tex;
    this.relightK = [geo.k[0], geo.k[1]];
    const st = geometryStats(geo);
    this.relightDepthRef = st.median;
    this.relightDepthLog = [Math.log(st.near), 1 / Math.max(Math.log(st.far) - Math.log(st.near), 1e-3)];
  }

  /**
   * Recompute the relight shadow texture if the lights or the geometry moved
   * since it was last made. Runs before the main pass binds its own target.
   */
  private updateRelightShadows(p: EditParams): void {
    const gl = this.gl;
    const count = p.relightCount ?? 0;
    if ((p.relightActive ?? 0) !== 1 || !this.relightGeoTex || count === 0 || !(p.relightShadows! > 0)) return;
    const aux = this.ensureAux();
    if (!aux) return;
    const key = `${this.relightGeoSerial}|${aux.w}x${aux.h}|${count}|${Array.from(p.relightPos!.subarray(0, 4 * count)).join(",")}`;
    if (key === this.relightShadowKey) return;
    this.shadowReady = false;
    if (!this.relightShadowProg) {
      try {
        this.relightShadowProg = this.link("relightShadow");
        this.relightBlurProg = this.link("relightBlur");
      } catch (err) {
        console.warn("[pipeline] relight shadow programs unavailable:", err);
        return;
      }
    }
    const { a, b, w, h } = aux;
    gl.viewport(0, 0, w, h);
    gl.bindVertexArray(this.unitQuadVao());
    const sp = this.relightShadowProg!;
    this.blitQuad(sp, this.relightGeoTex, a.fbo, () => {
      gl.uniform1i(gl.getUniformLocation(sp, "u_rlGeo"), 0);
      gl.uniform1i(gl.getUniformLocation(sp, "u_rlCount"), count);
      gl.uniform2f(gl.getUniformLocation(sp, "u_rlK"), this.relightK[0], this.relightK[1]);
      gl.uniform4fv(gl.getUniformLocation(sp, "u_rlPos"), p.relightPos!);
    });
    const bp = this.relightBlurProg!;
    const blur = (src: WebGLTexture, dst: WebGLFramebuffer, dx: number, dy: number) =>
      this.blitQuad(bp, src, dst, () => {
        gl.uniform1i(gl.getUniformLocation(bp, "u_input"), 0);
        gl.uniform2f(gl.getUniformLocation(bp, "u_dir"), dx, dy);
      });
    blur(a.tex, b.fbo, 1 / w, 0);
    blur(b.tex, aux.fbos[AUX_LAYER.shadow]!, 0, 1 / h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.relightShadowKey = key;
    this.shadowReady = true;
  }

  /** The aux array at the current source's aspect, made (or remade) on demand. */
  private ensureAux(): NonNullable<typeof this.aux> | null {
    const gl = this.gl;
    const dims = this.maskSupported ? this.auxDims() : null;
    if (!dims) return null;
    const [w, h] = dims;
    if (this.aux && this.aux.w === w && this.aux.h === h) return this.aux;
    this.releaseAux();
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA16F, w, h, AUX_LAYERS);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbos: WebGLFramebuffer[] = [];
    for (let l = 0; l < AUX_LAYERS; l++) {
      const fbo = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, l);
      fbos.push(fbo);
    }
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    const a = ok ? this.makeRenderTarget(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT) : null;
    const b = ok ? this.makeRenderTarget(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT) : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!a || !b) {
      for (const f of fbos) gl.deleteFramebuffer(f);
      gl.deleteTexture(tex);
      return null;
    }
    // Layers start empty (zero): no blur, full shadow, no mask — each pass
    // that fills one says so through its own ready flag.
    this.aux = { tex, fbos, a, b, w, h };
    for (const layer of this.auxLayerData.keys()) this.writeLayerData(layer);
    return this.aux;
  }

  /** The aux array's size for the current source, whether or not it exists yet. */
  auxDims(): [number, number] | null {
    if (!this.texWidth) return null;
    const scale = Math.min(1, AUX_LONG / Math.max(this.texWidth, this.texHeight, 1));
    return [Math.max(1, Math.round(this.texWidth * scale)), Math.max(1, Math.round(this.texHeight * scale))];
  }

  /**
   * Fill an aux layer from RGBA8 rows (top-down, the decode's orientation) or
   * from two-channel float rows (bottom-up, texcoord order) of any size; null
   * empties it. Kept, and rewritten whenever the array is remade.
   */
  uploadAuxLayer(layer: number, image: { data: Uint8Array | Float32Array; w: number; h: number } | null): void {
    if (image) this.auxLayerData.set(layer, image);
    else this.auxLayerData.set(layer, { data: new Uint8Array(4), w: 1, h: 1 });
    if (this.ensureAux()) this.writeLayerData(layer);
  }

  private writeLayerData(layer: number): void {
    const gl = this.gl;
    const img = this.auxLayerData.get(layer);
    if (!img) return;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (img.data instanceof Float32Array) {
      // RG16F: always LINEAR-filterable, and the array it lands in is 16F anyway.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, img.w, img.h, 0, gl.RG, gl.FLOAT, img.data);
    } else {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, img.w, img.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, img.data);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.writeAuxLayer(layer, tex);
    gl.deleteTexture(tex);
  }

  private releaseAux(): void {
    const gl = this.gl;
    if (this.aux) {
      for (const f of this.aux.fbos) gl.deleteFramebuffer(f);
      for (const t of [this.aux.a, this.aux.b]) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); }
      gl.deleteTexture(this.aux.tex);
    }
    this.aux = null;
    this.relightShadowKey = "";
    this.lensBlurKey = "";
    this.shadowReady = this.lensBlurReady = false;
  }

  /** Copy a 2D texture into an aux layer (resampled to the layer's size). */
  writeAuxLayer(layer: number, src: WebGLTexture): boolean {
    const gl = this.gl;
    const aux = this.ensureAux();
    if (!aux) return false;
    if (!this.auxCopyProg) {
      try { this.auxCopyProg = this.link("copy"); } catch { return false; }
    }
    const prog = this.auxCopyProg;
    gl.viewport(0, 0, aux.w, aux.h);
    gl.bindVertexArray(this.unitQuadVao());
    this.blitQuad(prog, src, aux.fbos[layer]!, () => gl.uniform1i(gl.getUniformLocation(prog, "u_input"), 0));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return true;
  }

  /** The 1x1 all-zero array bound while there is no aux. */
  private auxStandIn(): WebGLTexture {
    const gl = this.gl;
    if (!this.auxDummy) {
      this.auxDummy = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.auxDummy);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA16F, 1, 1, AUX_LAYERS);
    }
    return this.auxDummy;
  }

  uploadImage(pixels: LinearPixels, width: number, height: number): void {
    const gl = this.gl;
    // texImage2D past MAX_TEXTURE_SIZE only raises GL_INVALID_VALUE: the draw
    // then "succeeds" against an empty texture and the export encodes black.
    // Preview and export both decode the full sensor resolution, so both can
    // reach this — a software fallback (blocklisted GPU) caps at 8192, under a
    // 61 MP frame's long edge. Fail loudly instead.
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (width > maxTex || height > maxTex) {
      throw new Error(
        `Image is ${width}×${height}px, but this device's graphics limit is ${maxTex}px per side. `
        + "Enable hardware acceleration to raise it.");
    }
    this.texWidth = width; this.texHeight = height;
    this.sourceSerial++;
    // Another image: its mask layers are the caller's to hand over again,
    // and its liquify field is built anew at its shape.
    this.auxLayerData.clear();
    this.liquify = null;
    this.liquifyRev = -1;
    this.releaseAux();
    this.sceneLevel = sceneLevel(pixels, width * height);
    if (this.sourceTex) gl.deleteTexture(this.sourceTex);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    // A Uint16Array carries IEEE half floats from the worker: upload as RGB16F
    // (odd widths make f16 rows 2-byte aligned, hence UNPACK_ALIGNMENT). Reset
    // both pixel-store params after — they are context-global and would
    // otherwise leak into every later texture upload (LUTs, histogram).
    const half = pixels instanceof Uint16Array;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, half ? 2 : 4);
    if (half) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB16F, width, height, 0, gl.RGB, gl.HALF_FLOAT, pixels);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB32F, width, height, 0, gl.RGB, gl.FLOAT, pixels);
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    // LINEAR for smooth straighten/crop resampling (NEAREST is identical at
    // 1:1). RGB16F is filterable in core WebGL2; RGB32F needs the extension.
    const filter = half || this.floatLinear ? gl.LINEAR : gl.NEAREST;
    this.sourceFilter = filter;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.sourceTex = tex;
    // Default to a 1:1, un-cropped output; callers override via setOutput().
    // The drawing buffer itself is (re)sized in draw() — sizing it here would
    // allocate a transient full-resolution buffer that the next draw discards.
    this.outWidth = width; this.outHeight = height;
    this.texXform = new Float32Array([1, 0, 0, 0, -1, 0, 0, 1, 1]);
    this.buildLumaMask();
  }

  /**
   * Build the blurred log2-luminance mask for the uploaded image: downsample
   * to ≤MASK_LONG long edge, then a separable Gaussian, into an R16F texture
   * in source UV space. The single bilinear downsample tap aliases on large
   * sources; the σ=8 px blur washes it out, and the mask is built once per
   * upload so there is no temporal shimmer.
   */
  private buildLumaMask(): void {
    const gl = this.gl;
    if (this.maskTex) { gl.deleteTexture(this.maskTex); this.maskTex = null; }
    if (!this.maskSupported || !this.sourceTex) return;
    if (!this.ensureMaskPrograms()) return;
    const long = Math.max(this.texWidth, this.texHeight) || 1;
    const scale = Math.min(1, MASK_LONG / long);
    const w = Math.max(1, Math.round(this.texWidth * scale));
    const h = Math.max(1, Math.round(this.texHeight * scale));

    // R16F is texture-filterable in core WebGL2 (unlike R32F).
    const a = this.makeRenderTarget(w, h, gl.R16F, gl.RED, gl.FLOAT);
    if (!a) {
      this.maskSupported = false; // permanently: u_hasMask=0 -> per-pixel fallback
      return;
    }
    const b = this.makeRenderTarget(w, h, gl.R16F, gl.RED, gl.FLOAT);
    if (!b) {
      gl.deleteTexture(a.tex); gl.deleteFramebuffer(a.fbo);
      this.maskSupported = false;
      return;
    }

    gl.viewport(0, 0, w, h);
    gl.bindVertexArray(this.unitQuadVao());
    const run = (prog: WebGLProgram, src: WebGLTexture, dst: WebGLFramebuffer, dir?: [number, number]) =>
      this.blitQuad(prog, src, dst, () => {
        gl.uniform1i(gl.getUniformLocation(prog, "u_input"), 0);
        if (dir) gl.uniform2f(this.maskBlurDir, dir[0], dir[1]);
      });
    run(this.maskProgDown!, this.sourceTex, a.fbo);              // log2 luma
    run(this.maskProgBlur!, a.tex, b.fbo, [1 / w, 0]);           // blur X
    run(this.maskProgBlur!, b.tex, a.fbo, [0, 1 / h]);           // blur Y
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // Only the finished texture outlives the build.
    gl.deleteFramebuffer(a.fbo);
    gl.deleteFramebuffer(b.fbo);
    gl.deleteTexture(b.tex);
    this.maskTex = a.tex;
  }

  /** Lazily compile the mask downsample/blur programs and their quad VAO. */
  private ensureMaskPrograms(): boolean {
    const gl = this.gl;
    if (this.maskProgDown) return true;
    try {
      this.maskProgDown = this.link("maskDownsample");
      this.maskProgBlur = this.link("maskBlur");
    } catch (err) {
      console.warn("[pipeline] mask programs unavailable:", err);
      this.maskSupported = false;
      return false;
    }
    this.maskBlurDir = gl.getUniformLocation(this.maskProgBlur, "u_dir");
    return true;
  }

  /**
   * Set the rendered output window: canvas dims, the affine output→source-texcoord
   * map (built in crop.ts), and the workspace fill colour for out-of-image areas.
   * Pass identity dims/transform to render the full frame 1:1.
   */
  setOutput(width: number, height: number, texXform: Float32Array, bg?: [number, number, number]): void {
    this.outWidth = Math.max(1, Math.round(width));
    this.outHeight = Math.max(1, Math.round(height));
    this.texXform = texXform;
    if (bg) this.bgColor = bg;
    // The drawing buffer is sized in draw() from outWidth × previewScale —
    // sizing it here would allocate a full-resolution buffer per crop change.
  }

  /**
   * Set the preview render scale (0–1): the fraction of the logical output
   * resolution the canvas drawing buffer is rendered at. The caller sizes this to
   * the preview's on-screen device-pixel footprint so the GPU never shades more
   * fragments than are displayed. Applied on the next draw(). Does not affect the
   * histogram (binned from a separate source downscale) or export (a 1.0 renderer).
   */
  setPreviewScale(scale: number): void {
    this.previewScale = Math.min(1, Math.max(0.05, scale));
  }

  /**
   * Restrict the canvas to a sub-rectangle of the logical output frame, in
   * output-frame pixels; null renders the whole frame.
   *
   * previewScale alone cannot keep a zoomed-in view cheap: it is capped at 1
   * (never supersample the source), so at 1:1 the canvas grows to the entire
   * frame — 33 MP of fragments for the ~1 MP the viewport can actually show.
   * This is the other half of that budget. The caller positions the canvas to
   * match, and gives the window some slack beyond the viewport so panning does
   * not re-render on every mouse move.
   *
   * Deliberately *not* folded into this.texXform: the histogram renders through
   * the same transform and must keep seeing the whole frame, so the window is
   * composed in draw() and nowhere else.
   */
  setViewWindow(win: ViewWindow | null): void {
    this.viewWindow = win;
  }

  /**
   * this.texXform ∘ (window -> full output frame): one 3×3 product, column-
   * major. The window map is affine; texXform may be a full homography.
   */
  private windowXform(win: ViewWindow): Float32Array {
    const t = this.texXform;
    const sx = win.w / this.outWidth;
    const sy = win.h / this.outHeight;
    const ox = win.x / this.outWidth;
    const oy = win.y / this.outHeight;
    // Columns of W: (sx,0,0), (0,sy,0), (ox,oy,1). (T·W) column j = T · W_j.
    const col = (x: number, y: number, z: number): number[] => [
      t[0] * x + t[3] * y + t[6] * z,
      t[1] * x + t[4] * y + t[7] * z,
      t[2] * x + t[5] * y + t[8] * z,
    ];
    return new Float32Array([...col(sx, 0, 0), ...col(0, sy, 0), ...col(ox, oy, 1)]);
  }

  /**
   * Write a LUT that is already on the shared grid: create the texture on the
   * first call, then re-upload in place. Every LUT here is `LUT_SIZE`×1, so
   * this is the whole difference between the four of them.
   */
  private writeLut(tex: WebGLTexture | null, data: Float32Array, channels: 1 | 4 = 1): WebGLTexture {
    const gl = this.gl;
    if (!tex) return this.makeLutTexture(data, channels);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LUT_SIZE, 1, channels === 4 ? gl.RGBA : gl.RED, gl.FLOAT, data);
    return tex;
  }

  private makeLutTexture(lut: Float32Array, channels: 1 | 4 = 1): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    if (channels === 4) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, LUT_SIZE, 1, 0, gl.RGBA, gl.FLOAT, lut);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, LUT_SIZE, 1, 0, gl.RED, gl.FLOAT, lut);
    }
    // Prefer LINEAR for smooth interpolation; fall back to NEAREST if float-linear not available
    const filter = this.floatLinear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  /**
   * Upload an interleaved RGBA tone-curve LUT (length LUT_SIZE*4: per-channel
   * point curves in .rgb, the film-like master stack in .a — see
   * buildToneCurveLUT). The texture is created once and updated in place
   * (texSubImage2D): this is re-run every rAF while dragging Contrast/Blacks,
   * so delete+create would churn a fresh GPU allocation per frame.
   */
  uploadCurveLUT(lut: Float32Array): void {
    // Identity detection (one 8k-float scan per bake): the shader skips the
    // curve block's 5 LUT fetches per pixel when the bake does nothing — the
    // default-slider state and the hold-to-compare baseline.
    this.curveActive = false;
    for (let i = 0; i < LUT_SIZE; i++) {
      const x = i / (LUT_SIZE - 1);
      if (Math.abs(lut[i * 4] - x) > 1e-6 || Math.abs(lut[i * 4 + 1] - x) > 1e-6
        || Math.abs(lut[i * 4 + 2] - x) > 1e-6 || Math.abs(lut[i * 4 + 3] - x) > 1e-6) {
        this.curveActive = true;
        break;
      }
    }
    this.curveLutTex = this.writeLut(this.curveLutTex, lut, 4);
  }

  /**
   * Upload the camera profile tone curve as a per-channel LUT applied in the
   * Lightroom-style view transform (the camera's display rendering). Pass null
   * to disable it (e.g. no profile / monochrome profile) and fall back to identity.
   */
  uploadProfileCurveLUT(curve: ProfileCurve): void {
    let data = curve?.lut;
    if (!data) {
      data = new Float32Array(LUT_SIZE);
      for (let i = 0; i < LUT_SIZE; i++) data[i] = i / (LUT_SIZE - 1);
    }
    this.profileLutTex = this.writeLut(this.profileLutTex, data);
    this.hasProfileCurve = curve != null;
    this.profileCurveSrgb = curve?.srgbBasis ?? false;
    this.profileChroma = curve?.chroma ?? null;
    this.uploadSepiaLUT(curve?.chroma?.sepia ?? null);
    // A Creative Look rebuild in the browser (sony-look.ts) carries these two
    // tables forward by reference — they are the look's, not the tweak's —
    // so a drag at 100 Hz would otherwise re-upload 128 KB of unchanged
    // texture per event. Same array, same texture: skip.
    this.uploadSonyLumaLUT(curve?.chroma?.lumaLut ?? null, false);
    this.uploadSonyLumaLUT(curve?.chroma?.lumaLutAdvanced ?? null, true);
    this.uploadDroLUT(curve?.dro ?? null);
    // Neither post stage needs a texture of its own — every constant is a
    // uniform, so a moved Clarity slider costs one uniform upload and a redraw.
    // Both are normalised to null when they would do nothing, which is what
    // renderPass and prepareSonyPost branch on.
    const clarity = curve?.clarity ?? null;
    this.sonyClarity = clarity && clarity.gain > 0 && clarity.downsample > 1 ? clarity : null;
    const sharpen = curve?.sharpen ?? null;
    this.sonySharpen = sharpen && sharpen.amount > 0 ? sharpen : null;
    const spica = curve?.spica ?? null;
    this.sonySpica = spica && spica.amount > 0 ? spica : null;
    this.sonyYnr = Math.max(0, Math.min(100, curve?.ynr ?? 0));
    // BSNR_Y runs at every slider position once the block is there — at
    // Amount 0 its tables are zero but the detail restore still applies, as
    // in the engine — so presence is the switch.
    const lumaNr = curve?.lumaNr ?? null;
    this.sonyBsnr = lumaNr ? lumaNrParams(lumaNr, lumaNr.amount, lumaNr.edge) : null;
    // Marble's numbers are the slider applied to the body's calibration
    // (sony-marble.ts). An amount of zero means the blend would put the
    // original chroma back untouched, so the stage is dropped outright.
    const marble = curve?.marble ?? null;
    const uniforms = marble ? marbleUniforms(marble, marble.slider) : null;
    this.sonyMarble = uniforms && uniforms.amount > 0 ? uniforms : null;
    // The match's tables are per-profile too, so a look change — which
    // re-keys the table — re-uploads them along with everything else here.
    this.sonyCameraMatch = curve?.cameraMatch ?? null;
    this.uploadCameraMatchTables();
    this.uploadSonyPostUniforms();
  }

  /**
   * The camera-match tables as textures, rewritten whenever the profile lands
   * (a few kilobytes, nothing per frame). Both are read with texelFetch and
   * filtered NEAREST — R32F/RG32F under NEAREST need no extension, and the
   * shader interpolates by hand, so a device without float-LINEAR support
   * renders the same as one with it (see the note above CAMERA_MATCH_SHADER).
   * With no table the textures are dropped; the stage is gated on the table
   * (cameraMatchOn), so nothing ever samples them missing.
   */
  private uploadCameraMatchTables(): void {
    const gl = this.gl;
    const t = this.sonyCameraMatch;
    if (!t) {
      if (this.cameraMatchGridTex) gl.deleteTexture(this.cameraMatchGridTex);
      if (this.cameraMatchHueTex) gl.deleteTexture(this.cameraMatchHueTex);
      this.cameraMatchGridTex = this.cameraMatchHueTex = null;
      return;
    }
    const write = (tex: WebGLTexture | null, w: number, h: number, internal: number, format: number,
                   data: Float32Array): WebGLTexture | null => {
      const out = tex ?? gl.createTexture();
      if (!out) return null;
      gl.bindTexture(gl.TEXTURE_2D, out);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, gl.FLOAT, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return out;
    };
    // x = C* step, y = L* step, so texel (j, i) is dL[i][j] / cr[i][j].
    this.cameraMatchGridTex = write(this.cameraMatchGridTex, CAMERA_MATCH_C_STEPS, CAMERA_MATCH_L_STEPS,
                                    gl.RG32F, gl.RG, cameraMatchGridTexels(t));
    this.cameraMatchHueTex = write(this.cameraMatchHueTex, CAMERA_MATCH_H_SECTORS, 1,
                                   gl.R32F, gl.RED, Float32Array.from(t.hs));
  }

  /**
   * Upload a DCP's HueSatMaps as 3D LUTs. Pass null for a render that has none
   * (Sony's engine, a plain JPEG), which binds identities and switches all three
   * off. Costs one small upload per decoded image and nothing per frame — which
   * is the point: these used to be baked into the decode, so changing the DCP
   * style or the camera match meant re-reading the RAW.
   */
  uploadDcpTables(tables: DcpTables | null): void {
    const bySlot: Record<DcpSlot, DcpHueSatTable | null> = {
      hsm: tables?.hueSatMap ?? null,
      look: tables?.lookTable ?? null,
      match: tables?.cameraMatch ?? null,
    };
    for (const slot of DCP_SLOTS) {
      const table = bySlot[slot];
      this.dcpTableTex[slot] = this.writeHsvTable(this.dcpTableTex[slot], table);
      this.dcpTableDims[slot] = table
        ? [table.dimensions[0], table.dimensions[1], table.dimensions[2],
           table.encoding === "sRGB" ? 1 : 0]
        : [0, 0, 0, 0];
    }
  }

  /**
   * (Re)create one HueSatMap texture. sat × hue × val, matching the payload's
   * (val, hue, sat, 3) row-major order with no transpose. Hue wraps because the
   * table's hue axis is periodic — grid point i sits at i/hueCount, and REPEAT
   * is what closes the seam between the last point and the first. Saturation and
   * value are endpoint-aligned instead, so they clamp.
   */
  private writeHsvTable(prev: WebGLTexture | null, table: DcpHueSatTable | null): WebGLTexture {
    const gl = this.gl;
    if (prev) gl.deleteTexture(prev);
    const [hue, sat, val] = table?.dimensions ?? [1, 1, 1];
    // Identity delta: no hue shift, unit saturation and value scales.
    const data = table ? decodeHalfFloats(table.data) : new Uint16Array([0x0000, 0x3c00, 0x3c00]);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_3D, tex);
    // f16 rows are 2-byte aligned; an odd saturation count would tear otherwise.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, sat, hue, val, 0, gl.RGB, gl.HALF_FLOAT, data);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);  // saturation
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);         // hue
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);  // value
    gl.bindTexture(gl.TEXTURE_3D, null);
    return tex;
  }

  /**
   * Sony's DRO gain table, resampled onto the shared LUT grid. The worker's
   * table is already uniform in log luminance, so this is a straight resample
   * and the shader's index is just the log mapped into [0, 1].
   */
  private uploadDroLUT(dro: ProfileDro | null): void {
    this.droActive = dro != null && dro.lut.length > 1;
    this.droGridDims = [0, 0, 0];
    if (!this.droActive || !dro) return;
    this.uploadDroGrid(dro.grid ?? null);
    // With a grid the curve is indexed by the local mean, which lives on the
    // engine's own luma scale; without one it is indexed by the pixel and the
    // fallback scale applies. Picking the wrong one shifts everything a stop.
    const gridOn = this.droGridDims[2] > 0;
    this.droScale = [dro.logCeiling, gridOn ? (dro.gridLumaWhite ?? dro.lumaWhite) : dro.lumaWhite];
    const knots = dro.lut;
    const data = new Float32Array(LUT_SIZE);
    for (let i = 0; i < LUT_SIZE; i++) {
      const t = (i / (LUT_SIZE - 1)) * (knots.length - 1);
      const lo = Math.min(Math.floor(t), knots.length - 2), f = t - lo;
      data[i] = knots[lo]! * (1 - f) + knots[lo + 1]! * f;
    }
    this.droLutTex = this.writeLut(this.droLutTex, data);
  }

  /**
   * The bilateral grid, laid out as (nx*bins) x ny with num in R and den in G.
   * Nearest filtering throughout — the shader does its own trilinear so that
   * num and den stay separate until the divide, which is what the engine does.
   */
  private uploadDroGrid(grid: ProfileDroGrid | null): void {
    const gl = this.gl;
    const want = grid && grid.nx > 0 && grid.ny > 0 && grid.bins > 0
      && grid.num.length === grid.nx * grid.ny * grid.bins
      && grid.den.length === grid.num.length && grid.uv.length === 6;
    if (!want || !grid) return;
    const width = grid.nx * grid.bins;
    const data = new Float32Array(width * grid.ny * 2);
    for (let y = 0; y < grid.ny; y++) {
      for (let x = 0; x < grid.nx; x++) {
        for (let b = 0; b < grid.bins; b++) {
          const src = (y * grid.nx + x) * grid.bins + b;
          const dst = (y * width + x * grid.bins + b) * 2;
          data[dst] = grid.num[src]!;
          data[dst + 1] = grid.den[src]!;
        }
      }
    }
    if (!this.droGridTex) this.droGridTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.droGridTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, width, grid.ny, 0, gl.RG, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.droGridDims = [grid.nx, grid.ny, grid.bins];
    this.droGridUV = [...grid.uv];
  }

  /**
   * Sepia's toning table: one curve per channel, indexed by a weighted sum of
   * the encoded RGB. Resampled from the worker's knots onto the shared LUT grid
   * and uploaded as RGBA so one texture fetch reads all three channels.
   */
  private uploadSepiaLUT(sepia: SepiaToning | null): void {
    this.sepiaActive = sepia != null;
    if (!sepia) return;
    const knots = sepia.lut;
    const data = new Float32Array(LUT_SIZE * 4);
    for (let i = 0; i < LUT_SIZE; i++) {
      const t = (i / (LUT_SIZE - 1)) * (knots.length - 1);
      const lo = Math.min(Math.floor(t), knots.length - 2), f = t - lo;
      for (let k = 0; k < 3; k++) {
        data[i * 4 + k] = knots[lo]![k]! * (1 - f) + knots[lo + 1]![k]! * f;
      }
      data[i * 4 + 3] = 1;
    }
    this.sepiaLutTex = this.writeLut(this.sepiaLutTex, data, 4);
  }

  /**
   * YGamma's table, verbatim. Unlike every other LUT here it is *not* resampled
   * onto the shared grid: the engine indexes it with a truncated integer Y, so
   * resampling to 2048 entries with linear filtering would round the highlight
   * knee off — the one thing the table is carried for. Values stay on the
   * engine's 0..16383 scale; the shader divides after the fetch.
   *
   * `advanced` selects the second copy, which is the same table as Imaging
   * Edge's 高级 dumped it. Both are uploaded on every profile change and the
   * shader chooses, so flipping the switch never touches a texture.
   */
  private uploadSonyLumaLUT(lut: number[] | null | undefined, advanced: boolean): void {
    const gl = this.gl;
    const active = lut != null && lut.length === SONY_LUMA_LUT_SIZE;
    if (advanced) this.sonyLumaLutAdvActive = active;
    else this.sonyLumaLutActive = active;
    if (!active || !lut) return;
    const last = advanced ? this.sonyLumaLutAdvLast : this.sonyLumaLutLast;
    if (lut === last) return;
    if (advanced) this.sonyLumaLutAdvLast = lut;
    else this.sonyLumaLutLast = lut;
    const data = new Float32Array(SONY_LUMA_LUT_SIZE);
    for (let i = 0; i < SONY_LUMA_LUT_SIZE; i++) data[i] = lut[i]!;
    let tex = advanced ? this.sonyLumaLutAdvTex : this.sonyLumaLutTex;
    if (!tex) {
      tex = gl.createTexture();
      if (advanced) this.sonyLumaLutAdvTex = tex;
      else this.sonyLumaLutTex = tex;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, SONY_LUMA_LUT_W, SONY_LUMA_LUT_W, 0,
      gl.RED, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /**
   * Turn Sony's "advanced colour reproduction" on or off.
   *
   * One switch, two effects, exactly as in Imaging Edge: YGamma runs off the
   * advanced table and contrast (already uploaded with the profile), and
   * ZcTask3DLut runs after it. The 3-D LUT's asset is the only part that has to
   * be fetched, which is what this awaits.
   *
   * A redraw, not a re-decode: the table is static, so nothing about the
   * decoded pixels depends on the switch. The returned promise settles once the
   * asset is in a texture (or once its fetch has failed) — await it before
   * drawing on a path that cannot repaint later, which is what the export does;
   * the preview can fire and redraw when it resolves.
   *
   * Turning it off keeps the texture: the switch is a toggle, and re-fetching
   * 210 KB every time someone compares the two is the wrong trade.
   */
  async setSonyAdvancedColour(on: boolean): Promise<void> {
    this.sonyLut3dWanted = on;
    if (!on || this.sonyLut3dLoaded) return;
    const data = await loadSonyLut3d();
    if (data) this.uploadSonyLut3d(data);
  }

  /**
   * The camera-match switch. Synchronous, unlike the one above: the table
   * came with the profile, so there is nothing to fetch — the next draw either
   * runs the stage or leaves the post chain exactly as it was. Off with no
   * table is the same as off, and on with no table does nothing, which is how
   * a body the fit never saw renders whatever the switch says.
   */
  setSonyCameraMatch(on: boolean): void {
    this.sonyCameraMatchWanted = on;
  }

  private cameraMatchOn(): boolean {
    // The textures too: a table whose upload failed must not run the stage,
    // because an unbound sampler reads zero and a chroma ratio of zero
    // would strip every colour from the frame.
    return this.sonyCameraMatchWanted && this.sonyCameraMatch !== null
      && this.cameraMatchGridTex !== null && this.cameraMatchHueTex !== null;
  }

  /**
   * The 3-D LUT as an RGB16I texture, read with texelFetch and never filtered:
   * the shader reproduces the engine's own integer trilinear weights, so the
   * hardware must hand it the grid points untouched.
   */
  private uploadSonyLut3d(data: Int16Array): void {
    const gl = this.gl;
    const limit = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number;
    if (limit < SONY_LUT3D_N) {
      console.warn(`[llr] MAX_3D_TEXTURE_SIZE is ${limit}; Sony advanced colour reproduction needs ${SONY_LUT3D_N}`);
      return;
    }
    const tex = this.ensureSonyLut3dTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex);
    // int16 rows are 2-byte aligned, and a 33-wide RGB row is 198 bytes — not a
    // multiple of 4, so the default alignment would tear every other row.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16I, SONY_LUT3D_N, SONY_LUT3D_N, SONY_LUT3D_N,
      0, gl.RGB_INTEGER, gl.SHORT, data);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.bindTexture(gl.TEXTURE_3D, null);
    this.sonyLut3dLoaded = true;
  }

  /**
   * The 3-D LUT's texture, created empty on first use. It exists even before
   * the asset arrives because an integer sampler3D left pointing at unit 0
   * would read the (2D) source texture, which some drivers treat as an error
   * even when every fetch is branched around.
   */
  private ensureSonyLut3dTexture(): WebGLTexture {
    const gl = this.gl;
    if (!this.sonyLut3dTex) {
      this.sonyLut3dTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, this.sonyLut3dTex);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16I, 1, 1, 1, 0, gl.RGB_INTEGER, gl.SHORT,
        new Int16Array(3));
      // Integer textures cannot filter at all — NEAREST is the only legal
      // setting, and an incomplete texture is what LINEAR would leave behind.
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_3D, null);
    }
    return this.sonyLut3dTex;
  }

  draw(params: Partial<EditParams> = {}): void {
    if (!this.sourceTex) return;
    const p = { ...DEFAULT_PARAMS, ...params };
    if (!this.p3Supported) p.displayGamut = 0; // fall back to sRGB
    this.lastParams = p;
    // Declare what gamut the drawing buffer holds so the browser colour-manages it.
    const gl = this.gl as WebGL2RenderingContext & { drawingBufferColorSpace?: string };
    if (this.p3Supported) gl.drawingBufferColorSpace = p.displayGamut === 1 ? "display-p3" : "srgb";
    // Render the drawing buffer at preview resolution (≤ logical output). The image
    // is shown fit-to-viewport, so shading the full decoded frame every time a
    // slider moves wastes fragments that are never seen. Histogram/export stay
    // full-res (they don't read the canvas / run at scale 1). Only assign
    // canvas.width when it changes — the assignment reallocates and clears it.
    // When a view window is set the canvas covers only that part of the frame,
    // so both the buffer size and the transform come off the window.
    const win = this.viewWindow;
    const cw = Math.max(1, Math.round((win ? win.w : this.outWidth) * this.previewScale));
    const ch = Math.max(1, Math.round((win ? win.h : this.outHeight) * this.previewScale));
    if (this.canvas.width !== cw) this.canvas.width = cw;
    if (this.canvas.height !== ch) this.canvas.height = ch;
    this.renderPass(null, cw, ch, p, win ? this.windowXform(win) : undefined, win);
    this.scheduleRefine(p, win, cw, ch);
  }

  /**
   * Whether draw() follows a reduced-scale preview with a full-resolution
   * refine once the edit settles. On by default; an offscreen renderer (the
   * export, the histogram) has no canvas to refine and turns it off.
   */
  setRefine(enabled: boolean): void {
    this.refineEnabled = enabled;
    if (!enabled) this.cancelRefine();
  }

  private cancelRefine(): void {
    if (this.refineTimer) { clearTimeout(this.refineTimer); this.refineTimer = 0; }
  }

  /**
   * The preview is rendered at previewScale, and every stage that reads its
   * neighbours — sharpening, Spica, the luma NR passes, Marble — sees a
   * different picture there than at export: taps that reach across several
   * sensor pixels, grain the point-sampled minification never averaged, the
   * scale-dependent amplitudes that compensate. So the preview and the export
   * were only ever the same *kind* of picture. The refine closes that: once
   * the sliders have been still for REFINE_DELAY it renders the visible frame
   * at full resolution — exactly the export's render — and shows a proper
   * mipmapped downscale of it, which is what the export looks like on screen.
   * A drag still redraws at preview scale, so it stays interactive; the
   * refined frame lands a moment after it stops.
   */
  private scheduleRefine(p: EditParams, win: ViewWindow | null, cw: number, ch: number): void {
    this.cancelRefine();
    if (!this.refineEnabled || this.destroyed || this.previewScale >= REFINE_SKIP_ABOVE) return;
    this.refineTimer = window.setTimeout(() => {
      this.refineTimer = 0;
      this.refine(p, win, cw, ch);
    }, REFINE_DELAY_MS);
  }

  private refine(p: EditParams, win: ViewWindow | null, cw: number, ch: number): void {
    const gl = this.gl;
    if (this.destroyed || !this.sourceTex) return;
    // The canvas has moved on (a resize, another draw): that draw scheduled
    // its own refine, this one is stale.
    if (this.canvas.width !== cw || this.canvas.height !== ch) return;
    const w = Math.max(1, Math.round(win ? win.w : this.outWidth));
    const h = Math.max(1, Math.round(win ? win.h : this.outHeight));
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (w > max || h > max) return;
    if (this.refineTarget && (this.refineTarget.w !== w || this.refineTarget.h !== h)) this.releaseRefine();
    if (!this.refineTarget) {
      const made = this.makeRenderTarget(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      if (!made) return;
      this.refineTarget = { ...made, w, h };
    }
    if (!this.refineProg) {
      this.refineProg = this.link("copy");
    }
    const target = this.refineTarget;
    // The export's render, into the target instead of the canvas.
    this.renderPass(target.fbo, w, h, p, win ? this.windowXform(win) : undefined, win);
    // Then the downscale: a full mip chain and trilinear sampling, so every
    // canvas pixel is an area average of the frame rather than one sample of it.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, target.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.viewport(0, 0, cw, ch);
    gl.bindVertexArray(this.unitQuadVao());
    this.blitQuad(this.refineProg, target.tex, null, (prog) => {
      gl.uniform1i(gl.getUniformLocation(prog, "u_input"), 0);
    });
    gl.bindVertexArray(null);
  }

  private releaseRefine(): void {
    const gl = this.gl;
    if (this.refineTarget) {
      gl.deleteTexture(this.refineTarget.tex);
      gl.deleteFramebuffer(this.refineTarget.fbo);
      this.refineTarget = null;
    }
  }

  /**
   * Render the current source + params into `fbo` (null = canvas) at w×h.
   *
   * The single entry point for every path — preview, export and histogram all
   * land here — which is why Sony's post stages hang off it: they follow the
   * render wherever it goes, with no second place to keep in step.
   */
  private renderPass(
    finalFbo: WebGLFramebuffer | null, w: number, h: number, p: EditParams, texXform?: Float32Array,
    win?: ViewWindow | null,
  ): void {
    const gl = this.gl;
    if (!this.sourceTex) return;
    this.updateLensBlur(p);
    this.updateLiquify(p);
    // The finish pass, when on, takes everything below into a frame of its own
    // and draws the last step into `finalFbo` itself.
    const finishTarget = this.finishActive(p) ? this.prepareFinish(w, h) : null;
    const fbo = finishTarget ? finishTarget.fbo : finalFbo;
    // With either post stage on, the main pass renders into a scene target and
    // the chain below composes from it into `fbo` instead.
    const xform = texXform ?? this.texXform;
    // Luminance NR is a parameter, not a profile block: derived per draw and
    // handed to the chain beside the transform.
    const noise: NoiseStage | null = p.nrLuminance > 0
      ? { amount: Math.min(1, p.nrLuminance / 100), sigma: NOISE_SIGMA_BASE * Math.pow(2, (50 - p.nrDetail) / 25) }
      : null;
    this.updateRelightShadows(p);
    const post = this.prepareSonyPost(w, h, xform, noise);
    gl.bindFramebuffer(gl.FRAMEBUFFER, post ? post.scene.fbo : fbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.program);
    // Crop / straighten transform + out-of-image fill.
    const xfLoc = this.uniforms["u_texXform"];
    if (xfLoc) gl.uniformMatrix3fv(xfLoc, false, xform);
    const bgLoc = this.uniforms["u_bgColor"];
    if (bgLoc) gl.uniform3f(bgLoc, this.bgColor[0], this.bgColor[1], this.bgColor[2]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.uniform1i(this.uniforms["u_input"], 0);
    // Bind curve LUT to texture unit 1, profile-curve LUT to unit 2
    if (this.curveLutTex) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.curveLutTex);
      gl.uniform1i(this.uniforms["u_curve_lut"], 1);
    }
    if (this.profileLutTex) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.profileLutTex);
      gl.uniform1i(this.uniforms["u_profile_lut"], 2);
    }
    if (this.maskTex) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      gl.uniform1i(this.uniforms["u_mask_lum"], 3);
    }
    if (this.sepiaLutTex) {
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, this.sepiaLutTex);
      gl.uniform1i(this.uniforms["u_sepia_lut"], 4);
    }
    if (this.droLutTex) {
      gl.activeTexture(gl.TEXTURE5);
      gl.bindTexture(gl.TEXTURE_2D, this.droLutTex);
      gl.uniform1i(this.uniforms["u_dro_lut"], 5);
    }
    if (this.droGridTex) {
      gl.activeTexture(gl.TEXTURE6);
      gl.bindTexture(gl.TEXTURE_2D, this.droGridTex);
      gl.uniform1i(this.uniforms["u_dro_grid"], 6);
    }
    if (this.sonyLumaLutTex) {
      gl.activeTexture(gl.TEXTURE0 + SONY_LUMA_LUT_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, this.sonyLumaLutTex);
      gl.uniform1i(this.uniforms["u_sonyLumaLut"], SONY_LUMA_LUT_UNIT);
    }
    if (this.sonyLumaLutAdvTex) {
      gl.activeTexture(gl.TEXTURE0 + SONY_LUMA_LUT_ADV_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, this.sonyLumaLutAdvTex);
      gl.uniform1i(this.uniforms["u_sonyLumaLutAdv"], SONY_LUMA_LUT_ADV_UNIT);
    }
    gl.activeTexture(gl.TEXTURE0 + SONY_LUT3D_UNIT);
    gl.bindTexture(gl.TEXTURE_3D, this.ensureSonyLut3dTexture());
    gl.uniform1i(this.uniforms["u_sony_lut3d"], SONY_LUT3D_UNIT);
    // Bound unconditionally, unlike the 2D LUTs above: a sampler3D left pointing
    // at unit 0 would read the (2D) source texture, which is an incomplete-
    // texture error on some drivers even though the fetch is branched around.
    for (const slot of DCP_SLOTS) {
      const unit = DCP_TEX_UNIT[slot];
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_3D, this.dcpTableTex[slot]);
      gl.uniform1i(this.uniforms[DCP_SAMPLER[slot]], unit);
      gl.uniform4fv(this.uniforms[DCP_DIMS_UNIFORM[slot]], this.dcpTableDims[slot]);
    }
    if (this.relightGeoTex) {
      gl.activeTexture(gl.TEXTURE0 + RELIGHT_GEO_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, this.relightGeoTex);
      gl.uniform1i(this.uniforms["u_rlGeo"], RELIGHT_GEO_UNIT);
    }
    gl.activeTexture(gl.TEXTURE0 + AUX_UNIT);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.aux ? this.aux.tex : this.auxStandIn());
    gl.uniform1i(this.uniforms["u_aux"], AUX_UNIT);
    gl.activeTexture(gl.TEXTURE0);
    this.setUniforms(p);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    if (post) this.runSonyPost(post, fbo, w, h);
    if (finishTarget) this.runFinish(finishTarget, finalFbo, w, h, p, win ?? null);
  }

  private finishActive(p: EditParams): boolean {
    return (p.sharpAmount ?? 0) > 0 || (p.vigAmount ?? 0) !== 0 || (p.grainAmount ?? 0) > 0;
  }

  private prepareFinish(w: number, h: number): RenderTarget | null {
    if (!this.finishProg) {
      try {
        this.finishProg = this.link("finish");
      } catch (err) {
        console.warn("[pipeline] finish program unavailable:", err);
        return null;
      }
    }
    return this.cachedFrame(this.finishTargets, w, h, false);
  }

  private runFinish(src: RenderTarget, dst: WebGLFramebuffer | null, w: number, h: number, p: EditParams, win: ViewWindow | null): void {
    const gl = this.gl;
    const prog = this.finishProg!;
    const ow = this.outWidth, oh = this.outHeight;
    const rect = win ? [win.x / ow, win.y / oh, win.w / ow, win.h / oh] : [0, 0, 1, 1];
    const scale = w / Math.max(1, ow * rect[2]!);
    const u = (n: string) => gl.getUniformLocation(prog, n);
    gl.viewport(0, 0, w, h);
    gl.bindVertexArray(this.unitQuadVao());
    this.blitQuad(prog, src.tex, dst, () => {
      gl.uniform1i(u("u_scene"), 0);
      gl.uniform2f(u("u_sceneTexel"), 1 / w, 1 / h);
      gl.uniform4f(u("u_outRect"), rect[0]!, rect[1]!, rect[2]!, rect[3]!);
      gl.uniform2f(u("u_outSize"), ow, oh);
      gl.uniform1f(u("u_scale"), scale);
      gl.uniform4f(u("u_sharpen"), p.sharpAmount ?? 0, p.sharpRadius ?? 1, p.sharpDetail ?? 0.25, p.sharpMasking ?? 0);
      gl.uniform4f(u("u_vignette"), p.vigAmount ?? 0, p.vigMid ?? 0.5, p.vigFeather ?? 0.5, p.vigRound ?? 0);
      gl.uniform3f(u("u_grain"), p.grainAmount ?? 0, Math.max(0.5, p.grainSize ?? 1.5), p.grainRough ?? 0.5);
    });
  }

  /**
   * Bring the liquify layer up to p.liquify. The builder applies only what
   * changed and says so by its revision; the layer is written only then.
   * Without an aux array (no float render targets) there is no liquify.
   */
  private updateLiquify(p: EditParams): void {
    const strokes = p.liquify ?? [];
    if (!strokes.length || !this.texWidth) { this.liquifyActive = false; return; }
    this.liquify ??= new LiquifyBuilder(this.texWidth, this.texHeight);
    const { field, rev } = this.liquify.update(strokes);
    if (rev !== this.liquifyRev) {
      this.liquifyRev = rev;
      this.uploadAuxLayer(AUX_LAYER.liquify, { data: field.data, w: field.w, h: field.h });
    }
    this.liquifyActive = !!this.aux;
  }

  /**
   * Re-run the lens blur pre-pass if its inputs moved: the source, the
   * geometry, or the blur's own settings. Exposure and everything after the
   * source read never reach it, so slider drags elsewhere cost nothing here.
   */
  private updateLensBlur(p: EditParams): void {
    const gl = this.gl;
    const amount = p.lensBlurAmount ?? 0;
    this.lensBlurReady = false;
    if (amount <= 0 || !this.relightGeoTex || !this.sourceTex || !this.maskSupported) return;
    const focus = p.lensBlurFocus && p.lensBlurFocus[0] >= 0 ? p.lensBlurFocus : [0.5, 0.5];
    const aux = this.ensureAux();
    if (!aux) return;
    const { w, h } = aux;
    const key = `${this.sourceSerial}|${this.relightGeoSerial}|${w}x${h}|${amount}|${p.lensBlurRange ?? 0}|${focus[0]},${focus[1]}`;
    if (key === this.lensBlurKey) {
      this.lensBlurReady = true;
      return;
    }
    if (!this.lensBlurProgs) {
      try {
        this.lensBlurProgs = {
          down: this.link("lensBlurDown"),
          gather: this.link("lensBlurGather"),
        };
      } catch (err) {
        console.warn("[pipeline] lens blur programs unavailable:", err);
        return;
      }
    }
    const params: [number, number, number] = [amount * LENS_BLUR_MAX_FRAC * Math.max(w, h), (p.lensBlurRange ?? 0) * 0.5, this.relightDepthRef];
    gl.viewport(0, 0, w, h);
    gl.bindVertexArray(this.unitQuadVao());
    const run = (prog: WebGLProgram, src: WebGLTexture, dst: WebGLFramebuffer) =>
      this.blitQuad(prog, src, dst, () => {
        const u = (n: string) => gl.getUniformLocation(prog, n);
        gl.uniform1i(u("u_input"), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.relightGeoTex);
        gl.uniform1i(u("u_rlGeo"), 1);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform2f(u("u_texel"), 1 / w, 1 / h);
        gl.uniform2f(u("u_lbFocus"), focus[0]!, focus[1]!);
        gl.uniform3f(u("u_lbParams"), ...params);
      });
    run(this.lensBlurProgs.down, this.sourceTex, aux.a.fbo);
    run(this.lensBlurProgs.gather, aux.a.tex, aux.fbos[AUX_LAYER.lensBlur]!);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.lensBlurKey = key;
    this.lensBlurReady = true;
  }



  /**
   * Render targets for Sony's post chain, plus the base grid Clarity was sized
   * for. Returns null — leaving renderPass to draw straight to its target — if
   * anything is missing.
   *
   * The base grid is a fraction of the *source*, not of `w`, so that the blur
   * radius stays the same fraction of the frame whatever resolution the frame
   * is rendered at; that is what makes a preview agree with its export, and is
   * the same rule buildLumaMask follows. It is capped at the scene's own size,
   * because a base layer denser than the scene it reduces is pure cost: the
   * histogram renders at 512 px and would otherwise still build the full
   * sensor's 1/8 grid.
   */
  private prepareSonyPost(w: number, h: number, xform: Float32Array, nr: NoiseStage | null): SonyPostTargets | null {
    if (!this.sonyPostSupported) return null;
    // Marble and the match are gated here like the rest: a profile with
    // sharpening unreadable (amount 0) still carries Marble, and the match
    // runs on whatever the chain leaves — with nothing else on, it reads the
    // main pass's scene directly. Nothing on at all: no chain, and renderPass
    // draws straight to its target.
    if (!this.sonyClarity && !this.sonySharpen && !this.sonySpica && !this.sonyMarble && !this.cameraMatchOn() && !nr && !this.sonyYnr && !this.sonyBsnr) return null;
    if (!this.postProgram("compose")) return null;

    const float = this.sceneNeedsFloat(nr !== null);
    const scene = this.cachedFrame(this.sonySceneTargets, w, h, float);
    if (!scene) {
      this.sonyPostSupported = false;   // permanently: fall back to no post pass
      return null;
    }
    // Output pixels per source pixel. Measured along each of the frame's own
    // axes: a rotated frame's x runs down the source's height, so the source
    // width says nothing about it.
    const [spanX, spanY] = sourceSpan(xform, this.texWidth, this.texHeight);
    const detailScale = Math.min(1, w / Math.max(1, spanX));
    // Luminance NR, first in the chain. Its taps step by the render scale
    // (the kernel spans the same sensor pixels at every zoom), so a preview
    // small enough to have averaged the grain away skips it. Like the other
    // stages it drops out alone if its buffer or program will not build.
    let noise: SonyPostTargets["noise"] = null;
    if (nr && detailScale >= NOISE_MIN_STEP && this.postProgram("noise")) {
      const target = this.cachedFrame(this.noiseTargets, w, h, float);
      if (target) noise = { ...nr, target };
    }
    // Spica needs its programs, its tables and the intermediate all present; if
    // any of them will not build, the rest of the chain still runs without it
    // rather than the whole post pass disappearing.
    let mid: RenderTarget | null = null;
    const spicaReady = !!this.sonySpica && this.postProgram("spica") && this.uploadSpicaTables();
    // YNR takes the same intermediate; like the bilateral it is skipped at a
    // render scale small enough to have averaged the grain away.
    const ynrReady = this.sonyYnr > 0 && detailScale >= NOISE_MIN_STEP && this.postProgram("ynr");
    // BSNR_Y likewise: the same slot, the same intermediate, the same reason
    // to sit out a preview too small to hold the grain it would remove.
    const bsnrReady = !!this.sonyBsnr && detailScale >= NOISE_MIN_STEP && this.postProgram("bsnr");
    if (spicaReady || ynrReady || bsnrReady) mid = this.cachedMidTarget(w, h, float);
    if (this.sonySpica && !(spicaReady && mid)) this.sonySpica = null;
    const ynr = ynrReady && mid ? this.sonyYnr / 100 : 0;
    const bsnr = bsnrReady && mid ? this.sonyBsnr : null;
    // Same all-or-nothing rule as Spica's: if the stage's programs or buffers
    // will not build, it drops out and the rest of the chain still runs.
    let marble: SonyPostTargets["marble"] = null;
    if (this.sonyMarble
      && this.postProgram("marbleDown") && this.postProgram("marbleMean")
      && this.postProgram("marbleBlur") && this.postProgram("marbleCompose")) {
      // f sensor pixels in render pixels. Snapped to the integer when it is
      // within float noise of one (the export, where detailScale is 1 up to
      // the crop transform's rounding), so the down pass keeps its exact
      // texel-centre box and the export stays bit-identical.
      const raw = this.sonyMarble.factor * detailScale;
      const cell = Math.abs(raw - Math.round(raw)) < 1e-3 ? Math.round(raw) : raw;
      marble = this.cachedMarbleTargets(w, h, cell);
    }
    // The match: last, or just ahead of Marble when Marble runs (runSonyPost
    // says why). It needs a buffer of its own only when the compose would
    // otherwise be reading `scene` while writing the match's input — with
    // Spica, YNR or BSNR their intermediate is idle then and does the job,
    // and with Marble `scene` is free by the time the match runs. Like Spica
    // and Marble it drops out alone if that will not allocate.
    let match: SonyPostTargets["match"] = null;
    if (this.cameraMatchOn() && this.postProgram("cameraMatch")) {
      const detail = this.sonyClarity || this.sonySharpen || this.sonySpica;
      const own = !!detail && !mid && !marble;
      const buffer = own ? this.cachedMidTarget(w, h, float) : null;
      if (!own || buffer) match = { buffer };
    }
    if (!this.sonyClarity) return { scene, noise, base: null, mid, ynr, bsnr, marble, match, detailScale };
    if (!this.postProgram("down") || !this.postProgram("edge") || !this.postProgram("blur")) return null;

    const down = this.sonyClarity.downsample;
    const bw = Math.max(1, Math.min(w, Math.round(spanX / down)));
    const bh = Math.max(1, Math.min(h, Math.round(spanY / down)));
    const pair = this.cachedBasePair(bw, bh);
    if (!pair) return null;
    return { scene, noise, base: { pair, w: bw, h: bh }, mid, ynr, bsnr, marble, match, detailScale };
  }

  /**
   * Whether the scene target has to hold more than 8 bits per channel.
   *
   * Named for the reason rather than the stage, because the reason is what the
   * next stage has to check itself against: 8 bits is enough to *hold* a
   * display-encoded frame — everything downstream of it is 8-bit — but not to
   * run a threshold on. Sharpening's high-pass amplifies the scene by ~26x
   * before comparing it against a dead zone of 1024/16383, so 8-bit
   * quantisation alone would put noise at ~half that dead zone and let it
   * decide which pixels sharpen; 16F puts it at ~6%. Clarity has no such
   * problem — its detail term is neither amplified nor thresholded.
   *
   * Spica needs it for a different reason and needs it more: its classifier
   * compares neighbours against a range threshold of 8/16383, which 8-bit
   * quantisation cannot even represent — every pixel would read as flat.
   *
   * Marble is the third: it is a denoiser, so the thing it is measuring *is*
   * the last couple of bits. Its 4x4 box averages sixteen scene pixels, and at
   * 8 bits every one of them is already on the same 64/16383 grid the box would
   * otherwise be averaging away — the noise it exists to remove would arrive
   * pre-quantised into bands.
   */
  private sceneNeedsFloat(noise: boolean): boolean {
    // Luminance NR is the fourth, for Marble's reason: what it measures is
    // the last couple of bits.
    return this.sonySharpen !== null || this.sonySpica !== null || this.sonyMarble !== null || noise;
  }

  /**
   * A cached full-frame buffer for one output size, from `cache`, keeping
   * the last two alive.
   *
   * The precision is part of the key, not just the size: the same w×h at
   * 16-bit and at 8-bit are different resources, and handing back the wrong
   * one would either waste half the memory or silently sharpen 8-bit data.
   *
   * Two entries, because the preview and the histogram render at their own
   * sizes and would otherwise evict each other every frame. Reinserting on a
   * hit makes that a true LRU: with plain insertion order a crop drag (a new
   * preview size every mousemove) evicts the histogram's target on alternate
   * frames, re-allocating it for nothing. Null when the driver will not
   * allocate one; what that means is the caller's call (the scene is fatal
   * to the chain, an intermediate drops its stage alone).
   */
  private cachedFrame(cache: Map<string, RenderTarget>, w: number, h: number, float: boolean): RenderTarget | null {
    const key = `${w}x${h}:${float ? "f" : "b"}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const made = this.frameTarget(w, h, float);
    if (!made) return null;
    this.evictOldest(cache, 1);
    cache.set(key, made);
    return made;
  }

  /**
   * A full-resolution buffer for a display-encoded frame: 16-bit normalised
   * where the driver offers it, half float otherwise, 8-bit when nothing in
   * the chain thresholds on the low bits (sceneNeedsFloat).
   *
   * Normalised rather than float for the precision's shape. The frame is in
   * [0, 1] and every stage reads it as such — Spica and Marble rebuild the
   * engine's 14-bit planes from it — and a half float spends its bits on
   * range it never uses: from 0.5 up it has 2048 steps per unit, under the
   * 16383 the planes are on and no finer than Spica's own range threshold.
   * RGBA16 is 65535 uniform steps for the same memory.
   */
  private frameTarget(w: number, h: number, float: boolean): RenderTarget | null {
    const gl = this.gl;
    if (!float) return this.makeRenderTarget(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    if (this.rgba16) {
      const made = this.makeRenderTarget(w, h, this.rgba16, gl.RGBA, gl.UNSIGNED_SHORT);
      if (made) return made;
      this.rgba16 = 0;   // the extension is there but will not render: half float from here on
    }
    return this.makeRenderTarget(w, h, gl.RGBA16F, gl.RGBA, gl.FLOAT);
  }

  /**
   * Marble's four buffers, or null if any of them will not build.
   *
   * All-or-nothing on purpose: a half-allocated set would leave the compose
   * writing into a buffer nothing reads, i.e. a black frame. Returning null
   * instead drops the stage and the rest of the chain runs as before, the same
   * contract Spica's intermediate has.
   *
   * The three small planes are RGBA32F, with RGBA16F as the fallback. They
   * carry the engine's own YCC units — Y around 4096 and the colour differences
   * over +-32768 — and 16F has an 11-bit mantissa, so a chroma value near the
   * top of that range quantises to steps of 16. That is small against the
   * smallest threshold cnr2 can be clamped to (256) but not nothing; 32F is
   * exact there.
   *
   * The fallback is gated on OES_texture_float_linear rather than on the format
   * being renderable, because makeRenderTarget sets LINEAR on both axes and
   * `blur` is genuinely read through the filter (the upsample's phases are what
   * stands in for the engine's weight table). Without that extension enabled an
   * RGBA32F texture with a LINEAR filter is *incomplete*: every sample, even a
   * texelFetch, silently reads zero and the whole stage comes back black with
   * no GL error to find. RGBA16F is filterable in core WebGL2, so it always
   * works.
   *
   * The grid is ceil(w/cell) x ceil(h/cell) for the shot's decimation factor
   * as it lands on this render (`cell` render pixels per f sensor pixels): a
   * partial block at the far edge still gets its own texel, as the engine's
   * box does. The cell is part of the key, since a shot at ISO 6400 and one
   * at ISO 2000 of the same size want different targets, and so does the
   * same shot at another render scale.
   */
  private cachedMarbleTargets(w: number, h: number, cell: number): SonyPostTargets["marble"] {
    const gl = this.gl;
    const lo = Math.max(1, Math.ceil(w / cell));
    const loH = Math.max(1, Math.ceil(h / cell));
    const key = `${w}x${h}/${cell}`;
    const shape = (set: RenderTarget[]): SonyPostTargets["marble"] =>
      ({ down: set[0], mean: set[1], blur: set[2], out: set[3], w: lo, h: loH, cell });
    const hit = this.sonyMarbleTargets.get(key);
    if (hit) {
      this.sonyMarbleTargets.delete(key);
      this.sonyMarbleTargets.set(key, hit);
      return shape(hit);
    }
    const fmt = this.floatLinear ? gl.RGBA32F : gl.RGBA16F;
    const small = () => this.makeRenderTarget(lo, loH, fmt, gl.RGBA, gl.FLOAT)
      ?? this.makeRenderTarget(lo, loH, gl.RGBA16F, gl.RGBA, gl.FLOAT);
    const set = [
      small(), small(), small(),
      // The full-resolution handoff only ever holds a display-referred frame,
      // so it wants the scene's format rather than the planes' precision.
      this.frameTarget(w, h, true),
    ];
    if (set.some(t => !t)) {
      for (const t of set) {
        if (!t) continue;
        gl.deleteTexture(t.tex);
        gl.deleteFramebuffer(t.fbo);
      }
      return null;
    }
    const made = set as RenderTarget[];
    this.sonyMarbleTargets.set(key, made);
    this.evictOldest(this.sonyMarbleTargets, 2);
    return shape(made);
  }

  /** Spica's intermediate (and the match's own buffer): not fatal to the chain
   * when it will not allocate — prepareSonyPost drops that stage alone. */
  private cachedMidTarget(w: number, h: number, float: boolean): RenderTarget | null {
    return this.cachedFrame(this.sonyMidTargets, w, h, float);
  }

  /**
   * Spica's weight tables and classifier LUT, uploaded once. False if they will
   * not build, which drops the stage rather than the whole chain.
   *
   * R32F sampled with NEAREST needs no extension in WebGL2 — only *filtering*
   * float textures does, and neither of these is ever filtered: both are
   * indexed by texelFetch with integers the shader computed.
   */
  private uploadSpicaTables(): boolean {
    if (this.spicaWeightTex && this.spicaLutTex) return true;
    const gl = this.gl;
    const make = (w: number, h: number, internal: number, format: number,
                  data: Float32Array): WebGLTexture | null => {
      const tex = gl.createTexture();
      if (!tex) return null;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, gl.FLOAT, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };
    // One row per table, one texel per tap.
    const weights = make(SPICA_TAP_COUNT, SPICA_TABLE_COUNT, gl.R32F, gl.RED,
                         Float32Array.from(SPICA_WEIGHTS));
    // RGBA rather than RGB: three-channel float textures are not required to be
    // supported, and the fourth channel costs 1 kB in total.
    const lut = new Float32Array(SPICA_CODE_COUNT * 4);
    for (let i = 0; i < SPICA_CODE_COUNT; i++) {
      lut[i * 4] = SPICA_LUT[i * 3];
      lut[i * 4 + 1] = SPICA_LUT[i * 3 + 1];
      lut[i * 4 + 2] = SPICA_LUT[i * 3 + 2];
    }
    const lutTex = weights && make(SPICA_CODE_COUNT, 1, gl.RGBA32F, gl.RGBA, lut);
    if (!weights || !lutTex) {
      if (weights) gl.deleteTexture(weights);
      return false;
    }
    this.spicaWeightTex = weights;
    this.spicaLutTex = lutTex;
    return true;
  }

  /** The base layer's ping-pong pair, cached the same way. */
  private cachedBasePair(sw: number, sh: number): [RenderTarget, RenderTarget] | null {
    const key = `${sw}x${sh}`;
    const hit = this.sonyBaseTargets.get(key);
    if (hit) return hit;
    const gl = this.gl;
    // R16F, LINEAR-filterable in core WebGL2 — which is what lets the compose
    // step get its bilinear upsample for free.
    const a = this.makeRenderTarget(sw, sh, gl.R16F, gl.RED, gl.FLOAT);
    const b = a && this.makeRenderTarget(sw, sh, gl.R16F, gl.RED, gl.FLOAT);
    if (!a || !b) {
      if (a) { gl.deleteTexture(a.tex); gl.deleteFramebuffer(a.fbo); }
      this.sonyPostSupported = false;
      return null;
    }
    this.evictOldest(this.sonyBaseTargets, 1);
    this.sonyBaseTargets.set(key, [a, b]);
    return [a, b];
  }

  /** Free entries in insertion order until `keep` or fewer remain. */
  private evictOldest(cache: Map<string, RenderTarget | RenderTarget[]>, keep: number): void {
    const gl = this.gl;
    for (const [key, entry] of cache) {
      if (cache.size <= keep) break;
      for (const t of Array.isArray(entry) ? entry : [entry]) {
        gl.deleteTexture(t.tex);
        gl.deleteFramebuffer(t.fbo);
      }
      cache.delete(key);
    }
  }

  /**
   * Sony's post chain, from the rendered scene into `fbo`.
   *
   * The engine's order is `Sharpness -> Spica -> Clarity`, and this follows it.
   * Clarity's three small passes run first and only when it is on — downsample
   * to luma, edge-aware mean, Gaussian, which is the engine's own order
   * (sony_repro/PIPELINE.md 7.9.1); its base layer is deliberately built from
   * the *unsharpened* scene, so it has to be built before anything overwrites
   * it, and an 8x box mean has nothing left of a +-3 pixel high-pass anyway.
   *
   * With Spica off, the compose applies sharpening and Clarity in one pass, as
   * it always did. With Spica on it takes two, because Spica reads its
   * neighbours and so needs the sharpened frame to exist: compose writes
   * sharpening alone into `mid`, Spica reads that back into `scene`, and the
   * second compose applies Clarity to it. Alternating between the two buffers
   * is what keeps a pass from sampling the texture it is writing.
   *
   * Only the geometry uniforms and `u_sharpen` move here; the rest of the
   * per-shot constants are set once, when the profile lands (see
   * uploadSonyPostUniforms). `u_sharpen` cannot be one of them any more — the
   * same program runs twice with two different values for it.
   */
  private runSonyPost(t: SonyPostTargets, fbo: WebGLFramebuffer | null, w: number, h: number): void {
    const gl = this.gl;
    const compose = this.sonyPostProgs.get("compose")!;
    const { base, mid, match } = t;
    let scene = t.scene;
    gl.bindVertexArray(this.unitQuadVao());
    // Luminance NR first, before anything sharpens: the main pass's frame
    // through the bilateral into its own buffer, which then stands as the
    // scene for every stage below — they never learn the difference, and the
    // original scene target is simply free from here on.
    if (t.noise) {
      const noise = this.sonyPostProgs.get("noise")!;
      const nr = t.noise;
      gl.viewport(0, 0, w, h);
      this.blitQuad(noise.prog, scene.tex, nr.target.fbo, () => {
        gl.uniform2f(noise.u["u_sceneTexel"]!, 1 / w, 1 / h);
        gl.uniform1f(noise.u["u_step"]!, t.detailScale);
        gl.uniform1f(noise.u["u_sigma"]!, nr.sigma);
        gl.uniform1f(noise.u["u_amount"]!, nr.amount);
      });
      scene = nr.target;
    }
    // The match with nothing in front of it reads the scene itself — one draw,
    // no compose blit to make a copy for it.
    if (match && !this.sonyClarity && !this.sonySharpen && !this.sonySpica && !t.marble && !t.ynr && !t.bsnr) {
      gl.viewport(0, 0, w, h);
      this.runCameraMatch(scene.tex, fbo);
      return;
    }
    if (base) {
      const down = this.sonyPostProgs.get("down")!;
      const edge = this.sonyPostProgs.get("edge")!;
      const blur = this.sonyPostProgs.get("blur")!;
      const [a, b] = base.pair;
      const cell: [number, number] = [1 / base.w, 1 / base.h];
      gl.viewport(0, 0, base.w, base.h);
      this.blitQuad(down.prog, scene.tex, a.fbo, () => {
        gl.uniform2f(down.u["u_cell"]!, ...cell);
        // Taps per axis over one base cell, capped by how many scene texels the
        // cell actually spans — beyond that they read the same texel repeatedly.
        gl.uniform1i(down.u["u_taps"]!, Math.max(1, Math.min(4, Math.floor(w / base.w / 2))));
      });
      this.blitQuad(edge.prog, a.tex, b.fbo, () => gl.uniform2f(edge.u["u_texel"]!, ...cell));
      this.blitQuad(blur.prog, b.tex, a.fbo, () => gl.uniform2f(blur.u["u_texel"]!, ...cell));
    }

    gl.viewport(0, 0, w, h);

    // Which buffer the compose finally reads. Without Spica it is the scene
    // itself and nothing below runs.
    let src = scene;
    // Both kernels step in scene texels, so a preview rendered at a fraction of
    // the source reaches across that many more sensor pixels — and the camera's
    // deadzone, an absolute threshold on the high-pass, stops holding flat areas
    // back. Measured against the engine's own tiles (sharpen at full resolution
    // then downsample, versus downsample then sharpen) the preview came out
    // 2.9-3.5x too strong at 1/2, 8-13x at 1/4 and 24-49x at 1/8 — i.e. roughly
    // (1/scale)^1.75, which is what the exponent undoes. It is a fit, not a
    // derivation: the true ratio depends on how much fine structure the frame
    // holds, and it spans that 8-13 at a single scale. Exports render at source
    // resolution, where the scale is 1 and none of this applies.
    const detail = Math.pow(t.detailScale, 1.75);
    const sharpenAmount = (this.sonySharpen?.amount ?? 0) * detail;
    if (mid) {
      if (sharpenAmount > 0) {
        // Sharpening alone into `mid`: u_gain is already 0 unless Clarity is
        // on, and Clarity must not run here — it would be applied twice.
        this.blitQuad(compose.prog, src.tex, mid.fbo, () => {
          gl.uniform2f(compose.u["u_sceneTexel"]!, 1 / w, 1 / h);
          gl.uniform1f(compose.u["u_sharpen"]!, sharpenAmount);
          gl.uniform1f(compose.u["u_gain"]!, 0);
        });
        src = mid;
      }
      // BSNR_Y on a YCbCr frame, after sharpening and before Spica, where the
      // engine runs it (YNR, when the amount opens it, follows it there too).
      if (t.bsnr) {
        const bsnr = this.sonyPostProgs.get("bsnr")!;
        const p = t.bsnr;
        const dst = src === scene ? mid : scene;
        this.blitQuad(bsnr.prog, src.tex, dst.fbo, () => {
          gl.uniform2f(bsnr.u["u_sceneTexel"]!, 1 / w, 1 / h);
          gl.uniform1f(bsnr.u["u_step"]!, t.detailScale);
          gl.uniform1i(bsnr.u["u_lo"]!, p.lo);
          gl.uniform1i(bsnr.u["u_hi"]!, p.hi);
          gl.uniform1i(bsnr.u["u_base"]!, p.base);
          gl.uniform1i(bsnr.u["u_slope"]!, p.slope);
          gl.uniform1i(bsnr.u["u_weight"]!, p.weight);
          gl.uniform1i(bsnr.u["u_gain"]!, p.gain);
          gl.uniform1i(bsnr.u["u_limit"]!, p.limit);
        });
        src = dst;
      }
      // YNR between the two halves of sharpening, where the engine runs it:
      // the sharpened frame's luma through the median, into whichever buffer
      // the last pass was not writing.
      if (t.ynr > 0) {
        const ynr = this.sonyPostProgs.get("ynr")!;
        const dst = src === scene ? mid : scene;
        this.blitQuad(ynr.prog, src.tex, dst.fbo, () => {
          gl.uniform2f(ynr.u["u_sceneTexel"]!, 1 / w, 1 / h);
          gl.uniform1f(ynr.u["u_step"]!, t.detailScale);
          gl.uniform1f(ynr.u["u_percent"]!, t.ynr);
        });
        src = dst;
      }
    }
    if (mid && this.sonySpica) {
      const spica = this.sonyPostProgs.get("spica")!;
      const dst = src === scene ? mid : scene;
      this.blitQuad(spica.prog, src.tex, dst.fbo, () => {
        gl.uniform2f(spica.u["u_sceneTexel"]!, 1 / w, 1 / h);
        // Same correction, and Spica needs it more: its range threshold and the
        // three curve breakpoints are all calibrated against the amplitude of a
        // sensor-pixel neighbourhood, so a stretched kernel lands them on the
        // wrong segment as well as overshooting. Set here rather than with the
        // other uniforms because only this scope knows the render scale.
        gl.uniform1f(spica.u["u_amount"]!, (this.sonySpica?.amount ?? 0) * detail);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.spicaWeightTex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.spicaLutTex);
        gl.activeTexture(gl.TEXTURE0);
      });
      src = dst;
    }

    // With Marble on, the match runs *ahead* of it — compose -> match ->
    // Marble — not last. The match moves colours toward and past the sRGB
    // edge, and the clip there turns luma noise into chroma noise: on a deep
    // blue at ISO 4000 (DSC00140) it put 1.5x the chroma grain back on top of
    // what Marble had just removed. Ahead of Marble that grain is Marble's to
    // clean, and the colours it was fitted on are unchanged — Marble moves
    // noise, not means. Without Marble the match stays last, and the chain
    // lands for it in a buffer the compose is not reading: with Spica, YNR or
    // BSNR whichever of scene and mid that is, otherwise the match's own.
    const last = match && !t.marble ? (mid ? (src === scene ? mid : scene) : match.buffer!) : null;
    const finalDst = last ? last.fbo : fbo;
    // With Marble on, the compose lands in its own buffer so there is something
    // for it to read; with it off this is the final destination and the line
    // below is the same draw it always was.
    const composeDst = t.marble ? t.marble.out.fbo : finalDst;
    this.blitQuad(compose.prog, src.tex, composeDst, () => {
      // The sharpen kernel steps in scene texels — three of them either way,
      // which is what the engine's three sensor pixels become here.
      gl.uniform2f(compose.u["u_sceneTexel"]!, 1 / w, 1 / h);

      // Zero when Spica ran, because the pass above already sharpened `src`.
      gl.uniform1f(compose.u["u_sharpen"]!, mid ? 0 : sharpenAmount);
      gl.uniform1f(compose.u["u_gain"]!, this.sonyClarity?.gain ?? 0);
      // Unit 1 always gets a complete texture, even with Clarity off: the
      // sampler is declared whatever the gain does, and leaving it pointing at
      // nothing is an incomplete-texture error on some drivers. The shader's
      // `u_gain > 0` branch means it is never actually read, which is also why
      // u_baseTexel is only worth setting when there is a base layer.
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, base ? base.pair[0].tex : scene.tex);
      if (base) gl.uniform2f(compose.u["u_baseTexel"]!, 1 / base.w, 1 / base.h);
      gl.activeTexture(gl.TEXTURE0);
    });

    if (t.marble && this.sonyMarble) {
      // `scene` is free once the compose has read it: the match writes there.
      let input = t.marble.out;
      if (match) {
        this.runCameraMatch(input.tex, scene.fbo);
        input = scene;
      }
      this.runMarble(t.marble, this.sonyMarble, input.tex, fbo, w, h);
    }
    if (last) this.runCameraMatch(last.tex, fbo);
  }

  /**
   * Camera match, the chain's last stage (or the one before Marble, when
   * Marble runs — runSonyPost): the finished display-encoded frame
   * through the fitted CIELAB tables and back (passes.ts CAMERA_MATCH_SHADER,
   * reference in sony_repro/tools/camera_match_fit.py, mirror in
   * camera-match.ts). The tables are per-profile textures
   * (uploadCameraMatchTables) on units 1 and 2; nothing here varies per draw
   * but the buffers.
   */
  private runCameraMatch(src: WebGLTexture, dst: WebGLFramebuffer | null): void {
    const gl = this.gl;
    const prog = this.sonyPostProgs.get("cameraMatch")!;
    this.blitQuad(prog.prog, src, dst, () => {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.cameraMatchGridTex);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.cameraMatchHueTex);
      gl.activeTexture(gl.TEXTURE0);
    });
  }

  /**
   * Marble's chroma cleanup (ZcTaskSIMDMarble), four passes, the float port of
   * the bit-exact reference in worker sony/marble.py — its docstring is the
   * specification and the shaders in passes.ts carry the step-by-step notes.
   *
   *   marbleDown     the finished frame through gamut_fwd and RGB->YCC, then
   *                  the engine's 2:1 chroma pair mean and 4x4 box in one
   *                  16-tap average: (Y, C1, C2) at 1/4 resolution.
   *   marbleMean     cnr2, the 5x5 stride-2 admitted-neighbour mean.
   *   marbleBlur     cnr3, the 3x3 binomial mixed back with the centre.
   *   marbleCompose  cnr4's bilinear upsample at the engine's centred phases,
   *                  the protect term, the amount blend, and the way back out
   *                  through the inverse YCC matrix and gamut_inv.
   *
   * Only the first three run at 1/4 resolution; the compose is full-res and
   * writes straight to the destination, which is why `out` exists — it is what
   * the sharpen/Clarity compose wrote. `src` is what these four read: `out`,
   * or the camera match's output when the match runs ahead of Marble.
   *
   * Checked against the reference on a crop of the engine's own tile input by
   * `scripts/marble-check.ts`.
   */
  private runMarble(
    m: NonNullable<SonyPostTargets["marble"]>, p: MarbleUniforms, src: WebGLTexture,
    fbo: WebGLFramebuffer | null, w: number, h: number,
  ): void {
    const gl = this.gl;
    const down = this.sonyPostProgs.get("marbleDown")!;
    const mean = this.sonyPostProgs.get("marbleMean")!;
    const blur = this.sonyPostProgs.get("marbleBlur")!;
    const compose = this.sonyPostProgs.get("marbleCompose")!;

    gl.viewport(0, 0, m.w, m.h);
    this.blitQuad(down.prog, src, m.down.fbo, () => {
      gl.uniform1f(down.u["u_cell"]!, m.cell);
      // As many taps as the cell spans texels: f at export, fewer on a
      // preview, where extra taps would only re-read the same texels.
      gl.uniform1i(down.u["u_taps"]!, Math.max(1, Math.min(8, Math.round(m.cell))));
    });
    this.blitQuad(mean.prog, m.down.tex, m.mean.fbo, () => {
      gl.uniform3f(mean.u["u_thrY"]!, p.thrY[0], p.thrY[1], p.thrY[2]);
      gl.uniform3f(mean.u["u_thrC1"]!, p.thrC1[0], p.thrC1[1], p.thrC1[2]);
      gl.uniform3f(mean.u["u_thrC2"]!, p.thrC2[0], p.thrC2[1], p.thrC2[2]);
    });
    this.blitQuad(blur.prog, m.mean.tex, m.blur.fbo, () => {
      gl.uniform2f(blur.u["u_centreMix"]!, p.centreMix[0], p.centreMix[1]);
    });

    gl.viewport(0, 0, w, h);
    this.blitQuad(compose.prog, src, fbo, () => {
      // blitQuad binds the first sampler on unit 0; the second needs saying.
      gl.uniform1i(compose.u["u_scene"]!, 0);
      gl.uniform1i(compose.u["u_blur"]!, 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, m.blur.tex);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform4f(compose.u["u_protect"]!, p.protect[0], p.protect[1], p.protect[2], p.protect[3]);
      gl.uniform1f(compose.u["u_strength"]!, p.strength);
      gl.uniform1f(compose.u["u_amount"]!, p.amount);
      gl.uniform1f(compose.u["u_cell"]!, m.cell);
    });
  }

  /**
   * One post program, compiled and memoized on first use; null if it will not
   * build. Uniform locations are resolved here once, because runSonyPost is on
   * the per-frame path and looking them up by name per draw would be a
   * string-keyed driver query per uniform per frame — the same reason
   * this.uniforms and maskBlurDir exist.
   *
   * The name list comes from passes.ts beside the shader itself, so the two
   * cannot drift: a stale name yields a null location, and gl.uniform1f(null)
   * is a silent no-op that would just stop the stage running.
   */
  private postProgram(name: SonyPostProgramName): PostProgram | null {
    const gl = this.gl;
    const hit = this.sonyPostProgs.get(name);
    if (hit) return hit;
    const def = SONY_POST_PROGRAMS[name];
    let built: PostProgram;
    try {
      const prog = this.link(`sony ${name}`);
      const u: Record<string, WebGLUniformLocation | null> = {};
      for (const n of def.uniforms) u[n] = gl.getUniformLocation(prog, n);
      built = { prog, u };
    } catch (err) {
      console.warn(`[pipeline] sony post program ${name} unavailable:`, err);
      this.sonyPostSupported = false;
      return null;
    }
    // Sampler bindings are per-program state, so they are set once here rather
    // than per draw. Every small pass reads its input on unit 0; compose also
    // takes the base layer on unit 1.
    gl.useProgram(built.prog);
    if (built.u["u_input"]) gl.uniform1i(built.u["u_input"], 0);
    if (built.u["u_scene"]) gl.uniform1i(built.u["u_scene"], 0);
    if (built.u["u_base"]) gl.uniform1i(built.u["u_base"], 1);
    this.sonyPostProgs.set(name, built);
    this.uploadSonyPostUniforms();
    return built;
  }

  /**
   * The per-shot constants for both stages, which change only when a new
   * profile lands. Each stage's gain is written even when the stage is off:
   * that zero is what the compose shader branches on, so it is exactly the case
   * that must not be skipped. The rest are only meaningful alongside a gain
   * that is non-zero, so they travel with their own stage.
   */
  private uploadSonyPostUniforms(): void {
    const gl = this.gl;
    const c = this.sonyClarity;
    const edge = this.sonyPostProgs.get("edge");
    const blur = this.sonyPostProgs.get("blur");
    if (c && edge) {
      gl.useProgram(edge.prog);
      gl.uniform1f(edge.u["u_threshold"]!, c.edgeThreshold);
    }
    if (c && blur) {
      gl.useProgram(blur.prog);
      gl.uniform1f(blur.u["u_centerMix"]!, c.centerMix);
    }
    const spica = this.sonyPostProgs.get("spica");
    if (spica) {
      gl.useProgram(spica.prog);
      gl.uniform1f(spica.u["u_amount"]!, this.sonySpica?.amount ?? 0);
      gl.uniform1f(spica.u["u_isoGain"]!, this.sonySpica?.isoGain ?? 1);
      gl.uniform1f(spica.u["u_gainScale"]!, this.sonySpica?.gainScale ?? SPICA_GAIN_SCALE);
      gl.uniform1f(spica.u["u_rangeShift"]!, this.sonySpica?.rangeShift ?? 0);
      // The samplers, bound once: the tables never move between draws.
      gl.uniform1i(spica.u["u_scene"]!, 0);
      gl.uniform1i(spica.u["u_weights"]!, 1);
      gl.uniform1i(spica.u["u_lut"]!, 2);
    }
    // The match's samplers, bound once: the tables are textures
    // (uploadCameraMatchTables) that runCameraMatch puts on units 1 and 2.
    const match = this.sonyPostProgs.get("cameraMatch");
    if (match) {
      gl.useProgram(match.prog);
      gl.uniform1i(match.u["u_cmGrid"]!, 1);
      gl.uniform1i(match.u["u_cmHue"]!, 2);
    }
    const compose = this.sonyPostProgs.get("compose");
    if (!compose) return;
    gl.useProgram(compose.prog);
    // u_gain and u_sharpen are set per draw instead — with Spica on, compose
    // runs twice and wants a different value for each of them each time.
    if (c) gl.uniform1f(compose.u["u_knee"]!, c.rolloffKnee);
  }

  /** Free every cached post-chain render target. */
  private releaseSonyPostTargets(): void {
    this.releaseRefine();
    this.evictOldest(this.sonySceneTargets, 0);
    this.evictOldest(this.sonyBaseTargets, 0);
    this.evictOldest(this.sonyMidTargets, 0);
    this.evictOldest(this.noiseTargets, 0);
    this.evictOldest(this.sonyMarbleTargets, 0);
  }

  /**
   * Bin a 256-entry histogram (R, G, B, luma) from the processed, display-encoded
   * output. Whatever the shader does, the histogram reflects it exactly — there
   * is no JS mirror of the pipeline.
   *
   * The GPU path scatters every pixel of a HISTO_LONG_GPU-capped render into a
   * float accumulation target, so the only read-back is 256×4 counts, and that
   * read-back is asynchronous (PBO + fence): the returned promise resolves when
   * the GPU has finished, so the main thread never stalls on a sync while a
   * slider drag is redrawing. Only one read is in flight at a time; concurrent
   * callers share it.
   *
   * `view` overrides the histogram's render window (dims + output→texcoord
   * transform). The crop editor passes the tight crop box here: its canvas
   * renders a padded bounding box whose out-of-image fill would otherwise be
   * binned as real pixels.
   */
  readHistogram(view?: HistogramView): Promise<HistogramBins> {
    if (this.histoPending) return this.histoPending;
    const run = this.histoGpuSupported
      ? this.readHistogramGPU(view)
      : Promise.resolve(this.readHistogramCPU(view));
    this.histoPending = run.finally(() => { this.histoPending = null; });
    return this.histoPending;
  }

  /** CPU fallback: render a small copy, read it back (sync), and bin it in JS. */
  private readHistogramCPU(view?: HistogramView): HistogramBins {
    const gl = this.gl;
    if (!this.sourceTex || !this.outWidth || !this.outHeight) return binRgba(new Uint8Array(0));

    const { w, h } = this.ensureHistoFbo(HISTO_LONG_CPU, view);
    // Point-sample the source (NEAREST) so the downscale doesn't average
    // neighbours — averaging narrows the distribution and hides clipping.
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    this.renderPass(this.histoFbo, w, h, this.lastParams, view?.texXform);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, this.sourceFilter);
    const n = w * h;
    const buf = new Uint8Array(n * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return binRgba(buf);
  }

  /** GPU path: scatter every pixel into a 256×4 float bin texture. */
  private async readHistogramGPU(view?: HistogramView): Promise<HistogramBins> {
    const gl = this.gl;
    const bins: HistogramBins = {
      r: new Uint32Array(256), g: new Uint32Array(256),
      b: new Uint32Array(256), l: new Uint32Array(256),
    };
    if (!this.sourceTex || !this.outWidth || !this.outHeight) return bins;

    // 1. Render the processed, display-encoded image into an RGBA8 FBO. Point-
    //    sample the source (NEAREST minification) so the downscale doesn't
    //    average neighbours — averaging pulls extremes toward the mean, which
    //    narrows the distribution and under-reports clipping.
    const { w, h } = this.ensureHistoFbo(HISTO_LONG_GPU, view);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    this.renderPass(this.histoFbo, w, h, this.lastParams, view?.texXform);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, this.sourceFilter);

    // 2. Scatter every pixel into 256 bins × 4 rows (R,G,B,L) via additive float
    //    blending — a full-image histogram computed entirely on the GPU.
    if (!this.ensureHistoBin()) return this.readHistogramCPU(view); // float FBO incomplete
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.histoBinFbo);
    gl.viewport(0, 0, 256, 4);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.histoProgram!);
    gl.bindVertexArray(this.histoVao!);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.histoTex);
    gl.uniform1i(this.histoUniforms!.u_src, 0);
    gl.uniform1i(this.histoUniforms!.u_srcW, w);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArrays(gl.POINTS, 0, w * h * 4);
    gl.disable(gl.BLEND);

    // 3. Queue the 256×4 read-back (16 KB) into a PBO and wait on a fence, so
    //    the copy happens without forcing a full GPU sync on the main thread.
    // The PBO is allocated once — the size never changes across reads.
    if (!this.histoPbo) {
      this.histoPbo = gl.createBuffer()!;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.histoPbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, 256 * 4 * 4 * 4, gl.STREAM_READ);
    } else {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.histoPbo);
    }
    gl.readPixels(0, 0, 256, 4, gl.RGBA, gl.FLOAT, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (sync) {
      gl.flush();
      await this.waitSync(sync);
      gl.deleteSync(sync);
    }
    if (this.destroyed || gl.isContextLost()) return bins;

    const buf = new Float32Array(256 * 4 * 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.histoPbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, buf);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const rows = [bins.r, bins.g, bins.b, bins.l];
    for (let ch = 0; ch < 4; ch++) {
      const row = rows[ch];
      const base = ch * 256 * 4;
      for (let bin = 0; bin < 256; bin++) row[bin] = buf[base + bin * 4] >>> 0;
    }
    return bins;
  }

  /** Resolve once the given fence signals, polling without blocking the GPU. */
  private waitSync(sync: WebGLSync): Promise<void> {
    const gl = this.gl;
    return new Promise((resolve) => {
      const check = (): void => {
        if (this.destroyed || gl.isContextLost()) { resolve(); return; }
        const res = gl.clientWaitSync(sync, 0, 0);
        if (res === gl.ALREADY_SIGNALED || res === gl.CONDITION_SATISFIED || res === gl.WAIT_FAILED) {
          resolve();
          return;
        }
        setTimeout(check, 4);
      };
      check();
    });
  }

  /** (Re)create the RGBA8 FBO the histogram is binned from, capped to `longCap`. */
  /**
   * The processed frame the histogram is binned from. The GPU path takes 16
   * bits per channel (RGBA16, where the driver has it) rather than the 8 the
   * display gets: the luma bin is a weighted sum of the three channels, and
   * summed from 8-bit codes it lands on a lattice — on a frame whose channels
   * are shifted against each other (the camera match moves chroma by a few
   * percent) some luma bins collect two lattice points and their neighbours
   * one, a comb the camera's own JPEG histogram beside it does not have. The
   * R, G and B bins are unchanged either way: the scatter rounds them to the
   * same 8-bit codes the display shows. The CPU path reads bytes back, which
   * only an 8-bit target allows; it runs once histoGpuSupported has gone
   * false, so the format follows that flag.
   */
  private ensureHistoFbo(longCap: number, view?: HistogramView): { w: number; h: number } {
    const gl = this.gl;
    const baseW = view?.width ?? this.outWidth;
    const baseH = view?.height ?? this.outHeight;
    const long = Math.max(baseW, baseH) || 1;
    const scale = Math.min(1, longCap / long);
    const w = Math.max(1, Math.round(baseW * scale));
    const h = Math.max(1, Math.round(baseH * scale));
    const fmt = this.histoGpuSupported && this.rgba16 ? this.rgba16 : gl.RGBA8;
    if (this.histoFbo && this.histoW === w && this.histoH === h && this.histoFmt === fmt) return { w, h };
    if (this.histoTex) gl.deleteTexture(this.histoTex);
    if (this.histoFbo) gl.deleteFramebuffer(this.histoFbo);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, gl.RGBA, fmt === gl.RGBA8 ? gl.UNSIGNED_BYTE : gl.UNSIGNED_SHORT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.histoTex = tex;
    this.histoFbo = fbo;
    this.histoW = w;
    this.histoH = h;
    this.histoFmt = fmt;
    return { w, h };
  }

  /**
   * Lazily build the 256×4 RGBA32F accumulation target and the scatter program.
   * Returns false (and permanently disables the GPU path) if the float FBO is
   * not framebuffer-complete on this device.
   */
  private ensureHistoBin(): boolean {
    const gl = this.gl;
    if (this.histoBinFbo) return true;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 4, 0, gl.RGBA, gl.FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      this.histoGpuSupported = false;
      return false;
    }
    this.histoBinTex = tex;
    this.histoBinFbo = fbo;

    this.histoProgram = this.link("histogram");
    this.histoUniforms = {
      u_src: gl.getUniformLocation(this.histoProgram, "u_src"),
      u_srcW: gl.getUniformLocation(this.histoProgram, "u_srcW"),
    };
    this.histoVao = gl.createVertexArray(); // attribute-less: positions come from gl_VertexID
    return true;
  }

  /** The colour space the last draw() rendered in: P3 only when it was asked for and is available. */
  get outputColorSpace(): PredefinedColorSpace {
    return this.lastParams.displayGamut === 1 && this.p3Supported ? "display-p3" : "srgb";
  }

  /**
   * Read the currently-drawn frame back as top-down RGBA. Call right after
   * draw(): reads the WebGL back buffer (origin bottom-left, so rows are
   * flipped), tagged with the gamut the last draw() chose.
   */
  readFrame(): { w: number; h: number; data: Uint8ClampedArray<ArrayBuffer>; colorSpace: PredefinedColorSpace } {
    const gl = this.gl;
    // Read the actual drawing-buffer size (= outWidth/outHeight for a 1.0-scale
    // export renderer; smaller for a downscaled preview).
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (!w || !h) throw new Error("nothing to read back");
    const colorSpace = this.outputColorSpace;
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    const flipped = new Uint8ClampedArray(w * h * 4);
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * rowBytes;
      flipped.set(raw.subarray(src, src + rowBytes), y * rowBytes);
    }
    return { w, h, data: flipped, colorSpace };
  }

  /**
   * Encode the last frame: readFrame() composited onto a 2D canvas in the same
   * colour space, so the export matches the preview. `maxEdge` scales the
   * finished frame down so its long edge is at most that many pixels — after
   * the render, not instead of it: the neighbourhood stages (sharpening, noise
   * reduction, Clarity) are tied to sensor pixels, so a smaller export is the
   * full-size render made smaller, not a different render.
   */
  async toBlob(type = "image/jpeg", quality = 0.92, maxEdge = 0): Promise<Blob> {
    const { w, h, data: flipped, colorSpace } = this.readFrame();
    let cvs = document.createElement("canvas");
    cvs.width = w;
    cvs.height = h;
    const ctx = cvs.getContext("2d", { colorSpace });
    if (!ctx) throw new Error("2D context unavailable");
    ctx.putImageData(new ImageData(flipped, w, h, { colorSpace }), 0, 0);
    const [ow, oh] = fitLongEdge(w, h, maxEdge);
    if (ow !== w || oh !== h) {
      const small = document.createElement("canvas");
      small.width = ow;
      small.height = oh;
      const sctx = small.getContext("2d", { colorSpace });
      if (!sctx) throw new Error("2D context unavailable");
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = "high";
      sctx.drawImage(cvs, 0, 0, ow, oh);
      cvs = small;
    }
    return await new Promise<Blob>((res, rej) =>
      cvs.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), type, quality));
  }

  destroy(): void {
    this.release();
    // Release the context itself. Deleting objects frees their memory, but the
    // context slot stays occupied until GC — and browsers cap live WebGL
    // contexts (~16), evicting the oldest when a repeatedly-created offscreen
    // export renderer pushes past the cap. That eviction can hit the main
    // preview, which has no context-restore path.
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  // Free every GL object but keep the context alive. A canvas only ever gets
  // one WebGL context, so the persistent preview canvas must use this (not
  // destroy()) to be able to host a new PipelineRenderer later.
  release(): void {
    const gl = this.gl;
    this.destroyed = true;
    this.cancelRefine();
    this.releaseRefine();
    if (this.refineProg) { gl.deleteProgram(this.refineProg); this.refineProg = null; }
    if (this.sourceTex) gl.deleteTexture(this.sourceTex);
    if (this.relightGeoTex) gl.deleteTexture(this.relightGeoTex);
    this.relightGeoTex = null;
    this.releaseAux();
    if (this.auxDummy) gl.deleteTexture(this.auxDummy);
    this.auxDummy = null;
    if (this.auxCopyProg) gl.deleteProgram(this.auxCopyProg);
    this.auxCopyProg = null;
    if (this.lensBlurProgs) { gl.deleteProgram(this.lensBlurProgs.down); gl.deleteProgram(this.lensBlurProgs.gather); }
    this.lensBlurProgs = null;
    if (this.finishProg) gl.deleteProgram(this.finishProg);
    this.finishProg = null;
    for (const t of this.finishTargets.values()) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); }
    this.finishTargets.clear();
    if (this.relightShadowProg) gl.deleteProgram(this.relightShadowProg);
    if (this.relightBlurProg) gl.deleteProgram(this.relightBlurProg);
    this.relightShadowProg = this.relightBlurProg = null;
    if (this.curveLutTex) gl.deleteTexture(this.curveLutTex);
    if (this.profileLutTex) gl.deleteTexture(this.profileLutTex);
    if (this.sepiaLutTex) gl.deleteTexture(this.sepiaLutTex);
    // Nulled as well as deleted: uploadSonyLumaLUT creates on null, and release()
    // leaves the context alive for a later renderer on the same canvas.
    if (this.sonyLumaLutTex) gl.deleteTexture(this.sonyLumaLutTex);
    this.sonyLumaLutTex = null;
    if (this.sonyLumaLutAdvTex) gl.deleteTexture(this.sonyLumaLutAdvTex);
    this.sonyLumaLutAdvTex = null;
    this.sonyLumaLutLast = this.sonyLumaLutAdvLast = null;
    if (this.sonyLut3dTex) gl.deleteTexture(this.sonyLut3dTex);
    this.sonyLut3dTex = null;
    // The GL object is gone but the fetched bytes are not — they are shared and
    // static — so a later renderer re-uploads without a second fetch.
    this.sonyLut3dLoaded = false;
    for (const slot of DCP_SLOTS) {
      if (this.dcpTableTex[slot]) gl.deleteTexture(this.dcpTableTex[slot]);
      this.dcpTableTex[slot] = null;
    }
    if (this.histoTex) gl.deleteTexture(this.histoTex);
    if (this.histoFbo) gl.deleteFramebuffer(this.histoFbo);
    if (this.histoBinTex) gl.deleteTexture(this.histoBinTex);
    if (this.histoBinFbo) gl.deleteFramebuffer(this.histoBinFbo);
    if (this.histoProgram) gl.deleteProgram(this.histoProgram);
    if (this.histoVao) gl.deleteVertexArray(this.histoVao);
    if (this.histoPbo) gl.deleteBuffer(this.histoPbo);
    if (this.maskTex) gl.deleteTexture(this.maskTex);
    if (this.maskProgDown) gl.deleteProgram(this.maskProgDown);
    if (this.maskProgBlur) gl.deleteProgram(this.maskProgBlur);
    if (this.quadVao0) gl.deleteVertexArray(this.quadVao0);
    this.releaseSonyPostTargets();
    if (this.cameraMatchGridTex) gl.deleteTexture(this.cameraMatchGridTex);
    if (this.cameraMatchHueTex) gl.deleteTexture(this.cameraMatchHueTex);
    for (const { prog } of this.sonyPostProgs.values()) gl.deleteProgram(prog);
    this.sonyPostProgs.clear();
    for (const buf of this.quadBuffers) gl.deleteBuffer(buf);
    this.quadBuffers = [];
    gl.deleteBuffer(this.maskUbo);
    gl.deleteProgram(this.program);
    gl.deleteVertexArray(this.vao);
  }

  private setUniforms(p: EditParams): void {
    const gl = this.gl;
    const s = (n: string, v: number) => { const l = this.uniforms[n]; if (l) gl.uniform1f(l, v); };
    const i = (n: string, v: number) => { const l = this.uniforms[n]; if (l) gl.uniform1i(l, v); };
    const v2 = (n: string, x: number, y: number) => { const l = this.uniforms[n]; if (l) gl.uniform2f(l, x, y); };
    // White balance: relative temp/tint -> linear-ProPhoto Bradford adaptation
    // matrix (identity at 6500/0), recomputed only when the sliders moved.
    const wbLoc = this.uniforms["u_wbMatrix"];
    if (wbLoc) {
      if (p.temperature !== this.wbTemp || p.tint !== this.wbTint) {
        this.wbTemp = p.temperature;
        this.wbTint = p.tint;
        const wb = computeWbMatrix(p.temperature, p.tint);
        for (let r = 0; r < 3; r++) {
          for (let col = 0; col < 3; col++) this.wbMat[r * 3 + col] = wb[r][col];
        }
      }
      gl.uniformMatrix3fv(wbLoc, true, this.wbMat); // transpose: row-major in
    }
    i("u_displayGamut", p.displayGamut);
    // Gated on the table existing as well as the toggle, so a body with no
    // fitted match renders the same either way instead of branching on nothing.
    i("u_dcpMatchActive", p.cameraMatch !== 0 && this.dcpTableDims.match[0] > 0 ? 1 : 0);
    i("u_hasProfileCurve", this.hasProfileCurve ? 1 : 0);
    i("u_profileCurveSrgb", this.profileCurveSrgb ? 1 : 0);
    const chroma = this.profileChroma;
    i("u_sonyChromaActive", chroma ? 1 : 0);
    // Edit's exposure compensation is a linear gain ahead of DRO, not the
    // shouldered exposure; a profile with the Sony chroma stage is Edit's chain.
    i("u_sonyLinearExposure", chroma ? 1 : 0);
    // ChromaSuppres rides inside sonyChroma, so it can only run when that does
    // — and only when the shot brought terms for it.
    i("u_sonyCSActive", chroma?.suppress ? 1 : 0);
    // Same gate, and for the same reason: the table is YGamma's, which only
    // runs inside sonyChroma. An older response brings no table and renders as
    // the pivot/contrast line alone, which is what this build used to do.
    i("u_sonyLumaLutActive", chroma && this.sonyLumaLutActive && this.sonyLumaLutTex ? 1 : 0);
    // The advanced table, on the same gate. The shader takes it only when the
    // 3-D LUT is running too, so this flag says "it arrived", not "use it" — an
    // older response brings none and the switch stays the 3-D LUT alone.
    i("u_sonyLumaLutAdvActive",
      chroma && this.sonyLumaLutAdvActive && this.sonyLumaLutAdvTex ? 1 : 0);
    // Three gates, and each is load-bearing: the stage lives inside sonyChroma
    // so it needs a Sony render, the user has to have asked for it (Edit's own
    // default is the stage off), and the asset has to have arrived — a failed
    // fetch leaves the switch inert rather than rendering a zero table.
    i("u_sonyLut3dActive", chroma && this.sonyLut3dWanted && this.sonyLut3dLoaded ? 1 : 0);
    // Camera match takes the advanced luma pair (highlight roll-off) without the
    // 3-D LUT: measured against the camera JPEG the standard table clips ~3x
    // the camera's highlight area, the advanced one lands on it, and the LUT is
    // what costs the saturated colour. Same arrival gate as the table itself.
    i("u_sonyLumaAdvForce", chroma && this.sonyCameraMatchWanted && this.sonyCameraMatch ? 1 : 0);
    i("u_sepiaActive", this.sepiaActive && this.sepiaLutTex ? 1 : 0);
    i("u_droActive", this.droActive && this.droLutTex ? 1 : 0);
    v2("u_droScale", this.droScale[0], this.droScale[1]);
    const [gnx, gny, gbins] = this.droGridDims;
    i("u_droGridActive", this.droGridTex && gbins > 0 ? 1 : 0);
    if (gbins > 0) {
      gl.uniform3f(this.uniforms["u_droGridDims"]!, gnx, gny, gbins);
      const uv = this.droGridUV;
      gl.uniform3f(this.uniforms["u_droGridU"]!, uv[0]!, uv[1]!, uv[2]!);
      gl.uniform3f(this.uniforms["u_droGridV"]!, uv[3]!, uv[4]!, uv[5]!);
    }
    if (chroma) {
      const c = chroma.cross, g = chroma.gain;
      gl.uniform4f(this.uniforms["u_sonyCross"]!, c[0], c[1], c[2], c[3]);
      gl.uniform4f(this.uniforms["u_sonyGain"]!, g[0], g[1], g[2], g[3]);
      gl.uniform2f(this.uniforms["u_sonyLuma"]!, chroma.lumaPivot, chroma.lumaContrast);
      // 高级's own contrast, which the shader takes together with the advanced
      // table. Falls back to the shot's, so a response with the table but no
      // contrast cannot silently apply 1.0.
      gl.uniform1f(this.uniforms["u_sonyLumaAdvContrast"]!,
        chroma.lumaContrastAdvanced ?? chroma.lumaContrast);
      gl.uniform1f(this.uniforms["u_sonySat"]!, chroma.saturation);
      gl.uniform2f(this.uniforms["u_sonyLevels"]!, chroma.lumaBlack ?? 0, chroma.lumaScale ?? 1);
      gl.uniform1f(this.uniforms["u_sonyHue"]!, ((chroma.hue ?? 0) * Math.PI) / 180);
      const cs = chroma.suppress;
      if (cs) gl.uniform4f(this.uniforms["u_sonyCS"]!, cs.hiY, cs.loY, cs.slopeHi, cs.slopeLo);
      const w = chroma.sepia?.weights;
      if (w) gl.uniform3f(this.uniforms["u_sepiaWeights"]!, w[0]!, w[1]!, w[2]!);
    }
    i("u_curveActive", this.curveActive ? 1 : 0);
    s("u_exposure", p.exposure); s("u_highlights", p.highlights);
    s("u_shadows", p.shadows);
    s("u_vibrance", p.vibrance); s("u_saturation", p.saturation);
    s("u_clarity", p.clarity / 100);
    s("u_dehaze", p.dehaze / 100);
    // Activity flags let the shader skip its two costliest blocks (luma region/
    // contrast and the Oklab colour mixer) when they are at their identity defaults.
    // Whites is display-referred on both halves now (baked into the curve LUT),
    // so it no longer engages the shader's tonal block at all.
    // Masks. The block is uploaded only as far as it is filled; with no
    // groups nothing is read and nothing is sent.
    const maskGroups = p.maskGroups ?? 0;
    const maskUse = p.maskUse ?? 0;
    i("u_maskGroups", maskGroups);
    i("u_maskUse", maskUse);
    i("u_maskPreview", p.maskPreview ?? -1);
    if (maskGroups > 0) {
      gl.bindBuffer(gl.UNIFORM_BUFFER, this.maskUbo);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, p.masks, 0, maskGroups * GROUP_STRIDE * 4);
      s("u_imgAspect", p.imgAspect);
      const imgLoc = this.uniforms["u_imgFromTex"];
      if (imgLoc) gl.uniformMatrix3fv(imgLoc, false, p.imgFromTex);
    }
    // A mask that moves Highlights/Shadows engages the region block like the
    // global sliders do; the global test alone would leave it skipped.
    const tonalActive = p.highlights !== 0 || p.shadows !== 0 || (maskUse & MASK_USE.tonal) !== 0;
    i("u_tonalActive", tonalActive ? 1 : 0);
    // The blurred log-luma mask is static per image; exposure reaches it as an
    // additive log2 shift (the shoulder is ignored, which only makes the mask
    // read slightly bright inside compressed highlights, softening a soft
    // weight). The WB matrix is luminance-normalized, so it contributes no
    // shift of its own.
    i("u_hasMask", this.maskTex ? 1 : 0);
    s("u_maskShift", p.exposure - LOG2_MID);
    // Relight: needs both a light rig and a scene to put it in.
    const rlActive = (p.relightActive ?? 0) === 1 && this.relightGeoTex !== null;
    i("u_rlActive", rlActive ? 1 : 0);
    i("u_rlView", this.relightGeoTex ? (p.relightView ?? 0) : 0);
    i("u_rlHasGeo", this.relightGeoTex ? 1 : 0);
    v2("u_rlDepthLog", this.relightDepthLog[0], this.relightDepthLog[1]);
    {
      const l = this.uniforms["u_fog"];
      if (l) gl.uniform3f(l, p.fogAmount ?? 0, p.fogStart ?? 0, this.sceneLevel);
    }
    i("u_lbActive", this.lensBlurReady && (p.lensBlurAmount ?? 0) > 0 ? 1 : 0);
    v2("u_srcTexel", 1 / Math.max(1, this.texWidth), 1 / Math.max(1, this.texHeight));
    v2("u_defringe", p.defringePurple ?? 0, p.defringeGreen ?? 0);
    s("u_rlDepthRef", this.relightDepthRef);
    if (rlActive) {
      i("u_rlCount", p.relightCount ?? 0);
      v2("u_rlK", this.relightK[0], this.relightK[1]);
      s("u_rlAmbient", p.relightAmbient ?? 1);
      s("u_rlWrap", p.relightWrap ?? 0);
      s("u_rlFalloff", p.relightFalloff ?? 1);
      s("u_rlShadows", this.shadowReady ? p.relightShadows ?? 0 : 0);
      for (let k = 0; k < RELIGHT_MAX_LIGHTS; k++) {
        const pl = this.uniforms[`u_rlPos[${k}]`], cl = this.uniforms[`u_rlCol[${k}]`];
        if (pl && p.relightPos) gl.uniform4fv(pl, p.relightPos.subarray(4 * k, 4 * k + 4));
        if (cl && p.relightCol) gl.uniform4fv(cl, p.relightCol.subarray(4 * k, 4 * k + 4));
      }
    }
    // Colour mixer
    const reach = p.colorReach ?? -1;
    const mixer = reach >= 0 || colorPointsActive(p.colorPoints) ? packColorPoints(p.colorPoints) : null;
    i("u_cpCount", mixer?.count ?? 0);
    i("u_cpReach", reach);
    if (mixer) {
      const a = this.uniforms["u_cpA[0]"], b = this.uniforms["u_cpB[0]"];
      if (a) gl.uniform4fv(a, mixer.a);
      if (b) gl.uniform4fv(b, mixer.b);
    }
    // Color Grading
    const v3 = (n: string, v: readonly [number, number, number]) => {
      const l = this.uniforms[n]; if (l) gl.uniform3f(l, v[0], v[1], v[2]);
    };
    v3("u_grad_sh_tint", p.gradShTint ?? [1, 1, 1]);
    v3("u_grad_md_tint", p.gradMdTint ?? [1, 1, 1]);
    v3("u_grad_hl_tint", p.gradHlTint ?? [1, 1, 1]);
    s("u_grad_blend", p.gradBlend ?? 0); s("u_grad_balance", p.gradBalance ?? 0);
    // Lens corrections: skip the per-knot uploads entirely at identity — the
    // shader never reads the tables when u_lensActive is 0.
    const caActive = (p.lensCaR?.some((v) => v !== 1) ?? false)
      || (p.lensCaB?.some((v) => v !== 1) ?? false);
    const lensActive = (p.lensDist?.some((v) => v !== 1) ?? false)
      || (p.lensVig?.some((v) => v !== 1) ?? false) || caActive;
    i("u_lensActive", lensActive ? 1 : 0);
    i("u_liqActive", this.liquifyActive ? 1 : 0);
    i("u_lensCaActive", caActive ? 1 : 0);
    if (lensActive) {
      for (let k = 0; k < LENS_KNOTS; k++) {
        s(`u_lensDist[${k}]`, p.lensDist?.[k] ?? 1);
        s(`u_lensVig[${k}]`, p.lensVig?.[k] ?? 1);
        if (caActive) {
          s(`u_lensCaR[${k}]`, p.lensCaR?.[k] ?? 1);
          s(`u_lensCaB[${k}]`, p.lensCaB?.[k] ?? 1);
        }
      }
      const diag = Math.hypot(this.texWidth, this.texHeight) || 1;
      // The short edge's midpoint radius — the constraint that binds for barrel
      // correction, and the reason the fill scale is computed here rather than
      // handed in: it is a property of this texture's aspect ratio.
      const shortEdge = Math.min(this.texWidth, this.texHeight) / diag;
      // The CA planes reach past the distortion's fill; their own scale
      // (Edit's rule, lens.ts) stacks on it so blue stays inside the frame.
      s("u_lensScale", lensFillScale(p.lensDist ?? LENS_IDENTITY, shortEdge)
        * (caActive ? lensCaFillScale(p.lensCaR, p.lensCaB) : 1));
      const normLoc = this.uniforms["u_lensNorm"];
      if (normLoc) {
        gl.uniform2f(normLoc, (2 * this.texWidth) / diag, (2 * this.texHeight) / diag);
      }
    }
  }

  /**
   * Link one of passes.ts PROGRAMS. The only way a program is built here, and
   * by name on purpose: whatever this renderer can run is in the table the
   * shader check compiles.
   */
  private link(name: ProgramName): WebGLProgram {
    const gl = this.gl;
    const source = PROGRAMS[name];
    const prog = gl.createProgram()!;
    const vs = this.compile(gl.VERTEX_SHADER, source.vs);
    const fs = this.compile(gl.FRAGMENT_SHADER, source.fs);
    gl.attachShader(prog, vs); gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
      throw new Error(`Program link: ${gl.getProgramInfoLog(prog)}`);
    gl.deleteShader(vs); gl.deleteShader(fs);
    return prog;
  }

  private compile(type: number, src: string): WebGLShader {
    const gl = this.gl;
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
      throw new Error(`Shader ${type === gl.VERTEX_SHADER ? "VS" : "FS"}: ${gl.getShaderInfoLog(s)}`);
    return s;
  }

  private createFullScreenQuad(): WebGLVertexArrayObject {
    return this.makeQuadVao(this.gl.getAttribLocation(this.program, "a_position"));
  }

  /**
   * The full-screen quad for the offscreen passes, all of which share
   * MASK_VERTEX_SHADER and so bind a_position at location 0. Memoized rather
   * than built per subsystem: the mask and Clarity chains would otherwise hold
   * byte-identical VAOs, each with its own buffer to track and free.
   */
  private unitQuadVao(): WebGLVertexArrayObject {
    if (!this.quadVao0) this.quadVao0 = this.makeQuadVao(0);
    return this.quadVao0;
  }

  /**
   * A texture + framebuffer to render into, or null if the driver will not take
   * it. Every offscreen pass in this file wants the same thing (LINEAR,
   * clamped, no mips) and differs only in size and format.
   */
  private makeRenderTarget(
    w: number, h: number, internalFormat: number, format: number, type: number,
  ): RenderTarget | null {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // internalFormat and type have to agree: RGBA8 takes UNSIGNED_BYTE, the
    // float formats take FLOAT. Passing FLOAT for an 8-bit target is an
    // INVALID_OPERATION, not a silent conversion.
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      return null;
    }
    return { tex, fbo };
  }

  /**
   * One offscreen pass: draw `src` through `prog` into `dst`, with the source
   * on unit 0. `setExtra` receives the program so the caller can set whatever
   * else it needs; the caller is expected to have set the viewport already.
   */
  private blitQuad(
    prog: WebGLProgram, src: WebGLTexture, dst: WebGLFramebuffer | null,
    setExtra?: (prog: WebGLProgram) => void,
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src);
    setExtra?.(prog);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private makeQuadVao(attribLoc: number): WebGLVertexArrayObject {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer()!;
    this.quadBuffers.push(buf); // deleting a VAO doesn't cascade to its buffers
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(attribLoc);
    gl.vertexAttribPointer(attribLoc, 2, gl.FLOAT, false, 0, 0);
    return vao;
  }
}
