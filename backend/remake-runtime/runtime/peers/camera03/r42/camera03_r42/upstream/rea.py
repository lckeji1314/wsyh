# Copyright 2026 JuneYaooo
# Apache-2.0 — see ../../licenses/rea/LICENSE and NOTICE
# https://github.com/JuneYaooo/rea-video/blob/fc2879f92e7392311aa312bbba2fe5c1a7c30362/rea_video/camera_track.py
# Modified by WSYH. Selected numerical definitions only. Replaced imports. Removed CLI and unrelated logic.
from __future__ import annotations
import math
import cv2
import numpy as np

GRID = 6                 # corners are taken evenly from GRID x GRID cells

PER_CELL = 8

FIT_PX = 0.0025          # a corner belongs to a motion when it lands this close (share of the frame's long side)

MIN_POINTS = 12

MIN_CELLS = 5

MIN_SPAN = 0.35          # the background's corners reach across this share of the width or the height

CLEAR = 1.25             # and cover this much more of the frame than a group moving differently

def _corners(gray: np.ndarray) -> np.ndarray:
    """Corners from every cell of the frame, so a richly textured subject cannot outnumber the background."""
    h, w = gray.shape
    score = cv2.cornerMinEigenVal(gray, 5)
    peak = (score == cv2.dilate(score, np.ones((7, 7)))) & (score > 2e-5)
    peak[:4], peak[-4:], peak[:, :4], peak[:, -4:] = False, False, False, False
    ys, xs = np.nonzero(peak)
    if not len(xs):
        return np.zeros((0, 2), np.float32)
    cell = (ys * GRID // h) * GRID + xs * GRID // w
    order = np.lexsort((-score[ys, xs], cell))
    first = np.r_[0, np.flatnonzero(np.diff(cell[order])) + 1]
    rank = np.arange(len(order)) - np.repeat(first, np.diff(np.r_[first, len(order)]))
    keep = order[rank < PER_CELL]
    return np.stack([xs[keep], ys[keep]], 1).astype(np.float32)

def _picture(a: np.ndarray, b: np.ndarray) -> tuple[slice, slice]:
    """The part of the frame that holds the picture. The edge of a plain bar beside it never moves, whatever the
    camera does, and would pass for a background standing still."""
    out = []
    for axis in (1, 0):
        plain = (a.std(axis=axis) < 3) & (b.std(axis=axis) < 3)
        i, j, n = 0, len(plain), len(plain)
        while i < n and plain[i]:
            i += 1
        while j > i and plain[j - 1]:
            j -= 1
        lo, hi = (i + 4 if i > 0.04 * n else 0), (j - 4 if n - j > 0.04 * n else n)
        out.append(slice(lo, hi) if hi - lo > 0.2 * n else slice(0, n))
    return out[0], out[1]

def _follow(a: np.ndarray, b: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    p = _corners(a)
    if len(p) < MIN_POINTS:
        return p[:0], p[:0]
    q, s1, _ = cv2.calcOpticalFlowPyrLK(a, b, p[:, None], None, winSize=(21, 21), maxLevel=4)
    r, s2, _ = cv2.calcOpticalFlowPyrLK(b, a, q, None, winSize=(21, 21), maxLevel=4)
    ok = (s1.ravel() == 1) & (s2.ravel() == 1) & (np.linalg.norm(p - r[:, 0], axis=1) < 1.0)
    return p[ok], q[ok, 0]

def _spread(p: np.ndarray, member: np.ndarray, size: tuple[int, int]) -> tuple[float, int, float]:
    """How much of the frame a group covers. Cells at the frame's edge count double: a subject stands in the middle,
    the background runs out of the picture. A cell counts by the share of its corners in the group, so a caption
    over a moving background gives its cells away."""
    w, h = size
    cell = np.minimum(p[:, 1] * GRID // h, GRID - 1).astype(int) * GRID + np.minimum(p[:, 0] * GRID // w, GRID - 1).astype(int)
    total = np.bincount(cell, minlength=GRID * GRID)
    mine = np.bincount(cell[member], minlength=GRID * GRID)
    share = mine / np.maximum(total, 1)
    share[mine < 2] = 0
    row, col = np.divmod(np.arange(GRID * GRID), GRID)
    edge = (row == 0) | (row == GRID - 1) | (col == 0) | (col == GRID - 1)
    span = float(max(np.ptp(p[member, 0]) / w, np.ptp(p[member, 1]) / h)) if member.any() else 0.0
    return float((share * np.where(edge, 2.0, 1.0)).sum()), int((share >= 0.25).sum()), span

def read_step(a: np.ndarray, b: np.ndarray) -> np.ndarray | str:
    """The background's motion between two gray pictures: x, y (frame shares, the picture's own drift), zoom (log
    scale), roll (degrees), all about the frame's centre. "lost" when too little could be followed, "rival" when two motions
    cover the frame about equally and neither is surely the background's."""
    full_h, full_w = a.shape
    box = _picture(a, b)
    a, b = np.ascontiguousarray(a[box]), np.ascontiguousarray(b[box])
    h, w = a.shape
    p, q = _follow(a, b)
    if len(p) < MIN_POINTS:
        return "lost"
    tol = max(0.8, FIT_PX * max(full_w, full_h))
    centre = np.float32([w / 2, h / 2])
    left = np.ones(len(p), bool)
    groups = []
    still = np.linalg.norm(q - p, axis=1) < 0.35
    if still.sum() >= MIN_POINTS:
        groups.append((still, np.float64([[1, 0, 0], [0, 1, 0]])))
    for _ in range(3):
        if left.sum() < MIN_POINTS:
            break
        m, inl = cv2.estimateAffinePartial2D(p[left], q[left], method=cv2.RANSAC, ransacReprojThreshold=tol, maxIters=500)
        if m is None:
            break
        fits = np.linalg.norm(p @ m[:, :2].T + m[:, 2] - q, axis=1) < tol
        if fits.sum() < MIN_POINTS:
            break
        groups.append((fits, m))
        left &= ~fits
    ranked = sorted(((*_spread(p, g, (w, h)), g, m) for g, m in groups), key=lambda r: -r[0])
    if not ranked:
        return "lost"
    cover, cells, span, member, m = ranked[0]
    if cells < MIN_CELLS or span < MIN_SPAN:
        return "lost"

    for other in ranked[1:]:
        q1, q2 = (p[other[3]] @ o[:, :2].T + o[:, 2] for o in (m, other[4]))
        if np.median(np.linalg.norm(q1 - q2, axis=1)) > 2 * tol and other[0] * CLEAR > cover:
            return "rival"
    dx, dy = centre @ m[:, :2].T + m[:, 2] - centre
    return np.array([dx / full_w, dy / full_h, math.log(max(1e-6, math.hypot(m[0, 0], m[1, 0]))), -math.degrees(math.atan2(m[1, 0], m[0, 0]))])
