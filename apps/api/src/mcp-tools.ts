// What LLR offers an MCP client: the library, worked on here against the
// catalog, and the editor, run in an open tab through the bridge
// (mcp-bridge.ts). A call that changes the library tells the open tabs, so
// what they show catches up without a reload.
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";

import type { BrowserBridge } from "./mcp-bridge.js";
import { McpUnknownTool, textResult, type McpHost, type McpToolResult, type McpToolSpec } from "./mcp.js";
import type { Catalog, FolderRow, PhotoRow } from "./catalog.js";
import { ROOT_FOLDER_ID } from "./catalog.js";
import { isValidSourceId, normalizeFolderName, normalizePhotoName } from "./protocol.js";

export type McpContext = {
  catalog: Catalog;
  bridge: BrowserBridge;
  supportedExtensions: ReadonlySet<string>;
  /** Import a file on this machine into `folderId`, as an upload would be. */
  importFile: (path: string, folderId: number) => Promise<PhotoRow>;
  /** Delete removed photos' files (rows are already gone). */
  removePhotoDirs: (ids: string[]) => Promise<void>;
  sessionDirFor: (id: string) => string;
  version: string;
};

// The browser's export tool, which the server's export_photo wraps: it
// renders and uploads the file, and this side writes it where it was asked.
const EXPORT_RENDER = "export_render";
const IDS_LIMIT = 5000;

const str = (description: string) => ({ type: "string", description });
const int = (description: string, minimum?: number) => ({ type: "integer", description, ...(minimum === undefined ? {} : { minimum }) });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const readOnly = { readOnlyHint: true } as const;

const SERVER_TOOLS: McpToolSpec[] = [
  {
    name: "get_status",
    description: "Whether an LLR tab is open (the editing, rendering and export tools need one), which photo it has open, and the library's size.",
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
    description: "Delete a folder, its subfolders and every photo in them, with their edits. The photos' original files elsewhere on disk are not touched, but the library's copies and edits are gone for good.",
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
    description: "A stored preview of a photo as a JPEG, without the editor: `edited` (the latest rendering of its edit, ~1000px; falls back to the camera's when it was never edited), `thumb` (384px) or `embedded` (the camera's own preview, often full size). For the photo as it renders now, at any size or region, use view_image.",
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
    description: "Remove photos from the library with their edits. Their original files elsewhere on disk are not touched, but the library's copies and edits are gone for good.",
    inputSchema: obj({ ids: { type: "array", items: { type: "string" }, minItems: 1 } }, ["ids"]),
    annotations: { destructiveHint: true },
  },
  {
    name: "import_photos",
    description: "Import RAW or image files from this machine into the library (copied in; the originals are not touched). `paths` are absolute paths of files, or of folders whose supported files (not subfolders) are all imported. Returns the new photos, and the paths that failed with why.",
    inputSchema: obj({ paths: { type: "array", items: { type: "string" }, minItems: 1 }, folderId: int("Folder to import into (default: the root)", 1) }, ["paths"]),
  },
  {
    name: "export_photo",
    description: "Render a photo with its edit at full resolution, the way the app's Export does (the RAW's EXIF and the edit as XMP embedded), and write the JPEG on this machine. `path` is an absolute file path, or an existing folder to write <photo name>.jpg into; a name that is taken gets a number rather than being overwritten. The other settings default to the app's export settings. Needs an open LLR tab.",
    inputSchema: obj({
      photo: str("Photo id (default: the photo open in the editor)"),
      path: str("Absolute output path: a .jpg file, or a folder"),
      longEdge: int("Long edge in pixels; 0 = full size", 0),
      quality: { type: "integer", minimum: 1, maximum: 100, description: "JPEG quality" },
      wideGamut: { type: "boolean", description: "Display P3 instead of sRGB" },
      stripPrivate: { type: "boolean", description: "Leave GPS, serial numbers, owner and maker notes out of the EXIF" },
    }, ["path"]),
  },
];

