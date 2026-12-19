import { afterEach, describe, expect, it, vi } from "vitest";

import { fitForKeepalive, KEEPALIVE_BUDGET_BYTES, packEdit, trimEdit, unpackEdit, type PersistedEdit, type StoredEdit } from "../edits";
import { makeLiquifyStroke, type LiquifyStroke } from "../rendering/liquify";
import { defaultSnapshot, normalizeSnapshot, type NormalizedSnapshot } from "../snapshot";

function edit(n: number, index = n - 1, pad = 0): PersistedEdit<{ i: number; pad: string }> {
  const history = Array.from({ length: n }, (_, i) => ({ i, pad: "x".repeat(pad) }));
  return { snapshot: history[index], history, historyIndex: index };
}

describe("trimEdit", () => {
  it("returns the record untouched when it fits", () => {
    const e = edit(10);
    expect(trimEdit(e, 10)).toBe(e);
  });

  it("keeps the newest entries and re-bases the index", () => {
    const out = trimEdit(edit(100), 50);
    expect(out.history).toHaveLength(50);
    expect(out.history[0].i).toBe(50);
    expect(out.historyIndex).toBe(49);
  });

  it("never drops the entry the snapshot sits on", () => {
    // Undone back to entry 3 of 100: the window must start at 3, not 50.
    const out = trimEdit(edit(100, 3), 50);
    expect(out.history[0].i).toBe(3);
    expect(out.historyIndex).toBe(0);
    expect(out.history[out.historyIndex]).toEqual(out.snapshot);
  });
});

describe("fitForKeepalive", () => {
  it("drops history until the JSON fits the budget", () => {
    const e = edit(40, 39, 1000); // ~40 KB of history
    const out = fitForKeepalive(e, 10_000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(10_000);
    expect(out.history[out.historyIndex]).toEqual(out.snapshot);
    expect(out.history.length).toBeGreaterThan(0);
  });

  it("bottoms out at the snapshot's own entry", () => {
    const e = edit(4, 3, 5000);
    const out = fitForKeepalive(e, 100);
    expect(out.history).toHaveLength(1);
    expect(out.historyIndex).toBe(0);
    expect(out.history[0]).toEqual(out.snapshot);
  });
});

// ── Wire form ──

type Snap = NormalizedSnapshot;

/** `n` committed strokes of `points` points each: history entry k holds the first k. */
function brushed(n: number, points = 200): PersistedEdit<Snap> {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const base = defaultSnapshot("a.arw");
  const history: Snap[] = [base];
  let strokes: LiquifyStroke[] = [];
  for (let i = 0; i < n; i++) {
    const p = Array.from({ length: points }, () => [rnd(), rnd()] as [number, number]);
    strokes = [...strokes, makeLiquifyStroke(i % 2 ? "bloat" : "push", p, 0.05, 0.5)];
    history.push({ ...base, liquify: strokes });
  }
  return { snapshot: history.at(-1)!, history, historyIndex: history.length - 1 };
}

const wire = (e: PersistedEdit<Snap>): StoredEdit => JSON.parse(JSON.stringify(packEdit(trimEdit(e)))) as StoredEdit;
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

describe("packEdit / unpackEdit", () => {
  it("stores each stroke once, however many snapshots hold it", () => {
    const stored = wire(brushed(100));
    expect(stored.liquify).toHaveLength(100);
    expect((stored.history.at(-1) as { liquify: number[] }).liquify).toEqual(Array.from({ length: 100 }, (_, i) => i));
    // The strokes once, plus per entry only its other fields and an index
    // per stroke. Inline, each of the 50 kept entries would repeat up to all
    // 100 strokes (~14 MB here).
    const perEntry = bytes(defaultSnapshot("a.arw")) + 100 * 4;
    expect(bytes(stored) - bytes(stored.liquify)).toBeLessThan(stored.history.length * perEntry);
  });

  it("only writes the strokes the kept history uses", () => {
    const e = brushed(60);
    e.history.push({ ...e.snapshot, liquify: [] });   // cleared
    e.historyIndex = e.history.length - 1;
    e.snapshot = e.history.at(-1)!;
    const stored = packEdit({ ...e, history: e.history.slice(-1), historyIndex: 0 });
    expect(stored.liquify).toBeUndefined();
  });

  it("reads back the same history, with strokes shared between snapshots again", () => {
    const e = trimEdit(brushed(30));
    const back = unpackEdit<Snap>(wire(e));
    expect(back).toEqual(e);
    const [first] = back.history.at(-1)!.liquify;
    for (const s of back.history.slice(1)) expect(s.liquify[0]).toBe(first);
    expect(back.snapshot.liquify[0]).toBe(first);
    // normalizeSnapshot passes valid strokes through by identity, so the
    // restored undo stack hands the renderer strokes it already knows.
    const read = normalizeSnapshot(back.history[5]).liquify[0];
    expect(read).toBe(normalizeSnapshot(back.snapshot).liquify[0]);
    expect(Object.isFrozen(read)).toBe(true);
  });

  it("reads a record stored before the table existed exactly as before", () => {
    const old = JSON.parse(JSON.stringify(trimEdit(brushed(3)))) as PersistedEdit<Snap>;
    const before = JSON.parse(JSON.stringify(old));
    const back = unpackEdit<Snap>(old as unknown as StoredEdit);
    expect(back).toEqual(before);
    expect(normalizeSnapshot(back.snapshot).liquify).toEqual(before.snapshot.liquify);
  });

  it("reads records that predate liquify, and drops indices the table lacks", () => {
    const plain = { snapshot: { exposure: 1 }, history: [{ exposure: 1 }], historyIndex: 0 };
    expect(unpackEdit(plain)).toEqual(plain);
    expect(packEdit(plain)).toEqual(plain);
    const stroke = { mode: "push", points: [[0.5, 0.5]], radius: 0.1, strength: 1 };
    const torn = { snapshot: { liquify: [0, 3, "x"] }, history: [{ liquify: [0, 3, "x"] }], historyIndex: 0, liquify: [stroke] };
    expect((unpackEdit<{ liquify: unknown[] }>(torn).snapshot).liquify).toEqual([stroke]);
  });

  it("lets the keepalive flush keep history a brushed edit used to lose", () => {
    const e = brushed(4, 100);
    const out = fitForKeepalive(e);
    expect(bytes(packEdit(out))).toBeLessThanOrEqual(KEEPALIVE_BUDGET_BYTES);
    expect(out.history).toHaveLength(e.history.length);
  });
});

describe("putEdit / getEdit", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("survives a reload with its undo history and shared strokes", async () => {
    let stored: Record<string, unknown> = {};
    let base: unknown;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        ({ baseRevision: base, ...stored } = JSON.parse(init.body as string) as Record<string, unknown>);
        return new Response('{"ok":true,"revision":42}');
      }
      return new Response(JSON.stringify({ edit: { ...stored, updatedAt: 42 } }));
    });
    const { getEdit, putEdit } = await import("../catalog-api");
    const e = brushed(100);
    e.historyIndex = 70;   // undone part of the way
    e.snapshot = e.history[70];
    expect(await putEdit("p", trimEdit(e), 7)).toBe(42);
    expect(base).toBe(7);
    const { edit, revision } = await getEdit<Snap>("p");
    expect(revision).toBe(42);
    const back = edit!;
    expect(back).toEqual(trimEdit(e));
    expect(back.history[back.historyIndex]).toEqual(back.snapshot);
    expect(back.history.at(-1)!.liquify[0]).toBe(back.history[1].liquify[0]);
  });
});
