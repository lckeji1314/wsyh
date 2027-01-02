# Adapted for F10 by WSYH. Selected functions only; imports regrouped.
# https://github.com/JuneYaooo/rea-video/tree/fc2879f92e7392311aa312bbba2fe5c1a7c30362
# Copyright 2026 JuneYaooo. Apache-2.0. See licenses/rea.LICENSE and rea.NOTICE.
from __future__ import annotations
import cv2
import numpy as np

# rea_video/features.py:54-54
DETAIL = 25  # how far a pixel must stand out from its smooth background to count as drawn detail

# rea_video/features.py:57-65
def halo_blur(gf: np.ndarray) -> np.ndarray:
    """The smooth background of a gray picture (float32): what is left on the scale of the frame rather than of the
    things in it, a Gaussian blur with a radius of 1/20 of the long side (smaller radii also take away the shading of
    faces and surfaces, which is what tells a filmed picture from drawn graphics). Done at a quarter size, since
    nothing that wide needs full resolution."""
    h, w = gf.shape
    sh, sw = max(1, h // 4), max(1, w // 4)
    small = cv2.resize(gf, (sw, sh), interpolation=cv2.INTER_AREA)
    return cv2.resize(cv2.GaussianBlur(small, (0, 0), max(h, w) / 80.0), (w, h), interpolation=cv2.INTER_LINEAR)

# rea_video/layers.py:31-31
GRID = (16, 9)  # cells of the layout map (x, y)

# rea_video/layers.py:43-46
def ground(bgr: np.ndarray) -> np.ndarray:
    """Background colour: the median of the frame border."""
    border = np.concatenate([bgr[0], bgr[-1], bgr[:, 0], bgr[:, -1]])
    return np.median(border, axis=0)

# rea_video/layers.py:49-56
def contrast(bgr: np.ndarray) -> np.ndarray:
    """How far each pixel stands out from the smooth background, away from the ground: its colour distance to the
    ground colour minus the smooth background's (Lab). Light dots on a dark glow, dark ink on paper, a white road or a
    blue river on a pale map all stand out; the dark gaps between dots inside a glow (closer to the ground) do not."""
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    g = cv2.cvtColor(ground(bgr).astype(np.uint8)[None, None], cv2.COLOR_BGR2LAB).astype(np.float32)[0, 0]
    smooth = np.dstack([halo_blur(np.ascontiguousarray(lab[..., c])) for c in range(3)])
    return np.linalg.norm(lab - g, axis=2) - np.linalg.norm(smooth - g, axis=2)

# rea_video/layers.py:59-68
def layer_mask(bgr: np.ndarray, text_boxes: list | None = None) -> np.ndarray:
    """The drawn layer. text_boxes (0-1 x, y, w, h) are blanked, so subtitles and labels are left out."""
    m = contrast(bgr) > DETAIL
    h, w = m.shape
    for x, y, bw, bh in text_boxes or []:
        pad = 0.01
        x0, y0 = int(max(0, x - pad) * w), int(max(0, y - pad) * h)
        x1, y1 = int(min(1, x + bw + pad) * w + 1), int(min(1, y + bh + pad) * h + 1)
        m[y0:y1, x0:x1] = False
    return m

# rea_video/layers.py:71-75
def layout(mask: np.ndarray) -> np.ndarray:
    """Where the drawn layer sits: share of it in each grid cell."""
    d = cv2.resize(mask.astype(np.float32), GRID, interpolation=cv2.INTER_AREA)
    s = float(d.sum())
    return d / s if s > 0 else d

# rea_video/overlay.py:137-146
def _boxes_from_mask(mask: np.ndarray, min_area_frac: float = 0.002) -> list[list[int]]:
    h, w = mask.shape
    m = cv2.morphologyEx(mask.astype(np.uint8) * 255, cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
    n, _labels, stats, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    boxes = []
    for i in range(1, n):
        x, y, bw, bh, area = stats[i]
        if area >= min_area_frac * h * w:
            boxes.append([int(x), int(y), int(bw), int(bh)])
    return boxes
