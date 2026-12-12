"""`SegmentedMatrix.apply` as a compiled per-pixel kernel.

The numpy form (`linear_matrix.apply_reference`) gathers a 3x3 matrix per pixel
-- `table[index]` on a 33 MP frame is a 1.2 GB temporary -- and then einsums
it: 2.35 s per decode, the largest single cost of a re-decode and pure memory
traffic. Here each pixel reads its own nine coefficients out of the 36 KB
table and writes three floats, so the frame streams through once: 0.15 s on
twelve threads, and it is what every denoise or DCP change now waits on.

What is reproduced is the numpy path, in its own float32 order: the engine's
fixed-point hue index (linear_matrix.hue_index: an octant offset plus the
atan table, all float32 multiplies, divides and adds, so it is exact on every
CPU), the three sums accumulated left to right, and the second-order lift
`(G^2 + R^2) + B^2` over I - M where positive. tests/test_sony.py holds this
to apply_reference bit for bit.
"""
from __future__ import annotations

import numpy as np
from numba import njit

from .itp import ENGINE_WHITE
from .linear_matrix import ATAN_TABLE, HUE_WEIGHTS, QUAD_SCALE
from .rawnr_simd import _run_rows
from .sscs import LO as SSCS_LO
from .sscs import sscs_px

F = np.float32

# Globals, which numba freezes into the compiled kernel as constants.
_ATAN = ATAN_TABLE
_WR, _WG, _WB = HUE_WEIGHTS
_QUAD_SCALE = QUAD_SCALE
_WHITE = F(ENGINE_WHITE)
# A channel rounds onto the integer plane above SSCS's threshold exactly when
# x * white + 0.5 reaches LO + 1: checked in float first, so the ~98% of pixels
# SSCS leaves alone skip the round trip.
_SSCS_FLOOR = F(SSCS_LO + 1)


