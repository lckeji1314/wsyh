"""Blockwise appearance and transition progress computations.

Copyright 2026 JuneYaooo
SPDX-License-Identifier: Apache-2.0
Upstream commit fc2879f92e7392311aa312bbba2fe5c1a7c30362.
Source, attribution and license: licenses/new-rea/{selected.json,NOTICE,LICENSE}.
Modified for this project: selected five functions and GRID from transitions.py.
Omitted decoding, I/O, classification, and all other functions. Function text
is unchanged. The detector supplies its own grayscale frames and time indices.
"""
from __future__ import annotations

import cv2
import numpy as np

GRID = (6, 8)


def _f(t: np.ndarray) -> np.ndarray:
    return t.astype(np.float32)


def block_diff(a: np.ndarray, b: np.ndarray, shift: int = 2) -> np.ndarray:
    """Per-block mean |a - b|, taking the best of a few small shifts so that ordinary motion in the
    shot does not count as a different picture."""
    a, b = _f(a), _f(b)
    h, w = a.shape
    best = None
    for dx, dy in ((0, 0), (shift, 0), (-shift, 0), (0, shift), (0, -shift)):
        bs = np.roll(b, (dy, dx), axis=(0, 1))
        d = cv2.resize(np.abs(a - bs)[shift:h - shift, shift:w - shift], GRID, interpolation=cv2.INTER_AREA)
        best = d if best is None else np.minimum(best, d)
    return best


def motion_explains(a: np.ndarray, b: np.ndarray) -> bool:
    """True when b is (mostly) a warped copy of a (zoom/pan/subject motion), i.e. the change
    between them is movement rather than new content."""
    a8 = np.clip(a, 0, 255).astype(np.uint8)
    b8 = np.clip(b, 0, 255).astype(np.uint8)
    flow = cv2.calcOpticalFlowFarneback(a8, b8, None, 0.5, 3, 9, 3, 5, 1.1, 0)
    h, w = a8.shape
    gx, gy = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    warped = cv2.remap(b8, gx + flow[..., 0], gy + flow[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    m = 4  # ignore borders
    before = float(np.abs(_f(b8) - _f(a8))[m:-m, m:-m].mean())
    after = float(np.abs(_f(warped) - _f(a8))[m:-m, m:-m].mean())
    return after < 0.45 * before


def same_structure(a: np.ndarray, b: np.ndarray) -> bool:
    """The two frames show the same scene under different light (a lamp switched on, an exposure ramp, a
    colour flash over the picture): block by block the detail still lines up once brightness is taken out."""
    a, b = _f(a), _f(b)
    h, w = a.shape
    by, bx = max(4, h // GRID[1]), max(4, w // GRID[0])
    good = total = 0
    for y in range(0, h - by + 1, by):
        for x in range(0, w - bx + 1, bx):
            p, q = a[y:y + by, x:x + bx], b[y:y + by, x:x + bx]
            sp, sq = float(p.std()), float(q.std())
            if sp < 4 or sq < 4:
                continue  # flat block: nothing to line up
            total += 1
            good += float(((p - p.mean()) * (q - q.mean())).mean() / (sp * sq)) > 0.6
    return total >= 6 and good / total > 0.5


def progress(T: list[np.ndarray], s: int, e: int, lo: int, hi: int) -> np.ndarray:
    """For frames lo..hi: 0 = the picture at frame s, 1 = the picture at frame e."""
    A, B = _f(T[s]), _f(T[e])
    out = np.empty(hi - lo + 1, np.float32)
    for k, m in enumerate(range(lo, hi + 1)):
        M = _f(T[m])
        da, db = float(np.abs(M - A).mean()), float(np.abs(M - B).mean())
        out[k] = da / (da + db + 1e-6)
    return out
