// Photo edits, changed here rather than in a browser: what set_edit, a recipe
// or an undo does to a photo's stored edit. What an edit *means* is not
// written twice — it is the web app's own editCore.ts, loaded at run time
// (tsx runs the TypeScript as it is; the app's modules are plain functions
// over plain data). This file owns only the record around it: the undo
// history, one change at a time per photo, the frame each photo's decode
// reports, and telling the open tabs.
import { fileURLToPath, pathToFileURL } from "node:url";

import { CatalogError, type Catalog, type PhotoRow } from "./catalog.js";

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
  describeChanges(s: Snapshot, f: Frame): unknown;
  assistantEditOf(s: Snapshot, args: unknown, f: Frame): Snapshot;
  diffEdit(before: Snapshot, after: Snapshot, f?: Frame | null): Changes;
  maskAt(s: Snapshot, index?: unknown): { id: string } | null;
  extractRecipe(s: Snapshot, sections?: readonly string[]): RecipeData;
  applyRecipe(s: Snapshot, r: RecipeData): Snapshot;
  parseSavedRecipes(raw: unknown): SavedRecipe[];
  packEdit(e: PersistedEdit): { snapshot: unknown; history: unknown[]; historyIndex: number; liquify?: unknown[] };
  unpackEdit(r: unknown): PersistedEdit;
  trimEdit(e: PersistedEdit): PersistedEdit;
  pushStep(e: PersistedEdit | null, current: Snapshot, next: Snapshot, same?: (a: Snapshot, b: Snapshot) => boolean): PersistedEdit;
  stepEdit(e: PersistedEdit, by: number, same: (a: Snapshot, b: Snapshot) => boolean): { edit: PersistedEdit; steps: number };
  sameSnapshot(a: Snapshot, b: Snapshot): boolean;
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

  /**
   * The photo's current edit; its defaults when it has none. A change to the
   * photo already under way lands first: a render a client sent alongside its
   * set_edit sees the edit it just asked for, not the one before.
   */
  async snapshot(photo: PhotoRow): Promise<Snapshot> {
    await this.locks.get(photo.id)?.catch(() => {});
    return (await this.load(photo)).current;
  }

  /** The photo's current edit and frame. */
  async read(photo: PhotoRow): Promise<{ snapshot: Snapshot; frame: Frame }> {
    const snapshot = await this.snapshot(photo);
    return { snapshot, frame: await this.frame(photo, snapshot) };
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
    return b ? b[which] : this.snapshot(photo);
  }

  /** Change the photo's edit: one new history step, saved, the tabs told. Returns what changed. */
  mutate(photo: PhotoRow, next: (current: Snapshot, frame: Frame, c: EditCore) => Snapshot): Promise<{ changed: Changes; snapshot: Snapshot }> {
    return this.change(photo, async ({ c, e, current, same }) => {
      const frame = await this.frame(photo, current);
      const after = c.normalizeSnapshot(next(current, frame, c));
      const changed = c.diffEdit(current, after, frame);
      return { result: { changed, snapshot: after }, edit: Object.keys(changed).length ? c.pushStep(e, current, after, same) : null };
    });
  }

  /** Move `by` steps through the photo's history (negative: undo). */
  step(photo: PhotoRow, by: number): Promise<{ steps: number; changed: Changes }> {
    return this.change(photo, async ({ c, e, current, same }) => {
      if (!e) return { result: { steps: 0, changed: {} }, edit: null };
      const { edit, steps } = c.stepEdit(e, by, same);
      if (!steps) return { result: { steps: 0, changed: {} }, edit: null };
      const snapshot = c.normalizeSnapshot(edit.snapshot);
      const changed = c.diffEdit(current, snapshot, await this.frame(photo, snapshot));
      return { result: { steps, changed }, edit: { ...edit, snapshot } };
    });
  }

  // ── Saved recipes: the library's, not one browser's ──

  async recipes(): Promise<SavedRecipe[]> {
    let raw: unknown = [];
    try { raw = JSON.parse(this.catalog.get(RECIPES_KEY) ?? "[]"); } catch { /* none */ }
    return (await this.core()).parseSavedRecipes(raw);
  }

  /** Store `list` (whatever of it is a valid recipe); returns what was stored. */
  async setRecipes(list: unknown): Promise<SavedRecipe[]> {
    const valid = (await this.core()).parseSavedRecipes(list);
    this.catalog.set(RECIPES_KEY, JSON.stringify(valid));
    this.hooks.recipesChanged();
    return valid;
  }

  private async load(photo: PhotoRow) {
    const c = await this.core();
    const stored = this.catalog.getEdit(photo.id);
    const e = stored ? c.unpackEdit(stored) : null;
    const current = c.normalizeSnapshot(e?.snapshot ?? c.defaultSnapshot(photo.name));
    if (!this.baselines.has(photo.id)) this.baselines.set(photo.id, { first: current, previous: current });
    return { c, e, current, revision: stored?.updatedAt ?? 0 };
  }

  // One read-modify-write of the photo's record: `run` says what the record
  // becomes (null: unchanged), and compare's "previous" moves to what it was.
  // The write is conditional on the revision read (catalog.putEdit): a tab's
  // save that landed in between makes it read and run again, on top of that
  // save, rather than write over it.
  private change<T>(photo: PhotoRow, run: (x: { c: EditCore; e: PersistedEdit | null; current: Snapshot; same: (a: Snapshot, b: Snapshot) => boolean }) => Promise<{ result: T; edit: PersistedEdit | null }>): Promise<T> {
    return this.locked(photo.id, async () => {
      for (let attempt = 1; ; attempt += 1) {
        const { c, e, current, revision } = await this.load(photo);
        const same = (a: Snapshot, b: Snapshot) => c.sameSnapshot(c.normalizeSnapshot(a), c.normalizeSnapshot(b));
        const { result, edit } = await run({ c, e, current, same });
        if (!edit) return result;
        try {
          this.catalog.putEdit(photo.id, c.packEdit(c.trimEdit(edit)) as never, { base: revision });
        } catch (error) {
          if (error instanceof CatalogError && error.status === 409 && attempt < 5) continue;
          throw error;
        }
        this.baselines.set(photo.id, { first: this.baselines.get(photo.id)?.first ?? current, previous: current });
        this.hooks.changed(photo.id);
        return result;
      }
    });
  }

  private locked<T>(id: string, run: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    this.locks.set(id, next);
    void next.finally(() => { if (this.locks.get(id) === next) this.locks.delete(id); }).catch(() => {});
    return next;
  }
}
