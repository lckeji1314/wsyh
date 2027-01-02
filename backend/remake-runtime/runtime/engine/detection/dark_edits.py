"""Supplement weak cuts between sustained black and sparse central detail.

Run after the ordinary hard/gradual paths have declined the boundary. Keep
these proposals separate until all transition and occlusion spans are known.
"""

import cv2
import numpy as np


_FLASH_MS = 330.0  # Both sides must outlast the detector's flash horizon.


def _black(p):
    # Even faint residual structure may be the same scene under reduced gain.
    return p.blank and p.level <= 3 and p.contrast == 0 and p.bgr.max() <= 4


def _hold(start, step, pics, changes, peak, *, black):
    """Measure the continuous, observed duration from one arm of the cut."""
    anchor = pics[start]
    if not black:
        luma = anchor.ycc[:, :, 0]
        limit = .20 * cv2.norm(luma)
    j = start
    while j + step in pics:
        k = j + step
        change = changes.get(max(j, k))
        p = pics[k]
        if (change is None or change.energy > .20 * peak
                or step * (p.ms - pics[j].ms) < 0):
            break
        if black:
            if not _black(p):
                break
        elif (p.blank or abs(p.contrast - anchor.contrast) > .12 * anchor.contrast
              or cv2.norm(luma, p.ycc[:, :, 0]) > limit):
            # Also compare with the endpoint to catch slow accumulated drift.
            break
        elapsed = step * (p.ms - anchor.ms)
        if elapsed > _FLASH_MS and abs(k - start) >= 3:
            return elapsed
        j = k
    return None


def propose(i, pics, changes) -> dict | None:
    """Return a weak hard candidate, leaving the ring and prior events intact."""
    a, b = pics[i - 1], pics[i]
    d = changes[i]
    if (a.blank == b.blank or d.energy >= .20 or d.edge < .90 or b.ms < a.ms):
        return None
    dark, detail, step = (i - 1, i, 1) if a.blank else (i, i - 1, -1)
    p = pics[detail]
    if not _black(pics[dark]) or p.level > 15 or p.contrast < 10 or p.edges < 64:
        return None

    # The sparse foreground must itself be the subject. A lower-third caption
    # or corner bug lacks central support. A lamp has a mostly solid interior.
    y = p.ycc[:, :, 0]
    h, w = y.shape
    core = np.s_[h // 3:2 * h // 3, w // 6:5 * w // 6]
    lit = np.count_nonzero(y >= 48)
    central = int(np.count_nonzero(p.contour[core]))
    if (central < max(.50 * p.edges, .40 * lit)
            or np.count_nonzero(y[core] >= 48) < max(32, .55 * lit)):
        return None

    black_ms = _hold(dark, -step, pics, changes, d.energy, black=True)
    if black_ms is None:
        return None
    detail_ms = _hold(detail, step, pics, changes, d.energy, black=False)
    if detail_ms is None:
        return None
    evidence = d.evidence()
    evidence.update(start_frame=i - 1, end_frame=i, central_edges=central,
                    black_ms=round(black_ms, 3), detail_ms=round(detail_ms, 3))
    return {"frame": i, "type": "hard", "score": round(.52 + .4 * d.energy, 4),
            "reasons": ["abrupt_change", "persistent_dark_detail"], "evidence": evidence}
