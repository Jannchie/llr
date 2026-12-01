import { describe, expect, it } from "vitest";
import { LiquifyBuilder, LiquifyField, makeLiquifyStroke, normalizeLiquify, type LiquifyStroke } from "../liquify";

const W = 6000, H = 4000;
// What a stored edit read back hands over: equal strokes, new objects.
const cloneLiquify = (ss: LiquifyStroke[]): LiquifyStroke[] => structuredClone(ss);

/** D at the cell nearest texcoord (u, v). */
function at(f: LiquifyField, u: number, v: number): [number, number] {
  const x = Math.min(f.w - 1, Math.floor(u * f.w)), y = Math.min(f.h - 1, Math.floor(v * f.h));
  const i = 2 * (y * f.w + x);
  return [f.data[i]!, f.data[i + 1]!];
}

const push = (points: [number, number][], strength = 1): LiquifyStroke => ({ mode: "push", points, radius: 0.1, strength });

describe("liquify field", () => {
  it("sizes the grid to the frame's aspect", () => {
    const f = new LiquifyField(W, H);
    expect([f.w, f.h]).toEqual([512, 341]);
  });

  it("reads stored strokes back as the same objects, within limits", () => {
    const ok: LiquifyStroke = { mode: "bloat", points: [[0.5, 0.5]], radius: 0.1, strength: 0.6 };
    const big = { mode: "push", points: [[0.1, 0.1], [0.2, Number.NaN], [0.3, 0.1]], radius: 3, strength: 2 } as LiquifyStroke;
    const bad = { mode: "smudge", points: [[0, 0]], radius: 0.1, strength: 1 } as unknown as LiquifyStroke;
    const out = normalizeLiquify([ok, big, bad]);
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(ok);
    expect(out[1]).toEqual({ mode: "push", points: [[0.1, 0.1], [0.3, 0.1]], radius: 0.5, strength: 1 });
  });

  it("freezes the strokes it makes or reads back", () => {
    const s = makeLiquifyStroke("bloat", [[0.5, 0.5]], 0.1, 0.6);
    expect(Object.isFrozen(s) && Object.isFrozen(s.points) && Object.isFrozen(s.points[0])).toBe(true);
    const [back] = normalizeLiquify(structuredClone([s]));
    expect(Object.isFrozen(back)).toBe(true);
    expect(normalizeLiquify([back!])[0]).toBe(back);
  });

  it("never lays a non-finite radius, strength or point", () => {
    const s = makeLiquifyStroke("push", [[0.1, 0.1], [Number.NaN, 0.2], [0.3, 0.1]], Number.NaN, Number.NaN);
    expect(Number.isFinite(s.radius) && Number.isFinite(s.strength)).toBe(true);
    expect(s.points).toEqual([[0.1, 0.1], [0.3, 0.1]]);
  });

  it("lays strokes on the stored grid of 1e-5", () => {
    const s = makeLiquifyStroke("push", [[0.123456789, 0.987654321]], 0.05, 0.5);
    expect(s.points[0]).toEqual([0.12346, 0.98765]);
  });

  it("push moves the content under the brush with the pointer", () => {
    // Source-norm y down: a drag to the right along v = 0.5.
    const f = new LiquifyField(W, H);
    f.apply(push([[0.4, 0.5], [0.45, 0.5]]));
    // At the end point the output samples back where the drag started, so
    // the content from 0.4 now shows at 0.45.
    const [du, dv] = at(f, 0.45, 0.5);
    expect(du).toBeLessThan(-0.04);
    expect(du).toBeGreaterThan(-0.055);
    expect(Math.abs(dv)).toBeLessThan(1e-3);
    // Outside the radius nothing moves.
    expect(at(f, 0.9, 0.5)).toEqual([0, 0]);
  });

  it("bloat samples toward the centre and pinch away from it", () => {
    const b = new LiquifyField(W, H);
    b.apply({ mode: "bloat", points: [[0.5, 0.5]], radius: 0.1, strength: 1 });
    const p = new LiquifyField(W, H);
    p.apply({ mode: "pinch", points: [[0.5, 0.5]], radius: 0.1, strength: 1 });
    // Right of centre: bloat reads further left (magnifies), pinch further right.
    expect(at(b, 0.53, 0.5)[0]).toBeLessThan(0);
    expect(at(p, 0.53, 0.5)[0]).toBeGreaterThan(0);
  });

  it("restore takes a warp back toward none", () => {
    const f = new LiquifyField(W, H);
    f.apply(push([[0.4, 0.5], [0.45, 0.5]]));
    const before = Math.abs(at(f, 0.45, 0.5)[0]);
    // Held in place for about a second and a half: one dab per repeated point.
    f.apply({ mode: "restore", points: Array.from({ length: 40 }, () => [0.45, 0.5] as [number, number]), radius: 0.1, strength: 1 });
    expect(Math.abs(at(f, 0.45, 0.5)[0])).toBeLessThan(before * 0.05);
  });

  it("builds a growing stroke incrementally to the same field as from scratch", () => {
    const first = push([[0.2, 0.3], [0.25, 0.32]], 0.7);
    const pts: [number, number][] = [[0.6, 0.6], [0.62, 0.58], [0.65, 0.55], [0.7, 0.55]];
    const inc = new LiquifyBuilder(W, H);
    // The live stroke as it grows, one point per frame, a fresh object each time.
    for (let n = 1; n <= pts.length; n++) inc.update([first, push(pts.slice(0, n))]);
    const incData = inc.update([first, push(pts)]).field.data.slice();
    const full = new LiquifyBuilder(W, H).update([first, push(pts)]).field.data;
    let worst = 0;
    for (let i = 0; i < full.length; i++) worst = Math.max(worst, Math.abs(full[i]! - incData[i]!));
    expect(worst).toBeLessThan(1e-6);
  });

  const strokesN = (n: number): LiquifyStroke[] => Array.from({ length: n }, (_, i) => ({
    mode: (["push", "bloat", "pinch", "restore"] as const)[i % 4],
    points: [[0.1 + (i % 7) * 0.1, 0.2 + (i % 5) * 0.15], [0.13 + (i % 7) * 0.1, 0.21 + (i % 5) * 0.15], [0.15 + (i % 7) * 0.1, 0.21 + (i % 5) * 0.15]],
    radius: 0.06, strength: 0.8,
  }));
  const worstDiff = (a: Float32Array, b: Float32Array) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i]!)), 0);
  const scratch = (strokes: LiquifyStroke[]) => new LiquifyBuilder(W, H).update(strokes).field.data.slice();

  it("matches a from-scratch build through undo by clones, across checkpoints", () => {
    const all = strokesN(30);
    const bld = new LiquifyBuilder(W, H);
    for (let n = 1; n <= all.length; n++) bld.update(all.slice(0, n));
    // Undo hands back clones; step back past several checkpoints, then forward.
    for (const n of [29, 23, 16, 7, 1, 12, 30]) {
      const got = bld.update(cloneLiquify(all.slice(0, n))).field.data;
      expect(worstDiff(got, scratch(all.slice(0, n)))).toBeLessThan(1e-6);
    }
  });

  it("adopts a finished stroke's field when the next one starts", () => {
    const all = strokesN(3);
    const bld = new LiquifyBuilder(W, H);
    bld.update(all.slice(0, 2));
    // The next stroke appears, a point at a time.
    const next = all[2]!;
    for (let k = 1; k <= next.points.length; k++) bld.update([...all.slice(0, 2), { ...next, points: next.points.slice(0, k) }]);
    expect(worstDiff(bld.update(all).field.data, scratch(all))).toBeLessThan(1e-6);
  });

  it("comes back from an old history step through its checkpoints", () => {
    const all = strokesN(40);
    const bld = new LiquifyBuilder(W, H);
    for (let n = 1; n <= all.length; n++) bld.update(all.slice(0, n));
    // Hover a step far back, then the current one again: both match a
    // from-scratch build, and coming back does not replay all 40.
    expect(worstDiff(bld.update(all.slice(0, 10)).field.data, scratch(all.slice(0, 10)))).toBeLessThan(1e-6);
    const t0 = performance.now();
    const back = bld.update(all).field.data;
    const tBack = performance.now() - t0;
    const t1 = performance.now();
    const fresh = scratch(all);
    const tFresh = performance.now() - t1;
    expect(worstDiff(back, fresh)).toBeLessThan(1e-6);
    expect(tBack).toBeLessThan(tFresh / 2);
  });

  it("keeps its revision when nothing changed, clones included", () => {
    const all = strokesN(10);
    const bld = new LiquifyBuilder(W, H);
    const r1 = bld.update(all).rev;
    expect(bld.update(all).rev).toBe(r1);
    expect(bld.update(cloneLiquify(all)).rev).toBe(r1);
    expect(bld.update([...all, push([[0.5, 0.5], [0.52, 0.5]])]).rev).not.toBe(r1);
  });

  it("rebuilds when a stroke is undone", () => {
    const a = push([[0.2, 0.5], [0.25, 0.5]]), c = push([[0.7, 0.5], [0.75, 0.5]]);
    const bld = new LiquifyBuilder(W, H);
    bld.update([a, c]);
    const back = bld.update([a]).field;
    expect(at(back, 0.75, 0.5)).toEqual([0, 0]);
    expect(at(back, 0.25, 0.5)[0]).toBeLessThan(-0.04);
  });
});
