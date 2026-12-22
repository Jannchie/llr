<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { fineDrag, type ColorMixer, type ColorPointPatch } from "../composables/useColorPoints";
import { t } from "../i18n";
import { COLOR_LUM_STEP, COLOR_POINT_RANGE, COLOR_POINT_WIDTH, hueDiff, type ColorPoint } from "../rendering/color-points";
import { oklchCss, type ColorSample } from "../rendering/color-samples";
import { clamp, wheelOwner } from "../ui";
import SliderRow from "./SliderRow.vue";

// The colour mixer: the hue circle, bent by its control points. Angle is hue
// and distance from the centre is saturation, so one drag sets both; the photo's
// own colours lie behind it. The rim holds each point's source hue and, for the
// selected one, how far it reaches.
const props = defineProps<{ mixer: ColorMixer; samples: ColorSample[] }>();
const emit = defineEmits<{ (e: "dragEnd"): void }>();
const { view, draft, selected, selectedId, sweep, folds, hoverHue, select, pick, keepDraft, edit, remove } = props.mixer;

// Drawn in a 320-unit square, whatever width the rail leaves it.
const SIZE = 320, MID = SIZE / 2, R = 61, RIM0 = 127, RIM1 = 136, EDGE = RIM0 - 5, ARC = RIM1 + 3;
const DEG = Math.PI / 180;
const S_MAX = COLOR_POINT_RANGE.dS[1];
const polar = (h: number, r: number): [number, number] => [MID + r * Math.cos(h * DEG), MID - r * Math.sin(h * DEG)];
// Saturation to radius: grey at the centre, unchanged at R, the maximum at the rim.
const radiusOf = (dS: number): number => dS <= 0 ? R * (1 + dS) : R + dS / S_MAX * (EDGE - R);
const saturationAt = (r: number): number => r <= R ? r / R - 1 : (r - R) / (EDGE - R) * S_MAX;

const root = ref<HTMLElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const scale = (): number => SIZE / (root.value?.getBoundingClientRect().width || SIZE);
const angle = (x: number, y: number): number => Math.atan2(MID - y, x - MID) / DEG;

const outline = computed(() => `M${sweep.value.map((v, h) => polar(h + v.dH, radiusOf(v.dS)).map(n => n.toFixed(1)).join(" ")).join("L")}Z`);
const handles = computed(() => view.value.map((p) => {
  const [x, y] = polar(p.hue + p.dH, radiusOf(p.dS)), [tx, ty] = polar(p.hue, (RIM0 + RIM1) / 2), [lx, ly] = polar(p.hue, RIM0);
  return { p, x, y, tx, ty, lx, ly, on: p.id === selectedId.value, fill: swatch(p.hue + p.dH, p.dS, p.dL) };
}));
const reach = computed(() => {
  const p = selected.value;
  if (!p) return null;
  const w = Math.min(p.width, 179.9), a = polar(p.hue - w, ARC), b = polar(p.hue + w, ARC);
  return { p, d: `M${a} A${ARC} ${ARC} 0 ${w > 90 ? 1 : 0} 0 ${b}`, grips: [{ side: -1, at: a }, { side: 1, at: b }] };
});
const hoverLine = computed(() => hoverHue.value === null ? null : { a: polar(hoverHue.value, 14), b: polar(hoverHue.value, RIM1) });

const swatch = (h: number, dS = 0, dL = 0): string => oklchCss(0.68 + dL * COLOR_LUM_STEP, 0.12 * (1 + dS), h);

