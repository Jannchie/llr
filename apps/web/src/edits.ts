// The persisted shape of one photo's edit — the live snapshot plus its undo
// history — the two ways it gets trimmed before leaving the browser, and the
// wire form it travels and is stored in (packEdit / unpackEdit).
// Shared by the catalog client (which PUTs it to the API) and the legacy
// IndexedDB reader (which migrates it out).

export type PersistedEdit<S> = {
  snapshot: S;        // current live edit
  history: S[];       // undo/redo stack
  historyIndex: number;
};

// Cap per-image undo history in the persisted payload to keep the record
// bounded; the in-memory history is unaffected.
export const PERSIST_HISTORY_CAP = 50;

// A `fetch(..., { keepalive: true })` — the only request that survives the tab
// closing — is refused above ~64 KB in flight, so the unload flush trims to
// well under that.
export const KEEPALIVE_BUDGET_BYTES = 60_000;

/**
 * Keep at most the newest `cap` history entries. The window drops the oldest
 * entries, but never so many that it excludes the entry the snapshot sits on:
 * a record whose snapshot is outside its own history restores an image with
 * someone else's undo stack.
 */
export function trimEdit<S>(e: PersistedEdit<S>, cap = PERSIST_HISTORY_CAP): PersistedEdit<S> {
  if (!Array.isArray(e.history) || e.history.length <= cap) return e;
  const start = Math.min(e.history.length - cap, Math.max(0, e.historyIndex));
  return {
    snapshot: e.snapshot,
    history: e.history.slice(start, start + cap),
    historyIndex: Math.max(0, e.historyIndex - start),
  };
}

/**
 * `e` with `next` as a new step on top of its current one: the redo tail
 * dropped, trimmed to the cap. `current` is what the photo shows now (its
 * defaults when `e` is null); with `same`, one that is not yet a step of its
 * own history (an edit the history has not caught up with) becomes one first,
 * so undo comes back to it.
 */
export function pushStep<S>(e: PersistedEdit<S> | null, current: S, next: S, same?: (a: S, b: S) => boolean): PersistedEdit<S> {
  const history = e ? e.history.slice(0, e.historyIndex + 1) : [current];
  if (same && !same(history[history.length - 1], current)) history.push(current);
  history.push(next);
  return trimEdit({ snapshot: next, history, historyIndex: history.length - 1 });
}

/**
 * Move `by` steps through `e`'s history (negative: undo), committing an edit
 * made since the last step first, as the editor's undo does. `steps` is how
 * far it moved; 0 when there was nowhere to go.
 */
export function stepEdit<S>(e: PersistedEdit<S>, by: number, same: (a: S, b: S) => boolean): { edit: PersistedEdit<S>; steps: number } {
  const history = e.history.slice();
  let index = e.historyIndex;
  if (!same(history[index], e.snapshot)) {
    history.splice(index + 1, history.length, e.snapshot);
    index = history.length - 1;
  }
  const target = Math.min(history.length - 1, Math.max(0, index + by));
  return { edit: { snapshot: history[target], history, historyIndex: target }, steps: Math.abs(target - index) };
}

/**
 * Shrink an edit until its JSON fits `budget` bytes, dropping history from
 * the oldest end (the same invariant as trimEdit). A snapshot that alone
 * exceeds the budget is returned with just its own history entry — the
 * caller's request may still fail, but nothing smaller would be an edit.
 */
export function fitForKeepalive<S>(e: PersistedEdit<S>, budget = KEEPALIVE_BUDGET_BYTES): PersistedEdit<S> {
  let cap = Math.min(e.history.length, PERSIST_HISTORY_CAP);
  let out = trimEdit(e, cap);
  while (cap > 1 && jsonBytes(packEdit(out)) > budget) {
    // Halve rather than step: each probe serialises the whole record.
    cap = Math.max(1, Math.floor(cap / 2));
    out = trimEdit(e, cap);
  }
  return out;
}

function jsonBytes(v: unknown): number {
  return new TextEncoder().encode(JSON.stringify(v)).length;
}

// ── Wire form ──
//
// Every snapshot carries the whole liquify stroke list. In memory that costs
// nothing (snapshots share the immutable stroke objects), but written out as
// is, each of up to fifty history entries would repeat every stroke: a record
// quadratic in the stroke count. So the record carries each stroke once, in a
// table, and every snapshot lists its strokes as indices into it.

/** An edit as the API stores and returns it. */
export type StoredEdit = {
  snapshot: unknown;
  history: unknown[];
  historyIndex: number;
  /**
   * Every liquify stroke the snapshots use, once. Present only in records
   * written since; in them, each snapshot's `liquify` is a list of indices
   * here. Older records hold the strokes inline and have no table.
   */
  liquify?: unknown[];
};

const isRecord = (v: unknown): v is Record<string, unknown> => v != null && typeof v === "object" && !Array.isArray(v);

/** The record to send: strokes deduplicated by identity into one table. */
export function packEdit<S>(e: PersistedEdit<S>): StoredEdit {
  const table: unknown[] = [];
  const slot = new Map<unknown, number>();
  const pack = (s: unknown): unknown => {
    if (!isRecord(s) || !Array.isArray(s.liquify)) return s;
    return {
      ...s,
      liquify: s.liquify.map((stroke: unknown) => {
        let i = slot.get(stroke);
        if (i === undefined) { i = table.push(stroke) - 1; slot.set(stroke, i); }
        return i;
      }),
    };
  };
  const out: StoredEdit = { snapshot: pack(e.snapshot), history: e.history.map(pack), historyIndex: e.historyIndex };
  if (table.length) out.liquify = table;
  return out;
}

/**
 * A stored record, read back. Each table entry becomes one object that every
 * snapshot using it shares, as they did before it was written, so undo hands
 * the renderer strokes it already knows. A record without a table (written
 * before it existed, or with no strokes) is returned as it was.
 */
export function unpackEdit<S>(r: StoredEdit): PersistedEdit<S> {
  const { liquify: table, ...rest } = r;
  if (!Array.isArray(table)) return rest as PersistedEdit<S>;
  const unpack = (s: unknown): unknown => {
    if (!isRecord(s) || !Array.isArray(s.liquify)) return s;
    // An index the table lacks is dropped, as an unreadable inline stroke is.
    return { ...s, liquify: s.liquify.flatMap((i: unknown) => (typeof i === "number" && isRecord(table[i]) ? [table[i]] : [])) };
  };
  return {
    snapshot: unpack(r.snapshot),
    history: Array.isArray(r.history) ? r.history.map(unpack) : [],
    historyIndex: r.historyIndex,
  } as PersistedEdit<S>;
}
