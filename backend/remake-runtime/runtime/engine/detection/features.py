"""Frame descriptors shared by both shot detectors. No time or codec assumptions."""

from dataclasses import dataclass

import cv2
import numpy as np
from .illumination import saturated_plate


# Derivatives and edges are measured at a finer resolution than block changes.
_SIZE = (96, 64)
_GRID = (12, 8)
_CROSS = cv2.getStructuringElement(cv2.MORPH_CROSS, (3, 3))


@dataclass(slots=True)
class Picture:
    ms: float
    bgr: np.ndarray
    ycc: np.ndarray  # Y, Cr, Cb channels
    grid: np.ndarray
    contour: np.ndarray
    nearby: np.ndarray
    edges: int
    hist: np.ndarray
    rect: tuple[int, int, int, int]
    level: float
    contrast: float
    blank: bool


@dataclass(slots=True)
class Change:
    energy: float
    pixel: float
    block: float
    color: float
    edge: float
    spread: float
    area: float
    chroma: float
    brightness: float
    correlation: float
    overlay: bool

    def evidence(self) -> dict:
        return {
            "energy": round(self.energy, 4),
            "pixel_delta": round(self.pixel, 3),
            "block_delta": round(self.block, 3),
            "histogram_delta": round(self.color, 4),
            "edge_loss": round(self.edge, 4),
            "changed_fraction": round(self.area, 4),
            "spatial_coverage": round(self.spread, 4),
            "chroma_delta": round(self.chroma, 3),
            "luma_shift": round(self.brightness, 3),
            "luma_correlation": round(self.correlation, 4),
        }


