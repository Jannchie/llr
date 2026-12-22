# Architecture

LLR is three processes with one rule: **the browser's WebGL pipeline is the
single source of truth for pixels.** The Python worker decodes RAW into
scene-linear data; everything the user sees — preview and export alike — is
rendered from that data by the same shader, so preview and export cannot
disagree.

```text
┌─────────┐  scene-linear f16   ┌─────────┐  JSON over stdio   ┌────────────┐
│ apps/web│ ◄────────────────── │ apps/api│ ◄────────────────► │ apps/worker│
│ Vue +   │  POST /render-linear│ Node.js │   daemon, 3-thread │ Python     │
│ WebGL2  │ ──────────────────► │ HTTP    │   pool             │ rawpy/LibRaw│
└─────────┘  POST /export (JPEG)└─────────┘                    └────────────┘
```

## Decode: worker (`apps/worker`)

`llr-worker daemon` reads JSON requests line-by-line from stdin and answers on
stdout; heavy work runs on a 3-thread pool with per-source locks (the caches
assume no same-source concurrency). The decode path:

1. rawpy/LibRaw decode (optionally half-size / long-edge capped).
2. Optional RAW-domain denoise on the Bayer mosaic *before* demosaic
   (`denoise.py`; 2×2 Bayer CFAs only — X-Trans is detected and skipped).
   Sony's M/S-size ARWs are not mosaics but chroma-subsampled YCbCr images
   the body already demosaiced; LibRaw replicates their chroma in 2-pixel
   steps, and `sony/ycc_frame.py` interpolates it at the same point instead.
   They take no RAW-domain denoise: their luma NR is Edit's `BSNR_Y`, which
   runs on the tone-mapped frame and so lives in the browser's post chain
   (`sony/lumanr.py` supplies the parameters as `profileLumaNr`).
3. Auto-selected Adobe DCP camera profile (`dcp.py`: color matrix,
   HueSatMap, LookTable) into **linear ProPhoto (D50)**.
4. Result written to disk as **float16** and framed by the API into the
   response (see `apps/api/src/protocol.ts` for the wire format).

Sony RAWs can take a second colour path at step 3 (`sony/`), reproducing
Imaging Edge from calibration the body wrote into the file: its hue-segmented
matrix, the chosen Creative Look's tone curve and chroma terms, and DRO. That
path is reverse-engineered rather than documented — `sony_repro/PIPELINE.md` is
the record, and the code carries the measured accuracy in its docstrings.

Its parts split by what they cost. The matrix is the only half that touches
pixels, and all ten Creative Looks share one, so switching looks — or moving any
of the nine tweaks, or DRO — needs no decode: the profile is rebuilt and the
shader re-applies it to pixels the browser already holds. Switching looks is a
`look-profile` request (another look is another calibration to read); the
tweaks and the DRO strength are rebuilt in the browser itself
(`rendering/sony-look.ts`, a transcription of the worker's construction over
the `lookCalibration` block every profile carries, pinned to the worker's
numbers by `tests/test_look_rebuild.py`'s fixture), so a drag redraws one frame
behind the finger. DRO rides that same route because it is one scalar gain per
pixel, and a scalar commutes with the matrix's 3x3 (not with its quadratic
lift or with SSCS's highlight threshold, but both act where DRO's gain is
near 1). What
travels with the profile is a gain table plus the engine's 8×6×14 bilateral
grid, which the shader interpolates to recover the local log mean the gain is
indexed by.

Layered LRU caches make slider-driven re-requests cheap: camera-RGB per
(source, size, denoise) → re-applying a DCP skips the RAW decode; final linear
per full parameter set → repeat requests skip everything. Under the latter sits
a disk tier (`cache-<key>.f16` + `.json` beside the source, hardlinked into the
response, LRU-bounded across sessions by `LLR_DISK_CACHE_MB`), so a reopened
session skips the decode after a worker restart too. Sources and that cache
live under `$LLR_CACHE_DIR` (default `~/.cache/llr`), outside the checkout, and
stay until the photo is removed from the library.

