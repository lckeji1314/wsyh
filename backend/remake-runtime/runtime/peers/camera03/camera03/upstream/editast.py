# Copyright (c) 2026 Pranav T
# MIT — see ../../licenses/editast/LICENSE
# https://github.com/Pranav-Conova/video-reverse-engineer/blob/13a692b932a5be16bb2cf5608b3844366a281d91/editast/analyzers/motion.py
# Modified by WSYH. Selected numerical definitions only. Replaced imports. Removed CLI and unrelated logic. Unindented _zoom_center as an unbound function. Annotations are postponed.
from __future__ import annotations
import math
from typing import Optional
import numpy as np

def _lstsq(x: np.ndarray, y: np.ndarray) -> Optional[tuple[np.ndarray, float, np.ndarray]]:
    """Least squares ``y ~ x @ beta`` (``y`` may be complex: both axes at once).

    Returns ``(beta, sse, inv(x.T @ x))`` or ``None`` when ``x`` is degenerate.
    """
    xtx = x.T @ x
    if np.linalg.cond(xtx) > 1e12:
        return None
    inv = np.linalg.inv(xtx)
    beta = inv @ (x.T @ y)
    return beta, float((np.abs(y - x @ beta) ** 2).sum()), inv

def _zoom_center(self, fit: _Fit, zoom_fits: list[_Fit], pan_fits: list[_Fit]) -> tuple[float, float]:
    """Fixed point of the zoom (normalised), separated from a simultaneous camera pan.

    A zoom by ``r_t = s_t / s_{t-1}`` about ``c`` over footage whose content moves
    ``w_t`` px per frame moves the frame centre ``m`` by
    ``d_t = (r_t - 1) (m - c) + s_t w_t`` (the pan is magnified by the zoom). An
    off-centre zoom is exactly a centred zoom plus a pan with velocity profile
    ``r_t - 1``, so the split rests on a prior: the pan velocity varies at most
    linearly over the zoom plus a short margin on either side. A "pan" that starts
    and stops exactly with the zoom and follows its velocity profile is therefore
    read as an off-centre fixed point (the more compact description of the same
    pixels), while a pan that runs through the zoom stays a pan. The centre leaves
    0.5 only when the off-centre term explains most of the displacement that such a
    pan cannot (a model comparison, because the two terms are nearly collinear for
    smooth zooms), the centre shift it implies over the zoom is visible
    (``center_min_shift``) and the offset is significant on each axis.
    """
    prm = self.prm
    own = self._span(fit)
    k = self._span(fit, round(prm.center_margin * self.fps)) & self.good
    # Other zooms, and pans just before / after this zoom, break the prior: skip them.
    for other in zoom_fits:
        if other is not fit:
            k &= own | ~self._span(other)
    for pan in pan_fits:
        span = self._span(pan)
        if not (span & own).any():
            k &= ~span
    m = int(k.sum())
    if m < max(8, round(prm.center_min_seconds * self.fps)):
        return 0.5, 0.5
    t = self.idx[k]
    tau = (t - t.mean()) / max(1.0, float(np.ptp(t)))
    s = np.exp(self.log_scale[k])
    d = self.inc_disp[k]
    pan_only = _lstsq(np.stack([s, s * tau], axis=1), d)
    full = _lstsq(np.stack([self.inc_ratio[k] - 1.0, s, s * tau], axis=1), d)
    if pan_only is None or full is None:
        return 0.5, 0.5
    beta, sse, inv = full  # beta[0] = centre - fixed point, px
    if pan_only[1] - sse < 0.5 * pan_only[1]:
        return 0.5, 0.5
    shift = abs(complex(beta[0])) * abs(float((self.inc_ratio[k] - 1.0).sum()))
    if shift < prm.center_min_shift * self.w:
        return 0.5, 0.5
    se = math.sqrt(sse / (2.0 * max(1, m - 3)) * inv[0, 0])
    c = complex(self.w / 2.0, self.h / 2.0) - complex(beta[0])
    out = []
    for value, size in ((c.real, self.w), (c.imag, self.h)):
        norm = value / size
        if abs(norm - 0.5) < max(prm.center_snap, 3.0 * se / size):
            norm = 0.5
        out.append(norm)
    if not all(0.0 <= v <= 1.0 for v in out):  # a fixed point outside the picture is no zoom centre
        return 0.5, 0.5
    return out[0], out[1]
