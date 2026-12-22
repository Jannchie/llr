// What an edit means, apart from any screen: the sliders and their ranges, how
// set_edit's arguments change a snapshot, how an edit is described and diffed,
// and what a decode says about the photo it came from (its frame). Pure — no
// reactive state — so the API runs the very same code over the catalog's
// edits (apps/api/src/edit-core.ts loads this file), and an edit made over MCP
// means exactly what it means in the browser.
import type { ColorProfileMeta, LinearMeta, LookTweakKey, LookTweaks } from "./api";
import { REGION_MIN } from "./assistantRegion";
import { parseCameraMatch } from "./rendering/camera-match";
import {
  BAND_HUE_DEG, COLOR_POINTS_MAX, COLOR_POINT_RANGE, COLOR_POINT_WIDTH, newColorPoint, normalizeColorPoints, pointNear,
  type ColorPoint,
} from "./rendering/color-points";
import {
  ASPECT_PRESETS, applyAspectRatio, constrainCrop, imageDims, resolveAspectRatio,
} from "./rendering/crop";
import { normalizeToneCurve } from "./rendering/curve";
import { lensWarp, strokeToView, viewToStroke } from "./rendering/erase";
import { HSL_CENTERS } from "./rendering/hsl-bands";
import { mixLensTable, parseLensCorr, type LensCorr } from "./rendering/lens";
import {
  AI_KINDS, MASK_COMPS, MASK_GROUPS, MASK_PRESETS, adjustIsZero, defaultAdjust, defaultComponent, presetGroup,
  type MaskAdjust, type MaskComponent, type MaskGroup, type MaskPresetName, type MaskType,
} from "./rendering/masks";
import {
  DRO_AUTO, defaultDenoise, defaultRecipe, defaultSnapshot, eq, normalizeSnapshot,
  type BypassKey, type DenoiseState, type GroupTitle, type NormalizedSnapshot, type Recipe, type RecipeKey,
} from "./snapshot";
import { clamp, newId } from "./ui";

// Labels are not stored: a slider's caption is always `slider.<key>` and a
// group's is `panel.<title>`, so the catalog can't drift from the controls.
export type SliderSpec = { key: RecipeKey; min: number; max: number; step: number };
// needsLensCorr: the group's controls do nothing but blend the shot's own
// correction tables toward identity, so they only mean something when the file
// carried a pair (see lensCorrAvailable).
export type SliderGroup = { title: GroupTitle; tab: EditTab; items: SliderSpec[]; needsLensCorr?: boolean };

// The rail shows one group at a time, picked from the icon strip along its
// outer edge. Nine always-open panels stacked to 2400px — reaching the curve
// meant scrolling two and a half screens past controls nobody was using.
export type EditTab = "light" | "color" | "masks" | "erase" | "liquify" | "relight" | "effects" | "recipes" | "detail" | "look" | "crop" | "assistant" | "history" | "settings";

export const groups: SliderGroup[] = [
  { title: "tone", tab: "light", items: [
    { key: "exposure", min: -5, max: 5, step: 0.1 },
    { key: "contrast", min: -100, max: 100, step: 1 },
    { key: "highlights", min: -100, max: 100, step: 1 },
    { key: "shadows", min: -100, max: 100, step: 1 },
    { key: "whites", min: -100, max: 100, step: 1 },
    { key: "blacks", min: -100, max: 100, step: 1 },
  ]},
  { title: "presence", tab: "light", items: [
    { key: "clarity", min: -100, max: 100, step: 1 },
    { key: "dehaze", min: -100, max: 100, step: 1 },
  ]},
  { title: "color", tab: "color", items: [
    { key: "temperature", min: 2000, max: 12000, step: 50 },
    { key: "tint", min: -100, max: 100, step: 1 },
    { key: "vibrance", min: -100, max: 100, step: 1 },
    { key: "saturation", min: -100, max: 100, step: 1 },
  ]},
  { title: "lens", tab: "detail", needsLensCorr: true, items: [
    { key: "lensDistortion", min: 0, max: 100, step: 1 },
    { key: "lensVignetting", min: 0, max: 100, step: 1 },
  ]},
  // The display-side half of noise reduction (rendering/passes.ts
  // NOISE_LUMA_SHADER): a shader stage on the finished frame, so it drags in
  // real time, and it sits on top of whatever the RAW-domain stage below
  // took out. Lightroom's Luminance / Detail pair, on their scale.
  { title: "noise", tab: "detail", items: [
    { key: "nrLuminance", min: 0, max: 100, step: 1 },
    { key: "nrDetail", min: 0, max: 100, step: 1 },
  ]},
  // Output sharpening and defringe (passes.ts FINISH_SHADER / chromaClean):
  // Lightroom's Detail and Lens Corrections controls, on their scales.
  { title: "sharpen", tab: "detail", items: [
    { key: "sharpAmount", min: 0, max: 150, step: 1 },
    { key: "sharpRadius", min: 0.5, max: 3, step: 0.1 },
    { key: "sharpDetail", min: 0, max: 100, step: 1 },
    { key: "sharpMasking", min: 0, max: 100, step: 1 },
  ]},
  { title: "defringe", tab: "detail", items: [
    { key: "defringePurple", min: 0, max: 100, step: 1 },
    { key: "defringeGreen", min: 0, max: 100, step: 1 },
  ]},
  // Depth effects on the relight geometry, then the framing effects.
  { title: "lensBlur", tab: "effects", items: [
    { key: "blurAmount", min: 0, max: 100, step: 1 },
    { key: "blurRange", min: 0, max: 100, step: 1 },
  ]},
  { title: "fog", tab: "effects", items: [
    { key: "fogAmount", min: -100, max: 100, step: 1 },
    { key: "fogStart", min: 0, max: 100, step: 1 },
  ]},
  { title: "vignette", tab: "effects", items: [
    { key: "vigAmount", min: -100, max: 100, step: 1 },
    { key: "vigMidpoint", min: 0, max: 100, step: 1 },
    { key: "vigFeather", min: 0, max: 100, step: 1 },
    { key: "vigRoundness", min: -100, max: 100, step: 1 },
  ]},
  { title: "grain", tab: "effects", items: [
    { key: "grainAmount", min: 0, max: 100, step: 1 },
    { key: "grainSize", min: 0, max: 100, step: 1 },
    { key: "grainRoughness", min: 0, max: 100, step: 1 },
  ]},
];