function onHandle(e: PointerEvent, p: ColorPoint): void {
  if (e.button !== 0) return;
  select(p.id); root.value?.focus();
  const [x0, y0] = polar(p.hue + p.dH, radiusOf(p.dS)), k = scale();
  let dH = p.dH;
  fineDrag(e, (dx, dy) => {
    const x = x0 + dx * k, y = y0 + dy * k, r = Math.hypot(x - MID, y - MID);
    // At the centre the angle means nothing: hold the last hue.
    if (r > 6) dH = clamp(dH + hueDiff(angle(x, y), p.hue + dH), ...COLOR_POINT_RANGE.dH);
    edit(p.id, { dH, dS: saturationAt(r) });
  }, () => emit("dragEnd"));
}
function onSource(e: PointerEvent, p: ColorPoint): void {
  if (e.button !== 0) return;
  select(p.id); root.value?.focus();
  const [x0, y0] = polar(p.hue, (RIM0 + RIM1) / 2), k = scale();
  fineDrag(e, (dx, dy) => edit(p.id, { hue: angle(x0 + dx * k, y0 + dy * k) }), () => emit("dragEnd"));
}
function onGrip(e: PointerEvent, p: ColorPoint, side: number): void {
  if (e.button !== 0) return;
  root.value?.focus();
  const [x0, y0] = polar(p.hue + side * p.width, ARC), k = scale();
  let width = p.width;
  fineDrag(e, (dx, dy) => {
    width = clamp(width + side * hueDiff(angle(x0 + dx * k, y0 + dy * k), p.hue + side * width), ...COLOR_POINT_RANGE.width);
    edit(p.id, { width });
  }, () => emit("dragEnd"));
}
function onBackground(e: PointerEvent): void {
  if (e.button !== 0) return;
  root.value?.focus();
  const b = root.value!.getBoundingClientRect(), k = scale();
  const x = (e.clientX - b.left) * k, y = (e.clientY - b.top) * k, r = Math.hypot(x - MID, y - MID);
  if (r < 12 || r > ARC + 21) { select(null); return; }
  const p = pick(angle(x, y), 6);
  if (p && r > RIM0 - 4) onSource(e, p);
}

// The wheel sets the reach, with Shift the tension — once the ring has been
// clicked, and only for a scroll that starts on it: the rail scrolls under the
// pointer too (see vWheelAdjust).
const wheelFor = wheelOwner<ColorPoint>();
function onWheel(e: WheelEvent): void {
  const p = selected.value;
  if (!wheelFor(e, document.activeElement === root.value ? p : null) || !p) return;
  e.preventDefault(); e.stopPropagation();
  const step = -Math.sign(e.deltaY || e.deltaX); // Shift turns the wheel sideways in some browsers
  edit(p.id, e.shiftKey ? { tension: p.tension + step * 0.1 } : { width: p.width + step * 4 });
}
function onKey(e: KeyboardEvent): void {
  const p = selected.value;
  if (!p || e.ctrlKey || e.metaKey || e.altKey) return;
  const n = e.shiftKey ? 5 : 1;
  if (e.key === "ArrowLeft") edit(p.id, { dH: p.dH + n });
  else if (e.key === "ArrowRight") edit(p.id, { dH: p.dH - n });
  else if (e.key === "ArrowUp") edit(p.id, { dS: p.dS + n / 100 });
  else if (e.key === "ArrowDown") edit(p.id, { dS: p.dS - n / 100 });
  else if (e.key === "Delete" || e.key === "Backspace") remove(p.id);
  else if (e.key === "Escape") select(null);
  else return;
  e.preventDefault(); e.stopPropagation();
}

const SLIDERS = [
  { key: "dH", label: "mixer.hue", scale: 1, step: 0.5, reset: 0, modified: true },
  { key: "dS", label: "mixer.sat", scale: 100, step: 1, reset: 0, modified: true },
  { key: "dL", label: "mixer.lum", scale: 100, step: 1, reset: 0, modified: true },
  { key: "width", label: "mixer.width", scale: 1, step: 1, reset: COLOR_POINT_WIDTH, modified: false },
  { key: "tension", label: "mixer.tension", scale: 100, step: 1, reset: 0, modified: false },
] as const;
type Slider = (typeof SLIDERS)[number];
const sliderValue = (p: ColorPoint, s: Slider): number => +(p[s.key] * s.scale).toFixed(s.step < 1 ? 1 : 0);
const setSlider = (p: ColorPoint, s: Slider, v: number): void => edit(p.id, { [s.key]: v / s.scale } as ColorPointPatch);

