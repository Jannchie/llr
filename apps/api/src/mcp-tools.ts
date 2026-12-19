// What LLR offers an MCP client, all of it run by this server: the library
// against the catalog, edits through EditService (the web app's own edit
// semantics, run here), and pixels through the renderer this server starts
// (renderer-host.ts). No page of the user's is needed; the ones open are told
// what changed under them, so they follow along.
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";

import type { Catalog, FolderRow, PhotoRow } from "./catalog.js";
import { ROOT_FOLDER_ID } from "./catalog.js";
import type { EditCore, EditService } from "./edit-core.js";
import type { BrowserBridge } from "./mcp-bridge.js";
import { McpUnknownTool, textResult, type McpHost, type McpToolResult, type McpToolSpec } from "./mcp.js";
import { isValidSourceId, normalizeFolderName, normalizePhotoName } from "./protocol.js";
import type { RendererHost } from "./renderer-host.js";

export type McpContext = {
  catalog: Catalog;
  bridge: BrowserBridge;
  renderer: RendererHost;
  edits: EditService;
  supportedExtensions: ReadonlySet<string>;
  /** Import a file on this machine into `folderId`, as an upload would be. */
  importFile: (path: string, folderId: number) => Promise<PhotoRow>;
  /** Delete removed photos' files (rows are already gone). */
  removePhotoDirs: (ids: string[]) => Promise<void>;
  sessionDirFor: (id: string) => string;
  /** Store a rendering of a photo's edit as its preview (edited.jpg). */
  writePreview: (id: string, jpeg: Buffer) => Promise<void>;
  version: string;
};

const IDS_LIMIT = 5000;
// The renderings the tools return, as the assistant's are sized.
const VIEW_EDGE = 768;
const PAIR_EDGE = 512;
const PREVIEW_EDGE = 1024;
// An edit settles this long before its preview is rendered, so a run of
// set_edits renders once.
const PREVIEW_SETTLE_MS = 1500;
// Export defaults: the app's own (full size, quality 100, sRGB, EXIF kept).
const EXPORT_DEFAULTS = { longEdge: 0, quality: 100, wideGamut: false, stripPrivate: false };

const str = (description: string) => ({ type: "string", description });
const int = (description: string, minimum?: number) => ({ type: "integer", description, ...(minimum === undefined ? {} : { minimum }) });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const readOnly = { readOnlyHint: true } as const;
const PHOTO = str("Photo id (list_photos gives them). Default: the photo open in the LLR app, if a tab has one open.");