// The Creative Look tweaks, in the order and on the scale of Imaging Edge
// Edit's own 创意外观 panel: 对比度/高光/阴影/白色/黑色/褪色, then 色相/饱和度,
// then 清晰, every one -100..100 (褪色 and 清晰 0..100). The camera's -9..+9
// stops are converted on the worker (five panel units per stop on the tone
// sliders, ten on 褪色/清晰, 饱和度 by the engine's own ladder), so the as-shot
// numbers here are exactly what Edit shows when it opens the file. These are
// not the Tone panel's sliders under another name — they drive Sony's own
// stages (the look's tone curve, YGamma, RGB2YCC, and Clarity's blur chain),
// which is why they live with the look instead of with our edits.
//
// Each one's range is the engine's and arrives with the profile (lookRanges),
// the way DRO's level ladder does: 清晰, for one, has no negative side at all
// — the engine clamps it at zero — and a slider that let it go there would be
// offering stops that all render the same.
export const LOOK_TWEAK_ORDER = [
  "contrast", "highlights", "shadows", "white", "black", "fade", "hue", "saturation", "clarity",
] as const;

// Derived from defaultRecipe so the two can't drift (double-click reset and
// isEdited both compare against these).
export const SLIDER_DEFAULTS: Record<string, number> = { ...defaultRecipe() };


/** The recipe as the render sees it: every slider of a switched-off group at its default. */
export function effectiveRecipeOf(r: Recipe, b: ReadonlySet<BypassKey>): Recipe {
  let out = r;
  for (const g of groups) {
    if (!b.has(g.title)) continue;
    if (out === r) out = { ...r };
    for (const item of g.items) (out as Record<string, number>)[item.key] = SLIDER_DEFAULTS[item.key];
  }
  return out;
}

const percent = ([lo, hi]: readonly [number, number]): [number, number] => [lo * 100, hi * 100];
// The named colours the assistant may address, on the old bands' centres.
const NAMED_HUES = ["red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta"] as const;

export const MASK_TYPES: MaskType[] = ["luminance", "color", "linear", "radial", "depth", "brush", "ai"];
export const MASK_OPS = ["add", "subtract", "intersect"] as const;
// The local sliders: exposure in EV, the rest on the global sliders' ±100.
export type MaskSliderKey = Exclude<keyof MaskAdjust, "contrast" | "blacks">; // the two reserved keys have no slider yet
export const MASK_ADJUST_SLIDERS: { key: MaskSliderKey; min: number; max: number; step: number }[] = [
  { key: "exposure", min: -5, max: 5, step: 0.05 },
  ...(["temperature", "tint", "highlights", "shadows", "saturation", "vibrance", "hue", "clarity", "dehaze"] as const)
    .map(key => ({ key, min: -100, max: 100, step: 1 })),
  { key: "tintHue", min: -180, max: 180, step: 1 },
  { key: "tintSat", min: 0, max: 100, step: 1 },
  { key: "moire", min: 0, max: 100, step: 1 },
];

export const deg = (rad: number) => Math.round((rad * 180) / Math.PI);
export const rad = (d: number) => (d * Math.PI) / 180;
// DRO's ceiling; matches the API's clampDroStrength.
export const DRO_MAX = 2;

// A type-level floor, not a state the panel can reach: everything that reads
// effectiveLook is gated on lookAsShot. Derived from LOOK_TWEAK_ORDER so the
// key list is written once (as SLIDER_DEFAULTS is, and for the same reason).
export const ZERO_LOOK = Object.fromEntries(LOOK_TWEAK_ORDER.map(key => [key, 0])) as LookTweaks;

const SLIDER_SPECS = groups.flatMap(g => g.items);
const GRADING_NAMES = { shadows: "sh", midtones: "md", highlights: "hl" } as const;

