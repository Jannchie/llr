/**
 * Liquify: brushed geometric warps, as a displacement field the main pass
 * applies to its sampling position before anything else reads it.
 *
 * The shader's chain is displayed point -> u_texXform (crop) -> v_texCoord ->
 * + liquify field -> lensUV -> recorded pixel. The field lives in v_texCoord's
 * space (the lens-corrected source frame), so a warp stays on its subject
 * through any later crop, rotation or flip, and everything downstream of the
 * fetch — masks, lens blur, relight, erase fills — moves with the pixels it
 * warped.
 *
 * A stroke is stored, not the field: the field is rebuilt from the strokes at a
 * fixed resolution per frame shape, so a preview and its export compute the
 * same warp. Each stamp composes onto the field so far (backward mapping): the
 * output point p samples F(p) = p + D(p), and a stamp that wants to sample q(p)
 * instead sets F'(p) = F(q(p)). Strokes are in source-norm (y down) like erase
 * strokes; the field rows are texcoord (y up), as the shader reads them.
 */

export const LIQUIFY_MODES = ["push", "bloat", "pinch", "restore"] as const;
export type LiquifyMode = typeof LIQUIFY_MODES[number];

/** A laid stroke is never edited, only added, removed or replaced, so the
 * edit state shares stroke objects between snapshots and compares them by
 * identity first (sameStroke). */
export type LiquifyStroke = {
  mode: LiquifyMode;
  // Source-norm, y down, lens-corrected frame. For bloat/pinch/restore a
  // point repeated in place is one more dab there — how holding the brush
  // still keeps working (useLiquifyEditor's hold timer).
  points: [number, number][];
  radius: number;             // in units of the frame's long edge
  strength: number;           // 0..1
};

export const LIQUIFY_MAX_STROKES = 256;
export const LIQUIFY_MAX_POINTS = 2048;
/** The field's long edge in cells. The falloff is smooth, so the shader's
 * bilinear read of a coarse field is a smooth warp at any output size. */
const LIQUIFY_GRID = 512;

// Stamp spacing as a fraction of the radius. A push moves the content by one
// step per stamp, and a step well under the radius cannot fold the field.
const PUSH_STEP = 0.08;
const DAB_STEP = 0.25;
// Per dab at full strength: how far bloat/pinch scale toward/away from the
// centre, and how much of the warp restore takes back. Small, because holding
// the brush dabs ~25 times a second.
const DAB_RATE = 0.04;
const RESTORE_RATE = 0.12;
/** Where the falloff (1 - t)^2, t = (d/r)^2, is at half: d = r * this. */
export const LIQUIFY_HALF_RADIUS = Math.sqrt(1 - Math.SQRT1_2);

const MAX_RADIUS = 0.5;
// 1e-5 of the long edge is under a tenth of a pixel on any sensor, and halves
// what a stroke costs in the stored edit.
const q = (x: number): number => Math.round(x * 1e5) / 1e5;

const finitePoint = (p: unknown): p is [number, number] =>
  Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);

// Every stroke this module made or checked: frozen, and within every limit.
// Frozen is what keeps the immutability promise above, and Vue leaves frozen
// objects unproxied, so the renderer and the history compare them by identity.
const known = new WeakSet<LiquifyStroke>();

function seal(s: LiquifyStroke): LiquifyStroke {
  for (const p of s.points) Object.freeze(p);
  Object.freeze(s.points);
  known.add(Object.freeze(s));
  return s;
}

/** A stroke within every limit: what the brush lays and what a stored edit
 * is read back as. Points are rounded, so the live stroke and the one stored
 * are the same numbers. */
export function makeLiquifyStroke(mode: LiquifyMode, points: readonly (readonly [number, number])[], radius: number, strength: number): LiquifyStroke {
  // NaN passes min/max untouched and would poison the whole field.
  const r = Number.isFinite(radius) ? radius : 1e-4, k = Number.isFinite(strength) ? strength : 0;
  return seal({
    mode,
    points: points.slice(0, LIQUIFY_MAX_POINTS).filter(finitePoint).map(([u, v]) => [q(u), q(v)] as [number, number]),
    radius: Math.min(Math.max(r, 1e-4), MAX_RADIUS),
    strength: Math.min(Math.max(k, 0), 1),
  });
}

/**
 * A stored stroke list, read back. A stroke this module already knows is
 * passed through as the same object, unchecked — undo and the history hover
 * then cost nothing per point; a new one within every limit is sealed as it
 * is, one out of bounds rebuilt within them, and one unreadable dropped.
 */
