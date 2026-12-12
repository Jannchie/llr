"""SSCS — Imaging Edge's highlight desaturation, the stage just ahead of the matrix.

`ZcTaskSSCS` (exec 0x3860f0, integer path from 0x386a79) pulls a pixel's two
colour differences toward zero once all three channels are past a threshold,
the more so the brighter G and the brighter the smaller of R and B:

    triggered only when R > lo, G > lo and B > lo
    s1 = min(128, ((G - lo) << 7) / (hi - lo))          C division, toward zero
    m  = min(R, B);  s2 = 128 if m > hi else ((m - lo) << 7) / (hi - lo)
    k  = 128 - ((s1 * s2) >> 7)                         chroma kept, in 128ths
    dR = (R - G) * k;  dB = (B - G) * k
    Y  = (((32 R + 32 B + 64 G) << 7) - 32 dR - 32 dB) >> 14
    R' = ((Y << 7) + dR) >> 7;  B' = ((Y << 7) + dB) >> 7;  G' = Y

on the engine's 14-bit planes (8192 = white), the shifts arithmetic. hi = 7934
and lo = 2380 on every channel come from the render settings (+0xf82..0xf88),
read the same on an ILCE-7M4 and an ILCE-7CM2 frame; the weights are bytes
+0x1207.. dealt out by +0x84.. and come to 32 / 64 / 32.

PIPELINE.md §7.4 once filed this as "never fires": the frame it was measured on
never had all three channels past 2380. Bright, nearly neutral highlights do —
the cores of DSC00140's LED bokeh, 1.6% of that frame, moved by up to 4994.
Checked over the whole input space (sony_repro/tools/stage_inject.py, a 100^3
grid over 0..16383 written into the stage inside Edit.exe): this form is the
engine's output on every one of 1.17 M pixels, bit for bit.

Measured on the mosaic path (ITP); that the engine runs it the same way on an
M/S-size frame the body already demosaiced is assumed, not checked.
"""
from __future__ import annotations

import numpy as np
from numba import njit

HI = 7934
LO = 2380
W_RB = 32
W_G = 64


@njit(cache=True, nogil=True, inline="always")
def sscs_px(r: int, g: int, b: int) -> tuple[int, int, int]:
    """One pixel on the engine's integer planes; untriggered pixels unchanged."""
    if not (r > LO and g > LO and b > LO):
        return r, g, b
    s1 = ((g - LO) << 7) // (HI - LO)  # positive, so // is C's truncation
    if s1 > 128:
        s1 = 128
    m = b if r > b else r
    s2 = 128 if m > HI else ((m - LO) << 7) // (HI - LO)
    k = 128 - ((s1 * s2) >> 7)
    dr = (r - g) * k
    db = (b - g) * k
    y = (((W_RB * r + W_RB * b + W_G * g) << 7) - W_RB * dr - W_RB * db) >> 14
    return ((y << 7) + dr) >> 7, y, ((y << 7) + db) >> 7


def apply_reference(planes: np.ndarray) -> np.ndarray:
    """(..., 3) integer planes through SSCS, whole-array numpy. The oracle
    sscs_px is held to, written out from the disassembly separately."""
    a = np.asarray(planes, dtype=np.int64)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    trig = (r > LO) & (g > LO) & (b > LO)
    s1 = np.minimum(128, np.maximum(g - LO, 0) * 128 // (HI - LO))
    m = np.minimum(r, b)
    s2 = np.where(m > HI, 128, np.maximum(m - LO, 0) * 128 // (HI - LO))
    k = 128 - ((s1 * s2) >> 7)
    dr = (r - g) * k
    db = (b - g) * k
    y = (((W_RB * r + W_RB * b + W_G * g) << 7) - W_RB * dr - W_RB * db) >> 14
    out = np.stack([((y << 7) + dr) >> 7, y, ((y << 7) + db) >> 7], axis=-1)
    return np.where(trig[..., None], out, a)