// What the assistant's tools need to know about a photo beyond its edit: the
// frame its decode has and what its engine offers. Read off the live state
// while the photo is open and kept per photo (assistantFrames), so a run can
// go on reading and editing a photo after it has been left.
export type AssistantFrame = {
  name: string | undefined;
  srcW: number; srcH: number; fullW: number; fullH: number;
  lensCorr: LensCorr | null;
  isRaw: boolean;
  sliders: typeof SLIDER_SPECS;
  // Sony renders only.
  look: {
    asShot: LookTweaks; asShotStyle: string; styles: string[];
    sliders: { key: LookTweakKey; min: number; max: number }[];
    cameraMatch: boolean;
  } | null;
  dro: { asShot: number; levels: number[] } | null;
};


// viewLens() for a snapshot of a photo that need not be open.
function frameLens(s: NormalizedSnapshot, f: AssistantFrame) {
  const r = effectiveRecipeOf(s.recipe, new Set(s.bypass));
  return lensWarp(f.lensCorr ? mixLensTable(f.lensCorr.distortion, (r.lensDistortion ?? 100) / 100) : undefined,
    f.lensCorr?.caR, f.lensCorr?.caB, f.srcW, f.srcH);
}

export const effectiveLookOf = (s: NormalizedSnapshot, f: AssistantFrame): LookTweaks =>
  (s.bypass.includes("look") ? null : s.look) ?? f.look?.asShot ?? ZERO_LOOK;

export function describeSnapshot(s: NormalizedSnapshot, f: AssistantFrame): unknown {
  // At full size: the decode the frame was read from may be a thumbnail's.
  const [iw, ih] = imageDims(f.fullW, f.fullH, s.crop.orientation);
  const dro = s.dro ?? f.dro?.asShot ?? 0;
  return {
    image: { width: f.fullW, height: f.fullH, orientedWidth: iw, orientedHeight: ih, name: f.name },
    sliders: Object.fromEntries(f.sliders.map(sp =>
      [sp.key, { value: s.recipe[sp.key], min: sp.min, max: sp.max, default: SLIDER_DEFAULTS[sp.key] }])),
    lensBlurFocus: s.recipe.blurFocusX >= 0 ? (() => {
      const [x, y] = strokeToView(s.recipe.blurFocusX, s.recipe.blurFocusY, s.crop, frameLens(s, f));
      return { x: +x.toFixed(3), y: +y.toFixed(3) };
    })() : "centre",
    colorPoints: s.colorPoints.map(schemaPoint),
    grading: {
      ...Object.fromEntries(Object.entries(GRADING_NAMES).map(([name, p]) => [name, { hue: s.grading[`${p}H`], sat: s.grading[`${p}S`] }])),
      blend: s.grading.blend, balance: s.grading.balance,
    },
    curve: s.curve,
    crop: { cx: s.crop.cx, cy: s.crop.cy, w: s.crop.w, h: s.crop.h, angle: s.crop.angle, orientation: s.crop.orientation, flipH: s.crop.flipH, flipV: s.crop.flipV, aspect: s.aspect },
    masks: s.masks.map(schemaMask),
    // Sony renders only: the look, its tweaks on the panel scale, and DRO.
    // Null says the engine has no such stage rather than that it is off.
    look: f.look ? {
      style: (s.bypass.includes("look") ? null : s.lookStyle) ?? f.look.asShotStyle, asShotStyle: f.look.asShotStyle, available: f.look.styles,
      tweaks: Object.fromEntries(f.look.sliders.map(sp =>
        [sp.key, { value: effectiveLookOf(s, f)[sp.key], min: sp.min, max: sp.max, asShot: f.look!.asShot[sp.key] }])),
      advancedColour: s.sonyAdvancedColour,
      // Null when the worker has no fitted table for this body: the switch
      // is not offered, so there is nothing to report or to set.
      cameraMatch: f.look.cameraMatch ? s.sonyCameraMatch : null,
      dro: f.dro ? {
        mode: dro <= 0 ? "off" : s.droLevel < 0 ? "auto" : "level", level: s.droLevel < 0 ? null : f.dro.levels.indexOf(s.droLevel) + 1,
        levels: f.dro.levels.length, strength: dro, asShotStrength: f.dro.asShot, maxStrength: DRO_MAX,
      } : null,
    } : null,
    denoise: f.isRaw ? { ...s.denoise } : null,
  };
}


// A colour point in set_edit's units: degrees and percent.
const schemaPoint = (p: ColorPoint) => ({
  hue: +p.hue.toFixed(1), shift: +p.dH.toFixed(1), sat: Math.round(p.dS * 100), lum: Math.round(p.dL * 100),
  width: Math.round(p.width), tension: Math.round(p.tension * 100),
});

// A mask in set_edit's units: hues in degrees, radial feather 0..100.
function schemaMask(g: MaskGroup): MaskGroup {
  return {
    ...g,
    components: g.components.map(c =>
      c.type === "color" ? { ...c, hue: deg(c.hue), hueWidth: deg(c.hueWidth) }
      : c.type === "radial" ? { ...c, feather: Math.round(c.feather * 100) }
      : c),
  };
}