function toolSpecs(c: EditCore): McpToolSpec[] {
  const REGION = c.REGION_SCHEMA;
  const setEdit = c.SET_EDIT_SCHEMA as { properties: Record<string, unknown> };
  return [
    // ── Library ──
    {
      name: "get_status",
      description: "The library's size, whether the renderer (a headless browser this server starts for the tools that return pixels) is running, and which photo the LLR app has open, if a tab is open.",
      inputSchema: obj({}), annotations: readOnly,
    },
    {
      name: "list_folders",
      description: "The library's folder tree: every folder with its id, parent id (null for the root, id 1) and how many photos are directly in it.",
      inputSchema: obj({}), annotations: readOnly,
    },
    {
      name: "create_folder",
      description: "Create a folder. Returns it. With existingOk, a folder of that name already under the parent is returned instead of an error.",
      inputSchema: obj({ name: str("Folder name"), parentId: int("Parent folder id (default: the root, 1)", 1), existingOk: { type: "boolean" } }, ["name"]),
    },
    {
      name: "update_folder",
      description: "Rename a folder and/or move it under another parent. The root cannot be changed.",
      inputSchema: obj({ id: int("Folder id", 2), name: str("New name"), parentId: int("New parent folder id", 1) }, ["id"]),
    },
    {
      name: "delete_folder",
      description: "Delete a folder, its subfolders and every photo in them, with their edits. The originals elsewhere on disk are not touched, but the library's copies and edits are gone for good.",
      inputSchema: obj({ id: int("Folder id", 2) }, ["id"]),
      annotations: { destructiveHint: true },
    },
    {
      name: "list_photos",
      description: "The photos directly in a folder (default: the root), with id, file name, capture time, camera, lens, ISO, shutter in seconds, aperture, focal length, pixel size and whether they have been edited.",
      inputSchema: obj({ folderId: int("Folder id (default: 1, the root)", 1), limit: int("At most this many (default 500)", 1), offset: int("Skip this many first", 0) }),
      annotations: readOnly,
    },
    {
      name: "get_photo",
      description: "One photo's record (as list_photos gives it, plus its folder and file size).",
      inputSchema: obj({ id: str("Photo id") }, ["id"]), annotations: readOnly,
    },
    {
      name: "get_preview",
      description: "A stored preview of a photo as a JPEG, rendered or not: `edited` (the latest rendering of its edit, ~1000px; the camera's when it was never edited), `thumb` (384px) or `embedded` (the camera's own preview, often full size). Instant; for the photo as it renders now, at any size or region, use view_image.",
      inputSchema: obj({ id: str("Photo id"), kind: { type: "string", enum: ["edited", "thumb", "embedded"] } }, ["id"]),
      annotations: readOnly,
    },
    {
      name: "rename_photo",
      description: "Rename a photo in the library (the extension is kept).",
      inputSchema: obj({ id: str("Photo id"), name: str("New file name") }, ["id", "name"]),
    },
    {
      name: "move_photos",
      description: "Move photos to a folder.",
      inputSchema: obj({ ids: { type: "array", items: { type: "string" }, minItems: 1 }, folderId: int("Target folder id", 1) }, ["ids", "folderId"]),
      annotations: { idempotentHint: true },
    },
    {
      name: "delete_photos",
      description: "Remove photos from the library with their edits. The originals elsewhere on disk are not touched, but the library's copies and edits are gone for good.",
      inputSchema: obj({ ids: { type: "array", items: { type: "string" }, minItems: 1 } }, ["ids"]),
      annotations: { destructiveHint: true },
    },
    {
      name: "import_photos",
      description: "Import RAW or image files from this machine into the library (copied in; the originals are not touched). `paths` are absolute paths of files, or of folders whose supported files (not subfolders) are all imported. Returns the new photos, and the paths that failed with why.",
      inputSchema: obj({ paths: { type: "array", items: { type: "string" }, minItems: 1 }, folderId: int("Folder to import into (default: the root)", 1) }, ["paths"]),
    },

    // ── Looking ──
    {
      name: "view_image",
      description: "Render the photo with its current edit as a JPEG (long edge ~768px). For the first look; prefer compare after set_edit. `region` returns only that part, enlarged.",
      inputSchema: obj({ photo: PHOTO, region: REGION }), annotations: readOnly,
    },
    {
      name: "compare",
      description: "Before/after side by side (two ~512px halves, labelled). Call it after set_edit to judge the change: too much, too little, anything clipped? `against` picks the before: the edit just before the last change made here (`previous_edit`, default), the edit as this server first saw it (`first_seen`), or `original` — no edit at all, as it came from the camera — to judge the whole of what has been done. `region` compares only that part, enlarged.",
      inputSchema: obj({ photo: PHOTO, against: { type: "string", enum: ["previous_edit", "first_seen", "original"] }, region: REGION }),
      annotations: readOnly,
    },
    {
      name: "view_mask",
      description: "The photo next to one mask's matte (white = selected in full, black = untouched). Call it after adding or changing a mask to check the selection covers what you meant before judging its adjustments with compare. `index` is the mask's position in get_edit's list (0-based; default: the last one). `region` shows only that part, enlarged.",
      inputSchema: obj({ photo: PHOTO, index: { type: "integer", minimum: 0 }, region: REGION }),
      annotations: readOnly,
    },
    {
      name: "measure",
      description: "Numbers about the current render, display-encoded 0..255: luminance percentiles and mean, clipped shadow/highlight percentages with the railed channels, mean luminance of the top/middle/bottom thirds, mean chroma, and a hint when something trips a threshold. `region` measures only that part.",
      inputSchema: obj({ photo: PHOTO, region: REGION }), annotations: readOnly,
    },
    {
      name: "sample",
      description: "The colour at points of the current render, display-encoded 0..255: for each point the mean r,g,b over a small disc, its luminance, and its chroma ((max-min)/255; 0 is a neutral grey). Use it to check a neutral for a colour cast, read a skin tone, or see whether one spot clips. x,y are fractions of the picture view_image returns (0,0 is the top-left); `radius` is the disc's, as a fraction of the long edge (default 0.01).",
      inputSchema: obj({
        photo: PHOTO,
        points: { type: "array", minItems: 1, maxItems: 16, items: obj({ x: { type: "number", minimum: 0, maximum: 1 }, y: { type: "number", minimum: 0, maximum: 1 } }, ["x", "y"]) },
        radius: { type: "number", minimum: 0, maximum: 0.1 },
      }, ["points"]),
      annotations: readOnly,
    },

    // ── Editing ──
    {
      name: "get_edit",
      description: "The photo's current edit: every slider with its range and default, HSL, colour grading, tone curve, crop, masks, the Sony Creative Look / DRO when the shot renders through the Sony engine, denoise, and the image dimensions.",
      inputSchema: obj({ photo: PHOTO }), annotations: readOnly,
    },
    {
      name: "set_edit",
      description: "Apply adjustments to the photo's edit. Every field is optional and absolute; omitted fields are left as they are. One call is one undo step, saved at once and shown live in any LLR tab that has the photo open. Returns only what changed, as {field: {from, to}}.",
      inputSchema: { ...setEdit, properties: { photo: PHOTO, ...setEdit.properties } },
    },
    {
      name: "undo",
      description: "Undo the last `steps` changes (default 1) to the photo's edit — made here, by hand or by the app's assistant alike. Returns what changed.",
      inputSchema: obj({ photo: PHOTO, steps: { type: "integer", minimum: 1, maximum: 100 } }),
    },
    {
      name: "redo",
      description: "Redo `steps` changes (default 1) that undo took back. Returns what changed.",
      inputSchema: obj({ photo: PHOTO, steps: { type: "integer", minimum: 1, maximum: 100 } }),
    },
    {
      name: "list_recipes",
      description: "The saved recipes (presets): each name and the sections it carries.",
      inputSchema: obj({}), annotations: readOnly,
    },
    {
      name: "get_recipe",
      description: "The settings of another photo's edit (`source`: a photo id) or of a saved recipe (`recipe`: a name), as the fields that differ from a fresh edit, in get_edit's names — to learn how a look was built, or to borrow part of it with set_edit.",
      inputSchema: obj({ source: str("Photo id to read the edit of"), recipe: str("Saved recipe name") }), annotations: readOnly,
    },
    {
      name: "apply_recipe",
      description: "Lay another photo's edit (`source`: a photo id) or a saved recipe (`recipe`: a name) over the photo, the way Paste Settings does: each chosen section replaces the photo's, the rest stay. `sections` defaults to everything but crop and relight; masks that select by position (gradients, radial, brush) never travel. A look made on another frame rarely fits as it is — compare afterwards and adjust exposure and white balance with set_edit. Returns what changed.",
      inputSchema: obj({
        photo: PHOTO, source: str("Photo id to take the edit from"), recipe: str("Saved recipe name"),
        sections: { type: "array", items: { type: "string", enum: [...c.RECIPE_SECTIONS] } },
      }),
    },
    {
      name: "save_recipe",
      description: "Save the photo's edit as a named recipe (replacing one of that name), cut to `sections` (default: everything but crop and relight). It shows up in the app's recipe list.",
      inputSchema: obj({ name: str("Recipe name"), photo: PHOTO, sections: { type: "array", items: { type: "string", enum: [...c.RECIPE_SECTIONS] } } }, ["name"]),
    },
    {
      name: "delete_recipe",
      description: "Delete a saved recipe by name.",
      inputSchema: obj({ name: str("Recipe name") }, ["name"]),
      annotations: { destructiveHint: true },
    },

    // ── Output ──
    {
      name: "export_photo",
      description: "Render the photo with its edit at full resolution, as the app's Export does (the RAW's EXIF and the edit as XMP embedded), and write the JPEG on this machine. `path` is an absolute file path, or an existing folder to write <photo name>.jpg into; a name that is taken gets a number rather than being overwritten. Defaults: full size, quality 100, sRGB, EXIF kept.",
      inputSchema: obj({
        photo: PHOTO,
        path: str("Absolute output path: a .jpg file, or a folder"),
        longEdge: int("Long edge in pixels; 0 = full size", 0),
        quality: { type: "integer", minimum: 1, maximum: 100, description: "JPEG quality" },
        wideGamut: { type: "boolean", description: "Display P3 instead of sRGB" },
        stripPrivate: { type: "boolean", description: "Leave GPS, serial numbers, owner and maker notes out of the EXIF" },
      }, ["path"]),
    },
  ];
}

