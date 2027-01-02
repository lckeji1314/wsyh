"""Spatial support checks for local discontinuity proposals.

Copyright 2026 JuneYaooo
SPDX-License-Identifier: Apache-2.0
Upstream commit fc2879f92e7392311aa312bbba2fe5c1a7c30362.
Source and notices: licenses/new-rea/{LICENSE,NOTICE,locked-source.json}, rea_video/shots.py.
Changes: retained only three constant declarations and pure _rest_breaks
and _locked_jump calculations. Imports use the local bounded track and
already attributed adjacent-frame helpers. No upstream media access.
"""
from __future__ import annotations

import cv2
import numpy as np

from .jump_evidence import FrameTrack, JUMP_MIN_CHANGED, JUMP_MIN_RETURN, _returns

LOCKED_MAX_FPS, LOCKED_GRID = 18.0, (10, 14)
LOCKED_REST, LOCKED_JUMP = 3.0, 10.0  # grey levels: a block "at rest" around the frame, a block that jumps in it
LOCKED_MIN_REST, LOCKED_BREAK, LOCKED_ROWS, LOCKED_COLS = 0.4, 0.2, 0.45, 0.4


def _rest_breaks(track: FrameTrack, radius: int) -> np.ndarray:
    """Per frame: (share of the blocks at rest around it that jump in it, share of blocks at rest, rows hit, columns hit)."""
    n = track.n
    if n == 0 or not track.thumbs:
        return np.zeros((n, 4))
    h, w = track.thumbs[0].shape[:2]
    grid = LOCKED_GRID if h >= w else LOCKED_GRID[::-1]
    B = np.stack([cv2.resize(t, grid, interpolation=cv2.INTER_AREA) for t in track.thumbs]).astype(np.float32)
    D = np.zeros_like(B)
    D[1:] = np.abs(B[1:] - B[:-1])
    out = np.zeros((n, 4))
    for i in range(1, n):
        around = [j for j in range(max(1, i - radius), min(n, i + radius + 1)) if j != i]
        if len(around) < 3:
            continue
        rest = np.median(D[around], axis=0) < LOCKED_REST
        hit = (D[i] > LOCKED_JUMP) & rest
        if hit.any():
            out[i] = hit.sum() / rest.sum(), rest.mean(), hit.any(axis=1).mean(), hit.any(axis=0).mean()
    return out


def _locked_jump(track: FrameTrack, breaks: np.ndarray, i: int) -> bool:
    """A cut inside one take at low fps: resting parts all over the picture jump in this one frame and nowhere near it."""
    if i < 4 or i + 3 >= track.n or track.changed[i] < JUMP_MIN_CHANGED:
        return False
    share, rest, rows, cols = breaks[i]
    if share < LOCKED_BREAK or rest < LOCKED_MIN_REST or rows < LOCKED_ROWS or cols < LOCKED_COLS:
        return False
    near_rows = np.concatenate([breaks[max(0, i - 2):i], breaks[i + 1:i + 3]], axis=0)
    near = near_rows[near_rows[:, 1] >= LOCKED_MIN_REST, 0]
    return float(near.max(initial=0.0)) <= 0.5 * share and _returns(track.thumbs, i) >= JUMP_MIN_RETURN
