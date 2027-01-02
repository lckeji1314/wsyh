"""Verify a leading fade or a flash using only the detector's picture ring."""
import cv2
import numpy as np

from .features import difference
from .gradual import _mix_residual, _plateau_side
from .photometric import same_structure


def _opening(i, pics, changes):
    # A segment-local beginning, an earlier shot, or an introductory title
    # must not count as a black leader. Check every sample back to frame zero.
    if (0 not in pics or i < 4 or pics[i - 1].ms - pics[0].ms < 500
            or pics[i].blank):
        return False
    for j in range(i):
        frame = pics.get(j)
        if (frame is None or not frame.blank or frame.level > 4
                or frame.contrast > 2 or frame.edges or j + 1 not in pics
                or not 0 < pics[j + 1].ms - frame.ms <= 150):
            return False
    ramp = _plateau_side(pics, i - 1, 1)
    if not ramp:
        return False
    end, error = ramp
    if end - i < 4 or error > .06 or pics[end].ms - pics[i].ms < 100:
        return False
    # Image detail must already be present in the first visible sample and
    # stay registered through the gain ramp. Reject a dark inserted picture.
    if any(j not in changes or changes[j].correlation < .95
           or not 0 < pics[j].ms - pics[j-1].ms <= 150 for j in range(i+1, end+1)):
        return False
    residual, progress = _mix_residual(pics, i - 1, end)
    return residual < .06 and all(x < y for x, y in zip(progress, progress[1:]))


def _pulse(k, pics, changes):
    if k not in changes or k+1 not in changes or not all(
            j in pics for j in (k-1, k, k+1)):
        return False
    up, down = changes[k], changes[k+1]
    if (up.brightness < max(24, .5 * up.pixel)
            or -down.brightness < max(24, .5 * down.pixel)
            or max(up.edge, down.edge) > .27 or min(up.correlation, down.correlation) < .65):
        return False
    a, m, b = pics[k-1], pics[k], pics[k+1]
    if (not a.ms < m.ms < b.ms or b.ms - a.ms > 150
            or any(p.blank or p.edges < 100 or p.bgr.shape != m.bgr.shape for p in (a,m,b))):
        return False
    restored = difference(a, b)
    if (restored.correlation < .85 or restored.edge > .25 or restored.color > .15
            or restored.energy > .4 * min(up.energy, down.energy)):
        return False
    # Wide positive increments on all channels, also within each region.
    # An unchanged border or a persistent logo cannot explain a bright insert.
    def core(frame):
        y = frame.ycc[:,:,0]
        h,w = y.shape
        g = cv2.merge(cv2.spatialGradient(y)).astype(np.float32)
        return g[3*h//8:5*h//8, 3*w//8:5*w//8]
    lit = core(m)
    support = []
    for p in (a, b):
        positive = (cv2.subtract(m.bgr, p.bgr).min(axis=2) > 4).astype(np.float32)
        brighter = (m.ycc[:,:,0].astype(np.int16) - p.ycc[:,:,0] > 5).astype(np.float32)
        if (brighter.mean() < .85
                or cv2.resize(brighter,(4,3),interpolation=cv2.INTER_AREA).min() < .50
                or positive.mean() < .72
                or cv2.resize(positive,(6,4),interpolation=cv2.INTER_AREA).min() < .50
                or not same_structure(p.ycc[:,:,0], m.ycc[:,:,0])):
            return False
        # A new centre over the same brightened background is a real insert.
        patch = core(p)
        if min(patch.std(), lit.std()) < 16:
            return False
        support.append(float(cv2.matchTemplate(patch,lit,cv2.TM_CCOEFF_NORMED)[0,0]))
    return min(support) > .35 and max(support) > .70


def veto(i, pics, changes, decision) -> str | None:
    """Only review unqualified hard changes, never a tagged insert or bridge."""
    if (not decision or decision.get("type") != "hard" or decision.get("frame") != i
            or "abrupt_change" not in decision.get("reasons", ())
            or any(tag not in ("abrupt_change", "spatial_rearrangement")
                   for tag in decision["reasons"])
            or i not in changes or i not in pics or i-1 not in pics):
        return None
    if pics[i-1].blank:
        return "opening_fade" if _opening(i, pics, changes) else None
    if abs(changes[i].brightness) >= 24:
        k = i if changes[i].brightness > 0 else i-1
        if _pulse(k, pics, changes):
            return "illuminated_return"
    return None
