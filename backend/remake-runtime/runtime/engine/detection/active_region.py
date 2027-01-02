"""Additional evidence for edits dominated by fixed margins and low-contrast pages."""
from statistics import median

import cv2
import numpy as np

from .features import difference
from .motion_guard import _estimate_similarity, assess_motion
from .photometric import motion_explains, progress


_RADIUS = 3  # Neighborhood of a pixel used for local contrast
_REACH = 80
_FLASH_MS = 330  # Do not treat either edge of an exposure pulse as a new scene.


def _detail(p):
    x = p.ycc.astype(np.float32)
    size = 2*_RADIUS + 1
    return x - cv2.GaussianBlur(x, (size, size), 1.5)


def _spread(mask):
    """Substantial evidence in two dimensions, away from the margins."""
    y, x = np.nonzero(mask)
    h, w = mask.shape
    return (len(x) >= .055 * mask.size and .25*w < x.mean() < .75*w
            and .25*h < y.mean() < .75*h and x.std() > .10*w and y.std() > .10*h)


def _registered(a, b):
    """Test moved detail in the full field, including newly occupied pixels."""
    fit = _estimate_similarity(*(cv2.cvtColor(p.bgr, cv2.COLOR_BGR2GRAY) for p in (a,b)))
    if fit is None:
        return False
    x, y = _detail(a), _detail(b)
    h, w = x.shape[:2]
    sy, sx = h/a.bgr.shape[0], w/a.bgr.shape[1]
    matrix = fit[0] * np.array([[1, sx/sy, sx], [sy/sx, 1, sy]])
    moved = cv2.warpAffine(x, matrix, (w,h))
    def correlation(z):
        return float(np.sum(z*y)) / max(1., cv2.norm(z)*cv2.norm(y))
    return correlation(moved) > max(.65, correlation(x)+.10)