@njit(cache=True, nogil=True)
def _rows(a: np.ndarray, table: np.ndarray, r0: int, r1: int, out: np.ndarray,
          post: np.ndarray, use_post: bool, use_sscs: bool) -> None:
    """Rows [r0, r1) of a (h, w, 3) float32 frame — when `use_sscs`, first
    through SSCS (sony/sscs.py), the stage the engine runs just ahead of the
    matrix — through the segment table, then — when `use_post` — through
    `post` and clipped at zero, which is what the caller would otherwise do as
    whole-frame passes of their own."""
    n_index = table.shape[0]
    one = F(1.0)
    zero = F(0.0)
    half = F(0.5)
    two = F(2.0)
    k1024 = F(1024.0)
    k512 = F(512.0)
    k511 = F(511.0)
    k8192 = _WHITE
    quad = _QUAD_SCALE
    for y in range(r0, r1):
        for x in range(a.shape[1]):
            r = a[y, x, 0]
            g = a[y, x, 1]
            b = a[y, x, 2]
            if (use_sscs and r * k8192 + half >= _SSCS_FLOOR and g * k8192 + half >= _SSCS_FLOOR
                    and b * k8192 + half >= _SSCS_FLOOR):
                # On the engine's integer planes (exact for ITP's output, which
                # is whole 8192ths); an untriggered pixel keeps its own floats.
                ri = int(r * k8192 + half)
                gi = int(g * k8192 + half)
                bi = int(b * k8192 + half)
                ro, go, bo = sscs_px(ri, gi, bi)
                if ro != ri or go != gi or bo != bi:
                    r = F(ro) / k8192
                    g = F(go) / k8192
                    b = F(bo) / k8192
            # The hue index, linear_matrix.hue_index line for line.
            luma = ((_WG * g + _WR * r) + _WB * b) / k512
            u = r - luma
            v = b - luma
            au = abs(u)
            av = abs(v)
            big = au > av
            # Smaller over larger; a zero larger only happens with both zero.
            num = av if big else au
            den = au if big else av
            t = (num * k1024 / (den if den != zero else one)) / two + half
            if t > k511:
                t = k511
            # The octant offset: (big, u >= 0, v >= 0) -> one of eight.
            if big:
                hi = F(-256.0) if v >= zero else F(256.0)
                lo = F(768.0) if v >= zero else F(-768.0)
            else:
                hi = zero if v >= zero else F(-512.0)
                lo = F(-1024.0) if v >= zero else F(512.0)
            off = hi if u >= zero else lo
            k = int(abs(off + _ATAN[int(t)]))
            if k >= n_index:
                k = 0
            # einsum's float32 accumulation, left to right.
            v0 = (table[k, 0, 0] * r + table[k, 0, 1] * g) + table[k, 0, 2] * b
            v1 = (table[k, 1, 0] * r + table[k, 1, 1] * g) + table[k, 1, 2] * b
            v2 = (table[k, 2, 0] * r + table[k, 2, 1] * g) + table[k, 2, 2] * b
            # The second-order lift (linear_matrix's docstring, item 4): the
            # I - M coefficients on the squares, (G^2 + R^2) + B^2, kept only
            # where positive.
            rr = r * r
            gg = g * g
            bb = b * b
            q0 = ((-table[k, 0, 1]) * gg + (one - table[k, 0, 0]) * rr) + (-table[k, 0, 2]) * bb
            q1 = ((one - table[k, 1, 1]) * gg + (-table[k, 1, 0]) * rr) + (-table[k, 1, 2]) * bb
            q2 = ((-table[k, 2, 1]) * gg + (-table[k, 2, 0]) * rr) + (one - table[k, 2, 2]) * bb
            q0 = q0 * quad
            q1 = q1 * quad
            q2 = q2 * quad
            if q0 > zero:
                v0 = v0 + q0
            if q1 > zero:
                v1 = v1 + q1
            if q2 > zero:
                v2 = v2 + q2
            if use_post:
                for i in range(3):
                    o = (post[i, 0] * v0 + post[i, 1] * v1) + post[i, 2] * v2
                    out[y, x, i] = o if o > F(0.0) else F(0.0)
            else:
                out[y, x, 0] = v0
                out[y, x, 1] = v1
                out[y, x, 2] = v2


def apply(a: np.ndarray, table: np.ndarray, workers: int = 12,
          strip_rows: int = 256, post: np.ndarray | None = None, sscs: bool = False) -> np.ndarray:
    """A (..., 3) float32 array through the (1024, 3, 3) table, by row strips
    on threads (rawnr_simd._run_rows: the kernel is nogil, so they overlap).

    `post`, a 3x3, is applied to each result and the sum clipped at zero:
    `np.clip(apply(a) @ post.T, 0, None)` in the frame's one pass."""
    a = np.ascontiguousarray(a, dtype=np.float32)
    shape = a.shape
    # An image goes through as its rows; anything else (a list of pixels, a
    # tile with more axes) as one long row, which is one strip and one thread.
    frame = a if a.ndim == 3 else a.reshape(1, -1, shape[-1])
    h = frame.shape[0]
    out = np.empty_like(frame)
    table = np.ascontiguousarray(table, dtype=np.float32)
    use_post = post is not None
    pm = np.ascontiguousarray(post if use_post else np.eye(3), dtype=np.float32)
    _run_rows(h, lambda r0, r1: _rows(frame, table, r0, r1, out, pm, use_post, sscs), strip_rows, workers)
    return out.reshape(shape)


def warmup() -> None:
    """Compile the kernel so the first frame does not pay for it."""
    for use_post in (False, True):
        for use_sscs in (False, True):
            _rows(np.zeros((1, 2, 3), np.float32), np.zeros((2, 3, 3), np.float32),
                  0, 1, np.zeros((1, 2, 3), np.float32),
                  np.eye(3, dtype=np.float32), use_post, use_sscs)