const histogram = computed(() => {
  const bins = new Float32Array(120);
  for (const s of props.samples) bins[Math.floor(s.hue / 3) % 120]! += s.sel * Math.min(s.C, 0.2);
  const max = Math.max(...bins, 1e-6);
  return Array.from(bins, v => Math.sqrt(v / max));
});
// The chroma drawn at R: near the photo's most colourful, so muted photos spread out too.
const chromaAtR = computed(() => {
  const c = props.samples.map(s => s.C).sort((a, b) => a - b);
  return Math.max(0.02, c[Math.floor(c.length * 0.95)] ?? 0);
});

let raf = 0;
function draw(): void {
  raf = 0;
  const el = canvas.value;
  if (!el) return;
  const px = Math.round(el.clientWidth * (window.devicePixelRatio || 1));
  if (!px) return;
  if (el.width !== px) { el.width = px; el.height = px; }
  const g = el.getContext("2d")!;
  g.setTransform(px / SIZE, 0, 0, px / SIZE, 0, 0);
  g.clearRect(0, 0, SIZE, SIZE);
  g.lineWidth = RIM1 - RIM0;
  for (let h = 0; h < 360; h += 2) {
    g.beginPath(); g.arc(MID, MID, (RIM0 + RIM1) / 2, -(h + 2.4) * DEG, -h * DEG);
    g.strokeStyle = oklchCss(0.72, 0.13, h); g.stroke();
  }
  g.lineWidth = 3;
  histogram.value.forEach((v, i) => {
    const h = i * 3 + 1.5;
    g.beginPath(); g.moveTo(...polar(h, ARC)); g.lineTo(...polar(h, ARC + v * 19));
    g.strokeStyle = oklchCss(0.6, 0.1, h); g.stroke();
  });
  g.globalAlpha = 0.65;
  for (const s of props.samples) {
    const v = sweep.value[Math.floor(s.hue) % 360]!, h = s.hue + v.dH * s.sel, C = s.C * (1 + v.dS * s.sel);
    const [x, y] = polar(h, Math.min(radiusOf(C / chromaAtR.value - 1), EDGE));
    // Tinted by the hue rather than the colour itself, which on a muted photo is all grey.
    g.fillStyle = oklchCss(clamp(s.L, 0.55, 0.8), Math.min(0.14, C / chromaAtR.value * 0.11), h);
    g.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
  }
  g.globalAlpha = 1;
}
const queue = (): void => { raf ||= requestAnimationFrame(draw); };
watch([sweep, () => props.samples], queue);
let resize: ResizeObserver | null = null;
onMounted(() => { resize = new ResizeObserver(queue); resize.observe(canvas.value!); });
onUnmounted(() => { resize?.disconnect(); cancelAnimationFrame(raf); });
</script>