export function normalizeLiquify(stored: readonly LiquifyStroke[]): LiquifyStroke[] {
  return stored.slice(0, LIQUIFY_MAX_STROKES).flatMap(s => {
    if (known.has(s)) return [s];
    if (!s || typeof s !== "object" || !LIQUIFY_MODES.includes(s.mode) || !Array.isArray(s.points)) return [];
    const pts = s.points.filter(finitePoint);
    if (!pts.length || !Number.isFinite(s.radius) || !Number.isFinite(s.strength)) return [];
    const inLimits = pts.length === s.points.length && pts.length <= LIQUIFY_MAX_POINTS
      && s.radius > 0 && s.radius <= MAX_RADIUS && s.strength >= 0 && s.strength <= 1;
    return [inLimits ? seal(s) : makeLiquifyStroke(s.mode, pts, s.radius, s.strength)];
  });
}

/** Whether two stroke lists hold the same strokes. */
export const sameLiquify = (a: readonly LiquifyStroke[], b: readonly LiquifyStroke[]): boolean =>
  a.length === b.length && a.every((s, i) => sameStroke(s, b[i]!));

const enum Kind { Push, Scale, Restore }

/** A displacement field D for a texW x texH frame, in texcoord units, two
 * floats per cell, rows y up, LIQUIFY_GRID cells on the long edge. */
export class LiquifyField {
  readonly w: number;
  readonly h: number;
  readonly data: Float32Array;
  private scratch: Float32Array;
  // Cell -> long-edge units, per axis: distances are isotropic in the frame.
  private readonly ax: number;
  private readonly ay: number;

  constructor(texW: number, texH: number) {
    const L = Math.max(texW, texH, 1);
    this.ax = texW / L;
    this.ay = texH / L;
    this.w = Math.max(2, Math.round(LIQUIFY_GRID * this.ax));
    this.h = Math.max(2, Math.round(LIQUIFY_GRID * this.ay));
    this.data = new Float32Array(this.w * this.h * 2);
    this.scratch = new Float32Array(this.w * this.h * 2);
  }

  /**
   * One stamp centred at texcoord (cu, cv), radius r (long-edge units), weight
   * wgt = (1 - t)^2 inside. Push resamples D at p - wgt*(a, b); scale at
   * c + (p - c)(1 - a*wgt); restore keeps (1 - a*wgt) of D. The remapped reads
   * use the field as it was before the stamp (bilinear over cell centres,
   * clamped at the border — the shader's own read), so only the stamp's box
   * plus the margin a remap may reach is copied first. No allocation: this runs
   * thousands of times per stroke.
   */
  private stamp(kind: Kind, cu: number, cv: number, r: number, a: number, b: number): void {
    const { w, h, ax, ay, data } = this;
    const ru = r / ax, rv = r / ay;
    const x0 = Math.max(0, Math.floor((cu - ru) * w)), x1 = Math.min(w - 1, Math.ceil((cu + ru) * w));
    const y0 = Math.max(0, Math.floor((cv - rv) * h)), y1 = Math.min(h - 1, Math.ceil((cv + rv) * h));
    if (x1 < x0 || y1 < y0) return;
    const src = this.scratch;
    if (kind !== Kind.Restore) {
      // Push reaches |(a, b)| past the box, scale |a| of the radius.
      const reachU = kind === Kind.Push ? Math.abs(a) : Math.abs(a) * ru;
      const reachV = kind === Kind.Push ? Math.abs(b) : Math.abs(a) * rv;
      const mx = Math.ceil(reachU * w) + 2, my = Math.ceil(reachV * h) + 2;
      const cx0 = Math.max(0, x0 - mx), cx1 = Math.min(w - 1, x1 + mx);
      const cy0 = Math.max(0, y0 - my), cy1 = Math.min(h - 1, y1 + my);
      for (let y = cy0; y <= cy1; y++) {
        const o = 2 * (y * w + cx0);
        src.set(data.subarray(o, o + 2 * (cx1 - cx0 + 1)), o);
      }
    }
    const inv = 1 / (r * r);
    for (let y = y0; y <= y1; y++) {
      const v = (y + 0.5) / h;
      const dy = (v - cv) * ay;
      const dy2 = dy * dy * inv;
      if (dy2 >= 1) continue;
      let i = 2 * (y * w + x0);
      for (let x = x0; x <= x1; x++, i += 2) {
        const u = (x + 0.5) / w;
        const dx = (u - cu) * ax;
        const t = dx * dx * inv + dy2;
        if (t >= 1) continue;
        const wgt = (1 - t) * (1 - t);
        if (kind === Kind.Restore) {
          const f = 1 - a * wgt;
          data[i] = data[i]! * f;
          data[i + 1] = data[i + 1]! * f;
          continue;
        }
        let qu: number, qv: number;
        if (kind === Kind.Push) { qu = u - wgt * a; qv = v - wgt * b; }
        else { const f = 1 - a * wgt; qu = cu + (u - cu) * f; qv = cv + (v - cv) * f; }
        // Bilinear read of the pre-stamp field at (qu, qv).
        let gx = qu * w - 0.5, gy = qv * h - 0.5;
        gx = gx < 0 ? 0 : gx > w - 1 ? w - 1 : gx;
        gy = gy < 0 ? 0 : gy > h - 1 ? h - 1 : gy;
        let ix = gx | 0, iy = gy | 0;
        if (ix > w - 2) ix = w - 2;
        if (iy > h - 2) iy = h - 2;
        const fx = gx - ix, fy = gy - iy;
        const j00 = 2 * (iy * w + ix), j01 = j00 + 2 * w;
        const top0 = src[j00]! + (src[j00 + 2]! - src[j00]!) * fx;
        const bot0 = src[j01]! + (src[j01 + 2]! - src[j01]!) * fx;
        const top1 = src[j00 + 1]! + (src[j00 + 3]! - src[j00 + 1]!) * fx;
        const bot1 = src[j01 + 1]! + (src[j01 + 3]! - src[j01 + 1]!) * fx;
        data[i] = qu + top0 + (bot0 - top0) * fy - u;
        data[i + 1] = qv + top1 + (bot1 - top1) * fy - v;
      }
    }
  }

