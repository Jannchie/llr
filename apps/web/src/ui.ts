// Small UI helpers and types shared between App.vue and its child components.

// One photo as the catalog (API catalog.ts) records it, plus where its two
// server-rendered images live. Metadata fields are null when the file carried
// no EXIF for them. Plain data, never made reactive: a folder holds thousands.
export type Photo = {
  id: string;
  folderId: number;
  name: string;
  ext: string;
  size: number;
  importedAt: number;
  /** The file's own mtime (the original's, as the import saw it). */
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
  thumbState: "pending" | "ready" | "failed";
  /** When the edited preview was last written; null if it never was. */
  previewAt: number | null;
  /** Camera preview JPEG, API-relative. */
  embeddedUrl: string;
  /** 384px thumbnail, API-relative. */
  thumbUrl: string;
  /** The app's own rendering of the edit (~1024px, versioned), API-relative;
   *  null until the photo has been shown with an edit. */
  previewUrl: string | null;
};

// The active photo as the editor sees it. `invalid` is frontend-only (set
// when the server can no longer decode the source, e.g. the API's cache root
// was cleared); never persisted.
export type Source = Photo & { invalid?: boolean };

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * How a frame was shot, as a photographer reads it off a camera: aperture,
 * shutter, ISO, focal length — whichever of them the file recorded.
 */
export function exposureSummary(p: Pick<Photo, "fnumber" | "exposure" | "iso" | "focal">): string[] {
  const out: string[] = [];
  if (p.fnumber) out.push(`ƒ/${+p.fnumber.toFixed(1)}`);
  if (p.exposure) {
    // Fractions below 0.4 s, the way a shutter dial reads; seconds above it.
    out.push(p.exposure >= 0.4 ? `${+p.exposure.toFixed(1)}s` : `1/${Math.round(1 / p.exposure)}s`);
  }
  if (p.iso) out.push(`ISO ${Math.round(p.iso)}`);
  if (p.focal) out.push(`${Math.round(p.focal)}mm`);
  return out;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

// Importable formats, in the order the dropzone names them. One list drives
// both the file picker's accept string and the hint under the dropzone, which
// had drifted apart — .srf/.sr2/.cr2 were accepted but went unmentioned.
// The aliases grouped under each label are accepted but not worth listing.
const IMPORT_FORMATS: { label: string; ext: string[] }[] = [
  { label: "ARW", ext: ["arw", "srf", "sr2"] },
  { label: "DNG", ext: ["dng"] },
  { label: "CR3", ext: ["cr2", "cr3"] },
  { label: "NEF", ext: ["nef"] },
  { label: "RAF", ext: ["raf"] },
  { label: "RW2", ext: ["rw2"] },
  { label: "ORF", ext: ["orf"] },
  { label: "JPEG", ext: ["jpg", "jpeg"] },
  { label: "PNG", ext: ["png"] },
  { label: "TIFF", ext: ["tif", "tiff"] },
];

/** Importable extensions, lower-case, without the dot. */
export const IMPORT_EXTENSIONS = new Set(IMPORT_FORMATS.flatMap(f => f.ext));

/** `accept` for the hidden file input. */
export const IMPORT_ACCEPT = IMPORT_FORMATS.flatMap(f => f.ext.map(e => `.${e}`)).join(",");

/** The format line under the dropzone. */
export const IMPORT_FORMAT_HINT = IMPORT_FORMATS.map(f => f.label).join(" · ");

/** A short id for a mask, a point, a stroke: unique within one edit. */
export const newId = (): string => Math.random().toString(36).slice(2, 8);

/**
 * Who a wheel gesture belongs to: whatever could take it when it began, and no
 * one else until it ends, so a scroll that starts on a panel does not turn into
 * an edit when a control slides under the pointer.
 */
export function wheelOwner<T>(): (e: WheelEvent, candidate: T | null) => T | null {
  const GAP_MS = 200;
  let end = 0, owner: T | null = null;
  return (e, candidate) => {
    if (e.timeStamp > end) owner = candidate;
    end = e.timeStamp + GAP_MS;
    return owner;
  };
}
