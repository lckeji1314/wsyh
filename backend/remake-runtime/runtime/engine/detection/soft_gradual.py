"""Evidence for an exchange of weak luma structure on the source clock."""
from bisect import bisect_left
from math import floor

import cv2
import numpy as np

from engine.detection.features import Picture, Change
from engine.detection.active_region import _registered


_REACH = 81


def _arm(i, direction, pics, changes):
    """Running activity from the candidate to each observed elapsed time."""
    clock, pixels, blocks = [0.], [0.], [0.]
    j = i
    for _ in range(_REACH):
        k = j+direction
        step = changes.get(max(j,k))
        if (k not in pics or step is None or step.pixel > 5.
                or not 0 <= direction*(pics[k].ms-pics[j].ms) <= 200):
            break
        # A second display at the same timestamp cannot establish
        # progress. Preserve both pictures for the primary detector.
        if pics[k].ms == pics[j].ms and not np.array_equal(pics[j].bgr, pics[k].bgr):
            break
        elapsed = direction*(pics[k].ms-pics[i].ms)
        clock.append(elapsed)
        pixels.append(pixels[-1]+step.pixel)
        blocks.append(blocks[-1]+step.block)
        if elapsed >= 950:
            break
        j = k
    return clock,pixels,blocks


def _span(i,pics,changes):
    if i not in pics or i-1 not in pics or i not in changes:
        return None
    # Space exploratory probes on the source clock. No resampling or
    # indexing by assumed frame rate. Duplicate images are ordinary steps.
    if floor(pics[i-1].ms/160) == floor(pics[i].ms/160):
        return None
    here = changes[i]
    if (here.pixel > 3. or (here.pixel < .002 and
            not (i+1 in changes and .002 <= changes[i+1].pixel < 3.))
            or (pics[i].level > 15 and here.chroma > .35*here.pixel+.045)):
        return None
    left = _arm(i,-1,pics,changes)
    if left[0][-1] < 545:
        return None
    right = _arm(i,1,pics,changes)
    best = None
    for radius in (385,465,545,625,705):
        a,b = bisect_left(left[0],radius),bisect_left(right[0],radius)
        a2,b2 = bisect_left(left[0],radius+160),bisect_left(right[0],radius+160)
        if a2 >= len(left[0]) or b2 >= len(right[0]):
            break
        if min(a,b)<4 or min(a2-a,b2-b)<2:
            continue
        total = left[1][a]+right[1][b]
        if total < .08 or not .34*total < left[1][a] < .66*total:
            continue
        noise = (left[1][a2]-left[1][a]+right[1][b2]-right[1][b])/(a2-a+b2-b)
        ratio = noise*(a+b)/total
        if ratio > .54:
            pooled = left[2][a]+right[2][b]
            outer = left[2][a2]-left[2][a]+right[2][b2]-right[2][b]
            if pooled < 1. or outer*(a+b) > .45*pooled*(a2-a+b2-b):
                continue
        score = min(ratio,.65)+.13*(radius/385)
        if best is None or score < best[0]:
            best = score,(i-a,i+b,i-a2,i+b2),total
    if not best:
        return None
    _,span,total = best
    if max(changes[j].pixel for j in range(span[0]+1,span[1]+1)) > .31*total:
        return None
    # Restrict image processing to the probe closest to the measured
    # activity midpoint. A small overlap admits irregular display times.
    halfway = total*.5 - left[1][i-span[0]]
    steps = right if halfway >= 0 else left
    offset = bisect_left(steps[1],abs(halfway))
    if offset >= len(steps[0]):
        return None
    # A step straddling the half point is still a valid probe when its
    # nearer observation is in range. Never round both candidates away.
    if offset and steps[0][offset-1] > 85:
        return None
    return span


def _luma(p):
    return cv2.extractChannel(p.ycc,0).astype(np.float32)


def _features(p,dark):
    if dark:
        return cv2.cvtColor(p.bgr,cv2.COLOR_BGR2GRAY).astype(np.float32)
    # Low-pass before taking directed derivatives. Quantisation noise at
    # one code value should not outweigh persistent ridges or contours.
    y = _luma(p)
    v = cv2.GaussianBlur(y,(7,7),1.15) - cv2.GaussianBlur(y,(15,15),3.5)
    return cv2.merge([cv2.Sobel(v,-1,dx,1-dx,scale=.125) for dx in (0,1)])


