import { computed, ref, type Ref } from "vue";
import {
  COLOR_POINTS_MAX, COLOR_POINT_GAP, COLOR_POINT_RANGE, evaluateColorPoints, hueDiff, huesFold, newColorPoint, pointNear, sweepColorPoints,
  type ColorPoint,
} from "../rendering/color-points";
import { colorAt, hueOf, type ColorSource } from "../rendering/color-samples";
import { mod360 } from "../rendering/color-spaces";
import { clamp } from "../ui";

export type ColorPointPatch = Partial<Omit<ColorPoint, "id">>;

/**
 * Editing the mixer's control points: which one is selected, and the draft — a
 * point just placed that nothing has been done to yet. A draft is drawn but is
 * not in the edit, so picking a colour to look at it leaves no history step and
 * no stray point; its first change (or keepDraft) puts it there.
 */
export function useColorPoints(points: ColorPoint[]) {
  const selectedId = ref<string | null>(null);
  const draft = ref<ColorPoint | null>(null);
  const view = computed(() => draft.value ? [...points, draft.value] : points);
  const selected = computed(() => view.value.find(p => p.id === selectedId.value) ?? null);
  // Swept over plain copies: thousands of reads through the reactive array
  // cost more than a frame.
  const sweep = computed(() => sweepColorPoints(points.map(p => ({ ...p }))));
  const folds = computed(() => huesFold(sweep.value));
  /** The hue under the pointer on the photo. Kept here so a move redraws the ring alone. */
  const hoverHue = ref<number | null>(null);

  function select(id: string | null): void {
    if (draft.value && draft.value.id !== id) draft.value = null;
    selectedId.value = id;
  }

  /** Select the point at a hue, or start a draft there. `near` is how close counts as "at", in degrees. */
  function pick(hue: number, near: number): ColorPoint | null {
    // Full: the nearest point is the only one left to work with.
    const at = pointNear(view.value, hue, points.length >= COLOR_POINTS_MAX ? 181 : Math.max(near, COLOR_POINT_GAP));
    if (at) {
      select(at.id);
      return at;
    }
    // It starts at what the edit already does there, so placing it moves nothing under the pointer.
    draft.value = newColorPoint(hue, evaluateColorPoints(points, hue));
    selectedId.value = draft.value.id;
    return draft.value;
  }

  function keepDraft(): void {
    if (draft.value) points.push({ ...draft.value });
    draft.value = null;
  }

  function edit(id: string, patch: ColorPointPatch): void {
    if (draft.value?.id === id) keepDraft();
    const p = points.find(q => q.id === id);
    if (!p) return;
    for (const k of ["dH", "dS", "dL", "width", "tension"] as const) {
      const v = patch[k];
      if (v !== undefined && Number.isFinite(v)) p[k] = clamp(v, COLOR_POINT_RANGE[k][0], COLOR_POINT_RANGE[k][1]);
    }
    if (patch.hue !== undefined && !points.some(q => q !== p && Math.abs(hueDiff(q.hue, patch.hue!)) < COLOR_POINT_GAP)) p.hue = mod360(patch.hue);
  }

  function remove(id: string): void {
    const i = points.findIndex(p => p.id === id);
    if (i >= 0) points.splice(i, 1);
    select(null);
  }

  /** Take another edit's points, keeping the selection only if its point is among them. */
  function replace(next: readonly ColorPoint[]): void {
    points.splice(0, points.length, ...next);
    if (!points.some(p => p.id === selectedId.value)) select(null);
  }

  return { view, draft, selected, selectedId, sweep, folds, hoverHue, select, pick, keepDraft, edit, remove, replace };
}
export type ColorMixer = ReturnType<typeof useColorPoints>;

/**
 * Follow a drag from `e` to release, reporting the travel in CSS px. Shift
 * slows it to a fifth, and taking it up or letting go mid-drag does not jump.
 */
export function fineDrag(e: PointerEvent, move: (dx: number, dy: number, e: PointerEvent) => void, end?: () => void): void {
  let x = e.clientX, y = e.clientY, dx = 0, dy = 0;
  const onMove = (m: PointerEvent): void => {
    if (m.pointerId !== e.pointerId) return;
    const k = m.shiftKey ? 0.2 : 1;
    dx += (m.clientX - x) * k; dy += (m.clientY - y) * k;
    x = m.clientX; y = m.clientY;
    move(dx, dy, m);
  };
  const stop = (u: PointerEvent): void => {
    if (u.pointerId !== e.pointerId) return;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    end?.();
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
}

/**
 * Picking on the photo. Pressing on a colour selects or places its point, and
 * dragging from there works it: across for hue, up and down for saturation, or
 * for luminance with Alt. Colours are read from the decode (color-samples.ts),
 * which is what the mixer selects on, not from the finished render.
 */
export function useColorPicker(opts: {
  mixer: ColorMixer;
  source: Ref<ColorSource | null>;
  wb: () => [temperature: number, tint: number];
  sourcePoint: (e: PointerEvent) => [number, number] | null;
  onDragEnd: () => void;
}) {
  const { mixer } = opts;
  const picking = ref(false);
  function hueUnder(e: PointerEvent): number | null {
    const at = opts.sourcePoint(e), src = opts.source.value;
    const c = at && src && colorAt(src, ...at, ...opts.wb());
    return c ? hueOf(c) : null;
  }
  function onHover(e: PointerEvent): void { if (!e.buttons) mixer.hoverHue.value = hueUnder(e); }
  function onLeave(): void { mixer.hoverHue.value = null; }
  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    const hue = hueUnder(e), p = hue === null ? null : mixer.pick(hue, 10);
    if (!p) { mixer.select(null); return; }
    const from = { ...p };
    let moved = false;
    fineDrag(e, (dx, dy, m) => {
      moved ||= Math.hypot(dx, dy) >= 4;
      if (!moved) return;
      if (m.altKey) mixer.edit(from.id, { dL: from.dL - dy * 0.005 });
      else mixer.edit(from.id, { dH: from.dH + dx * 0.1, dS: from.dS - dy * 0.005 });
    }, opts.onDragEnd);
  }
  return { picking, onHover, onLeave, onPointerDown };
}