  /** Apply points [from, to) of a stroke; `from` > 0 continues one applied up to there. */
  apply(s: LiquifyStroke, from = 0, to = s.points.length): void {
    // Within limits by construction (makeLiquifyStroke / normalizeLiquify).
    const r = s.radius, k = s.strength;
    if (k <= 0) return;
    const pts = s.points;
    if (s.mode === "push") {
      // Each segment in steps short against the radius; the content under the
      // brush follows the step by `k` of its length.
      for (let i = Math.max(1, from); i < to; i++) {
        const au = pts[i - 1]![0], av = 1 - pts[i - 1]![1], bu = pts[i]![0], bv = 1 - pts[i]![1];
        const len = Math.hypot((bu - au) * this.ax, (bv - av) * this.ay);
        if (len === 0) continue;
        const n = Math.ceil(len / (r * PUSH_STEP));
        const du = ((bu - au) / n) * k, dv = ((bv - av) / n) * k;
        for (let j = 1; j <= n; j++) this.stamp(Kind.Push, au + ((bu - au) * j) / n, av + ((bv - av) * j) / n, r, du, dv);
      }
      return;
    }
    // Dabs: one per point held in place, and along a moved segment a radius
    // fraction apart.
    const kind = s.mode === "restore" ? Kind.Restore : Kind.Scale;
    const rate = s.mode === "restore" ? RESTORE_RATE * k : (s.mode === "bloat" ? 1 : -1) * DAB_RATE * k;
    for (let i = from; i < to; i++) {
      const bu = pts[i]![0], bv = 1 - pts[i]![1];
      if (i === 0) { this.stamp(kind, bu, bv, r, rate, 0); continue; }
      const au = pts[i - 1]![0], av = 1 - pts[i - 1]![1];
      const len = Math.hypot((bu - au) * this.ax, (bv - av) * this.ay);
      const n = Math.max(1, Math.ceil(len / (r * DAB_STEP)));
      for (let j = 1; j <= n; j++) this.stamp(kind, au + ((bu - au) * j) / n, av + ((bv - av) * j) / n, r, rate, 0);
    }
  }
}

// Checkpoints: one after each of the last few strokes, so undoing one replays
// at most the stroke before it, and a sparse one every CHECKPOINT_EVERY
// strokes, so an old history step is never far from one. ~1.4 MB each.
const RECENT_KEPT = 4;
const CHECKPOINT_EVERY = 8;
const SPARSE_KEPT = 8;

type Checkpoint = { strokes: readonly LiquifyStroke[]; data: Float32Array };
const isSparse = (c: Checkpoint): boolean => c.strokes.length % CHECKPOINT_EVERY === 0;

/**
 * The field for a list of strokes on one frame shape, rebuilt incrementally.
 * Strokes compare by identity, then content (a stored edit read back hands
 * over new objects), and:
 *
 *   - the stroke under the pointer growing by a point applies that segment;
 *   - a new stroke starting adopts the finished one's field as the base
 *     instead of applying it a second time;
 *   - any other list starts from the longest checkpoint whose strokes it
 *     begins with, so an undo, a history jump, or hovering an old step and
 *     coming back replays only the strokes past one.
 *
 * `rev` moves only when the field's data did, so a caller uploads on change.
 * The list must not be empty: no strokes is no field.
 */
