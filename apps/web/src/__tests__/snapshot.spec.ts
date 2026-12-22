import { describe, expect, it } from "vitest";
import { defaultCrop } from "../rendering/crop";
import { defaultToneCurve } from "../rendering/curve";
import { makeLiquifyStroke } from "../rendering/liquify";
import { defaultAdjust, type MaskGroup } from "../rendering/masks";
import { defaultRelight } from "../rendering/relight";
import {
  DRO_AUTO, LOOK_SCALE, defaultDenoise, defaultGrading, defaultRecipe, defaultSnapshot, lookStopsToPanel,
  normalizeSnapshot, revertStep, type NormalizedSnapshot, type Snapshot,
} from "../snapshot";

/** What the first builds stored: the Basic sliders of the time, HSL, grading, curve, crop and a DCP. */
function earliest(): Snapshot {
  return {
    recipe: { exposure: 0.5, contrast: 10, highlights: 0, shadows: 0, whites: 0, blacks: 0, vibrance: 0, saturation: 0, temperature: 5200, tint: 4, clarity: 0, dehaze: 0 } as Snapshot["recipe"],
    hslHue: [0, 0, 0, 0, 0, 0, 0, 0], hslSat: [0, 0, 0, 0, 0, 0, 0, 0], hslLum: [0, 0, 0, 0, 0, 0, 0, 0],
    grading: defaultGrading(),
    curve: defaultToneCurve(),
    crop: defaultCrop(),
    dcp: "Camera Standard",
  };
}

const point = (id: string, hue: number, dH = 0) => ({ id, hue, dH, dS: 0, dL: 0, width: 40, tension: 0 });

describe("normalizeSnapshot", () => {
  it("leaves a current snapshot as it is", () => {
    const now = defaultSnapshot("DSC0001.ARW");
    expect(normalizeSnapshot(now)).toEqual(now);
  });

  it("is stable across the JSON round trip a stored edit makes", () => {
    const once = normalizeSnapshot(earliest());
    expect(normalizeSnapshot(JSON.parse(JSON.stringify(once)) as Snapshot)).toEqual(once);
  });

  it("gives a snapshot from before a field existed what that build rendered", () => {
    const s = normalizeSnapshot(earliest());
    // Recipe keys added since get their defaults, and what was stored stands.
    expect(s.recipe).toEqual({ ...defaultRecipe(), exposure: 0.5, contrast: 10, temperature: 5200, tint: 4 });
    expect(s.recipe.lensDistortion).toBe(100);
    // No aspect lock: the stored crop box predates the lock and need not fit it.
    expect(s.aspect).toBe("free");
    // Before the Sony engine there was only the DCP.
    expect(s.profile).toBe("standard");
    expect(s.denoise).toEqual(defaultDenoise());
    expect(s.look).toBeNull();
    expect(s.lookStyle).toBeNull();
    expect(s.dro).toBeNull();
    expect(s.droLevel).toBe(DRO_AUTO);
    // Rendered without either, though a new photo starts with camera match on.
    expect(s.sonyAdvancedColour).toBe(false);
    expect(s.sonyCameraMatch).toBe(false);
    expect(defaultSnapshot().sonyCameraMatch).toBe(true);
    expect(s.masks).toEqual([]);
    expect(s.erase).toEqual([]);
    expect(s.relight).toEqual(defaultRelight());
    expect(s.bypass).toEqual([]);
  });

  it("fills a denoise block that predates one of its fields from the defaults", () => {
    const stored = { ...earliest(), denoise: { enabled: false, amount: 80 } } as unknown as Snapshot;
    expect(normalizeSnapshot(stored).denoise).toEqual({ ...defaultDenoise(), enabled: false, amount: 80 });
  });

  it("converts a look stored in the camera's stops to the panel scale", () => {
    const stops = { contrast: 2, highlights: -1, shadows: 3, fade: 1, saturation: -3, clarity: 2 };
    const s = normalizeSnapshot({ ...earliest(), look: stops as unknown as Snapshot["look"] });
    expect(s.look).toEqual({ contrast: 10, highlights: -5, shadows: 15, white: 0, black: 0, fade: 10, hue: 0, saturation: -25, clarity: 20 });
    expect(s.look).toEqual(lookStopsToPanel(stops));
    expect(s.lookScale).toBe(LOOK_SCALE);
  });

  it("keeps a look that is already on the panel scale, as a copy", () => {
    const look = { contrast: 12, highlights: 0, shadows: 0, white: 5, black: 0, fade: 0, hue: 0, saturation: 30, clarity: 0 };
    const stored: Snapshot = { ...earliest(), look, lookScale: LOOK_SCALE };
    const s = normalizeSnapshot(stored);
    expect(s.look).toEqual(look);
    expect(s.look).not.toBe(look);
  });

  it("completes a mask's adjustments from before one of them existed", () => {
    const group = { id: "m1", enabled: true, invert: false, components: [], adjust: { exposure: 0.4 } } as unknown as MaskGroup;
    const s = normalizeSnapshot({ ...earliest(), masks: [group] });
    expect(s.masks[0].adjust).toEqual({ ...defaultAdjust(), exposure: 0.4 });
  });

  it("returns nothing that aliases the stored snapshot", () => {
    const stored = { ...defaultSnapshot(), colorPoints: [point("a", 100, 5)], erase: [{ id: "e1", points: [[0.1, 0.2]] as [number, number][], radius: 0.02 }] };
    const s = normalizeSnapshot(stored);
    s.recipe.exposure = 3;
    s.colorPoints[0]!.dH = 9;
    s.crop.w = 0.5;
    s.erase[0].points.push([0.3, 0.4]);
    s.bypass.push("curve");
    expect(stored.recipe.exposure).toBe(0);
    expect(stored.colorPoints[0]!.dH).toBe(5);
    expect(stored.crop.w).toBe(1);
    expect(stored.erase[0].points).toHaveLength(1);
    expect(stored.bypass).toEqual([]);
  });

  it("reads the eight bands of an older record as points, and points over bands", () => {
    const s = normalizeSnapshot({ ...earliest(), hslSat: [0, 0, 0, 40] });
    expect(s.colorPoints.map(p => [p.id, p.dS])).toEqual([["band2", 0], ["band3", 0.4], ["band4", 0]]);
    expect(s).not.toHaveProperty("hslSat");
    expect(normalizeSnapshot({ ...earliest(), hslSat: [50], colorPoints: [] }).colorPoints).toEqual([]);
  });
});