// One mask on one line, for a diff to read: `"face" radial(cx 0.48 cy 0.39 …)
// + luminance(…) → exposure 0.25, shadows 8`. Brush strokes are counted, not listed.
function maskLine(g: MaskGroup): string {
  const n = (v: unknown) => typeof v === "number" ? String(+v.toFixed(3)) : String(v);
  const comps = schemaMask(g).components.map((c, i) => {
    const { type, op, invert, ...rest } = c as MaskComponent & Record<string, unknown>;
    const params = type === "brush" ? `${(c as { strokes: unknown[] }).strokes.length} strokes`
      : Object.entries(rest).map(([k, v]) => `${k} ${n(v)}`).join(" ");
    return `${i ? `${op} ` : ""}${invert ? "inverted " : ""}${type}(${params})`;
  }).join(" ");
  // tintHue without tintSat applies nothing (adjustIsZero), so it is not listed.
  const adjust = adjustIsZero(g.adjust) ? "no adjustment" : Object.entries(g.adjust)
    .filter(([k, v]) => v !== 0 && !(k === "tintHue" && !g.adjust.tintSat)).map(([k, v]) => `${k} ${n(v)}`).join(", ");
  return `${g.name ? `"${g.name}" ` : ""}${g.enabled ? "" : "(off) "}${g.invert ? "inverted " : ""}${comps} → ${adjust}`;
}

/**
 * describeSnapshot with only what differs from a fresh edit of the photo: the
 * slider values that moved (their ranges are set_edit's schema), the colour
 * points and grading wheels in use, a curve, crop or lens-blur focus that is not the
 * default, and the masks. The Sony look and denoise stay whole — their ranges
 * depend on the body. For a reader that has the schema and wants the state.
 */
export function describeChanges(s: NormalizedSnapshot, f: AssistantFrame): unknown {
  type Desc = Record<string, unknown> & { sliders: Record<string, { value: number }> };
  const now = describeSnapshot(s, f) as Desc;
  const base = describeSnapshot(normalizeSnapshot(defaultSnapshot(f.name)), f) as Desc;
  const out: Record<string, unknown> = { image: now.image };
  out.sliders = Object.fromEntries(Object.entries(now.sliders)
    .filter(([k, v]) => v.value !== base.sliders[k]?.value).map(([k, v]) => [k, v.value]));
  for (const key of ["colorPoints", "grading", "curve", "crop", "lensBlurFocus", "masks"] as const) if (!eq(now[key], base[key])) out[key] = now[key];
  out.look = now.look;
  out.denoise = now.denoise;
  return out;
}

// The edit as flat "path → value" pairs, so two snapshots diff line by line
// (exposure 0 → 0.4) instead of the model re-reading the whole state.
function flattenEdit(s: NormalizedSnapshot, f?: AssistantFrame | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const sp of SLIDER_SPECS) out[sp.key] = s.recipe[sp.key];
  s.colorPoints.forEach((p, i) => { out[`colorPoints[${i}]`] = Object.entries(schemaPoint(p)).map(([k, v]) => `${k} ${v}`).join(" "); });
  for (const [name, p] of Object.entries(GRADING_NAMES)) { out[`grading.${name}.hue`] = s.grading[`${p}H`]; out[`grading.${name}.sat`] = s.grading[`${p}S`]; }
  out["grading.blend"] = s.grading.blend; out["grading.balance"] = s.grading.balance;
  for (const k of ["highlights", "lights", "darks", "shadows"] as const) out[`curve.parametric.${k}`] = s.curve.parametric[k];
  for (const k of ["rgb", "red", "green", "blue"] as const) out[`curve.${k}`] = JSON.stringify(s.curve[k]);
  for (const k of ["cx", "cy", "w", "h", "angle", "orientation", "flipH", "flipV"] as const) out[`crop.${k}`] = s.crop[k];
  out["crop.aspect"] = s.aspect;
  (s.masks ?? []).forEach((g, i) => { out[`masks[${i}]`] = maskLine(g); });
  out["look.style"] = s.lookStyle ?? f?.look?.asShotStyle ?? "";
  for (const k of LOOK_TWEAK_ORDER) out[`look.${k}`] = (s.look ?? f?.look?.asShot)?.[k];
  out["look.advancedColour"] = s.sonyAdvancedColour ?? false;
  out["look.cameraMatch"] = s.sonyCameraMatch ?? false;
  out["dro.strength"] = s.dro ?? f?.dro?.asShot ?? 0; out["dro.level"] = s.droLevel ?? DRO_AUTO;
  for (const k of Object.keys(defaultDenoise()) as (keyof DenoiseState)[]) out[`denoise.${k}`] = s.denoise?.[k];
  return out;
}
/** What differs between two edits of photo `f`, as {path: {from, to}}. */
export function diffEdit(before: NormalizedSnapshot, after: NormalizedSnapshot, f?: AssistantFrame | null): Record<string, { from: unknown; to: unknown }> {
  const a = flattenEdit(before, f), b = flattenEdit(after, f);
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  // A mask added or removed is a key only one side has: null on the other.
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[k] !== b[k]) changed[k] = { from: a[k] ?? null, to: b[k] ?? null };
  return changed;
}


