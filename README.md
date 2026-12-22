# LLR

LLR is a browser RAW editor for Sony shooters. It renders an ARW the way the
camera did — Creative Look, DRO and all — and lets an LLM agent do the edit from
one sentence.

Two things it does that Lightroom does not:

## The camera's colour, not Adobe's

Three pairs, same crop of the same ARW, swapping in step:

![Imaging Edge vs LLR, camera JPEG vs LLR, camera JPEG vs Lightroom Classic](docs/readme/three-pairs-can.png)

![Imaging Edge vs LLR, camera JPEG vs LLR, camera JPEG vs Lightroom — sunflowers](docs/readme/three-pairs-sunflowers.png)

*Left: Sony's own RAW converter (Imaging Edge) ↔ LLR at the same settings.
Middle: camera JPEG ↔ LLR at its defaults. Right: camera JPEG ↔ Lightroom
(Camera FL profile, defaults) — watch the greens lose their colour, the petals
turn, and the whole frame lift.*

Measured (CIEDE2000 mean over the frame, per pixel and after a low-pass that
drops texture and keeps what a flick between the two shows; [method,
per-region tables and a 124-frame sample](docs/readme/colour-fidelity.md)):

| Pair | ΔE00, three frames | ΔE00 low-pass |
|---|---|---|
| Imaging Edge ↔ LLR, same settings | 1.04 / 0.82 / 0.59 | 0.73 / 0.45 / 0.41 |
| Camera JPEG ↔ LLR, defaults | 1.40 / 0.94 / 0.80 | 1.00 / 0.46 / 0.60 |
| Camera JPEG ↔ Lightroom | 2.92 / 5.64 / 6.86 | 2.66 / 5.68 / 6.75 |

Every ARW carries the calibration Imaging Edge renders from: the body's colour
matrix and the tone curve and chroma terms of each Creative Look. LLR reads
them back and runs that pipeline, so what you see first is Sony's own render
— at RAW depth, with every slider still live. On top of that, *camera match*
(a switch) applies what the body's JPEG does that Imaging Edge does not: the
engine's own highlight roll-off without the LUT that costs saturation, and a
fitted correction of a couple of L\* and a few percent of chroma, measured
against the camera's JPEGs. Lightroom's Camera Matching profiles approximate
the same look from a fitted DCP, and saturated colour is where that drifts.

What that buys you, after the shot:

- All of the body's Creative Looks (ST, PT, VV, FL, IN, …) switchable per
  image, with the look's own tweaks on the camera's scale.
- DRO as the camera applied it, or any of Imaging Edge's levels.
- Sony's own RAW-domain noise reduction.

Anything that is not a Sony RAW renders through an Adobe DCP instead, and the
engine is a per-image switch.

## Edit by describing it

![The Assistant tab: a prompt, the tool calls it made, and the result](docs/readme/assistant.jpg)

The Assistant is an agent with tools over the same state the sliders drive. It
looks at the render, edits (Basic sliders, the colour mixer, colour grading, curves, crop,
masks, Creative Look, DRO, denoise), compares before/after, measures clipping,
and iterates until the intent reads without over-correction. Every change is a
history step: undo it, or take over by hand mid-way. The prompt above cost
$0.40 on `gpt-5.6-sol`. Bring your own key; any provider `pi-ai` knows works.