describe("defaultSnapshot", () => {
  it("picks Sony's engine for Sony's files and the DCP for anything else", () => {
    expect(defaultSnapshot("DSC01157.ARW").profile).toBe("sony");
    expect(defaultSnapshot("old.sr2").profile).toBe("sony");
    expect(defaultSnapshot("IMG_0001.CR3").profile).toBe("standard");
    expect(defaultSnapshot().profile).toBe("standard");
  });
});

describe("revertStep", () => {
  /** A history built by applying `steps` in turn to a fresh snapshot. */
  function historyOf(...steps: ((s: NormalizedSnapshot) => void)[]): NormalizedSnapshot[] {
    const out = [defaultSnapshot()];
    for (const step of steps) {
      const next = normalizeSnapshot(out[out.length - 1]);
      step(next);
      out.push(next);
    }
    return out;
  }
  const without = (h: NormalizedSnapshot[], i: number) => revertStep(h[h.length - 1], h[i - 1], h[i]);
  const mask = (id: string): MaskGroup => ({ id, enabled: true, invert: false, components: [], adjust: defaultAdjust() });

  it("takes a middle step out and keeps the ones after it", () => {
    const h = historyOf(
      s => { s.recipe.exposure = 1; },
      s => { s.recipe.contrast = 20; },
      s => { s.colorPoints.push(point("a", 100, 30)); },
    );
    const out = without(h, 2)!;
    expect(out.recipe.contrast).toBe(0);
    expect(out.recipe.exposure).toBe(1);
    expect(out.colorPoints).toEqual([point("a", 100, 30)]);
  });

  it("puts back only the keys the step changed", () => {
    const h = historyOf(
      s => { s.recipe.exposure = 1; s.grading.shS = 10; },
      s => { s.recipe.shadows = 40; s.grading.hlS = 25; s.colorPoints.push(point("a", 50, 5)); },
      s => { s.recipe.exposure = 2; s.colorPoints.push(point("b", 200, -8)); },
    );
    const out = without(h, 2)!;
    expect(out.recipe).toEqual({ ...defaultRecipe(), exposure: 2 });
    expect(out.grading).toEqual({ ...defaultGrading(), shS: 10 });
    expect(out.colorPoints).toEqual([point("b", 200, -8)]);
  });

  it("leaves alone what a later step changed again", () => {
    const h = historyOf(
      s => { s.recipe.exposure = 1; s.recipe.contrast = 20; },
      s => { s.recipe.exposure = 2; },
    );
    const out = without(h, 1)!;
    // Exposure is the later step's now; contrast is still this step's.
    expect(out.recipe.exposure).toBe(2);
    expect(out.recipe.contrast).toBe(0);
  });

  it("has nothing to take back once every change was changed again", () => {
    const h = historyOf(
      s => { s.recipe.exposure = 1; },
      s => { s.recipe.exposure = 2; },
    );
    expect(without(h, 1)).toBeNull();
    expect(revertStep(h[2], h[1], h[1])).toBeNull();
  });

  it("reverts one tone-curve channel and leaves the others", () => {
    const h = historyOf(
      s => { s.curve.red = [{ x: 0, y: 0 }, { x: 0.5, y: 0.6 }, { x: 1, y: 1 }]; },
      s => { s.curve.parametric.shadows = -20; },
      s => { s.curve.parametric.lights = 15; },
    );
    const out = without(h, 1)!;
    expect(out.curve.red).toEqual(defaultToneCurve().red);
    expect(out.curve.parametric).toEqual({ ...defaultToneCurve().parametric, shadows: -20, lights: 15 });
    expect(without(h, 2)!.curve.parametric.shadows).toBe(0);
  });

  it("drops a mask the step added, by id, keeping masks added since", () => {
    const h = historyOf(
      s => { s.masks.push(mask("a")); },
      s => { s.masks.push(mask("b")); },
      s => { s.masks.push(mask("c")); },
    );
    expect(without(h, 2)!.masks.map(g => g.id)).toEqual(["a", "c"]);
  });

  it("keeps an added mask that has been adjusted since, and reverts the adjustment on its own", () => {
    const h = historyOf(
      s => { s.masks.push(mask("a")); },
      s => { s.masks[0].adjust.exposure = 0.5; },
      s => { s.masks[0].adjust.saturation = 20; },
    );
    expect(without(h, 1)).toBeNull();
    const out = without(h, 2)!;
    expect(out.masks[0].adjust).toEqual({ ...defaultAdjust(), saturation: 20 });
  });

  it("brings back a mask the step removed, where it was", () => {
    const h = historyOf(
      s => { s.masks.push(mask("a"), mask("b"), mask("c")); },
      s => { s.masks.splice(1, 1); },
      s => { s.recipe.exposure = 1; },
    );
    const out = without(h, 2)!;
    expect(out.masks.map(g => g.id)).toEqual(["a", "b", "c"]);
    expect(out.recipe.exposure).toBe(1);
  });

  it("removes the liquify strokes of one step from between the others", () => {
    const [a, b, c] = [0.2, 0.4, 0.6].map(u => makeLiquifyStroke("push", [[u, 0.5], [u + 0.05, 0.5]], 0.05, 0.5));
    const h = historyOf(
      s => { s.liquify.push(a); },
      s => { s.liquify.push(b); },
      s => { s.liquify.push(c); },
    );
    expect(without(h, 2)!.liquify).toEqual([a, c]);
    // The same strokes read back from a record that stored each snapshot's own copy.
    const stored = h.map(s => normalizeSnapshot(JSON.parse(JSON.stringify(s)) as Snapshot));
    expect(without(stored, 2)!.liquify).toEqual([a, c]);
  });

  it("switches a panel back on, or off, as the step found it", () => {
    const h = historyOf(
      s => { s.bypass.push("hsl"); },
      s => { s.bypass.push("curve"); },
      s => { s.bypass.splice(0, 1); },
    );
    expect(without(h, 2)!.bypass).toEqual([]);
    expect(without(h, 3)!.bypass).toEqual(["hsl", "curve"]);
  });

  it("puts the crop back whole, and the aspect lock only along with it", () => {
    const h = historyOf(
      s => { s.crop.w = 0.5; s.crop.h = 0.5; s.aspect = "1:1"; },
      s => { s.recipe.exposure = 1; },
    );
    const out = without(h, 1)!;
    expect(out.crop).toEqual(defaultCrop());
    expect(out.aspect).toBe(defaultSnapshot().aspect);

    const moved = historyOf(
      s => { s.crop.w = 0.5; s.crop.h = 0.5; s.aspect = "1:1"; },
      s => { s.crop.cx = 0.4; },
    );
    // The box was moved since: it stays, and so does the lock it was drawn under.
    expect(without(moved, 1)).toBeNull();
  });

  it("gives back a snapshot the edit state can take", () => {
    const h = historyOf(
      s => { s.masks.push(mask("a")); s.recipe.exposure = 1; },
      s => { s.recipe.contrast = 20; },
    );
    const out = without(h, 1)!;
    expect(normalizeSnapshot(out)).toEqual(out);
    expect(h[2].masks).toHaveLength(1);
    expect(h[2].recipe.exposure).toBe(1);
  });
});