export const num = (min: number, max: number, description?: string) => ({ type: "number", minimum: min, maximum: max, ...(description ? { description } : {}) });
export const REGION_SCHEMA = {
  type: "object",
  description: "Only this part of the photo, enlarged — for a closer look at detail, noise, an edge, a face; a small one is cut from the full-resolution image, down to one photo pixel per pixel shown. x,y is its top-left corner and w,h its size, as fractions of the picture view_image returns (0,0 is the top-left). Omit for the whole frame.",
  properties: { x: num(0, 1), y: num(0, 1), w: num(REGION_MIN, 1), h: num(REGION_MIN, 1) },
  required: ["x", "y", "w", "h"],
};
const HSL_BAND_SCHEMA = { type: "object", properties: { hue: num(-100, 100), sat: num(-100, 100), lum: num(-100, 100) } };
const GRADING_BAND_SCHEMA = { type: "object", properties: { hue: num(-180, 180, "sRGB hue: 0 red, 30 orange, 60 yellow, 120 green, 180 cyan/teal, -120 blue, -60 magenta"), sat: num(0, 100, "strength; 0 = no tint") } };
const POINTS_SCHEMA = { type: "array", description: "Point curve, 2+ points with x,y in 0..1 sorted by x (identity is [{x:0,y:0},{x:1,y:1}])", items: { type: "object", properties: { x: num(0, 1), y: num(0, 1) }, required: ["x", "y"] } };
export const SET_EDIT_SCHEMA = {
  type: "object",
  properties: {
    reset: { type: "boolean", description: "Reset every adjustment and the crop to defaults before applying the rest" },
    sliders: {
      type: "object", description: "Every slider, absolute values (Lightroom semantics). Omitted keys keep their value.",
      properties: Object.fromEntries(SLIDER_SPECS.map(sp => [sp.key, num(sp.min, sp.max)])),
    },
    lensBlurFocus: {
      type: "object", description: "Where lens blur focuses, in fractions of the oriented, uncropped image (x right, y down); null-like values are ignored.",
      properties: { x: num(0, 1), y: num(0, 1) },
    },
    colorPoints: {
      type: "array", description: `Colour mixer: control points on the Oklab hue circle, at most ${COLOR_POINTS_MAX}. Replaces the whole list ([] clears). Each changes the colours around its source hue; colours no point reaches stay as they are, and a point's reach stops at the next point, so one with no change protects its colour. Oklab hues: 29 red, 53 orange, 110 yellow, 143 green, 195 aqua, 264 blue, 294 purple, 328 magenta; skin is about 55. sample reports the hue of a spot.`,
      items: { type: "object", properties: {
        hue: num(0, 360, "source hue, Oklab degrees"),
        shift: num(...COLOR_POINT_RANGE.dH, "degrees to turn it: positive goes red → yellow → green → blue. ±10 is clear, ±25 strong"),
        sat: num(...percent(COLOR_POINT_RANGE.dS), "percent; -100 = grey, 100 = twice the chroma"), lum: num(...percent(COLOR_POINT_RANGE.dL)),
        width: num(...COLOR_POINT_RANGE.width, `reach to each side in degrees (default ${COLOR_POINT_WIDTH}); wider keeps gradients smooth under a large shift`),
        tension: num(...percent(COLOR_POINT_RANGE.tension), "falloff: negative keeps to the exact hue, positive holds full strength across the reach"),
      }, required: ["hue"] },
    },
    hsl: { type: "object", description: "Shorthand for colour points at the named colours, each {hue,sat,lum} in -100..100 (hue 100 = 29° of shift). Adds to or adjusts the current points.", properties: Object.fromEntries(NAMED_HUES.map(k => [k, HSL_BAND_SCHEMA])) },
    grading: { type: "object", description: "Colour grading (split toning): a tint per tonal band. blend 0..100 = how far the shadow and highlight tints overlap into the midtones; balance -100..100 shifts the crossover towards shadows (negative) or highlights (positive).", properties: { shadows: GRADING_BAND_SCHEMA, midtones: GRADING_BAND_SCHEMA, highlights: GRADING_BAND_SCHEMA, blend: num(0, 100), balance: num(-100, 100) } },
    curve: {
      type: "object", description: "Tone curve: parametric regions and/or point curves (each channel replaces the whole curve)",
      properties: {
        parametric: { type: "object", properties: { highlights: num(-100, 100), lights: num(-100, 100), darks: num(-100, 100), shadows: num(-100, 100) } },
        rgb: POINTS_SCHEMA, red: POINTS_SCHEMA, green: POINTS_SCHEMA, blue: POINTS_SCHEMA,
      },
    },
    crop: {
      type: "object", description: "Crop & straighten. cx,cy,w,h are fractions of the oriented image (full frame: 0.5,0.5,1,1).",
      properties: {
        cx: num(0, 1), cy: num(0, 1), w: num(0.05, 1), h: num(0.05, 1),
        angle: num(-45, 45, "straighten angle in degrees"),
        orientation: { type: "integer", enum: [0, 90, 180, 270], description: "90° rotation of the whole image" },
        flipH: { type: "boolean" }, flipV: { type: "boolean" },
        aspect: { type: "string", description: "'free', 'orig', or 'W:H' such as '3:2', '16:9', '1:1' — fits the largest box of that ratio at cx,cy" },
      },
    },
    masks: {
      type: "array", description: "Local adjustments. Replaces the whole mask list (send [] to clear). Start each mask from a preset, or give components; adjust values are deltas added to the global sliders where the mask applies.",
      items: { type: "object", properties: {
        preset: { type: "string", enum: Object.keys(MASK_PRESETS).filter(k => k !== "brush") },
        name: { type: "string" }, invert: { type: "boolean" },
        components: {
          type: "array", description: "Combined in order: luminance/color select by tone or hue, depth by distance (lo/hi on 0 = nearest .. 100 = farthest), ai by what the region is (kind), linear/radial by position in fractions of the oriented image.",
          items: { type: "object", properties: {
            type: { type: "string", enum: MASK_TYPES.filter(k => k !== "brush") }, op: { type: "string", enum: MASK_OPS }, invert: { type: "boolean" },
            kind: { type: "string", enum: AI_KINDS, description: "ai components: what to select" },
            lo: num(0, 100), hi: num(0, 100), feather: num(0, 100),
            hue: num(-180, 180, "degrees"), hueWidth: num(5, 120, "degrees"),
            x0: num(0, 1), y0: num(0, 1), x1: num(0, 1), y1: num(0, 1),
            cx: num(0, 1), cy: num(0, 1), rx: num(0.02, 1), ry: num(0.02, 1), angle: num(-180, 180),
          } },
        },
        adjust: { type: "object", properties: Object.fromEntries(MASK_ADJUST_SLIDERS.map(sp => [sp.key, num(sp.min, sp.max)])) },
      } },
    },
    look: {
      type: "object", description: "Sony Creative Look — only when get_edit reports a look (Sony engine). style: a code from look.available. tweaks: absolute values on the camera's panel scale, ranges in get_edit. dro: Sony's Dynamic Range Optimizer (local shadow lift / highlight hold, like the camera JPEG).",
      properties: {
        style: { type: "string" },
        tweaks: { type: "object", properties: Object.fromEntries(LOOK_TWEAK_ORDER.map(k => [k, num(-100, 100)])) },
        advancedColour: { type: "boolean", description: "Imaging Edge's advanced colour reproduction (3-D LUT), how the camera renders its own JPEG" },
        cameraMatch: { type: "boolean", description: "Camera match: a small per-body, per-look correction (a few L*, a few % chroma, a degree or two of hue) fitted against the camera's own JPEGs. Only when get_edit reports it non-null" },
        dro: { type: "object", properties: {
          mode: { type: "string", enum: ["off", "auto", "level"], description: "auto = the curve the camera chose; level = one of the built-in curves" },
          level: { type: "integer", minimum: 1, description: "1..levels, with mode 'level'" },
          strength: num(0, DRO_MAX, "auto only; 1 = what the camera applied"),
        } },
      },
    },
    denoise: {
      type: "object", description: "RAW-domain noise reduction (re-decodes, ~seconds). amount/edge/chroma are on Imaging Edge's 0..100 scale, 50 = as the camera (amounts above 50 render as 50 on a Sony RAW). auto only matters on non-Sony RAWs, where it makes the strength follow the shot's ISO instead of amount.",
      properties: { enabled: { type: "boolean" }, auto: { type: "boolean" }, amount: num(0, 100), edge: num(0, 100), chroma: num(0, 100) },
    },
  },
};