The same tools, and the library besides, are an MCP server for any outside
agent (Claude Code, Claude Desktop, an IDE): see [Use it from an MCP
client](#use-it-from-an-mcp-client).

## Run it

Node 22+, pnpm 10, [uv](https://docs.astral.sh/uv/) for the Python worker,
[exiftool](https://exiftool.org/) on the `PATH`, and a WebGL2 browser. exiftool
is not optional for RAWs: it is how the worker reads which camera, Creative Look
and lens a frame came from, and without it there is no Sony rendering to show.

```bash
pnpm install
pnpm dev        # api on :41190, web on the port Vite prints
```

Both listen on this machine only. `pnpm dev:lan` serves the web app to the
local network instead (a phone, the Windows side of WSL) — and with it the
library and the saved API keys to anything on that network, so use it on one
you trust.

Drop a RAW on the page. Then, optionally:

- Adobe DCP profiles for non-Sony RAWs: copy `Camera/` from a DNG Converter or
  Lightroom install to `vendor/adobe-camera-profiles/Camera/`.
- The Assistant: pick the model in the panel, and paste the provider's API key
  in its model settings (saved to `credentials.json` in the cache directory
  below). Exporting `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` (or another
  provider's usual variable) before `pnpm dev` works too; a saved key wins.
  One prompt is stopped after 40 model calls or $2, whichever comes first —
  `LLR_AGENT_MAX_CALLS` / `LLR_AGENT_MAX_COST` change that, `0` lifts it.
- Everything the server keeps — the catalog (folders, photos, edits), the
  imported files, decode cache — lives under `~/.cache/llr`
  (`LLR_CACHE_DIR`), never in the checkout, and imports stay until you remove
  them from the library. The catalog is the only copy of your edits, so a
  consistent copy of it is written to `backups/` there once a day (the last
  seven are kept) and before any schema migration; to restore one, stop LLR
  and put it in place of `catalog.db`, removing `catalog.db-wal` and `-shm`. Drop files or whole folders onto the folder tree to
  import them (a dropped folder keeps its structure); `G` and `E` switch
  between the library grid and the develop view. In the grid, the bar above it
  sorts by capture time, file modified time, camera, ISO and the rest, and
  groups by day, month, year, camera, lens or type. It behaves like a file
  manager: marquee-select from the empty space, `Ctrl`/`Shift` click and the
  arrow keys, `F2` to rename in place, `Delete` to remove, and a right-click
  menu on a photo (or on the empty space) to open, rename, move to a folder,
  select, or import into the folder you are in.

## Use it from an MCP client

The API serves MCP at `http://127.0.0.1:41190/mcp` (Streamable HTTP, stateless)
while `pnpm dev` runs. For Claude Code:

```bash
claude mcp add --transport http llr http://127.0.0.1:41190/mcp
```

A client that only starts a local process gets the same server over stdio
from `apps/api/src/mcp-stdio.ts`, which relays to the running API — in Claude
Desktop's `claude_desktop_config.json`:

```json
{ "mcpServers": { "llr": { "command": "npx", "args": ["tsx", "/path/to/llr/apps/api/src/mcp-stdio.ts"] } } }
```

Everything runs on the server; no LLR tab needs to be open. The tools cover
the library (folders, photos, `import_photos` from paths on this machine,
stored previews, rename, move, delete), the edit of any photo (`get_edit`,
`set_edit`, `apply_recipe`, `undo` / `redo`, saved recipes), and renderings of
it (`view_image`, `compare`, `view_mask`, `measure`, `sample`, and
`export_photo`, which writes the JPEG to a path you give). The renderings come
from the app's own WebGL pipeline, in a headless Chrome or Edge the API starts
on the first call that needs one and stops after five idle minutes; set
`LLR_BROWSER` to its executable if it is not installed in the usual place.

An edit made over MCP is the app's edit: one step of its undo history, saved
at once, and shown live in a tab that has the photo open (which can undo it
like any other step). The editing tools default to the photo open in the tab
used last, so an agent can work on what you are looking at without being told
its id.

There is no authentication, as for the rest of the API: anything on this
machine that can reach the port can edit, export and delete in the library.

## More

- [ARCHITECTURE.md](ARCHITECTURE.md) — the three processes and why the
  browser's WebGL pass is the single source of truth for pixels.
- [docs/sony-edit-internals.md](docs/sony-edit-internals.md) and
  [sony_repro/PIPELINE.md](sony_repro/PIPELINE.md) — how the Imaging Edge
  pipeline was recovered, and how faithful each stage is.
- [docs/masking.md](docs/masking.md), [docs/assistant-ux.md](docs/assistant-ux.md)
- `pnpm check` runs typecheck, lint, and the web / api / worker test suites.

## License

MIT for the code — see [LICENSE](LICENSE). The Sony calibration tables LLR
ships and tests against are not covered by it; [NOTICE](NOTICE) says what they
are and where they come from. LLR is not affiliated with Sony or Adobe.