const INSTRUCTIONS = [
  "LLR is a local RAW photo editor with Lightroom-style controls. Everything here runs on the LLR server: the library (folders, photos, import), the edit of any photo (get_edit, set_edit, apply_recipe, undo/redo), and renderings of it (view_image, compare, measure, export_photo), which a headless browser the server starts produces with the app's own pipeline — the first one takes a few seconds longer.",
  "Edits are saved as you make them and are the same edits the app shows: a tab that has the photo open follows along live, and each change is one step of its undo history. The editing tools default to the photo open in the app, so pass `photo` (an id from list_photos) unless that is the one meant.",
  "Work like a retoucher: look before changing (view_image, get_edit), group related sliders into one set_edit, and look at the result (compare, measure) before calling it done. Exposure first, then highlights/shadows/whites/blacks, contrast, white balance and colour; masks last and only where a region still reads wrong.",
].join("\n\n");

type PhotoSummary = ReturnType<typeof summarize>;
function summarize(p: PhotoRow, edited: boolean) {
  return {
    id: p.id, name: p.name, captured: p.capturedAt, camera: [p.make, p.model].filter(Boolean).join(" ") || null, lens: p.lens,
    iso: p.iso, shutter: p.exposure, aperture: p.fnumber, focal: p.focal, width: p.width, height: p.height, edited,
  };
}