function aspectKeyFor(spec: string): string | null {
  if (spec === "free" || spec === "orig") return spec;
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(spec.trim());
  if (!m) return null;
  const [w, h] = [Number(m[1]), Number(m[2])];
  const preset = ASPECT_PRESETS.find(a => a.ratio && Math.abs(a.ratio - Math.max(w, h) / Math.min(w, h)) < 1e-6);
  return preset ? preset.key : `custom:${w}:${h}`;
}

export const numOr = (v: unknown, fallback: number, min: number, max: number) => typeof v === "number" && Number.isFinite(v) ? clamp(v, min, max) : fallback;

/**
 * set_edit's arguments applied to a snapshot of photo `f`: the one place their
 * meaning lives, for the open photo (applyAssistantEdit) and for one a run
 * keeps editing after it was left. Returns a new snapshot.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function assistantEditOf(cur: NormalizedSnapshot, args: any, f: AssistantFrame): NormalizedSnapshot {
  const s = normalizeSnapshot(cur);
  if (args.reset) {
    const d = defaultSnapshot(f.name);
    Object.assign(s, {
      recipe: d.recipe, colorPoints: d.colorPoints, grading: d.grading, curve: d.curve,
      masks: [], erase: [], liquify: [], relight: d.relight,
      crop: d.crop, aspect: "free",
      look: null, lookStyle: null, dro: null, droLevel: DRO_AUTO,
    });
  }
  for (const sp of SLIDER_SPECS) s.recipe[sp.key] = numOr(args.sliders?.[sp.key], s.recipe[sp.key], sp.min, sp.max);
  if (typeof args.lensBlurFocus?.x === "number" && typeof args.lensBlurFocus?.y === "number") {
    // Oriented image-norm -> the source-norm point the picker would store.
    const [u, v] = viewToStroke(clamp(args.lensBlurFocus.x, 0, 1), clamp(args.lensBlurFocus.y, 0, 1), s.crop, frameLens(s, f));
    s.recipe.blurFocusX = clamp(u, 0, 1); s.recipe.blurFocusY = clamp(v, 0, 1);
  }
  if (Array.isArray(args.colorPoints)) {
    const pct = (v: unknown) => typeof v === "number" ? v / 100 : undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    s.colorPoints = normalizeColorPoints(args.colorPoints.map((p: any) => ({
      // A point left where it was is the same point, so its history step can be taken back alone.
      id: pointNear(s.colorPoints, p?.hue, 0.1)?.id ?? newId(),
      hue: p?.hue, dH: p?.shift, dS: pct(p?.sat), dL: pct(p?.lum), width: p?.width, tension: pct(p?.tension),
    })));
  }
  NAMED_HUES.forEach((name, i) => {
    const band = args.hsl?.[name];
    if (!band) return;
    const hue = HSL_CENTERS[i]! * 180 / Math.PI;
    let p = pointNear(s.colorPoints, hue);
    if (!p) {
      if (s.colorPoints.length >= COLOR_POINTS_MAX) return;
      s.colorPoints.push(p = newColorPoint(hue));
    }
    p.dH = numOr(band.hue, p.dH / BAND_HUE_DEG * 100, -100, 100) / 100 * BAND_HUE_DEG;
    p.dS = numOr(band.sat, p.dS * 100, ...percent(COLOR_POINT_RANGE.dS)) / 100;
    p.dL = numOr(band.lum, p.dL * 100, ...percent(COLOR_POINT_RANGE.dL)) / 100;
  });
  if (args.grading) {
    for (const [name, p] of Object.entries(GRADING_NAMES)) {
      s.grading[`${p}H`] = numOr(args.grading[name]?.hue, s.grading[`${p}H`], -180, 180);
      s.grading[`${p}S`] = numOr(args.grading[name]?.sat, s.grading[`${p}S`], 0, 100);
    }
    s.grading.blend = numOr(args.grading.blend, s.grading.blend, 0, 100);
    s.grading.balance = numOr(args.grading.balance, s.grading.balance, -100, 100);
  }
  if (args.curve) {
    const cur = s.curve;
    const pm = args.curve.parametric ?? {};
    s.curve = normalizeToneCurve({
      rgb: args.curve.rgb ?? cur.rgb, red: args.curve.red ?? cur.red, green: args.curve.green ?? cur.green, blue: args.curve.blue ?? cur.blue,
      parametric: {
        ...cur.parametric,
        highlights: numOr(pm.highlights, cur.parametric.highlights, -100, 100),
        lights: numOr(pm.lights, cur.parametric.lights, -100, 100),
        darks: numOr(pm.darks, cur.parametric.darks, -100, 100),
        shadows: numOr(pm.shadows, cur.parametric.shadows, -100, 100),
      },
    });
  }
  if (args.crop) {
    const c = args.crop;
    const crop = s.crop;
    s.crop = constrainCrop({
      ...crop,
      cx: numOr(c.cx, crop.cx, 0, 1), cy: numOr(c.cy, crop.cy, 0, 1),
      w: numOr(c.w, crop.w, 0.05, 1), h: numOr(c.h, crop.h, 0.05, 1),
      angle: numOr(c.angle, crop.angle, -45, 45),
      orientation: [0, 90, 180, 270].includes(c.orientation) ? c.orientation : crop.orientation,
      flipH: typeof c.flipH === "boolean" ? c.flipH : crop.flipH,
      flipV: typeof c.flipV === "boolean" ? c.flipV : crop.flipV,
    }, f.srcW, f.srcH);
    // What the crop panel's aspect picker does: lock the key, fit the box to it.
    const key = typeof c.aspect === "string" ? aspectKeyFor(c.aspect) : null;
    if (key) {
      s.aspect = key;
      const ratio = resolveAspectRatio(key, f.srcW, f.srcH, s.crop);
      if (ratio != null) s.crop = applyAspectRatio(s.crop, ratio, f.srcW, f.srcH);
    }
  }
  if (Array.isArray(args.masks)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    s.masks = args.masks.slice(0, MASK_GROUPS).flatMap((m: any) => {
      const id = newId();
      const g: MaskGroup = m?.preset in MASK_PRESETS
        ? presetGroup(m.preset as MaskPresetName, id)
        : { id, enabled: true, invert: false, components: [], adjust: defaultAdjust() };
      if (typeof m?.name === "string") g.name = m.name;
      if (typeof m?.invert === "boolean") g.invert = m.invert;
      if (Array.isArray(m?.components)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        g.components = m.components.slice(0, MASK_COMPS).flatMap((c: any): MaskComponent[] => {
          // A brush needs strokes the assistant cannot paint.
          if (!MASK_TYPES.includes(c?.type) || c.type === "brush") return [];
          const d = defaultComponent(c.type as MaskType);
          d.op = MASK_OPS.includes(c.op) ? c.op : d.op;
          d.invert = typeof c.invert === "boolean" ? c.invert : d.invert;
          if (d.type === "luminance" || d.type === "depth") {
            d.lo = numOr(c.lo, d.lo, 0, 100); d.hi = numOr(c.hi, d.hi, 0, 100);
            d.featherLo = d.featherHi = numOr(c.feather, d.featherLo, 0, 100);
          } else if (d.type === "color") {
            d.hue = rad(numOr(c.hue, deg(d.hue), -180, 180)); d.hueWidth = rad(numOr(c.hueWidth, deg(d.hueWidth), 5, 120));
          } else if (d.type === "linear") {
            d.x0 = numOr(c.x0, d.x0, 0, 1); d.y0 = numOr(c.y0, d.y0, 0, 1); d.x1 = numOr(c.x1, d.x1, 0, 1); d.y1 = numOr(c.y1, d.y1, 0, 1);
          } else if (d.type === "ai") {
            d.kind = AI_KINDS.includes(c.kind) ? c.kind : d.kind;
          } else if (d.type === "radial") {
            d.cx = numOr(c.cx, d.cx, 0, 1); d.cy = numOr(c.cy, d.cy, 0, 1); d.rx = numOr(c.rx, d.rx, 0.02, 1); d.ry = numOr(c.ry, d.ry, 0.02, 1);
            d.angle = numOr(c.angle, d.angle, -180, 180); d.feather = numOr(c.feather, d.feather * 100, 0, 100) / 100;
          }
          return [d];
        });
      }
      for (const sp of MASK_ADJUST_SLIDERS) g.adjust[sp.key] = numOr(m?.adjust?.[sp.key], g.adjust[sp.key], sp.min, sp.max);
      return g.components.length ? [g] : [];
    });
  }
  if (args.look && f.look) {
    const L = args.look;
    if (typeof L.style === "string" && f.look.styles.includes(L.style)) s.lookStyle = L.style;
    if (L.tweaks) {
      const next = { ...effectiveLookOf(s, f) };
      for (const sp of f.look.sliders) next[sp.key] = numOr(L.tweaks[sp.key], next[sp.key], sp.min, sp.max);
      s.look = next;
    }
    if (typeof L.advancedColour === "boolean") s.sonyAdvancedColour = L.advancedColour;
    if (typeof L.cameraMatch === "boolean" && f.look.cameraMatch) s.sonyCameraMatch = L.cameraMatch;
    if (L.dro && f.dro) {
      // setDroMode / setDro, on the snapshot.
      if (L.dro.mode === "off") s.dro = 0;
      else if (L.dro.mode === "auto" || L.dro.mode === "level") {
        if ((s.dro ?? f.dro.asShot) <= 0) s.dro = 1;
        const level = f.dro.levels[Math.trunc(numOr(L.dro.level, 1, 1, f.dro.levels.length)) - 1];
        s.droLevel = L.dro.mode === "auto" ? DRO_AUTO : (level ?? f.dro.levels[0] ?? 0);
      }
      if (typeof L.dro.strength === "number") s.dro = clamp(L.dro.strength, 0, DRO_MAX);
    }
  }
  if (args.denoise && f.isRaw) {
    const d = args.denoise;
    if (typeof d.enabled === "boolean") s.denoise.enabled = d.enabled;
    if (typeof d.auto === "boolean") s.denoise.auto = d.auto;
    s.denoise.amount = numOr(d.amount, s.denoise.amount, 0, 100);
    s.denoise.edge = numOr(d.edge, s.denoise.edge, 0, 100);
    s.denoise.chroma = numOr(d.chroma, s.denoise.chroma, 0, 100);
  }
  return s;
}


/**
 * A photo's frame from what its decode reported, as liveFrame() reads it off
 * the open photo's state once that same decode has landed — for a photo that
 * is not open (the API asks the worker for a small decode of it).
 */