Generative erase rides on the same response (`erase.py`): render-linear may
carry brushed strokes, in the decode's own source-normalised frame, and each is
refilled by Moebius — a 0.22B latent inpainting model, run as ONNX — before the
pixels leave. The region goes to the model through an invertible tone map and
comes back to scene-linear, so the fill is just more source pixels and every
browser-side edit reaches it. The caches above keep the frame as decoded; the
fills are layered on per response and cached by the decode (minus its size) and
the strokes up to each one, so a preview and an export share them.

GPU models never run in the worker process itself. DirectML returns device
memory only when a process exits, so a model run in the long-lived worker would
pin its peak VRAM (BiRefNet: 11-21 GB) for good and starve the browser's WebGL.
`gpu_host.py` runs MoGe (relight geometry, ~1.8 GB) and Moebius (erase,
~6.6 GB) in a child started on demand and stopped after it idles (60 s, or 10 s
once Moebius is loaded), which hands all of it back; the AI mask models run on
the CPU (`ai_masks.py`). `LLR_GPU=0` keeps everything on the CPU.

## Catalog: api (`apps/api/src/catalog.ts`)

What is in the library lives in one SQLite file, `$LLR_CACHE_DIR/catalog.db`
(Node's built-in `node:sqlite`, WAL): the virtual folder tree, every photo
with the EXIF a library view sorts and labels by, and each photo's edit —
snapshot plus capped undo history — as JSON. The browser holds none of it
beyond what is on screen, so two tabs cannot disagree and a cleared browser
profile loses nothing. Being the one copy of every edit, it is copied
(`catalog-backup.ts`): `VACUUM INTO backups/catalog-<date>.db` once a day,
seven kept, and once more before a schema migration alters it in place — a
copy of `catalog.db` alone would miss whatever is still in the WAL. A catalog
with a newer schema than the build knows is refused rather than opened. A photo's files stay in `sessions/<id>/`: the copied
source, the camera preview (`embedded.jpg`), a 384px `thumb.jpg` the worker
cuts from the same decode at import, and the decode cache above. Import is
`POST /photos`: copy the bytes, insert the row, ask the worker for previews
and metadata (one exiftool call, memoised for the decode that follows), and
answer with the finished record — the browser never polls for a thumbnail.
Removal deletes rows first and files best-effort; a directory that will not
go (Windows will not delete a RAW the worker still has open) is marked as
meant to be deleted, and the hourly sweep (`sweep.ts`) finishes it. Any other
directory the catalog no longer names — its row lost to a restored backup, say
— is not deleted but moved to `trash/`, without its rebuildable decode cache,
and kept for a week; one this server would not have named is left alone. Previews are served `immutable` under their UUID, so a grid
of thousands costs one request per thumbnail, ever.

## Render: web (`apps/web`)

`rendering/pipeline-renderer.ts` owns a single fused WebGL2 shader pass, split
by the view transform into a scene-referred and a display-referred half.
Scene-referred: white balance (Bradford CAT), exposure,
tonal model (PV2012-style) and clarity — the latter two over a blurred
log-luminance mask — then dehaze, vibrance/saturation, the colour mixer (control points
on the Oklab hue circle, `color-points.ts`). The view transform
(the camera profile's own tone curve) then takes the pixel display-referred, and the tone
curves (as baked LUT textures) and color grading run *after* it, on [0,1], as
does the final gamut map and sRGB/P3 encode. Uniform-only edits redraw in real
time; Contrast/Blacks are display-referred and re-bake the curve LUT; crop is a
per-frame affine on the sampling UVs (`u_texXform`), no re-decode; lens
distortion, vignetting and lateral CA are the shot's own tables sampled per
channel at the fetch (`lens.ts`), with Edit's fill scale — which also gives the
frame the sub-pixel resampling its exports owe part of their smoothness to; denoise/DCP
changes re-request linear data. Noise reduction is two-tier, as in Lightroom:
the RAW-domain stage above is the decode's, and a display-side luminance stage
(`passes.ts` `NOISE_LUMA_SHADER`, a bilateral on the finished frame, first in
the post chain so sharpening never sees the grain) drags in real time on top
of it. Masks (`rendering/masks.ts`, `docs/masking.md`)
are analytic components — luminance/colour range, linear/radial gradient —
packed into a uniform block; the shader evaluates each group's weight per pixel
and blends the *parameters* (exposure, WB, tonal, clarity, dehaze,
saturation/vibrance, hue) before those blocks run once.

The preview renders at the on-screen scale while a slider moves, and the
neighbourhood stages (sharpening, Spica, the luma NR passes, Marble) see a
different frame at that scale than at export. So once the edit holds still for
200 ms the renderer re-renders the visible frame at full resolution — the
export's own render — and shows a mipmapped downscale of it
(`PipelineRenderer.scheduleRefine`); what the preview settles on is what the
export looks like on screen.

`App.vue` holds the editing state; the mechanics live in composables
(`useCatalog`, `useHistory`, `useViewport`, `useCropEditor`, `useToneCurve`,
`useHistogram`, `useExport`) and `api.ts` (the binary protocol client).
One photo's edit is a `Snapshot` (`snapshot.ts`): the shape stored in the
catalog, embedded in an export, copied between photos and handed to the
assistant. `normalizeSnapshot` holds every rule about reading one an older
build stored, and runs wherever a stored snapshot is read — loading it into
the live state, and planning an export or a preview of a photo that is not
open — so the two cannot treat an old edit differently.
What the app is busy with is one state per owner (`activity.ts`): the active
photo's decode is a `DecodeState` only `loadSource`'s newest call moves, while
import and export keep their own flags and errors go to the toast — none of
them can end another's state. Whether a worker model can run (missing →
downloading → available) is followed in one place, `useModelStatus`.
`useCatalog` is the browser's half of the catalog: the folder tree, the open
folder's photos as plain (non-reactive) records, the active photo — which need
not be in that folder — and the edits touched this session, saved with a
debounce (`PUT /photos/:id/edit`; a keepalive request on unload). A save that
fails is retried until it lands and the footer says so meanwhile
(`editSaver.ts`) — the pixels are the browser's, so nothing else would show
that the server is gone. Removing photos is undoable for a few seconds: they
leave every list at once, but the server is told only when that window closes. The library
grid is ordered by `librarySort.ts` (a sort key and direction, then grouping
into sections) and windowed a row at a time (`useVirtualRows`: group headers
over bands of cells, so a row that was never mounted can still be hit-tested —
which is what a marquee drag selects through); the filmstrip windows its fixed
cells with `useVirtualStrip`, and both ride `useVirtualWindow`'s scroll/resize
plumbing with their own geometry. The grid's menu (`components/ContextMenu.vue`)
renames (`PATCH /photos/:id`), moves and removes the selection, and the folder
tree's inline new-folder editor is the one the grid's menu opens. Folders,
photos and OS drops all move by HTML5 drag-and-drop onto the tree. What is UI
state — open folder, expanded folders, active photo, view settings, sort and
grouping — stays in `localStorage`. `persistence.ts` is the pre-catalog
IndexedDB store, kept to migrate it: on first boot the browser hands its
photos and edits to `POST /catalog/adopt` and clears it.

## Export

Export re-renders at **full resolution in WebGL** from a frozen edit snapshot
(`useExport.ts`), then POSTs the JPEG to the worker, which copies the RAW's
full provenance EXIF (an opt-in "private-safe" mode strips GPS, serials,
owner name, and maker notes instead) and embeds the edit recipe as XMP:
structured `llr:*` fields plus a lossless JSON blob, spilling into
Extended-XMP chunks when a heavy edit overflows the 64 KB APP1 limit.

What file an export writes is its own setting, apart from how the photo is
shown on this screen: the long edge (the full-size render scaled down at
encode, so the stages tied to sensor pixels see the same frame at every size),
the JPEG quality, and sRGB or Display P3 — a P3 file carries the encoder's
embedded profile and an EXIF ColorSpace of "uncalibrated" to match.

A selection in the library exports as a batch (`exportMany`): the same
render, one photo after another, each from its own stored edit — a photo that
is not open is planned the way its background preview is (`offscreenPlan` in
`App.vue`), only at full resolution. The files go into a folder the user picks
where the browser can write to one (`showDirectoryPicker`), else out as one
download each; a name that is taken gets a number instead of being
overwritten.

## Assistant

The Assistant tab is a chat that edits the open photo. The agent loop
(`@earendil-works/pi-agent-core`) runs in the API (`apps/api/src/agent.ts`),
which holds the LLM key and streams events to the browser over SSE; every tool
the model calls — look at the render, read the edit, apply an edit — executes in
the browser against the same reactive state the sliders drive, so its changes
redraw, enter history and persist like hand edits. The tool schemas travel with
each prompt, so the API knows nothing about photography. The browser names the
model with each prompt. The key is one saved from the model settings
(`apps/api/src/credentials.ts`: a pi-ai credential store over
`credentials.json` in the cache directory, written by `PUT /agent/keys/<provider>`
and never read back out — the browser is told only a saved key's last four
characters), else the provider's usual env var.

## MCP

`POST /mcp` serves the library and the editor to outside agents (`mcp.ts`:
JSON-RPC in the stateless form of Streamable HTTP; `mcp-stdio.ts` relays stdio
clients to it), all of it run by the API (`mcp-tools.ts`), none of it needing
a tab of the user's:

- **Edits** are changed in the API with the web app's own code. Everything
  that defines an edit without drawing it — the slider table, the assistant's
  `set_edit` semantics, describe/diff, recipes, the packed edit form — lives
  in `apps/web/src/editCore.ts`, which imports nothing that touches the DOM or
  WebGL; the API loads that same file at runtime (`edit-core.ts`, under tsx),
  so there is one implementation, not a port. `EditService` reads the
  catalog's edit, applies a change as one history step and writes it back.
  What an edit needs from the decode (size, lens tables, the Sony look and DRO
  on offer) comes from a small `render-linear` probe, cached per photo and
  engine. Saved recipes are the catalog's too (`GET/PUT /recipes`).
- **Pixels** come from the WebGL pipeline, which stays the one source of
  truth: the API starts a headless Chrome/Edge of its own (`renderer-host.ts`)
  on the web app with `?renderer=1`. That page boots nothing; it holds an SSE
  stream on `/mcp/bridge` (`mcp-bridge.ts`, `useMcpBridge`) and renders the
  snapshots it is handed off-screen, as a batch export renders a photo that
  is not open (`render_view`, `render_pair`, `render_measure`,
  `render_sample`, `render_export`; an export's JPEG comes back as a PUT).
  It is stopped after five idle minutes and with the API. After an edit
  settles, the API has it render the photo's stored preview as well.
- **The user's tabs** hold the same stream as `user`: they report the photo
  they have open (the tools' default) and take the `edit`, `photo`,
  `catalog` and `recipes` events that follow a change, so what they show and
  their undo history stay the API's.
- **Concurrent writers** — a tab and an MCP client on one photo — are kept
  apart by the edit's revision (its `updatedAt`, strictly increasing). Every
  write names the revision it was made on, and the catalog refuses one whose
  base has moved on (`catalog.putEdit`, a 409 over HTTP). A tab whose save is
  refused takes the stored edit, losing the change it made in that moment
  rather than undoing one it never saw; the API's EditService, whose write
  is refused because a tab saved between its read and its write, reads again
  and applies its change on top.

## Testing

Pure logic is tested where it lives: vitest for the web rendering maths,
folder-tree helpers and the legacy store (`apps/web/src/**/__tests__`), vitest
for the API's protocol module and the catalog (against an in-memory SQLite),
pytest for the worker's DCP/XMP/crop/Bayer/metadata code (`apps/worker/tests`).
Pixel-level verification is manual/driven (see `.claude/skills/verify`) since
the render output is a GPU artifact.
