"""LinearMatrix16 — Imaging Edge's segmented colour matrix.

This is the whole of Sony's colour step: no XYZ detour, no separate camera-to-
standard-space matrix. `ZcTaskSIMDLinearMatrix16` applies not one 3x3 but a
*hue-segmented* family of them:

1. The ARW carries a 6 x 16 knot table (sr2.py). The six rows are m01, m02, m10,
   m12, m20, m21, stored negated; the diagonal is implied by "every row sums to
   1", i.e. the matrix leaves neutrals untouched.
2. Those 16 knots expand to 1024 matrices by *circular* linear interpolation,
   knots sitting at 0, 64, ..., 960, with the last segment wrapping back to knot
   0. Verified against a live dump of the engine's expanded table: max diff 0.0.
3. Each pixel picks its matrix by a 0..1023 hue-angle index, computed as the
   engine computes it (kernel 0x3810b0, `hue_index` below): the angle of
   (R - Y, B - Y) about Y = (109 R + 366 G + 37 B) / 512, as an octant offset
   plus a 512-entry atan table indexed by 512 * min/max. This replaced a real
   atan2 plus a LUT calibrated on photographs, which was fine where photos have
   pixels and picked a segment up to 64 off on very saturated colour.
4. On top of the 3x3 sits a second-order lift (kernel 0x37f8e0, the half of
   each 72-byte table entry that holds I - M): per output channel
   q = sum_j (I - M)[c, j] * x_j^2 / 16384 on the engine's 14-bit planes, and
   q is added only where it is positive. A three-value dead zone (param block
   +0x214, read as 0) sits in that branch; at 0 it is just max(q, 0).

The lift is what keeps a saturated colour from collapsing as it brightens.
For a strong blue the G row's I - M carries +0.15 on B^2, so G rises with B
squared: on DSC00140 (blue LED bokeh) the 3x3 alone left G up to 1611 of
16383 low and turned the lights magenta. Rows of I - M sum to 0, so neutrals
still come through untouched — but the transform is no longer
scale-invariant: it has to be fed camera RGB on the engine's own scale,
1.0 = 8192 (sony/itp.py), and in those units the lift is
sum_j (I - M)[c, j] * x_j^2 * QUAD_SCALE.

Measured over the whole input space, not on photographs
(sony_repro/tools/stage_inject.py: a 100^3 grid over 0..16383 written into
the stage's input, DSC00140's table): 95.3% of the million colours come out
bit-exact, 98.6% within 1 and 99.4% within 4 of 16383, worst 21. What is
left is float-order-sized (3-4 on values near 16000) and was not chased.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .itp import ENGINE_WHITE

N_KNOT = 16
KNOT_STEP = 64
N_INDEX = N_KNOT * KNOT_STEP  # 1024
OFFDIAG = ((0, 1), (0, 2), (1, 0), (1, 2), (2, 0), (2, 1))
#: The lift's divisor in the engine is 16384 on planes where 8192 is white;
#: with camera RGB normalised to 1.0 = 8192 that is 8192 / 16384. Both are
#: powers of two, so the rescaling is exact in float32.
QUAD_SCALE = np.float32(ENGINE_WHITE / 16384.0)

#: The index kernel's atan table (Edit.exe 0x467ee0): entry k is
#: atan(k / 512) in 1024ths of a turn, rounded — all 512 match the formula.
ATAN_TABLE = np.rint(np.arctan(np.arange(512) / 512.0) * 512.0 / np.pi).astype(np.float32)
#: The luma the hue is measured about, in 512ths: BT.709's weights.
HUE_WEIGHTS = (np.float32(109.0), np.float32(366.0), np.float32(37.0))


def matrices_from_coeff(coeff: np.ndarray) -> np.ndarray:
    """(6, 16) knot coefficients -> (16, 3, 3) knot matrices."""
    o = -np.asarray(coeff, dtype=np.float32)
    m = np.zeros((o.shape[1], 3, 3), dtype=np.float32)
    for k, (i, j) in enumerate(OFFDIAG):
        m[:, i, j] = o[k]
    m[:, 0, 0] = 1 - o[0] - o[1]
    m[:, 1, 1] = 1 - o[2] - o[3]
    m[:, 2, 2] = 1 - o[4] - o[5]
    return m


def expand(knots: np.ndarray) -> np.ndarray:
    """(16, 3, 3) knot matrices -> (1024, 3, 3), circular linear interpolation."""
    k = np.asarray(knots, dtype=np.float32)
    idx = np.arange(N_INDEX)
    b = idx // KNOT_STEP
    t = ((idx - b * KNOT_STEP) / np.float32(KNOT_STEP)).astype(np.float32)
    lo, hi = k[b], k[(b + 1) % N_KNOT]
    return (lo + (hi - lo) * t[:, None, None]).astype(np.float32)


def hue_index(rgb: np.ndarray) -> np.ndarray:
    """Linear RGB -> 0..1023 hue-angle index, the engine's kernel 0x3810b0 in
    its own float32 order.

    u = R - Y and v = B - Y about Y = ((366 G + 109 R) + 37 B) / 512. The
    smaller of |u|, |v| over the larger, times 512, rounded half up and capped
    at 511, indexes ATAN_TABLE; the signs of u and v and which one is larger
    pick an octant offset, and the index is |offset + table|. It reads 1024
    on one edge of the circle, which is 0. Only ratios enter, so the scale of
    `rgb` does not matter. Near neutral the index is noise, which is harmless:
    every segment's rows sum to 1.

    (The kernel has a flagged variant that weights u by 0.875 and v by 0.5;
    over the injected grid the unweighted form matches 95% of the engine's
    outputs bit for bit and the weighted one 24%, so that is not the path.)
    """
    a = np.asarray(rgb, dtype=np.float32)
    f = np.float32
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    wr, wg, wb = HUE_WEIGHTS
    y = ((wg * g + wr * r) + wb * b) / f(512.0)
    u = r - y
    v = b - y
    au, av = np.abs(u), np.abs(v)
    big = au > av
    # Smaller over larger; a zero larger only happens with both zero.
    num, den = np.where(big, av, au), np.where(big, au, av)
    t = (num * f(1024.0) / np.where(den == 0, f(1.0), den)) / f(2.0) + f(0.5)
    t = np.minimum(f(511.0), t).astype(np.int32)
    up, vp = u >= 0, v >= 0
    off = np.where(big,
                   np.where(up, np.where(vp, -256, 256), np.where(vp, 768, -768)),
                   np.where(up, np.where(vp, 0, -512), np.where(vp, -1024, 512))).astype(np.float32)
    idx = np.abs(off + ATAN_TABLE[t]).astype(np.int32)
    return np.where(idx >= N_INDEX, 0, idx)


class SegmentedMatrix:
    """An expanded segment table, ready to apply to an image."""

    def __init__(self, coeff: np.ndarray):
        self.coeff = np.asarray(coeff, dtype=np.float32)
        self.knots = matrices_from_coeff(self.coeff)
        self.table = expand(self.knots)

    @classmethod
    def from_arw(cls, path: str | Path) -> SegmentedMatrix:
        from .sr2 import linear_matrix_coeff

        return cls(linear_matrix_coeff(path))

    def apply(self, rgb: np.ndarray, post: np.ndarray | None = None, sscs: bool = False) -> np.ndarray:
        """Apply the matching segment matrix to every pixel of a (..., 3) array.

        The compiled kernel (linear_matrix_numba) does the work; apply_reference
        below is the numpy form it reproduces, kept as the test's oracle.
        `post` (3x3) follows it in the same pass, clipped at zero; `sscs` runs
        the engine's highlight desaturation (sony/sscs.py) ahead of it, also in
        that pass. Both off, this is the stage alone.
        """
        from . import linear_matrix_numba

        return linear_matrix_numba.apply(np.asarray(rgb, dtype=np.float32), self.table, post=post, sscs=sscs)

    def apply_reference(self, rgb: np.ndarray, sscs: bool = False) -> np.ndarray:
        """The whole-array numpy form: a 3x3 gathered per pixel, its three
        products summed left to right, then the positive part of the lift.
        2.35 s and a 1.2 GB temporary on a 33 MP frame, which is why it is no
        longer what apply runs — but it is what the kernel is held to.

        The sum is written out rather than left to einsum, whose inner loop is
        SIMD code chosen for the host: on AVX-512 it fuses the multiply into
        the add, which rounds once where the kernel (and the engine) round
        twice. An oracle that changes with the CPU is not one.
        """
        a = np.asarray(rgb, dtype=np.float32)
        if sscs:
            from . import sscs as sscs_stage

            white = np.float32(ENGINE_WHITE)
            planes = (a * white + np.float32(0.5)).astype(np.int64)
            moved = sscs_stage.apply_reference(planes)
            a = np.where((moved != planes).any(axis=-1, keepdims=True),
                         moved.astype(np.float32) / white, a).astype(np.float32)
        m = self.table[hue_index(a)]
        r, g, b = a[..., None, 0], a[..., None, 1], a[..., None, 2]
        linear = m[..., 0] * r + m[..., 1] * g + m[..., 2] * b
        # The lift, in the engine's order: (G^2 term + R^2 term) + B^2 term.
        n = np.eye(3, dtype=np.float32) - m
        q = (n[..., 1] * (g * g) + n[..., 0] * (r * r)) + n[..., 2] * (b * b)
        q = q * QUAD_SCALE
        return np.where(q > 0, linear + q, linear)
