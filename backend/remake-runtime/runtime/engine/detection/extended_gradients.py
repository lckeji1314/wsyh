"""Extra bounded evidence for transitions through a nearly empty view.

Only read the detector's existing ring. Return supplemental candidates and
their support, never remove another decision or change its classification.
"""

import cv2
import numpy as np

from .features import Change, Picture, difference
from .gradual import _mix_residual
from .motion_guard import assess_motion
from .photometric import motion_explains, same_structure


_REACH = 80


def _crop_match(x, y):
    """Check large scale changes beyond the local similarity guard's range."""
    for scene, detail in ((x, y), (y, x)):
        search = cv2.GaussianBlur(scene, (5, 5), 1.1)
        # One eighth of an octave per sample, for approximately 1.5x to 3x zoom.
        for step in range(5, 14):
            scale = 2**(-step/8)
            crop = cv2.resize(detail, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
            crop = cv2.GaussianBlur(crop, (5, 5), 1.1)
            if crop.std() >= 5 and cv2.matchTemplate(search, crop, cv2.TM_CCOEFF_NORMED).max() > .84:
                return True
    return False


def _different(a, b):
    x, y = a.ycc[:, :, 0], b.ycc[:, :, 0]
    return (not same_structure(x, y) and not motion_explains(x, y)
            and a.bgr.shape == b.bgr.shape and not assess_motion(a.bgr, b.bgr)["reliable"]
            and not _crop_match(x, y))


def _body(p, plate):
    """Detailed content spread over a dominant flat background, not a caption."""
    gray = p.ycc[:, :, 0].astype(np.int16)
    field = int(np.bincount(gray.ravel()).argmax())
    distance = np.abs(gray - field)
    if (abs(field - plate.level) > 24 or (distance < 8).mean() < .30
            or (distance > 24).mean() < .16):
        return False
    occupied = cv2.resize((distance > 24).astype(np.float32), (4, 3), interpolation=cv2.INTER_AREA)
    detail = cv2.resize((p.contour > 0).astype(np.float32), (4, 3), interpolation=cv2.INTER_AREA)
    active = (occupied > .10) & (detail > .04)
    return active.sum() >= 7 and active.any(axis=0).all() and active.any(axis=1).all()


def _trail(flat, sign, i, pics):
    """Stay within the live ring even when PTS are repeated or widely spaced."""
    order = [flat]
    j = flat
    while abs(j + sign - i) <= _REACH and j+sign in pics:
        k = j + sign
        if (not 0 <= sign * (pics[k].ms - pics[j].ms) <= 200
                or abs(pics[k].ms - pics[flat].ms) > 1600):
            break
        order.append(k)
        j = k
    return order


def _settled(flat, sign, i, pics):
    """Find a stable, detailed view beyond either arm using the source clock."""
    order = _trail(flat, sign, i, pics)
    q = 0
    for pos, k in enumerate(order):
        x = pics[k]
        if abs(x.ms - pics[flat].ms) < 170 or x.contrast < 20 or x.edges < 260:
            continue
        q = max(pos+2, q)
        while q < len(order) and abs(pics[order[q]].ms - x.ms) < 120:
            q += 1
        if q >= len(order):
            break
        flank = [pics[j] for j in order[pos:q+1]]
        if (max(t.contrast for t in flank) - min(t.contrast for t in flank) > .05*x.contrast
                or max(t.edges for t in flank) - min(t.edges for t in flank) > .15*x.edges
                or max(cv2.norm(x.grid, t.grid) for t in flank) > .13*cv2.norm(x.grid, pics[flat].grid)):
            continue
        if abs(x.level - pics[flat].level) >= 45 or _body(x, pics[flat]):
            return order[(pos+q)//2]
    return None


def _flat(p):
    return p.blank and p.contrast <= 4


def _through_plate(i, pics, changes):
    end = i
    while end+1 in pics and _flat(pics[end+1]):
        if (end - i >= _REACH or not 0 <= pics[end+1].ms - pics[end].ms <= 200
                or pics[end+1].ms - pics[i].ms > 450):
            return None
        end += 1
    if abs(pics[i].level - pics[end].level) > 24:
        return None
    a = _settled(i, -1, i, pics)
    b = _settled(end, 1, i, pics)
    if a is None or b is None or not 450 <= pics[b].ms - pics[a].ms <= 2800:
        return None
    # Never bridge a burst of independent scene changes on the way in or out.
    for j in range(a+1, b+1):
        if j not in changes or (changes[j].energy > .48 and j not in (i, end+1)):
            return None
    gap = difference(pics[a], pics[b])
    if gap.energy < .30 or gap.area < .50 or gap.correlation > .48:
        return None
    fits, jumps = [], []
    for left, right in ((a, i), (end, b)):
        if right-left < 5:
            return None
        # The licensed progress calculation in _mix_residual observes every
        # frame, including duplicate timestamps, without assuming linear time.
        residual, progress = _mix_residual(pics, left, right)
        steps = np.diff(progress)
        if (-steps[steps < 0].sum() > .12 or steps.max() > .65
                or np.count_nonzero(steps > .3/len(steps)) < 5):
            return None
        fits.append(residual)
        jumps.append(float(steps.max()))
    if min(jumps) > .40:
        return None
    if max(fits) < .14 and max(jumps) < .30:
        reason = "two_sided_fade"
    elif (gap.edge >= .32 and gap.spread >= .75
          and _body(pics[a], pics[i]) and _body(pics[b], pics[end])):
        reason = "staged_page_replacement"
    else:
        return None
    if not _different(pics[a], pics[b]):
        return None
    midpoint = (pics[i].ms + pics[end].ms) / 2
    frame = min(range(i, end+1), key=lambda j: (pics[j].contrast, abs(pics[j].ms - midpoint)))
    return {"frame": frame, "type": "gradual", "score": round(.86 - .18*max(jumps), 4),
            "reasons": [reason],
            "evidence": {"start_frame": a, "end_frame": b, "plateau": [i, end+1],
                         "elapsed_ms": round(pics[b].ms - pics[a].ms, 3),
                         "max_progress_steps": [round(x, 4) for x in jumps],
                         "fit_errors": [round(x, 4) for x in fits],
                         "changed_fraction": round(gap.area, 4)}}


def _detail(p):
    y = cv2.extractChannel(p.ycc, 0)
    return cv2.absdiff(y, cv2.GaussianBlur(y, (7, 7), 1.4)) > 16


def _central(p, plate):
    """All strong detail is in the body of a card. Its outer field persists."""
    detail = _detail(p)
    h, w = detail.shape
    if np.count_nonzero(detail) < .03 * detail.size:
        return False
    ys, xs = np.nonzero(detail)
    if (not .28*h < ys.mean() < .72*h or not .30*w < xs.mean() < .70*w
            or np.ptp(xs) < .24*w or np.ptp(ys) < .20*h):
        return False
    delta = cv2.absdiff(p.ycc, plate.ycc)
    border = np.ones_like(detail)
    border[h//10:-(h//10), w//10:-(w//10)] = False
    return (np.mean(delta[border]) < 1.5 and (delta[:, :, 0] > 20).mean() >= .05
            and np.count_nonzero(detail & border) < .05*len(xs))


def _card(i, pics, changes):
    """A static central graphic clears before different foreground fades in."""
    old, plate = pics[i-1], pics[i]
    if (changes[i].pixel < 8 or changes[i].area < .10 or plate.blank
            or plate.contrast > .72 * old.contrast or np.count_nonzero(_detail(plate)) > 8):
        return None
    before = _trail(i-1, -1, i, pics)
    if len(before) < 4 or old.ms - pics[before[-1]].ms < 150:
        return None
    for k in before:
        if old.ms - pics[k].ms >= 150:
            break
        if k not in changes or changes[k].pixel > 1.5:
            return None
    if not _central(old, plate):
        return None
    order = _trail(i, 1, i, pics)
    first = i
    for end in order[1:]:
        if end not in changes or changes[end].pixel > 5:
            return None
        if changes[end].pixel > 1 or abs(pics[first].contrast - pics[end].contrast) > 1.5:
            first = end
        if (pics[end].ms - pics[first].ms >= 80 and end-first >= 2
                and pics[end].ms - plate.ms >= 180 and pics[end].contrast > 1.4*plate.contrast):
            break
    else:
        return None
    new = pics[end]
    gap = difference(old, new)
    if (end-i < 6 or gap.energy < .24 or gap.edge < .30 or gap.correlation > .55
            or not _central(new, plate)):
        return None
    error, progress = _mix_residual(pics, i, end)
    if (error > .12 or np.diff(progress).max() > .25 or np.diff(progress).min() < -.025
            or not _different(old, new)):
        return None
    frame = i + next(k for k, u in enumerate(progress) if u >= .5)
    return {"frame": frame, "type": "gradual", "score": round(.82-error, 4),
            "reasons": ["central_card_replacement"],
            "evidence": {"start_frame": i-1, "end_frame": end,
                         "elapsed_ms": round(new.ms-old.ms, 3), "fit_error": round(error, 4)}}


def propose(i: int, pics: dict[int, Picture], changes: dict[int, Change]) -> dict | None:
    """Suggest a transition only when the existing ring contains both flanks."""
    if (i not in changes or i not in pics or i-1 not in pics
            or not 0 <= pics[i].ms - pics[i-1].ms <= 200):
        return None
    if _flat(pics[i]):
        if not _flat(pics[i-1]):
            return _through_plate(i, pics, changes)
        return None
    return _card(i, pics, changes)
