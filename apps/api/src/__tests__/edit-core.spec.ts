import { beforeEach, describe, expect, it } from "vitest";

import { Catalog, ROOT_FOLDER_ID, type PhotoRow } from "../catalog.js";
import { EditService, type FrameMeta } from "../edit-core.js";

// A frame as a small Sony decode reports it, minus the colour data the
// tests do not need: no lens tables, no look.
const META: FrameMeta = { width: 512, height: 341, fullWidth: 7008, fullHeight: 4672, colorProfile: { kind: "dcp" } };

let catalog: Catalog;
let photo: PhotoRow;
let events: string[];
let probes: number;
let service: EditService;
beforeEach(() => {
  catalog = new Catalog(":memory:");
  photo = catalog.insertPhoto({ id: "3a2752e0-d3a7-4b2e-89e6-14cc132f2417", folderId: ROOT_FOLDER_ID, name: "DSC01157.ARW", ext: ".arw", size: 1 });
  events = [];
  probes = 0;
  service = new EditService(catalog, {
    changed: id => events.push(`changed ${id}`),
    recipesChanged: () => events.push("recipes"),
    probe: async () => { probes += 1; return META; },
  });
});

describe("edits changed on the server", () => {
  it("describes a photo's edit with the web app's own semantics, probing its frame once", async () => {
    const c = await service.core();
    const { snapshot, frame } = await service.read(photo);
    const d = c.describeSnapshot(snapshot, frame) as { image: { width: number }; sliders: Record<string, { value: number; min: number }> };
    expect(d.image.width).toBe(7008);
    expect(d.sliders.exposure).toMatchObject({ value: 0, min: -5 });
    await service.read(photo);
    expect(probes).toBe(1);
  });

  it("describes only what differs from a fresh edit unless asked for every field", async () => {
    await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure: 0.6 }, hsl: { green: { sat: 8 } } }, f));
    const c = await service.core();
    const { snapshot, frame } = await service.read(photo);
    const d = c.describeChanges(snapshot, frame) as Record<string, unknown> & { image: { orientedWidth: number; orientedHeight: number } };
    expect(d.sliders).toEqual({ exposure: 0.6 });
    expect(d.colorPoints).toEqual([{ hue: 142.5, shift: 0, sat: 8, lum: 0, width: 40, tension: 0 }]);
    expect(d).not.toHaveProperty("curve");
    expect(d).not.toHaveProperty("masks");
    // At full size, not the probe's.
    expect([d.image.orientedWidth, d.image.orientedHeight]).toEqual([7008, 4672]);
    expect(JSON.stringify(d).length).toBeLessThan(JSON.stringify(c.describeSnapshot(snapshot, frame)).length / 3);
  });

  it("reports a mask change as one line per mask", async () => {
    const face = { name: "face", components: [{ type: "radial", op: "add", cx: 0.5, cy: 0.4, rx: 0.1, ry: 0.1, angle: 0, feather: 50 }], adjust: { exposure: 0.3 } };
    const r = await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { masks: [face] }, f));
    expect(r.changed).toEqual({ "masks[0]": { from: null, to: expect.stringMatching(/^"face" radial\(cx 0\.5 cy 0\.4 .*feather 50\) → exposure 0\.3$/) } });
    const r2 = await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { masks: [] }, f));
    expect(r2.changed).toEqual({ "masks[0]": { from: expect.stringContaining("\"face\""), to: null } });
  });

  it("makes set_edit one history step, saved, with the tabs asked first and told after", async () => {
    const r = await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure: 0.6, contrast: 20 } }, f));
    expect(r.changed).toEqual({ exposure: { from: 0, to: 0.6 }, contrast: { from: 0, to: 20 } });
    expect(events).toEqual([`changed ${photo.id}`]);
    const stored = catalog.getEdit(photo.id)!;
    expect(stored.historyIndex).toBe(1);
    expect(stored.history).toHaveLength(2);
    expect((stored.snapshot as { recipe: { exposure: number } }).recipe.exposure).toBe(0.6);
    // Out of range is clamped as the slider would.
    const r2 = await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure: 99 } }, f));
    expect(r2.changed.exposure).toEqual({ from: 0.6, to: 5 });
  });

  it("writes nothing for a change that changes nothing", async () => {
    const r = await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure: 0 } }, f));
    expect(r.changed).toEqual({});
    expect(catalog.getEdit(photo.id)).toBeNull();
  });

  it("undoes and redoes through the stored history, and drops the redo tail on a new change", async () => {
    for (const exposure of [0.3, 0.6]) await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure } }, f));
    expect((await service.step(photo, -1)).changed.exposure).toEqual({ from: 0.6, to: 0.3 });
    expect((await service.step(photo, -5)).steps).toBe(1);
    expect((await service.step(photo, -1)).steps).toBe(0);
    expect((await service.step(photo, 1)).changed.exposure).toEqual({ from: 0, to: 0.3 });
    await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { contrast: 10 } }, f));
    expect((await service.step(photo, 1)).steps).toBe(0);
    expect(catalog.getEdit(photo.id)!.history).toHaveLength(3);
  });

  it("commits an edit the history does not hold before undoing, as the app's undo does", async () => {
    const c = await service.core();
    const base = c.normalizeSnapshot(c.defaultSnapshot(photo.name));
    const dirty = c.normalizeSnapshot({ ...base, recipe: { ...(base.recipe as object), exposure: 1 } });
    catalog.putEdit(photo.id, c.packEdit({ snapshot: dirty, history: [base], historyIndex: 0 }) as never);
    const r = await service.step(photo, -1);
    expect(r.changed.exposure).toEqual({ from: 1, to: 0 });
    expect(catalog.getEdit(photo.id)!.history).toHaveLength(2);
  });

  it("keeps compare's before: as first seen, and before the last change", async () => {
    await service.read(photo);
    await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure: 0.3 } }, f));
    await service.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure: 0.6 } }, f));
    const exposureOf = (s: Record<string, unknown>) => (s.recipe as { exposure: number }).exposure;
    expect(exposureOf(await service.baseline(photo, "previous"))).toBe(0.3);
    expect(exposureOf(await service.baseline(photo, "first"))).toBe(0);
    expect(exposureOf(await service.baseline(photo, "original"))).toBe(0);
  });

  it("lands on top of a tab's save that arrives mid-change instead of writing over it", async () => {
    const c = await service.core();
    let raced = false;
    await service.mutate(photo, (s, f, core) => {
      if (!raced) {
        raced = true;
        // A tab saves contrast 40 between the service's read and its write.
        const tab = core.normalizeSnapshot({ ...s, recipe: { ...(s.recipe as object), contrast: 40 } });
        catalog.putEdit(photo.id, core.packEdit({ snapshot: tab, history: [s, tab], historyIndex: 1 }) as never);
      }
      return core.assistantEditOf(s, { sliders: { exposure: 0.5 } }, f);
    });
    const stored = c.unpackEdit(catalog.getEdit(photo.id)!);
    expect(stored.snapshot.recipe).toMatchObject({ exposure: 0.5, contrast: 40 });
    expect(stored.history).toHaveLength(3);
  });

  it("reads a photo's edit after a change to it already under way", async () => {
    // set_edit probes the photo's frame before it writes; hold the probe there.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const slow = new EditService(catalog, { changed: () => {}, recipesChanged: () => {}, probe: async () => { await held; return META; } });
    const change = slow.mutate(photo, (s, f, c) => c.assistantEditOf(s, { sliders: { exposure: 0.7 } }, f));
    const seen = slow.snapshot(photo);
    release();
    await change;
    expect(((await seen) as { recipe: { exposure: number } }).recipe.exposure).toBe(0.7);
  });

  it("keeps the saved recipes in the catalog", async () => {
    const c = await service.core();
    const s = c.assistantEditOf(c.normalizeSnapshot(c.defaultSnapshot()), { sliders: { contrast: 30 } }, (await service.read(photo)).frame);
    await service.setRecipes([{ name: "punch", data: c.extractRecipe(s) }, { name: "", data: c.extractRecipe(s) }, { name: "junk", data: 1 }]);
    const saved = await service.recipes();
    expect(saved.map(r => r.name)).toEqual(["punch"]);
    expect(events).toContain("recipes");
    const applied = c.normalizeSnapshot(c.applyRecipe(c.normalizeSnapshot(c.defaultSnapshot()), saved[0].data));
    expect((applied.recipe as { contrast: number }).contrast).toBe(30);
  });
});