const INSTRUCTIONS = [
  "LLR is a local RAW photo editor with Lightroom-style controls. The library tools (folders, photos, import, previews) work on their own; the editing tools (view_image, compare, get_edit, set_edit, apply_recipe, undo, …) and export_photo run in the LLR web app, so an LLR tab must be open in a browser — get_status says whether one is.",
  "The editing tools act on the photo open in that tab, or on `photo` (an id from list_photos), which they open there first. Every change shows up live in the app, enters its undo history and is saved like a hand edit.",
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
  const { catalog, bridge } = ctx;
  const catalogChanged = (removed: string[] = []) => bridge.broadcast({ type: "catalog", ...(removed.length ? { removed } : {}) });

  const photoArg = (v: unknown): PhotoRow => {
    if (typeof v !== "string" || !isValidSourceId(v)) throw new ToolError("Expected a photo id (list_photos gives them)");
    const p = catalog.getPhoto(v);
    if (!p) throw new ToolError(`Unknown photo: ${v}`);
    return p;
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

  const run: Record<string, (args: Record<string, unknown>) => Promise<McpToolResult>> = {
    async get_status() {
      const folders = catalog.tree();
      return textResult({
        version: ctx.version,
        editor: bridge.connected() ? "connected" : "no LLR tab is open — the editing tools and export_photo need one",
        ...(bridge.connected() ? await editorState() : {}),
        library: { folders: folders.length, photos: folders.reduce((n, f) => n + f.count, 0) },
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
      const p = photoArg(args.id);
      return textResult({ ...summarize(p, hasEdit(p.id)), folderId: p.folderId, size: p.size, imported: new Date(p.importedAt).toISOString() });
    },
    async get_preview(args) {
      const p = photoArg(args.id);
      const kind = args.kind === "thumb" || args.kind === "embedded" ? args.kind : "edited";
      const file = kind === "edited" && !p.previewAt ? "embedded" : kind;
      const data = await readFile(resolve(ctx.sessionDirFor(p.id), `${file}.jpg`)).catch(() => null);
      if (!data) throw new ToolError(`This photo has no ${file} preview`);
      return { content: [{ type: "image", data: data.toString("base64"), mimeType: "image/jpeg" }] };
    },
    async rename_photo(args) {
      const p = photoArg(args.id);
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
    async export_photo(args) {
      if (typeof args.path !== "string" || !isAbsolute(args.path)) throw new ToolError("Expected `path`: an absolute file or folder path");
      const { path, ...rest } = args;
      const named = rest.photo !== undefined ? photoArg(rest.photo) : null;
      const out = await bridge.call(EXPORT_RENDER, rest);
      if (!out.blob) throw new ToolError("The editor did not send the rendered file");
      const filename = named ? `${named.name.replace(/\.[^.]+$/, "")}.jpg` : exportedName(out.content) ?? "export.jpg";
      const target = await outputPath(path, filename);
      await writeFile(target, out.blob, { flag: "wx" });
      return textResult({ written: target, bytes: out.blob.length });
    },
  };

  // What the open tab is looking at, for get_status; a tab that cannot say
  // (an older build) is just "connected".
  async function editorState(): Promise<Record<string, unknown>> {
    if (!bridge.has("get_editor_state")) return {};
    try {
      const r = await bridge.call("get_editor_state", {});
      const text = r.content.find(c => c.type === "text");
      return text?.type === "text" ? JSON.parse(text.text) as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }

  const serverNames = new Set(SERVER_TOOLS.map(t => t.name));
  return {
    name: "llr",
    version: ctx.version,
    instructions: INSTRUCTIONS,
    tools: () => [...SERVER_TOOLS, ...bridge.tools().filter(t => !serverNames.has(t.name) && t.name !== EXPORT_RENDER)],
    async call(name, args) {
      const local = run[name];
      try {
        if (local) return await local(args);
        if (name !== EXPORT_RENDER && bridge.has(name)) {
          const { blob: _blob, ...result } = await bridge.call(name, args);
          // Tools the editor offers can change the library too (an edit's
          // thumbnail); nothing here to tell the other tabs, they re-read on focus.
          return result;
        }
      } catch (error) {
        if (error instanceof ToolError) return { content: [{ type: "text", text: error.message }], isError: true };
        throw error;
      }
      // Before any tab has ever connected the editor's tools are not known
      // yet; a call to one is most likely that, not a typo.
      if (!bridge.connected() && !bridge.tools().length) {
        return { content: [{ type: "text", text: `${name} is not a library tool, and no LLR tab is open to offer the editor's tools. Open the LLR web app in a browser and call it again.` }], isError: true };
      }
      throw new McpUnknownTool(name);
    },
  };
}

// The file name the editor gave the render (its photo's name, as .jpg).
function exportedName(content: McpToolResult["content"]): string | undefined {
  for (const c of content) {
    if (c.type !== "text") continue;
    try {
      const name = (JSON.parse(c.text) as { filename?: unknown }).filename;
      if (typeof name === "string" && name) return name;
    } catch {
      // Not the JSON the editor sends; keep looking.
    }
  }
  return undefined;
}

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
