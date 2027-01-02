"""EditAST pacing excerpts. MIT. Copyright (c) 2026 Pranav T.

Source: https://github.com/Pranav-Conova/video-reverse-engineer
13a692b932a5be16bb2cf5608b3844366a281d91, editast/build.py
License: ../licenses/EditAST-MIT.txt
Modified 2026-12-31: isolated the two original functions and their epsilon.
Local typed records replace the full EditAST context. No media I/O.
"""
from __future__ import annotations
from dataclasses import dataclass
import math

import numpy as np

_EPS = 1e-6


@dataclass(frozen=True)
class _Settings:
    min_section_shots: int = 3
    min_section_duration: float = 2.0
    pacing_ratio: float = 1.8


@dataclass(frozen=True)
class Curve:
    t0: float
    dt: float
    values: list[float]


def _split_pacing(cum: np.ndarray, lo: int, hi: int, cfg: _Settings) -> list[int]:
    m = cfg.min_section_shots
    ks = np.arange(lo + m, hi - m + 1)
    if ks.size == 0:
        return []
    left, right = cum[ks] - cum[lo], cum[hi] - cum[ks]
    ok = (left >= cfg.min_section_duration) & (right >= cfg.min_section_duration)
    if not ok.any():
        return []
    ratio = np.abs(np.log((left / (ks - lo)) / (right / (hi - ks))))
    ratio[~ok] = -np.inf
    best = int(np.argmax(ratio))
    if ratio[best] < math.log(cfg.pacing_ratio):
        return []
    k = int(ks[best])
    return _split_pacing(cum, lo, k, cfg) + [k] + _split_pacing(cum, k, hi, cfg)


def _pacing(cuts: np.ndarray, total: float, window: float = 1.0, step: float = 0.5) -> Curve:
    """Cuts per second in ``window``-second windows every ``step`` seconds (centre times)."""
    if total < window:
        return Curve(t0=total / 2, dt=step, values=[float(cuts.size / total) if total > 0 else 0.0])
    centres = np.arange(window / 2, total - window / 2 + _EPS, step)
    lo = np.searchsorted(cuts, centres - window / 2 - _EPS, side="left")
    hi = np.searchsorted(cuts, centres + window / 2 - _EPS, side="left")
    return Curve(t0=window / 2, dt=step, values=[float(v) / window for v in hi - lo])