def _match(a,b):
    h,w = a.shape[:2]
    padded = cv2.copyMakeBorder(a,h//2,h//2,w//2,w//2,cv2.BORDER_CONSTANT)
    peak = cv2.minMaxLoc(cv2.matchTemplate(padded,b,cv2.TM_CCORR))[1]
    return peak / max(1.,cv2.norm(a)*cv2.norm(b))


def _dots(x,y):
    """Only compact emitting objects replacing each other on a dark field."""
    old = (x >= max(4.,.1*float(x.max()))) & (x > 2.2*y)
    rows,cols = np.nonzero(old)
    h,w = x.shape
    if (len(rows) < 9 or len(rows) > .18*x.size or not .20 < rows.mean()/h < .79
            or not .19 < cols.mean()/w < .81 or rows.std() < .012*h or cols.std() < .025*w
            or cv2.norm(x[old]) < .43*cv2.norm(x)):
        return None
    return old


def _ridge(aa,bb,ab):
    # Each vote must lose its direction, not just its brightness.
    unique = (aa > .22) & (aa > 2.6*bb)
    rows,cols = np.nonzero(unique)
    h,w = aa.shape
    if (len(rows)<.045*aa.size or rows.std()<.105*h or cols.std()<.16*w
            or not .20 < rows.mean()/h < .81):
        return None
    power = float(aa[unique].sum())
    if (power < .12*float(aa.sum()) or
            float(ab[unique].sum()) > .42*(power*float(bb[unique].sum()))**.5):
        return None
    return unique


def _masks(first,last,dark,a,b):
    if dark:
        x,y = _dots(a,b),_dots(b,a)
        if x is None or y is None or _match(a,b)>.78:
            return None
        return x,y
    # Shared dark bars are a source of unusually strong aligned gradients.
    bars = (_luma(first)<13)&(_luma(last)<13)
    border = (bars.mean(1)[:,None]>.96)|(bars.mean(0)[None,:]>.96)
    if border.any():
        remove = cv2.dilate(np.uint8(border),np.ones((9,9),np.uint8))>0
        a[remove] = b[remove] = 0.
    aa,bb,ab = [cv2.blur(np.sum(x*y,axis=2),(3,3)) for x,y in ((a,a),(b,b),(a,b))]
    x,y = _ridge(aa,bb,ab),_ridge(bb,aa,ab)
    if x is None or y is None:
        return None
    # The 3x3 energy pool can vote for the outer pixel of a masked row.
    # Keep every projection on the exact same observed support.
    if border.any():
        x &= ~remove
        y &= ~remove
    spread = cv2.resize(np.float32(x|y),(6,4),interpolation=cv2.INTER_AREA)>.12
    if (spread.sum()<8 or spread.any(1).sum()<2 or spread.any(0).sum()<4
            or _match(a,b)>.77):
        return None
    return x,y


def _trajectory(span,pics,dark,a,b,masks):
    first,last,before,after = span
    basis = []
    for mask in masks:
        idx = np.flatnonzero(mask)
        z = a[mask].ravel()
        delta = b[mask].ravel()-z
        power = float(delta@delta)
        if power < 1:
            return None
        basis.append((idx,z,delta,power))
    n = last-first
    time = np.zeros((2,n+1))
    time[:,-1] = 1.
    error = [0.,0.]
    flank = 0.
    for j in (before,after,*range(first+1,last)):
        if dark and pics[j].bgr.shape != pics[first].bgr.shape:
            return None
        data = _features(pics[j],dark).reshape(-1,1 if dark else 2)
        for k,(idx,z,delta,power) in enumerate(basis):
            d = np.take(data,idx,axis=0).ravel()-z
            if j==before or j==after:
                side = d if j==before else d-delta
                flank = max(flank,cv2.norm(side)/power**.5)
                if flank>.21:
                    return None
                continue
            t = float(d@delta)/power
            err = max(0.,float(d@d)/power-t*t)**.5
            if err > .37:
                return None
            time[k,j-first] = t
            error[k] += err
    steps = np.diff(time,axis=1)
    forward = np.diff([pics[j].ms for j in range(first, last+1)]) > 0
    if np.any(np.abs(steps[:, ~forward]) > 1e-6):
        return None
    steps = steps[:, forward]
    if steps.shape[1] < 7:
        return None
    residual = max(error)/(n-1)
    if (residual>.22 or np.max(np.abs(time[0]-time[1]))>.14 or steps.max()>.28
            or np.minimum(steps,0.).sum(1).min()<-.08
            or (steps > .3/steps.shape[1]).sum(1).min()<7):
        return None
    mid = first+int(np.argmax(time.sum(0)>=1.))
    if not pics[first].ms<pics[mid].ms<pics[last].ms:
        return None
    return mid,residual,flank


def propose(i: int, pics: dict[int,Picture], changes: dict[int,Change]) -> dict | None:
    span = _span(i,pics,changes)
    if not span:
        return None
    start,end = span[:2]
    first,last = pics[start],pics[end]
    if first.bgr.shape != last.bgr.shape:
        return None
    dark = max(first.level,last.level)<13
    if not dark:
        gap = cv2.norm(first.grid,last.grid,cv2.NORM_L1)/(first.grid.size/3)
        if not 2. < gap < 28:
            return None
    a,b = _features(first,dark),_features(last,dark)
    masks = _masks(first,last,dark,a,b)
    if not masks:
        return None
    fit = _trajectory(span,pics,dark,a,b,masks)
    if not fit or _registered(first,last):
        return None
    mid,residual,flank = fit
    return {"frame":mid,"type":"gradual","score":round(.86-residual-.3*flank,4),
            "reasons":["independent_spatial_fade"],
            "evidence":{"start_frame":start,"end_frame":end,
                        "elapsed_ms":round(last.ms-first.ms,3),
                        "fit_error":round(residual,4),"flank_error":round(flank,4),
                        "support_fraction":[round(float(x.mean()),4) for x in masks]}}
