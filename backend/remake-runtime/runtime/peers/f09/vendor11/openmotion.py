# Copyright (c) 2026 Matthew Blode. MIT. See ../licenses/ui-animation.LICENSE
# From OpenMotion 7390abc9237e80bf1846d5975f00a532c5c5466c library/design/skills/ui-animation/scripts/fit_curves.py 77-92.
# WSYH changes: keep only two numeric functions. No SciPy, optimizer or CLI.
import numpy as np

def bezier_progress(t, x1, y1, x2, y2):
    """Sample a cubic-bezier easing y for each x=t in [0,1] (CSS timing-function)."""
    t = np.clip(np.asarray(t, float), 0, 1)
    # Solve bezier-x(s)=t for parameter s by bisection, then return bezier-y(s).
    s = np.full_like(t, 0.5)
    lo, hi = np.zeros_like(t), np.ones_like(t)
    for _ in range(40):  # 40 bisections -> ~1e-12 precision, ample for easing
        bx = 3 * (1 - s) ** 2 * s * x1 + 3 * (1 - s) * s ** 2 * x2 + s ** 3
        lo = np.where(bx < t, s, lo)
        hi = np.where(bx >= t, s, hi)
        s = (lo + hi) / 2
    return 3 * (1 - s) ** 2 * s * y1 + 3 * (1 - s) * s ** 2 * y2 + s ** 3


def rms(a, b):
    return float(np.sqrt(np.mean((np.asarray(a) - np.asarray(b)) ** 2)))
