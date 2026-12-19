/**
 * The photo catalog: every folder, photo, and per-photo edit the user has, in
 * one SQLite file under the cache root. It is the single source of truth the
 * browser reads from — the browser keeps only what is on screen, so a library
 * of thousands costs it nothing until a folder is opened, and two tabs (or a
 * cleared browser profile) cannot disagree about what is in the library.
 *
 * The only module that touches `node:sqlite`. Everything here is synchronous:
 * the database is local, each call is one indexed statement, and the HTTP
 * layer is the only caller. Files themselves (the copied source, its
 * previews, the worker's decode cache) stay in `sessions/<photo id>/`; this
 * module never touches the filesystem beyond opening its own database.
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";

// Every library has one root folder, the drop target when nothing else is
// chosen; it cannot be renamed, moved or deleted.
export const ROOT_FOLDER_ID = 1;

export type ThumbState = "pending" | "ready" | "failed";

export type PhotoRow = {
  id: string;
  folderId: number;
  name: string;
  ext: string;
  size: number;
  importedAt: number;
  /**
   * The file's own modification time — the original's mtime as the import saw
   * it, for a file that arrived without one the time it was imported. Distinct
   * from `importedAt` for a photo whose file was last touched before it was
   * brought in, which is what a user means by "modified".
   */
  modifiedAt: number;
  width: number | null;
  height: number | null;
  orientation: number | null;
  capturedAt: string | null;
  make: string | null;
  model: string | null;
  lens: string | null;
  iso: number | null;
  exposure: number | null;
  fnumber: number | null;
  focal: number | null;
  thumbState: ThumbState;
  /**
   * When the client last uploaded a rendering of the photo's edit (the small
   * `edited.jpg` beside the camera's thumbnail), or null if it never has. It
   * doubles as the preview's version: its URL carries it, so the image can be
   * cached for good and still change.
   */
  previewAt: number | null;
};

export type PhotoMeta = Partial<Pick<PhotoRow,
  "width" | "height" | "orientation" | "capturedAt" | "make" | "model" | "lens" | "iso" | "exposure" | "fnumber" | "focal">>;

export type FolderRow = {
  id: number;
  parentId: number | null;
  name: string;
  /** Photos directly in this folder (subtree totals are the client's sum). */
  count: number;
};

export type EditRecord = {
  snapshot: unknown;
  history: unknown[];
  historyIndex: number;
  /**
   * The liquify strokes the snapshots share, each once; the snapshots refer to
   * them by index (the web app's edits.ts packEdit). Absent in records that
   * hold their strokes inline, as every record before schema 4 does.
   */
  liquify?: unknown[];
  updatedAt: number;
};

export class CatalogError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const SCHEMA_VERSION = 4;

