// Photo edits, changed here rather than in a browser: what set_edit, a recipe
// or an undo does to a photo's stored edit. What an edit *means* is not
// written twice — it is the web app's own editCore.ts, loaded at run time
// (tsx runs the TypeScript as it is; the app's modules are plain functions
// over plain data). This file owns only the record around it: the undo
// history, one change at a time per photo, the frame each photo's decode
// reports, and telling the open tabs.
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Catalog, PhotoRow } from "./catalog.js";

/** A snapshot as editCore reads and writes it; opaque here. */
export type Snapshot = Record<string, unknown> & { masks?: { id: string }[]; profile?: string; dcp?: string };
/** What a decode says about a photo (editCore's AssistantFrame); opaque here. */
export type Frame = Record<string, unknown>;
export type FrameMeta = { width: number; height: number; fullWidth: number | null; fullHeight: number | null; colorProfile: unknown };
type Changes = Record<string, { from: unknown; to: unknown }>;
type PersistedEdit = { snapshot: Snapshot; history: Snapshot[]; historyIndex: number };
type RecipeData = { sections: string[] } & Record<string, unknown>;

/** The part of apps/web/src/editCore.ts this side calls. */
export type EditCore = {
  defaultSnapshot(name?: string): Snapshot;
  normalizeSnapshot(s: unknown): Snapshot;
  frameFromMeta(meta: FrameMeta, name: string | undefined): Frame;
  describeSnapshot(s: Snapshot, f: Frame): unknown;
  assistantEditOf(s: Snapshot, args: unknown, f: Frame): Snapshot;
  diffEdit(before: Snapshot, after: Snapshot, f?: Frame | null): Changes;
  maskAt(s: Snapshot, index?: unknown): { id: string } | null;
  extractRecipe(s: Snapshot, sections?: readonly string[]): RecipeData;
  applyRecipe(s: Snapshot, r: RecipeData): Snapshot;
  packEdit(e: PersistedEdit): { snapshot: unknown; history: unknown[]; historyIndex: number; liquify?: unknown[] };
  unpackEdit(r: unknown): PersistedEdit;
  trimEdit(e: PersistedEdit): PersistedEdit;
  RECIPE_SECTIONS: readonly string[];
  DEFAULT_SECTIONS: readonly string[];
  SET_EDIT_SCHEMA: Record<string, unknown>;
  REGION_SCHEMA: Record<string, unknown>;
};

const CORE_URL = pathToFileURL(fileURLToPath(new URL("../../web/src/editCore.ts", import.meta.url))).href;
let core: Promise<EditCore> | null = null;
export function loadEditCore(): Promise<EditCore> {
  core ??= import(CORE_URL) as Promise<EditCore>;
  return core;
}

export type SavedRecipe = { name: string; data: RecipeData };
const RECIPES_KEY = "recipes";

export type EditServiceHooks = {
  /** Ask the open tabs that hold `id` to save what they have not yet, before it is read. */
  beforeChange: (id: string) => Promise<void>;
  /** The stored edit of `id` changed; the tabs reload it. */
  changed: (id: string) => void;
  /** The saved recipes changed. */
  recipesChanged: () => void;
  /** Decode `photo` small enough to read its frame from (the worker's render-linear meta). */
  probe: (photo: PhotoRow, snapshot: Snapshot) => Promise<FrameMeta>;
};

export class EditService {
  // One change at a time per photo: a read-modify-write of the record.
  private readonly locks = new Map<string, Promise<unknown>>();
  // A photo's frame per (profile, DCP): the decode's answer does not change.
  private readonly frames = new Map<string, Frame>();
  // compare's "before"s, per photo: as first seen here, and before the last change.
  private readonly baselines = new Map<string, { first: Snapshot; previous: Snapshot }>();

  constructor(private readonly catalog: Catalog, private readonly hooks: EditServiceHooks) {}

  core(): Promise<EditCore> {
    return loadEditCore();
  }

  /** The photo's current edit (its defaults when it has none) and frame. */
  async read(photo: PhotoRow): Promise<{ snapshot: Snapshot; frame: Frame }> {
    const c = await this.core();
    const stored = this.catalog.getEdit(photo.id);
    const snapshot = c.normalizeSnapshot(stored ? c.unpackEdit(stored).snapshot : c.defaultSnapshot(photo.name));
    const frame = await this.frame(photo, snapshot);
    if (!this.baselines.has(photo.id)) this.baselines.set(photo.id, { first: snapshot, previous: snapshot });
    return { snapshot, frame };
  }