def _same_view(a, b, x, y, center=None):
    # Check both large movements of an isolated subject on a flat field and
    # small nonuniform motions. Normalize by full energy even outside overlap.
    h, w = x.shape[:2]
    pad = cv2.copyMakeBorder(x, h//2, h//2, w//2, w//2, cv2.BORDER_CONSTANT)
    match = cv2.minMaxLoc(cv2.matchTemplate(pad, y, cv2.TM_CCORR))[1]
    if match > .65 * cv2.norm(x) * cv2.norm(y):
        return True
    if (a.bgr.shape != b.bgr.shape or _registered(a,b)
            or motion_explains(a.ycc[:,:,0], b.ycc[:,:,0])):
        return True
    if center is None:
        return assess_motion(a.bgr, b.bgr)["reliable"]

    # A page can retain a textured background. Estimate motion of the two
    # layers that actually change after removing their common backdrop.
    def foreground(x):
        z = x-center
        scaled = np.clip(z * (30/max(1.,float(z.std()))) + 128, 0, 255)
        return cv2.cvtColor(scaled.astype(np.uint8), cv2.COLOR_YCrCb2BGR)
    return assess_motion(foreground(x), foreground(y))["reliable"]


def _isolated(i, pics, changes):
    peak = changes[i].pixel
    medians = []
    for start, sign in ((i-1, -1), (i, 1)):
        side = []
        for step in range(1, _REACH):
            j = start + sign*step
            k = max(j, j-sign)
            if (j not in pics or k not in changes or changes[k].pixel > .30*peak
                    or not 0 <= sign*(pics[j].ms-pics[j-sign].ms) <= 200):
                return False
            side.append(changes[k].pixel)
            if step >= 3 and abs(pics[j].ms - pics[start].ms) > _FLASH_MS:
                break
        else:
            return False
        medians.append(median(side))
    return min(medians) < .08*peak and max(medians) < .25*peak


def _hard(i, pics, changes):
    d = changes[i]
    if (d.pixel < 4 or d.overlay or d.spread < .45 or d.area < .18
            or d.edge < .04 or not _isolated(i, pics, changes)):
        return None
    a, b = pics[i-1], pics[i]
    diff = np.linalg.norm(cv2.absdiff(a.ycc, b.ycc).astype(np.float32), axis=2)
    stable = diff <= 4
    if stable.mean() < .35:
        return None
    field = np.median(a.ycc[stable], axis=0)
    left, right = (np.linalg.norm(p.ycc - field, axis=2) > 6 for p in (a, b))
    subject = left | right
    ratio = float(((diff > 5) & subject).sum()) / max(1, int(subject.sum()))
    locked = (cv2.blur(diff, (3,3)) < 3) & subject
    if ((~subject & stable).mean() < .35 or ratio < .75 or locked.sum() > .08*subject.sum()
            or not all(_spread(mask) for mask in (left, right, subject & (diff > 5)))):
        return None

    x, y = _detail(a), _detail(b)
    # A shared contour can dominate the descriptor of a surrounded object.
    # Only pixels whose entire contrast neighborhood is inside it can vote.
    size = 2*_RADIUS + 1
    overlap = left & right
    inside = cv2.erode(overlap.astype(np.uint8), np.ones((size, size), np.uint8)) > 0
    if inside.mean() >= .05:
        x[~inside] = 0
        y[~inside] = 0
        if min(cv2.norm(x), cv2.norm(y)) < 3 * inside.sum()**.5:
            return None
    elif (overlap.sum() > .30 * min(left.sum(), right.sum()) or d.edge < .5
          or min(a.edges, b.edges) < .02*left.size):
        return None
    if _same_view(a, b, x, y):
        return None
    return {"frame":i, "type":"hard", "score":.62, "reasons":["foreground_replacement"],
            "evidence":{**d.evidence(), "start_frame":i-1, "end_frame":i,
                        "foreground_fraction":round(float(subject.mean()),4),
                        "replaced_fraction":round(ratio,4),
                        "interior_fraction":round(float(inside.mean()),4)}}


def _flank(i, sign, pics, changes, low):
    """Follow rising detail until it settles. A second dip stops this arm."""
    levels = [low]
    peak = low
    for n in range(1, _REACH+1):
        k = i + sign*n
        edge = max(k, k-sign)
        if (k not in pics or edge not in changes or changes[edge].pixel > 6
                or not 0 <= sign*(pics[k].ms-pics[k-sign].ms) <= 200):
            break
        level = cv2.norm(_detail(pics[k]))
        if level < .93*peak or level < low:
            break
        if n >= 7 and peak <= 1.03*low and level < peak:
            break
        levels.append(level)
        peak = max(peak, level)
        if (n >= 7 and low <= .85*level and level >= 3 * pics[k].contour.size**.5
                and max(levels[-4:])-min(levels[-4:]) < .025 * level
                and abs(pics[k].ms - pics[k-sign*3].ms) > 0):
            return k-sign*3
    return None


def _trajectory(i, j, pics, center, endpoint, allow_step=True):
    """Project every sample onto this arm and measure unaccounted texture."""
    delta = endpoint-center
    if not _spread(np.linalg.norm(delta, axis=2) > 4):
        return None
    power = cv2.norm(delta, cv2.NORM_L2SQR)
    sign = 1 if j > i else -1
    progress, errors = [0.], []
    for k in range(i+sign, j, sign):
        step = _detail(pics[k])-center
        u = float(np.sum(step*delta)) / power
        progress.append(u)
        errors.append(cv2.norm(step-u*delta)/power**.5)
    progress.append(1.)
    steps = np.diff(progress)
    # At the valley a single layer may drop out abruptly. The remainder
    # must still demonstrate a complete, coherent fade on its own.
    if allow_step and .35 < steps[0] <= .55 and len(steps) >= 5:
        return _trajectory(i+sign, j, pics, _detail(pics[i+sign]), endpoint, False)
    if (-steps[steps < 0].sum() > .07 or steps.max() > .35
            or np.count_nonzero(steps > .35/len(steps)) < 4
            or max(errors) > .52 or np.mean(errors) > .25):
        return None
    return round(float(np.mean(errors)),4)


def _gradual(i, pics, changes):
    if (i+1 not in changes or i+1 not in pics or not .04 < changes[i].pixel <= 6
            or changes[i+1].pixel > 6 or i-7 not in pics or i+7 not in pics):
        return None
    center = _detail(pics[i])
    low = cv2.norm(center)
    if cv2.norm(_detail(pics[i-1])) <= low or cv2.norm(_detail(pics[i+1])) < low:
        return None
    first = _flank(i, -1, pics, changes, low)
    if first is None:
        return None
    last = _flank(i, 1, pics, changes, low)
    if last is None or not pics[first].ms < pics[i].ms < pics[last].ms:
        return None

    a, b = pics[first], pics[last]
    gap = difference(a, b)
    if gap.spread < .55 or gap.area < .20 or gap.edge < .04:
        return None
    x, y = _detail(a), _detail(b)
    corr = float(np.sum(x*y)) / max(1., cv2.norm(x)*cv2.norm(y))
    if abs(corr) > .45:
        return None
    if low > .65*min(cv2.norm(x),cv2.norm(y)):
        # A direct alpha blend of equal, unrelated layers retains about 71%
        # of their endpoint contrast. Verify every channel across the blend.
        samples = [pics[k].ycc for k in range(first,last+1)]
        u = progress(samples,0,len(samples)-1,0,len(samples)-1)
        total = cv2.norm(a.ycc,b.ycc)
        if any(cv2.norm(z, cv2.addWeighted(a.ycc,1-t,b.ycc,t,0)) > .14*total
               for z,t in zip(samples,u)):
            return None
    errors = [_trajectory(i, k, pics, center, z) for k,z in ((first,x), (last,y))]
    if None in errors or _same_view(a, b, x, y, center):
        return None
    return {"frame":i, "type":"gradual", "score":round(.8-max(errors),4),
            "reasons":["foreground_dissolve"],
            "evidence":{"start_frame":first, "end_frame":last,
                        "elapsed_ms":round(float(b.ms-a.ms),3), "fit_errors":errors,
                        "detail_correlation":round(corr,4),
                        "relative_detail":round(low / min(cv2.norm(x),cv2.norm(y)),4)}}


def propose(i, pics, changes):
    """Use only the existing ring and leave original decisions untouched."""
    if (i not in changes or i not in pics or i-1 not in pics
            or not 0 <= pics[i].ms-pics[i-1].ms <= 200):
        return None
    return _hard(i, pics, changes) or _gradual(i, pics, changes)