export function frameFromMeta(meta: Pick<LinearMeta, "width" | "height" | "fullWidth" | "fullHeight" | "colorProfile">, name: string | undefined): AssistantFrame {
  const p: ColorProfileMeta | null = meta.colorProfile;
  const lensCorr = parseLensCorr(p?.lensCorr);
  const ranges = (p?.lookRanges ?? {}) as Partial<Record<LookTweakKey, [number, number]>>;
  return {
    name,
    srcW: meta.width, srcH: meta.height, fullW: meta.fullWidth ?? meta.width, fullH: meta.fullHeight ?? meta.height,
    lensCorr, isRaw: p?.kind !== "rendered-image",
    sliders: groups.filter(g => !g.needsLensCorr || lensCorr !== null).flatMap(g => g.items),
    look: p?.lookAsShot ? {
      asShot: { ...p.lookAsShot }, asShotStyle: p.lookAsShotStyle ?? p.creativeLook ?? "", styles: [...(p.availableLooks ?? [])],
      sliders: LOOK_TWEAK_ORDER.flatMap(key => { const r = ranges[key]; return r ? [{ key, min: r[0], max: r[1] }] : []; }),
      cameraMatch: parseCameraMatch(p.profileCameraMatch) !== null,
    } : null,
    dro: p?.droAvailable === true ? { asShot: p.droAsShot ?? 0, levels: [...(p.droLevels ?? [])] } : null,
  };
}

/** The mask `index` of `s` (default: the last), or null when it has none. */
export function maskAt(s: NormalizedSnapshot, index?: unknown): MaskGroup | null {
  if (!s.masks.length) return null;
  return s.masks[Math.trunc(numOr(index, s.masks.length - 1, 0, s.masks.length - 1))];
}

export { defaultSnapshot, normalizeSnapshot };

// What the API needs beside the above, from the one file it loads.
export { applyRecipe, extractRecipe, parseSavedRecipes, DEFAULT_SECTIONS, RECIPE_SECTIONS } from "./rendering/recipes";
export { packEdit, pushStep, stepEdit, trimEdit, unpackEdit } from "./edits";
export { sameSnapshot } from "./snapshot";