def _histogram(ycc: np.ndarray) -> np.ndarray:
    """Smooth before comparing to reduce sensitivity to codec quantization."""
    y = cv2.calcHist([ycc], [0], None, [24], [0, 256])
    uv = cv2.calcHist([ycc], [1, 2], None, [16, 16], [0, 256, 0, 256])
    y = cv2.GaussianBlur(y, (1, 3), 0.7, borderType=cv2.BORDER_REPLICATE)
    uv = cv2.GaussianBlur(uv, (3, 3), 0.7, borderType=cv2.BORDER_REPLICATE)
    return np.concatenate((y.ravel() * 0.45, uv.ravel() * 0.55)) / (ycc.size // 3)


def describe(ms: float, image: np.ndarray) -> Picture:
    if (not isinstance(image, np.ndarray) or image.dtype != np.uint8
            or image.ndim != 3 or image.shape[2] != 3 or not image.size):
        raise ValueError("expected nonempty uint8 BGR image")
    h, w = image.shape[:2]
    scale = min(1.0, 192.0 / max(w, h))
    dims = (max(1, round(w * scale)), max(1, round(h * scale)))
    # Own the buffer even when the decoder reuses it on the next iteration.
    bgr = cv2.resize(image, dims, interpolation=cv2.INTER_AREA)
    thumb = cv2.resize(bgr, _SIZE, interpolation=cv2.INTER_AREA)
    ycc = cv2.cvtColor(thumb, cv2.COLOR_BGR2YCrCb)
    grid = cv2.resize(ycc, _GRID, interpolation=cv2.INTER_AREA)
    y = cv2.extractChannel(ycc, 0)
    mean, std = cv2.meanStdDev(y)
    level, contrast = float(mean[0, 0]), float(std[0, 0])
    threshold = min(100.0, max(32.0, 1.95 * contrast))
    contour = cv2.Canny(y, 0.45 * threshold, threshold)
    nearby = cv2.dilate(contour, _CROSS)
    edges = cv2.countNonZero(contour)
    # A pair may exclude only shared dark margins, never the newly visible area.
    rect = cv2.boundingRect(cv2.compare(grid[:, :, 0], 14, cv2.CMP_GT))
    if rect[2] * rect[3] < 24:
        rect = (0, 0, *_GRID)
    blank = ((level < 14.0 or level > 241.0) and contrast < 8.0 and edges < y.size * 0.013
             or saturated_plate(y))
    # A tiny subject at the center of a dark shot is positive image evidence.
    # Captions and station marks near the edges can remain on a flash frame.
    if blank and level < 14 and np.count_nonzero(y[16:48, 24:72] > 50) >= 3:
        blank = False
    return Picture(ms, bgr, ycc, grid, contour, nearby, edges, _histogram(ycc),
                   rect, level, contrast, blank)


def _distance(delta: np.ndarray) -> np.ndarray:
    """Luminance and two opponent color channels, in approximate code levels."""
    y, u, v = cv2.split(delta)
    return cv2.addWeighted(y, 1.0, cv2.add(u, v), 0.75, 0)


def difference(a: Picture, b: Picture) -> Change:
    ax, ay, aw, ah = a.rect
    bx, by, bw, bh = b.rect
    x0, x1 = min(ax, bx), max(ax + aw, bx + bw)
    y0, y1 = min(ay, by), max(ay + ah, by + bh)
    fine = np.s_[y0 * 8:y1 * 8, x0 * 8:x1 * 8]
    coarse = np.s_[y0:y1, x0:x1]
    raw = cv2.absdiff(a.ycc[fine], b.ycc[fine])
    y, u, v = cv2.mean(raw)[:3]
    chroma = u + v
    pixel = y + 0.75 * chroma
    block = cv2.mean(_distance(cv2.absdiff(a.grid[coarse], b.grid[coarse])))[0]
    # Changes confined to a subtitle line or channel logo cannot establish
    # a scene change on their own, however bright individual glyphs may be.
    pool = cv2.resize(_distance(raw), (x1-x0, y1-y0),
                      interpolation=cv2.INTER_AREA)
    active = pool >= min(14, max(7, 0.17 * (a.contrast + b.contrast)))
    area = float(active.mean())
    active_rows = active.any(axis=1)
    rows, cols = float(active_rows.mean()), float(active.any(axis=0).mean())
    spread = min(rows, cols)
    overlay = spread <= 0.26 or (area <= 0.22 and spread <= 0.38)
    # An opaque, multi-line caption can replace three rows of the grid.
    # Require the entire opposite side of the frame to remain unchanged.
    if rows <= 0.38 and not overlay:
        keep = round(0.62 * len(active_rows))
        overlay = not active_rows[:keep].any() or not active_rows[-keep:].any()
    color = 0.5 * cv2.norm(a.hist, b.hist, cv2.NORM_L1)
    common = (cv2.countNonZero(cv2.bitwise_and(a.contour, b.nearby))
              + cv2.countNonZero(cv2.bitwise_and(b.contour, a.nearby)))
    edge = (a.edges + b.edges - common) / max(a.edges + b.edges, 64)
    # Use the actual signed displacement to distinguish exposure from motion.
    brightness = b.level - a.level
    if a.contrast > 2 and b.contrast > 2:
        mse = cv2.norm(cv2.extractChannel(raw, 0), cv2.NORM_L2SQR) / pool.size / 64
        if a.ycc.shape[:2] != raw.shape[:2]:
            mse = cv2.norm(cv2.extractChannel(a.ycc, 0),
                           cv2.extractChannel(b.ycc, 0), cv2.NORM_L2SQR) / (_SIZE[0] * _SIZE[1])
        correlation = (a.contrast**2 + b.contrast**2 + brightness**2 - mse) / (
            2 * a.contrast * b.contrast
        )
        correlation = max(-1.0, min(1.0, correlation))
    else:
        correlation = 0.0
    energy = (0.47 * min(pixel / 74, 1.4) + 0.23 * min(block / 70, 1.4)
              + 0.17 * color + 0.13 * edge * min(1.0, pixel / 15))
    return Change(energy, pixel, block, color, edge, spread, area, chroma,
                  brightness, correlation, overlay)
