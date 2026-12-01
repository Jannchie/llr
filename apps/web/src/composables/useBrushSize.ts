import { ref, watch, type Ref } from "vue";
import { clamp } from "../ui";

// One brush's size in screen px: its range, its default, the value kept in
// localStorage, and the [ / ] step. Every brush in the editor (erase, mask
// painting, liquify) is one of these, so a slider and the shortcut read the
// same bounds.
export type BrushSize = {
  size: Ref<number>;
  min: number;
  max: number;
  def: number;
  /** About a seventh larger or smaller, as in Photoshop; at least one px. */
  step: (dir: 1 | -1) => void;
};

export function useBrushSize(storeKey: string, def: number, min: number, max: number): BrushSize {
  const stored = Number(localStorage.getItem(storeKey));
  const size = ref(stored >= min && stored <= max ? stored : def);
  watch(size, v => localStorage.setItem(storeKey, String(v)));
  function step(dir: 1 | -1): void {
    const next = Math.round(size.value * (dir > 0 ? 1.15 : 1 / 1.15));
    size.value = clamp(next === size.value ? next + dir : next, min, max);
  }
  return { size, min, max, def, step };
}
