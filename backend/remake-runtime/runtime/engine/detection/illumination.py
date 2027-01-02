"""Robust exposure checks in the visible content, including overlays and bars."""
from __future__ import annotations

import cv2
import numpy as np

from .photometric import same_structure


def saturated_plate(y: np.ndarray) -> bool:
    """Most of the active image hit the aperture limit; not by itself a veto."""
    dark = cv2.countNonZero(cv2.inRange(y, 0, 14))
    light = cv2.countNonZero(cv2.inRange(y, 236, 255))
    if dark + light < .88 * y.size:
        return False
    # In-frame captions at the margin and borders need not be clipped.
    h, w = y.shape
    core = y[h//4:h-h//4, w//4:w-w//4]
    lo = cv2.countNonZero(cv2.inRange(core,0,14))
    hi = cv2.countNonZero(cv2.inRange(core,236,255))
    return max(lo, hi) >= .92 * core.size


def consistent_gain(a: np.ndarray, b: np.ndarray) -> bool:
    """Require a common gain on unclipped channels AND persistent local detail.

    Preserving texture alone can also occur across cuts between similar light
    and dark products. Test the predicted exposure on all visible channels.
    """
    ya = cv2.cvtColor(a, cv2.COLOR_BGR2GRAY)
    yb = cv2.cvtColor(b, cv2.COLOR_BGR2GRAY)
    if abs(cv2.mean(ya)[0] - cv2.mean(yb)[0]) < 8:
        return False
    low, high = (a, b) if cv2.mean(ya)[0] < cv2.mean(yb)[0] else (b, a)
    valid = (high > 28) & (high < 225) & (low > 5)
    if np.count_nonzero(valid) < .08 * valid.size:
        return False
    gain = float(np.median(low[valid].astype(np.float32) / high[valid]))
    if gain < .05 or gain > .94:
        return False
    visible = high.mean(axis=2) > 22
    if np.count_nonzero(visible) < .20 * visible.size:
        return False
    restored = np.minimum(255., low.astype(np.float32) / gain)
    residual = np.abs(restored - high).mean(axis=2)
    if np.count_nonzero((residual < 20) & visible) < .66 * np.count_nonzero(visible):
        return False
    return same_structure(ya, yb)