const SCHEMA = `
CREATE TABLE folders (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  UNIQUE(parent_id, name)
);
CREATE TABLE photos (
  id TEXT PRIMARY KEY,
  folder_id INTEGER NOT NULL REFERENCES folders(id),
  name TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  imported_at INTEGER NOT NULL,
  modified_at INTEGER,
  width INTEGER,
  height INTEGER,
  orientation INTEGER,
  captured_at TEXT,
  make TEXT,
  model TEXT,
  lens TEXT,
  iso REAL,
  exposure REAL,
  fnumber REAL,
  focal REAL,
  thumb_state TEXT NOT NULL DEFAULT 'pending',
  preview_at INTEGER
);
CREATE INDEX photos_folder ON photos(folder_id);
CREATE TABLE edits (
  photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
  snapshot TEXT NOT NULL,
  history TEXT NOT NULL,
  history_index INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  liquify TEXT
);
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const PHOTO_COLUMNS = `id, folder_id, name, ext, size, imported_at, modified_at, width, height, orientation,
  captured_at, make, model, lens, iso, exposure, fnumber, focal, thumb_state, preview_at`;

// Chronological where the shot has a capture time, import order for the rest
// (a screenshot, a file with no EXIF) — those sort last rather than by an
// accidental name order.
const PHOTO_ORDER = `ORDER BY captured_at IS NULL, captured_at, imported_at, name COLLATE NOCASE`;

type Row = Record<string, SQLOutputValue>;

function num(v: SQLOutputValue): number | null {
  return typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : null;
}

function str(v: SQLOutputValue): string | null {
  return typeof v === "string" ? v : null;
}

function toPhoto(r: Row): PhotoRow {
  return {
    id: str(r.id) ?? "",
    folderId: num(r.folder_id) ?? ROOT_FOLDER_ID,
    name: str(r.name) ?? "",
    ext: str(r.ext) ?? "",
    size: num(r.size) ?? 0,
    importedAt: num(r.imported_at) ?? 0,
    modifiedAt: num(r.modified_at) ?? num(r.imported_at) ?? 0,
    width: num(r.width),
    height: num(r.height),
    orientation: num(r.orientation),
    capturedAt: str(r.captured_at),
    make: str(r.make),
    model: str(r.model),
    lens: str(r.lens),
    iso: num(r.iso),
    exposure: num(r.exposure),
    fnumber: num(r.fnumber),
    focal: num(r.focal),
    thumbState: (str(r.thumb_state) as ThumbState | null) ?? "pending",
    previewAt: num(r.preview_at),
  };
}

function toFolder(r: Row): FolderRow {
  return { id: num(r.id) ?? 0, parentId: num(r.parent_id), name: str(r.name) ?? "", count: num(r.count) ?? 0 };
}

const META_KEYS: (keyof PhotoMeta)[] = [
  "width", "height", "orientation", "capturedAt", "make", "model", "lens", "iso", "exposure", "fnumber", "focal",
];
const META_COLUMNS: Record<keyof PhotoMeta, string> = {
  width: "width", height: "height", orientation: "orientation", capturedAt: "captured_at",
  make: "make", model: "model", lens: "lens", iso: "iso", exposure: "exposure", fnumber: "fnumber", focal: "focal",
};

export class Catalog {
  private readonly db: DatabaseSync;

  /**
   * `path` may be `:memory:` (tests). The parent directory is created.
   * `backupDir`, when given, receives a copy of the database as it was before
   * a schema migration touches it.
   */
  constructor(path: string, private readonly backupDir?: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // WAL: readers never block the writer, and a crash mid-write leaves the
    // last committed state rather than a torn file. NORMAL is safe under WAL
    // (durability against power loss is not worth an fsync per slider stop).
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as Row;
    const version = num(row.user_version) ?? 0;
    // A library a newer build has migrated: this one would read and write
    // columns by an older understanding of them. Stopping is the only safe
    // answer; the edits are not this build's to guess at.
    if (version > SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`The library was written by a newer LLR (schema ${version}; this build reads up to ${SCHEMA_VERSION}). Update LLR to open it.`);
    }
    if (version === SCHEMA_VERSION) return;
    // The one copy of every edit is about to be altered in place: keep what it
    // was. A failure to write the copy stops the migration rather than letting
    // it run unprotected.
    if (version > 0 && this.backupDir) {
      mkdirSync(this.backupDir, { recursive: true });
      this.backupTo(join(this.backupDir, `catalog-before-schema-${SCHEMA_VERSION}-${Date.now()}.db`));
    }
    this.db.exec("BEGIN");
    try {
      if (version < 1) {
        this.db.exec(SCHEMA);
        this.db.prepare("INSERT INTO folders (id, parent_id, name) VALUES (?, NULL, ?)").run(ROOT_FOLDER_ID, "Library");
      }
      // v2: the file's own modification time (see PhotoRow). A library that
      // predates the column holds imported copies, written when they were
      // imported, so their import time is their mtime — backfilling it beats
      // leaving every row of an existing library ungroupable by date.
      if (version === 1) {
        this.db.exec("ALTER TABLE photos ADD COLUMN modified_at INTEGER");
        this.db.exec("UPDATE photos SET modified_at = imported_at");
      }
      // v3: the edited preview's version (see PhotoRow). Nothing to backfill:
      // a photo has no rendering of its edit until the client next shows it.
      if (version >= 1 && version < 3) {
        this.db.exec("ALTER TABLE photos ADD COLUMN preview_at INTEGER");
      }
      // v4: the edit's liquify stroke table (see EditRecord). Existing records
      // keep their strokes inline and read exactly as before. The bump is what
      // keeps an older build, which would take the stroke indices for strokes,
      // off a library that has some.
      if (version >= 1 && version < 4) {
        this.db.exec("ALTER TABLE edits ADD COLUMN liquify TEXT");
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Write a consistent copy of the whole library to `path`, which must not
   * exist. VACUUM INTO reads through the WAL, so the copy holds everything
   * committed — unlike a copy of catalog.db alone, which lacks whatever has
   * not been checkpointed yet (days of edits, on a server that is rarely
   * shut down cleanly).
   */
  backupTo(path: string): void {
    this.db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ── Folders ──

  /** Every folder, flat, with its direct photo count; the client builds the tree. */
  tree(): FolderRow[] {
    const rows = this.db.prepare(`
      SELECT f.id, f.parent_id, f.name, COUNT(p.id) AS count
      FROM folders f LEFT JOIN photos p ON p.folder_id = f.id
      GROUP BY f.id ORDER BY f.name COLLATE NOCASE
    `).all() as Row[];
    return rows.map(toFolder);
  }

  getFolder(id: number): FolderRow | null {
    const row = this.db.prepare(`
      SELECT f.id, f.parent_id, f.name, COUNT(p.id) AS count
      FROM folders f LEFT JOIN photos p ON p.folder_id = f.id WHERE f.id = ? GROUP BY f.id
    `).get(id) as Row | undefined;
    return row ? toFolder(row) : null;
  }

  /**
   * Create `name` under `parentId`. A sibling of the same name is a 409 —
   * unless `existingOk`, which returns it instead: dropping the same OS
   * folder twice merges into the folder it made the first time.
   */
  createFolder(parentId: number, name: string, opts: { existingOk?: boolean } = {}): FolderRow {
    return this.transaction(() => {
      if (!this.getFolder(parentId)) throw new CatalogError(404, "Unknown parent folder");
      const existing = this.db.prepare("SELECT id FROM folders WHERE parent_id = ? AND name = ?").get(parentId, name) as Row | undefined;
      if (existing) {
        if (opts.existingOk) return this.getFolder(num(existing.id) ?? 0)!;
        throw new CatalogError(409, "A folder of that name already exists here");
      }
      const result = this.db.prepare("INSERT INTO folders (parent_id, name) VALUES (?, ?)").run(parentId, name);
      return { id: Number(result.lastInsertRowid), parentId, name, count: 0 };
    });
  }

  renameFolder(id: number, name: string): void {
    if (id === ROOT_FOLDER_ID) throw new CatalogError(400, "The root folder cannot be renamed");
    this.transaction(() => {
      const folder = this.getFolder(id);
      if (!folder) throw new CatalogError(404, "Unknown folder");
      const clash = this.db.prepare("SELECT id FROM folders WHERE parent_id = ? AND name = ? AND id != ?").get(folder.parentId, name, id);
      if (clash) throw new CatalogError(409, "A folder of that name already exists here");
      this.db.prepare("UPDATE folders SET name = ? WHERE id = ?").run(name, id);
    });
  }

  /** Re-parent `id`. Refuses the root, itself, and anything in its own subtree. */
  moveFolder(id: number, parentId: number): void {
    if (id === ROOT_FOLDER_ID) throw new CatalogError(400, "The root folder cannot be moved");
    this.transaction(() => {
      const folder = this.getFolder(id);
      if (!folder) throw new CatalogError(404, "Unknown folder");
      if (!this.getFolder(parentId)) throw new CatalogError(404, "Unknown parent folder");
      if (this.subtreeIds(id).includes(parentId)) throw new CatalogError(400, "A folder cannot be moved into itself");
      const clash = this.db.prepare("SELECT id FROM folders WHERE parent_id = ? AND name = ? AND id != ?").get(parentId, folder.name, id);
      if (clash) throw new CatalogError(409, "A folder of that name already exists there");
      this.db.prepare("UPDATE folders SET parent_id = ? WHERE id = ?").run(parentId, id);
    });
  }

  /**
   * Delete a folder and everything under it. Returns the ids of the photos
   * that went with it so the caller can remove their session directories —
   * rows first, files after: a file that refuses to go (Windows, a handle
   * still open in the worker) must not keep a deleted photo in the library.
   */
  deleteFolder(id: number): string[] {
    if (id === ROOT_FOLDER_ID) throw new CatalogError(400, "The root folder cannot be deleted");
    return this.transaction(() => {
      if (!this.getFolder(id)) throw new CatalogError(404, "Unknown folder");
      const ids = this.subtreeIds(id);
      const marks = ids.map(() => "?").join(",");
      const photos = this.db.prepare(`SELECT id FROM photos WHERE folder_id IN (${marks})`).all(...ids) as Row[];
      const photoIds = photos.map(r => str(r.id) ?? "");
      this.db.prepare(`DELETE FROM photos WHERE folder_id IN (${marks})`).run(...ids);
      this.db.prepare("DELETE FROM folders WHERE id = ?").run(id); // cascades to descendants
      return photoIds;
    });
  }

  /** `id` and every folder below it. */
  private subtreeIds(id: number): number[] {
    const rows = this.db.prepare(`
      WITH RECURSIVE sub(id) AS (
        SELECT ? UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
      ) SELECT id FROM sub
    `).all(id) as Row[];
    return rows.map(r => num(r.id) ?? 0);
  }

  // ── Photos ──

  listPhotos(folderId: number): PhotoRow[] {
    const rows = this.db.prepare(`SELECT ${PHOTO_COLUMNS} FROM photos WHERE folder_id = ? ${PHOTO_ORDER}`).all(folderId) as Row[];
    return rows.map(toPhoto);
  }

  getPhoto(id: string): PhotoRow | null {
    const row = this.db.prepare(`SELECT ${PHOTO_COLUMNS} FROM photos WHERE id = ?`).get(id) as Row | undefined;
    return row ? toPhoto(row) : null;
  }

  insertPhoto(
    p: Pick<PhotoRow, "id" | "folderId" | "name" | "ext" | "size"> & { modifiedAt?: number | null },
    importedAt = Date.now(),
  ): PhotoRow {
    if (!this.getFolder(p.folderId)) throw new CatalogError(404, "Unknown folder");
    if (p.modifiedAt != null && !Number.isFinite(p.modifiedAt)) throw new CatalogError(400, "Invalid modifiedAt");
    this.db.prepare("INSERT INTO photos (id, folder_id, name, ext, size, imported_at, modified_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(p.id, p.folderId, p.name, p.ext, p.size, importedAt, p.modifiedAt ?? importedAt);
    return this.getPhoto(p.id)!;
  }

  /**
   * Rename a photo. `name` is the display label the grid shows, including its
   * extension (the copy on disk is named after the id, so nothing moves); a
   * sibling of the same name is a 409, as in a file manager.
   */
  renamePhoto(id: string, name: string): PhotoRow {
    return this.transaction(() => {
      const photo = this.getPhoto(id);
      if (!photo) throw new CatalogError(404, "Unknown photo");
      const clash = this.db.prepare("SELECT id FROM photos WHERE folder_id = ? AND name = ? AND id != ?")
        .get(photo.folderId, name, id);
      if (clash) throw new CatalogError(409, "A photo of that name already exists here");
      this.db.prepare("UPDATE photos SET name = ? WHERE id = ?").run(name, id);
      return this.getPhoto(id)!;
    });
  }

  /** Record that the photo's edited preview was (re)written at `at`. */
  setPreviewAt(id: string, at: number): PhotoRow | null {
    this.db.prepare("UPDATE photos SET preview_at = ? WHERE id = ?").run(at, id);
    return this.getPhoto(id);
  }

  /** Fill in what the preview extraction learned; absent keys are left alone. */
  setPhotoMeta(id: string, meta: PhotoMeta, thumbState: ThumbState): PhotoRow | null {
    const sets: string[] = ["thumb_state = ?"];
    const values: SQLInputValue[] = [thumbState];
    for (const key of META_KEYS) {
      if (meta[key] === undefined) continue;
      sets.push(`${META_COLUMNS[key]} = ?`);
      values.push(meta[key] as SQLInputValue);
    }
    values.push(id);
    this.db.prepare(`UPDATE photos SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    return this.getPhoto(id);
  }

  /** Returns how many rows moved. */
  movePhotos(ids: string[], folderId: number): number {
    if (!ids.length) return 0;
    return this.transaction(() => {
      if (!this.getFolder(folderId)) throw new CatalogError(404, "Unknown folder");
      const result = this.db.prepare(`UPDATE photos SET folder_id = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(folderId, ...ids);
      return Number(result.changes);
    });
  }

  /** Returns the ids that were actually in the catalog (and are now gone). */
  deletePhotos(ids: string[]): string[] {
    if (!ids.length) return [];
    return this.transaction(() => {
      const marks = ids.map(() => "?").join(",");
      const present = (this.db.prepare(`SELECT id FROM photos WHERE id IN (${marks})`).all(...ids) as Row[]).map(r => str(r.id) ?? "");
      this.db.prepare(`DELETE FROM photos WHERE id IN (${marks})`).run(...ids);
      return present;
    });
  }

  /** Every photo id in the catalog — what the session-dir sweep keeps. */
  photoIds(): Set<string> {
    const rows = this.db.prepare("SELECT id FROM photos").all() as Row[];
    return new Set(rows.map(r => str(r.id) ?? ""));
  }

  // ── Edits ──

  /** Which of `ids` have an edit stored, without reading the edits. */
  editedIds(ids: readonly string[]): Set<string> {
    const out = new Set<string>();
    const stmt = this.db.prepare("SELECT 1 FROM edits WHERE photo_id = ?");
    for (const id of ids) if (stmt.get(id)) out.add(id);
    return out;
  }

  getEdit(photoId: string): EditRecord | null {
    const row = this.db.prepare("SELECT snapshot, history, history_index, liquify, updated_at FROM edits WHERE photo_id = ?").get(photoId) as Row | undefined;
    if (!row) return null;
    try {
      const liquify = str(row.liquify);
      return {
        snapshot: JSON.parse(str(row.snapshot) ?? "null"),
        history: JSON.parse(str(row.history) ?? "[]") as unknown[],
        historyIndex: num(row.history_index) ?? 0,
        ...(liquify == null ? {} : { liquify: JSON.parse(liquify) as unknown[] }),
        updatedAt: num(row.updated_at) ?? 0,
      };
    } catch {
      return null;
    }
  }

  /** The photo's edit revision (its updatedAt); 0 when it has no edit stored. */
  editRevision(photoId: string): number {
    const row = this.db.prepare("SELECT updated_at FROM edits WHERE photo_id = ?").get(photoId) as Row | undefined;
    return row ? num(row.updated_at) ?? 0 : 0;
  }

  /**
   * Store the photo's edit; returns its new revision. The revision is the
   * record's updatedAt, kept strictly increasing so two writes in one
   * millisecond still differ. `base`: the revision the edit was made on
   * (0: none stored) — if the stored one has moved on since, nothing is
   * written and this throws a 409, so a writer working from a stale copy
   * cannot silently undo a change it never saw. Without `base` it writes
   * regardless (an import of edits from elsewhere).
   */
  putEdit(photoId: string, edit: Omit<EditRecord, "updatedAt">, { base, updatedAt = Date.now() }: { base?: number; updatedAt?: number } = {}): number {
    if (!this.getPhoto(photoId)) throw new CatalogError(404, "Unknown photo");
    const current = this.editRevision(photoId);
    if (base !== undefined && base !== current) throw new CatalogError(409, "The edit changed since it was read");
    const revision = Math.max(updatedAt, current + 1);
    this.db.prepare(`
      INSERT INTO edits (photo_id, snapshot, history, history_index, liquify, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(photo_id) DO UPDATE SET snapshot = excluded.snapshot, history = excluded.history,
        history_index = excluded.history_index, liquify = excluded.liquify, updated_at = excluded.updated_at
    `).run(photoId, JSON.stringify(edit.snapshot), JSON.stringify(edit.history), edit.historyIndex,
      edit.liquify ? JSON.stringify(edit.liquify) : null, revision);
    return revision;
  }

  // ── Meta ──

  get(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return row ? str(row.value) : null;
  }

  set(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}
