import { computed, ref, type Ref } from "vue";
import { cropOutputRect, imageDims, imageNormToSourceNorm, outFrameToImagePx, type CropState } from "../rendering/crop";
import { LIQUIFY_HALF_RADIUS, LIQUIFY_MAX_POINTS } from "../rendering/liquify";

// How often a brush held still dabs again (bloat, pinch, restore).
const HOLD_MS = 40;

// The liquify brush on the canvas. Same overlay placement as the erase brush
// (useEraseEditor), so a pointer position is an output-frame point; it goes to
// the lens-corrected source frame (source-norm, y down) — the frame the
// liquify field lives in (rendering/liquify.ts), so no lens inversion. Unlike
// erase the stroke is reported while it is drawn (`onLive`), because the warp
// is the feedback: the field follows the pointer frame by frame. Held still,
// a dab tool keeps dabbing where it is (`holds`), as in Photoshop.
export function useLiquifyEditor(opts: {
  crop: CropState;                       // reactive
  srcW: Ref<number>;
  srcH: Ref<number>;
  brush: Ref<number>;                    // brush radius in screen px
  ofPerScreen: Ref<number>;              // output-frame units per screen px
  holds: () => boolean;                  // whether the current tool dabs while held
  // The stroke so far; the array is the editor's and keeps growing, so a
  // caller that keeps it copies it.
  onLive: (points: readonly [number, number][], radius: number) => void;
  onDragEnd: () => void;
}) {
  const { crop, srcW, srcH } = opts;
  const overlayRef = ref<SVGSVGElement | null>(null);

  type Pt = [number, number];
  const dims = (): [number, number] => imageDims(srcW.value, srcH.value, crop.orientation);
  const viewRect = computed(() => { const [iw, ih] = dims(); return cropOutputRect(crop, iw, ih); });
  const viewBox = computed(() => { const r = viewRect.value; return `${r.x} ${r.y} ${r.w} ${r.h}`; });
  const longEdge = () => Math.max(srcW.value, srcH.value) || 1;
  const brushOf = () => opts.brush.value * opts.ofPerScreen.value;

  function overlayPoint(e: PointerEvent): Pt {
    const svg = overlayRef.value, r = viewRect.value;
    if (!svg) return [r.x, r.y];
    const b = svg.getBoundingClientRect();
    return [r.x + ((e.clientX - b.left) / b.width) * r.w, r.y + ((e.clientY - b.top) / b.height) * r.h];
  }

  function toSource([ox, oy]: Pt): Pt {
    const [iw, ih] = dims();
    const [x, y] = outFrameToImagePx(crop, iw, ih, ox, oy);
    return imageNormToSourceNorm(x / iw, y / ih, crop);
  }

  const cursor = ref<{ x: number; y: number } | null>(null);
  const cursorR = computed(() => brushOf());
  // Where the falloff is at half: what a push mostly carries along.
  const innerR = computed(() => brushOf() * LIQUIFY_HALF_RADIUS);
  let drawing = false;
  let last: Pt = [0, 0];        // last recorded point, output frame
  let points: Pt[] = [];        // source-norm
  let holdTimer = 0;

  function record(p: Pt): void {
    // A full stroke stops growing (and redrawing) until the pointer lets go.
    if (points.length >= LIQUIFY_MAX_POINTS) return;
    last = p;
    points.push(toSource(p));
    opts.onLive(points, brushOf() / longEdge());
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    drawing = true;
    points = [];
    record(overlayPoint(e));
    window.clearInterval(holdTimer);
    holdTimer = window.setInterval(() => {
      if (drawing && opts.holds()) record(last);
    }, HOLD_MS);
  }

  function onPointerMove(e: PointerEvent): void {
    const p = overlayPoint(e);
    cursor.value = { x: p[0], y: p[1] };
    if (!drawing) return;
    // A point every eighth of the radius: the field subdivides further, so
    // this only bounds how far the warp may lag the pointer.
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) < brushOf() / 8) return;
    record(p);
  }

  function onPointerUp(): void {
    if (!drawing) return;
    drawing = false;
    window.clearInterval(holdTimer);
    opts.onDragEnd();
  }

  function onPointerLeave(): void { if (!drawing) cursor.value = null; }

  /** Drop the drag in progress without reporting its end: the edit it was
   * laid on has been replaced (undo, another photo). */
  function cancel(): void {
    drawing = false;
    window.clearInterval(holdTimer);
  }

  return { overlayRef, viewBox, cursor, cursorR, innerR, onPointerDown, onPointerMove, onPointerUp, onPointerLeave, cancel };
}