<template>
  <div ref="root" class="color-ring" tabindex="0" role="group" :aria-label="t('panel.hsl')" @wheel="onWheel" @keydown="onKey">
    <canvas ref="canvas" />
    <svg :viewBox="`0 0 ${SIZE} ${SIZE}`" @pointerdown.prevent="onBackground">
      <rect class="cr-hit" :width="SIZE" :height="SIZE" />
      <circle class="cr-base" :cx="MID" :cy="MID" :r="R" />
      <path class="cr-shadow" :d="outline" /><path class="cr-line" :d="outline" />
      <line v-if="hoverLine" class="cr-hover" :x1="hoverLine.a[0]" :y1="hoverLine.a[1]" :x2="hoverLine.b[0]" :y2="hoverLine.b[1]" />
      <g v-if="reach">
        <path class="cr-reach" :d="reach.d" />
        <circle v-for="g in reach.grips" :key="g.side" class="cr-grip" r="5" :cx="g.at[0]" :cy="g.at[1]" @pointerdown.stop.prevent="onGrip($event, reach.p, g.side)" />
      </g>
      <g v-for="h in handles" :key="h.p.id" :class="{ 'is-on': h.on }">
        <line class="cr-link" :x1="h.lx" :y1="h.ly" :x2="h.x" :y2="h.y" />
        <circle class="cr-source" r="5" :cx="h.tx" :cy="h.ty" @pointerdown.stop.prevent="onSource($event, h.p)" />
        <circle class="cr-hit cr-grab" r="13" :cx="h.x" :cy="h.y" @pointerdown.stop.prevent="onHandle($event, h.p)" @dblclick="edit(h.p.id, { dH: 0, dS: 0, dL: 0 })" />
        <circle class="cr-knob" r="7" :cx="h.x" :cy="h.y" :style="{ fill: h.fill }" />
      </g>
    </svg>
  </div>

  <div v-if="view.length" class="cr-points">
    <button v-for="h in handles" :key="h.p.id" type="button" class="cr-chip" :class="{ 'is-on': h.on }" :aria-pressed="h.on"
      :aria-label="t('mixer.point', { hue: Math.round(h.p.hue) })" @click="select(h.on ? null : h.p.id)">
      <i :style="{ background: swatch(h.p.hue) }" /><i :style="{ background: h.fill }" />
    </button>
  </div>

  <template v-if="selected">
    <SliderRow v-for="s in SLIDERS" :key="s.key" :label="t(s.label)" :model-value="sliderValue(selected, s)"
      :min="COLOR_POINT_RANGE[s.key][0] * s.scale" :max="COLOR_POINT_RANGE[s.key][1] * s.scale" :step="s.step"
      :reset-value="s.reset" :show-modified="s.modified" @update:model-value="v => setSlider(selected!, s, v)" />
    <div class="cr-actions">
      <button v-if="draft" class="ghost" type="button" @click="keepDraft">{{ t('mixer.protect') }}</button>
      <button v-else class="ghost" type="button" @click="remove(selected.id)">{{ t('mixer.remove') }}</button>
    </div>
  </template>
  <p v-else-if="!view.length" class="cr-note">{{ t('mixer.empty') }}</p>
  <p v-if="folds" class="cr-note">{{ t('mixer.folds') }}</p>
</template>

<style scoped>
.color-ring { position: relative; width: 100%; max-width: 320px; aspect-ratio: 1; margin: 0 auto 6px; user-select: none; }
.color-ring canvas, .color-ring svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.color-ring svg { overflow: visible; touch-action: none; }
.color-ring svg * { fill: none; }
.color-ring .cr-hit { fill: transparent; }
.cr-base { stroke: rgba(255, 255, 255, 0.45); stroke-dasharray: 2 4; }
.cr-shadow { stroke: rgba(0, 0, 0, 0.65); stroke-width: 4; }
.cr-line { stroke: #fff; stroke-width: 1.75; }
.cr-hover { stroke: #fff; stroke-dasharray: 3 3; }
.cr-link { stroke: rgba(255, 255, 255, 0.3); }
.is-on .cr-link { stroke: rgba(255, 255, 255, 0.85); }
.cr-reach { stroke: #fff; stroke-width: 2; }
.cr-base, .cr-shadow, .cr-line, .cr-hover, .cr-link, .cr-reach, .cr-knob { pointer-events: none; }
.color-ring .cr-source { fill: var(--card); stroke: #fff; stroke-width: 1.5; cursor: grab; }
.color-ring .cr-grip { fill: #fff; stroke: var(--card); stroke-width: 1.5; cursor: grab; }
.cr-grab { cursor: grab; }
.cr-knob { stroke: var(--card); stroke-width: 1.5; }
.is-on .cr-knob { stroke: #fff; stroke-width: 2.5; }
.cr-points { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
.cr-chip { display: flex; padding: 3px; border-radius: var(--radius-sm); }
.cr-chip:hover { background: var(--control); }
.cr-chip.is-on { background: var(--control-hover); }
.cr-chip i { width: 11px; height: 14px; }
.cr-chip i:first-child { border-radius: 2px 0 0 2px; }
.cr-chip i:last-child { border-radius: 0 2px 2px 0; }
.cr-actions { display: flex; justify-content: flex-end; margin-top: 4px; }
.cr-note { margin: 4px 0 0; line-height: 1.5; color: var(--text-dim); }
</style>