class ToolError extends Error {}

export function createMcpHost(ctx: McpContext): McpHost {
  const { catalog, bridge, edits, renderer } = ctx;
  const catalogChanged = (removed: string[] = []) => bridge.broadcast({ type: "catalog", ...(removed.length ? { removed } : {}) });

  const photoById = (v: unknown): PhotoRow => {
    if (typeof v !== "string" || !isValidSourceId(v)) throw new ToolError("Expected a photo id (list_photos gives them)");
    const p = catalog.getPhoto(v);
    if (!p) throw new ToolError(`Unknown photo: ${v}`);
    return p;
  };
  // `photo`, or the one open in the app.
  const target = (v: unknown): PhotoRow => {
    if (v !== undefined && v !== null && v !== "") return photoById(v);
    const open = bridge.openPhoto();
    if (!open) throw new ToolError("Pass `photo`: an id from list_photos (no LLR tab has a photo open to default to)");
    return photoById(open);
  };
  const folderArg = (v: unknown, fallback?: number): FolderRow => {
    const id = v === undefined && fallback !== undefined ? fallback : v;
    if (typeof id !== "number" || !Number.isInteger(id)) throw new ToolError("Expected a folder id (list_folders gives them)");
    const f = catalog.getFolder(id);
    if (!f) throw new ToolError(`Unknown folder: ${id}`);
    return f;
  };
  const idsArg = (v: unknown): string[] => {
    if (!Array.isArray(v) || !v.length || v.length > IDS_LIMIT || !v.every(id => typeof id === "string" && isValidSourceId(id))) {
      throw new ToolError("Expected `ids`: an array of photo ids");
    }
    return v as string[];
  };
  const hasEdit = (id: string) => catalog.getEdit(id) !== null;

  // ── The renderer ──
  const render = async (name: string, args: Record<string, unknown>) => {
    await renderer.ensure();
    return bridge.call(name, args);
  };
  const snapshotOf = async (p: PhotoRow) => (await edits.read(p)).snapshot;

  // A changed edit's stored preview (the grid's and filmstrip's thumbnail),
  // re-rendered once the edit holds still.
  const previewTimers = new Map<string, NodeJS.Timeout>();
  const schedulePreview = (id: string) => {
    clearTimeout(previewTimers.get(id));
    previewTimers.set(id, setTimeout(() => {
      previewTimers.delete(id);
      void (async () => {
        const p = catalog.getPhoto(id);
        if (!p) return;
        const out = await render("render_view", { photo: id, snapshot: await snapshotOf(p), maxEdge: PREVIEW_EDGE });
        const img = out.content.find(c => c.type === "image");
        if (img?.type !== "image") return;
        await ctx.writePreview(id, Buffer.from(img.data, "base64"));
        bridge.broadcast({ type: "photo", id });
      })().catch(error => console.warn(`preview of ${id} failed: ${error instanceof Error ? error.message : String(error)}`));
    }, PREVIEW_SETTLE_MS));
  };
  const changes = (r: { changed: Record<string, unknown> }, photo: PhotoRow) => {
    if (Object.keys(r.changed).length) schedulePreview(photo.id);
    return textResult(Object.keys(r.changed).length ? { photo: photo.id, changed: r.changed } : { photo: photo.id, changed: {}, note: "nothing changed" });
  };

  // A saved recipe or another photo's edit, cut to `sections`.
  const recipeFrom = async (args: Record<string, unknown>, c: EditCore, sections: readonly string[]) => {
    if (typeof args.source === "string" && args.source) {
      const p = photoById(args.source);
      return { name: p.name, recipe: c.extractRecipe(await snapshotOf(p), sections) };
    }
    if (typeof args.recipe === "string" && args.recipe) {
      const saved = edits.recipes().find(r => r.name === args.recipe);
      if (!saved) throw new ToolError(`Unknown recipe: ${args.recipe} (list_recipes gives them)`);
      const on = new Set(sections);
      return { name: saved.name, recipe: c.extractRecipe(c.applyRecipe(c.defaultSnapshot(), saved.data), saved.data.sections.filter(s => on.has(s))) };
    }
    throw new ToolError("Name a `source` photo id or a saved `recipe`");
  };
  const sectionsArg = (v: unknown, c: EditCore): readonly string[] =>
    Array.isArray(v) ? c.RECIPE_SECTIONS.filter(s => v.includes(s)) : c.DEFAULT_SECTIONS;

  const run: Record<string, (args: Record<string, unknown>) => Promise<McpToolResult>> = {
    async get_status() {
      const folders = catalog.tree();
      return textResult({
        version: ctx.version,
        library: { folders: folders.length, photos: folders.reduce((n, f) => n + f.count, 0), recipes: edits.recipes().length },
        renderer: renderer.running() ? "running" : "stopped (starts on the first call that renders)",
        app: { openTabs: bridge.userTabs(), openPhoto: bridge.openPhoto() },
      });
    },
    async list_folders() {
      return textResult({ folders: catalog.tree() });
    },
    async create_folder(args) {
      const name = normalizeFolderName(args.name);
      if (!name) throw new ToolError("Invalid folder name");
      const parent = folderArg(args.parentId, ROOT_FOLDER_ID);
      const folder = catalog.createFolder(parent.id, name, { existingOk: args.existingOk === true });
      catalogChanged();
      return textResult({ folder });
    },
    async update_folder(args) {
      const folder = folderArg(args.id);
      if (args.name !== undefined) {
        const name = normalizeFolderName(args.name);
        if (!name) throw new ToolError("Invalid folder name");
        catalog.renameFolder(folder.id, name);
      }
      if (args.parentId !== undefined) catalog.moveFolder(folder.id, folderArg(args.parentId).id);
      catalogChanged();
      return textResult({ folder: catalog.getFolder(folder.id) });
    },
    async delete_folder(args) {
      const folder = folderArg(args.id);
      const removed = catalog.deleteFolder(folder.id);
      catalogChanged(removed);
      await ctx.removePhotoDirs(removed);
      return textResult({ deleted: folder.name, photosRemoved: removed.length });
    },
    async list_photos(args) {
      const folder = folderArg(args.folderId, ROOT_FOLDER_ID);
      const all = catalog.listPhotos(folder.id);
      const offset = typeof args.offset === "number" ? Math.max(0, Math.trunc(args.offset)) : 0;
      const limit = typeof args.limit === "number" ? Math.max(1, Math.trunc(args.limit)) : 500;
      const page: PhotoSummary[] = all.slice(offset, offset + limit).map(p => summarize(p, hasEdit(p.id)));
      return textResult({ folder: { id: folder.id, name: folder.name }, total: all.length, photos: page, ...(offset + limit < all.length ? { more: all.length - offset - limit } : {}) });
    },
    async get_photo(args) {
      const p = photoById(args.id);
      return textResult({ ...summarize(p, hasEdit(p.id)), folderId: p.folderId, size: p.size, imported: new Date(p.importedAt).toISOString() });
    },
    async get_preview(args) {
      const p = photoById(args.id);
      const kind = args.kind === "thumb" || args.kind === "embedded" ? args.kind : "edited";
      const file = kind === "edited" && !p.previewAt ? "embedded" : kind;
      const data = await readFile(resolve(ctx.sessionDirFor(p.id), `${file}.jpg`)).catch(() => null);
      if (!data) throw new ToolError(`This photo has no ${file} preview`);
      return { content: [{ type: "image", data: data.toString("base64"), mimeType: "image/jpeg" }] };
    },
    async rename_photo(args) {
      const p = photoById(args.id);
      const name = normalizePhotoName(args.name, p.ext);
      if (!name) throw new ToolError("Invalid photo name");
      const renamed = catalog.renamePhoto(p.id, name);
      catalogChanged();
      return textResult({ id: renamed.id, name: renamed.name });
    },
    async move_photos(args) {
      const ids = idsArg(args.ids);
      const folder = folderArg(args.folderId);
      const moved = catalog.movePhotos(ids, folder.id);
      catalogChanged();
      return textResult({ moved, folder: { id: folder.id, name: folder.name } });
    },
    async delete_photos(args) {
      const removed = catalog.deletePhotos(idsArg(args.ids));
      catalogChanged(removed);
      await ctx.removePhotoDirs(removed);
      return textResult({ removed: removed.length });
    },
    async import_photos(args) {
      const paths = args.paths;
      if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === "string")) throw new ToolError("Expected `paths`: absolute file or folder paths");
      const folder = folderArg(args.folderId, ROOT_FOLDER_ID);
      const files: string[] = [];
      const failed: { path: string; error: string }[] = [];
      for (const p of paths as string[]) {
        if (!isAbsolute(p)) { failed.push({ path: p, error: "not an absolute path" }); continue; }
        const st = await stat(p).catch(() => null);
        if (!st) { failed.push({ path: p, error: "not found" }); continue; }
        if (st.isDirectory()) {
          const entries = await readdir(p, { withFileTypes: true });
          files.push(...entries.filter(e => e.isFile() && ctx.supportedExtensions.has(extname(e.name).toLowerCase())).map(e => join(p, e.name)).sort());
        } else files.push(p);
      }
      const imported: PhotoSummary[] = [];
      for (const file of files) {
        if (!ctx.supportedExtensions.has(extname(file).toLowerCase())) { failed.push({ path: file, error: "unsupported file type" }); continue; }
        try {
          imported.push(summarize(await ctx.importFile(file, folder.id), false));
        } catch (error) {
          failed.push({ path: file, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (imported.length) catalogChanged();
      return textResult({ folder: { id: folder.id, name: folder.name }, imported, ...(failed.length ? { failed } : {}) });
    },

    async view_image(args) {
      const p = target(args.photo);
      return render("render_view", { photo: p.id, snapshot: await snapshotOf(p), maxEdge: VIEW_EDGE, region: args.region });
    },
    async compare(args) {
      const p = target(args.photo);
      const which = args.against === "original" ? "original" : args.against === "first_seen" ? "first" : "previous";
      const after = await snapshotOf(p);
      const before = await edits.baseline(p, which);
      return render("render_pair", {
        photo: p.id, maxEdge: PAIR_EDGE, region: args.region,
        left: { snapshot: before }, right: { snapshot: after }, labels: [which === "original" ? "original" : "before", "after"],
      });
    },
    async view_mask(args) {
      const p = target(args.photo);
      const c = await edits.core();
      const snapshot = await snapshotOf(p);
      const mask = c.maskAt(snapshot, args.index);
      if (!mask) throw new ToolError("This photo's edit has no masks");
      return render("render_pair", {
        photo: p.id, maxEdge: PAIR_EDGE, region: args.region,
        left: { snapshot }, right: { snapshot, matte: mask.id }, labels: ["photo", "mask"],
      });
    },
    async measure(args) {
      const p = target(args.photo);
      return render("render_measure", { photo: p.id, snapshot: await snapshotOf(p), region: args.region });
    },
    async sample(args) {
      const p = target(args.photo);
      return render("render_sample", { photo: p.id, snapshot: await snapshotOf(p), points: args.points, radius: args.radius });
    },

    async get_edit(args) {
      const p = target(args.photo);
      const c = await edits.core();
      const { snapshot, frame } = await edits.read(p);
      return textResult({ photo: p.id, ...(c.describeSnapshot(snapshot, frame) as object) });
    },
    async set_edit(args) {
      const p = target(args.photo);
      const { photo: _photo, ...rest } = args;
      return changes(await edits.mutate(p, (s, f, c) => c.assistantEditOf(s, rest, f)), p);
    },
    async undo(args) {
      const p = target(args.photo);
      const r = await edits.step(p, -stepsArg(args.steps));
      if (r.steps) schedulePreview(p.id);
      return textResult({ photo: p.id, steps: r.steps, changed: r.changed, ...(r.steps ? {} : { note: "nothing to undo" }) });
    },
    async redo(args) {
      const p = target(args.photo);
      const r = await edits.step(p, stepsArg(args.steps));
      if (r.steps) schedulePreview(p.id);
      return textResult({ photo: p.id, steps: r.steps, changed: r.changed, ...(r.steps ? {} : { note: "nothing to redo" }) });
    },
    async list_recipes() {
      return textResult({ recipes: edits.recipes().map(r => ({ name: r.name, sections: r.data.sections })) });
    },
    async get_recipe(args) {
      const c = await edits.core();
      const { name, recipe } = await recipeFrom(args, c, c.RECIPE_SECTIONS);
      const base = c.normalizeSnapshot(c.defaultSnapshot());
      const changed = c.diffEdit(base, c.normalizeSnapshot(c.applyRecipe(base, recipe)));
      return textResult({ from: name, sections: recipe.sections, settings: Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, v.to])) });
    },
    async apply_recipe(args) {
      const p = target(args.photo);
      const c = await edits.core();
      const { recipe } = await recipeFrom(args, c, sectionsArg(args.sections, c));
      return changes(await edits.mutate(p, (s, _f, core) => core.applyRecipe(s, recipe)), p);
    },
    async save_recipe(args) {
      if (typeof args.name !== "string" || !args.name.trim()) throw new ToolError("Expected `name`");
      const name = args.name.trim().slice(0, 80);
      const p = target(args.photo);
      const c = await edits.core();
      const data = c.extractRecipe(await snapshotOf(p), sectionsArg(args.sections, c));
      edits.setRecipes([...edits.recipes().filter(r => r.name !== name), { name, data }]);
      return textResult({ saved: name, sections: data.sections });
    },
    async delete_recipe(args) {
      const list = edits.recipes();
      if (!list.some(r => r.name === args.name)) throw new ToolError(`Unknown recipe: ${String(args.name)}`);
      edits.setRecipes(list.filter(r => r.name !== args.name));
      return textResult({ deleted: args.name });
    },

    async export_photo(args) {
      if (typeof args.path !== "string" || !isAbsolute(args.path)) throw new ToolError("Expected `path`: an absolute file or folder path");
      const p = target(args.photo);
      const file = {
        longEdge: Number.isFinite(args.longEdge) ? Math.max(0, Math.trunc(args.longEdge as number)) : EXPORT_DEFAULTS.longEdge,
        quality: Number.isFinite(args.quality) ? Math.min(100, Math.max(1, Math.trunc(args.quality as number))) : EXPORT_DEFAULTS.quality,
        wideGamut: typeof args.wideGamut === "boolean" ? args.wideGamut : EXPORT_DEFAULTS.wideGamut,
        stripPrivate: typeof args.stripPrivate === "boolean" ? args.stripPrivate : EXPORT_DEFAULTS.stripPrivate,
      };
      const out = await render("render_export", { photo: p.id, snapshot: await snapshotOf(p), file });
      if (!out.blob) throw new ToolError("The renderer did not send the file");
      const targetPath = await outputPath(args.path, `${p.name.replace(/\.[^.]+$/, "")}.jpg`);
      await writeFile(targetPath, out.blob, { flag: "wx" });
      return textResult({ photo: p.id, written: targetPath, bytes: out.blob.length });
    },
  };

  let specs: McpToolSpec[] | null = null;
  return {
    name: "llr",
    version: ctx.version,
    instructions: INSTRUCTIONS,
    tools: async () => (specs ??= toolSpecs(await edits.core())),
    async call(name, args) {
      const local = run[name];
      if (!local) throw new McpUnknownTool(name);
      try {
        return await local(args);
      } catch (error) {
        if (error instanceof ToolError) return { content: [{ type: "text", text: error.message }], isError: true };
        throw error;
      }
    },
  };
}

const stepsArg = (v: unknown): number => typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(1, Math.trunc(v))) : 1;

// `path` as a file to create: a folder gets `filename` inside it; a name
// already taken gets -2, -3… rather than being overwritten.
async function outputPath(path: string, filename: string): Promise<string> {
  const st = await stat(path).catch(() => null);
  let target = st?.isDirectory() ? join(path, basename(filename)) : path;
  if (!/\.jpe?g$/i.test(target)) target += ".jpg";
  const ext = extname(target);
  const stem = target.slice(0, -ext.length);
  for (let n = 2; await stat(target).then(() => true, () => false); n += 1) target = `${stem}-${n}${ext}`;
  return target;
}