export class LiquifyBuilder {
  private readonly base: LiquifyField;          // every applied stroke
  private readonly field: LiquifyField;         // base + the tail stroke
  private applied: LiquifyStroke[] = [];        // the strokes in `base`
  private checkpoints: Checkpoint[] = [];       // most recently used last
  // The stroke in `field` past `base`. A stroke never grows in place — the
  // live one is a new object per point — so all of its points are applied.
  private tail: LiquifyStroke | null = null;
  private rev = 0;

  constructor(texW: number, texH: number) {
    this.base = new LiquifyField(texW, texH);
    this.field = new LiquifyField(texW, texH);
  }

  /** The field for a non-empty `strokes`, and its revision. */
  update(strokes: readonly LiquifyStroke[]): { field: LiquifyField; rev: number } {
    const { base, field } = this;
    const headLen = strokes.length - 1, last = strokes[headLen]!;

    // How much of `applied` the head keeps. An equal copy takes the
    // original's place, so the next frame matches it by identity.
    let keep = 0;
    while (keep < this.applied.length && keep < headLen && sameStroke(this.applied[keep]!, strokes[keep]!)) {
      this.applied[keep] = strokes[keep]!;
      keep++;
    }

    // The finished tail is the next head stroke: its field becomes the base
    // (no new data — the field already held it).
    const t = this.tail;
    if (t && keep === this.applied.length && keep === headLen - 1 && sameStroke(t, strokes[keep]!)) {
      base.data.set(field.data);
      this.push(strokes[keep]!);
      keep++;
    }

    // Past a checkpoint that `applied` does not reach, or behind where it went
    // wrong: start from the longest checkpoint the head begins with.
    const cp = this.bestCheckpoint(strokes, headLen);
    const cpLen = cp?.strokes.length ?? 0;
    let rebased = keep < this.applied.length || cpLen > keep;
    if (rebased) {
      if (cp) base.data.set(cp.data); else base.data.fill(0);
      this.applied = strokes.slice(0, cpLen);
    }
    if (this.applied.length < headLen) rebased = true;
    for (let i = this.applied.length; i < headLen; i++) {
      base.apply(strokes[i]!);
      this.push(strokes[i]!);
    }

    const tl = rebased ? null : this.tail;
    const n = tl?.points.length ?? 0;
    if (tl && sameStroke(tl, last, n)) {
      if (n < last.points.length) { field.apply(last, n); this.rev++; }
    } else {
      field.data.set(base.data);
      field.apply(last);
      this.rev++;
    }
    this.tail = last;
    return { field, rev: this.rev };
  }

  /** The longest checkpoint whose strokes the first `limit` of `strokes` begin with. */
  private bestCheckpoint(strokes: readonly LiquifyStroke[], limit: number): Checkpoint | null {
    let best: Checkpoint | null = null;
    for (const c of this.checkpoints) {
      const n = c.strokes.length;
      if (n > limit || n <= (best?.strokes.length ?? 0)) continue;
      if (c.strokes.every((s, i) => sameStroke(s, strokes[i]!))) best = c;
    }
    if (best) this.touch(best);
    return best;
  }

  private push(s: LiquifyStroke): void {
    this.applied.push(s);
    const n = this.applied.length;
    // Already held (the same strokes, reached again): just mark it used.
    const have = this.checkpoints.find(c => c.strokes.length === n && c.strokes.every((x, i) => x === this.applied[i]));
    if (have) { this.touch(have); return; }
    const c: Checkpoint = { strokes: this.applied.slice(), data: this.base.data.slice() };
    this.checkpoints.push(c);
    // Least recently used first: drop the oldest of the kind that is over.
    const sparse = isSparse(c);
    const ofKind = this.checkpoints.filter(x => isSparse(x) === sparse);
    if (ofKind.length > (sparse ? SPARSE_KEPT : RECENT_KEPT)) this.checkpoints.splice(this.checkpoints.indexOf(ofKind[0]!), 1);
  }

  private touch(c: Checkpoint): void {
    const i = this.checkpoints.indexOf(c);
    if (i >= 0 && i < this.checkpoints.length - 1) { this.checkpoints.splice(i, 1); this.checkpoints.push(c); }
  }
}

/** Same stroke settings, and the same first `n` points (all of them by default,
 * which then must be all of `b`'s too). */
export function sameStroke(a: LiquifyStroke, b: LiquifyStroke, n?: number): boolean {
  if (a === b) return true;
  if (a.mode !== b.mode || a.radius !== b.radius || a.strength !== b.strength) return false;
  const len = n ?? a.points.length;
  if (n === undefined && b.points.length !== len) return false;
  if (a.points.length < len || b.points.length < len) return false;
  for (let i = 0; i < len; i++) {
    if (a.points[i]![0] !== b.points[i]![0] || a.points[i]![1] !== b.points[i]![1]) return false;
  }
  return true;
}