  async frame(photo: PhotoRow, snapshot: Snapshot): Promise<Frame> {
    const key = `${photo.id}|${snapshot.profile ?? ""}|${snapshot.dcp ?? ""}`;
    const known = this.frames.get(key);
    if (known) return known;
    const stored = this.catalog.get(`frame:${key}`);
    let meta: FrameMeta | null = null;
    if (stored) {
      try { meta = JSON.parse(stored) as FrameMeta; } catch { meta = null; }
    }
    if (!meta) {
      meta = await this.hooks.probe(photo, snapshot);
      this.catalog.set(`frame:${key}`, JSON.stringify(meta));
    }
    const frame = (await this.core()).frameFromMeta(meta, photo.name);
    this.frames.set(key, frame);
    return frame;
  }

  /** The "before" compare names: `previous` (before the last change here), `first` (as first seen here) or `original` (no edit). */
  async baseline(photo: PhotoRow, which: "previous" | "first" | "original"): Promise<Snapshot> {
    const c = await this.core();
    if (which === "original") return c.normalizeSnapshot(c.defaultSnapshot(photo.name));
    const b = this.baselines.get(photo.id);
    return b ? b[which] : (await this.read(photo)).snapshot;
  }

  /** Change the photo's edit: one new history step, saved, the tabs told. Returns what changed. */
  mutate(photo: PhotoRow, next: (current: Snapshot, frame: Frame, c: EditCore) => Snapshot): Promise<{ changed: Changes; snapshot: Snapshot }> {
    return this.locked(photo.id, async () => {
      await this.hooks.beforeChange(photo.id);
      const c = await this.core();
      const stored = this.catalog.getEdit(photo.id);
      const e = stored ? c.unpackEdit(stored) : null;
      const current = c.normalizeSnapshot(e?.snapshot ?? c.defaultSnapshot(photo.name));
      const frame = await this.frame(photo, current);
      const after = c.normalizeSnapshot(next(current, frame, c));
      const changed = c.diffEdit(current, after, frame);
      if (!Object.keys(changed).length) return { changed, snapshot: current };
      // As the browser does it (useCatalog.updateEdits): drop the redo tail,
      // and an edit not yet a step of its own history becomes one first.
      const base = e ? e.history.slice(0, e.historyIndex + 1) : [current];
      if (!sameJson(base[base.length - 1], current)) base.push(current);
      const history = [...base, after];
      this.write(photo.id, c, { snapshot: after, history, historyIndex: history.length - 1 });
      const b = this.baselines.get(photo.id);
      this.baselines.set(photo.id, { first: b?.first ?? current, previous: current });
      return { changed, snapshot: after };
    });
  }

  /** Move `by` steps through the photo's history (negative: undo). */
  step(photo: PhotoRow, by: number): Promise<{ steps: number; changed: Changes }> {
    return this.locked(photo.id, async () => {
      await this.hooks.beforeChange(photo.id);
      const c = await this.core();
      const stored = this.catalog.getEdit(photo.id);
      if (!stored) return { steps: 0, changed: {} };
      const e = c.unpackEdit(stored);
      const current = c.normalizeSnapshot(e.snapshot);
      const history = e.history.slice();
      let index = e.historyIndex;
      // An edit made since the last step is committed first, as useHistory's undo does.
      if (!sameJson(c.normalizeSnapshot(history[index]), current)) {
        history.splice(index + 1, history.length, current);
        index = history.length - 1;
      }
      const target = Math.min(history.length - 1, Math.max(0, index + by));
      const steps = Math.abs(target - index);
      if (!steps) return { steps: 0, changed: {} };
      const snapshot = c.normalizeSnapshot(history[target]);
      this.write(photo.id, c, { snapshot, history, historyIndex: target });
      const frame = await this.frame(photo, snapshot);
      const b = this.baselines.get(photo.id);
      this.baselines.set(photo.id, { first: b?.first ?? current, previous: current });
      return { steps, changed: c.diffEdit(current, snapshot, frame) };
    });
  }

  // ── Saved recipes: the library's, not one browser's ──

  recipes(): SavedRecipe[] {
    try {
      const list = JSON.parse(this.catalog.get(RECIPES_KEY) ?? "[]") as unknown;
      return Array.isArray(list) ? list.filter(isSavedRecipe) : [];
    } catch {
      return [];
    }
  }

  setRecipes(list: SavedRecipe[]): void {
    this.catalog.set(RECIPES_KEY, JSON.stringify(list.filter(isSavedRecipe)));
    this.hooks.recipesChanged();
  }

  private write(id: string, c: EditCore, e: PersistedEdit): void {
    this.catalog.putEdit(id, c.packEdit(c.trimEdit(e)) as never);
    this.hooks.changed(id);
  }

  private locked<T>(id: string, run: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    this.locks.set(id, next);
    void next.finally(() => { if (this.locks.get(id) === next) this.locks.delete(id); }).catch(() => {});
    return next;
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isSavedRecipe(v: unknown): v is SavedRecipe {
  const r = v as SavedRecipe | null;
  return !!r && typeof r.name === "string" && !!r.name.trim() && !!r.data && typeof r.data === "object" && Array.isArray(r.data.sections);
}
