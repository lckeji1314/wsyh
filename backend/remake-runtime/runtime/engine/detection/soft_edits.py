"""Optional transition candidates. Keep these separate from hard-cut decisions."""
from __future__ import annotations

from math import floor

import cv2
import numpy as np

from .features import Change, Picture, difference
from .photometric import motion_explains


def _not_motion(a, b):
    # Use the union of the two visible rectangles. Shared black bars can
    # otherwise dominate both structure estimates and flow diagnostics.
    x, y, w, h = a.rect
    u, v, s, t = b.rect
    roi = np.s_[8*min(y,v):8*max(y+h,v+t), 8*min(x,u):8*max(x+w,u+s), 0]
    return not motion_explains(a.ycc[roi], b.ycc[roi])


def _reveal(i, pics, changes):
    """A short burst of detail replacement, allowing isolated repeated frames."""
    if changes[i].correlation >= .98 or i+3 not in changes:
        return None
    if any(changes[k].correlation < .98 for k in range(i+1,i+4)):
        return None
    # A stable flank at each end must be observable. A gain change or a
    # telecine duplicate may have small or large raw intensity differences.
    first = i
    for k in range(i-1, i-20, -1):
        if k not in changes:
            return None
        if changes[k].correlation < .98:
            first = k
        elif first-k >= 3:
            break
    else:
        return None
    start = first-1
    a,b = pics[start],pics[i]
    if (i-start < 4 or not 90 <= b.ms-a.ms <= 750
            or min(a.edges,b.edges) < 80 or min(a.contrast,b.contrast) < 12):
        return None
    steps = [1-changes[k].correlation for k in range(first,i+1)]
    strength = sum(steps)
    if (strength < .40 or max(steps) > .42*strength
            or sum(x > .025 for x in steps) < 4
            or any(pics[k].blank for k in range(start,i+1))):
        return None
    gap = difference(a,b)
    if (gap.energy < .35 or gap.area < .55 or gap.spread < .65
            or gap.correlation > .65 or gap.edge < .20 or gap.block < 22):
        return None
    # Vote only where the endpoints differ well above quantization noise.
    # In a reveal the intermediate pixels agree with one of the endpoints,
    # and nearby pixels have similar times of replacement, even if the
    # leading edge is diagonal, curved or expanding in several directions.
    left = cv2.extractChannel(a.ycc,0).astype(np.float32)
    right = cv2.extractChannel(b.ycc,0).astype(np.float32)
    mask = np.abs(right-left) >= 32
    count = int(mask.sum())
    if count < .30*mask.size:
        return None
    old = left[mask]
    delta = right[mask]-old
    # A travelling shadow changes almost all samples in the same direction.
    # A solid foreground can also preserve the shape of a reveal. Verify
    # that detail exists on both sides inside the changing region itself.
    lighter = np.count_nonzero(delta > 0)
    if min(lighter,count-lighter) < .05*count:
        return None
    for endpoint in (left,right):
        texture = cv2.absdiff(endpoint,cv2.GaussianBlur(endpoint,(5,5),1))
        if float(texture[mask].mean()) < 1.5:
            return None
    local = cv2.boxFilter(mask.astype(np.float32),-1,(9,9))
    previous = np.zeros(count, bool)
    changed = np.zeros(left.shape,np.float32)
    progress = [0.]
    reversal = mixed = 0
    impurity = 0.
    for k in range(first,i):
        ratio = (pics[k].ycc[:,:,0][mask]-old)/delta
        new = ratio > .5
        reversal += int(np.count_nonzero(previous & ~new))
        if reversal > .04*count:
            return None
        previous = new
        progress.append(float(new.mean()))
        if progress[-1]-progress[-2] > .45:
            return None
        # At least two intermediate views must retain substantial areas
        # of each texture simultaneously. A solid passing object cannot
        # count as both textures simply by falling between their values.
        if min(np.count_nonzero(np.abs(ratio)<.25),
               np.count_nonzero(np.abs(ratio-1)<.25)) >= .10*count:
            mixed += 1
            changed[mask] = new
            vote = cv2.boxFilter(changed,-1,(9,9))
            impurity = max(impurity,float(np.minimum(vote,local-vote).sum())/count)
            if impurity > .10:
                return None
    progress.append(1.)
    if (mixed < 2 or max(np.diff(progress)) > .45
            or sum(x>.08 for x in np.diff(progress)) < 3
            or not _not_motion(a,b)):
        return None
    frame = start + next(k for k,x in enumerate(progress) if x >= .5)
    return {"frame":frame, "type":"gradual",
            "score":round(.85-impurity-reversal/count,4),
            "reasons":["expanding_replacement"],
            "evidence":{"start_frame":start,"end_frame":i,
                        "elapsed_ms":round(b.ms-a.ms,3),
                        "changed_fraction":round(count/mask.size,4),
                        "reversal_ratio":round(reversal/count,4),
                        "local_impurity":round(impurity,4),"mixed_frames":mixed}}


def _blend(i, r, pics, changes):
    """Require synchronous but spatially nonuniform luma and color ramps."""
    start,end = i-r,i+r
    flank = max(2,r//3)
    if start-flank not in pics or end+flank not in pics:
        return None
    a,b = pics[start],pics[end]
    if not 300 <= b.ms-a.ms <= 1900:
        return None
    distance = cv2.norm(a.grid,b.grid)
    if distance < 175:
        return None
    outside = max(cv2.norm(pics[start-flank].grid,a.grid),
                  cv2.norm(pics[end+flank].grid,b.grid))/distance
    if outside > .14:
        return None
    halfway = cv2.addWeighted(a.grid,.5,b.grid,.5,0)
    if cv2.norm(pics[i].grid,halfway) > .20*distance:
        return None
    # Check every intervening step for a cut, a flash, or a short insert.
    if any(changes[k].energy > .13 or pics[k].blank for k in range(start,end+1)):
        return None
    gap = difference(a,b)
    if (gap.area < .5 or gap.spread < .60 or gap.pixel < 20 or gap.block < 18
            or gap.edge < .18 or gap.chroma < 6 or abs(gap.brightness) > .45*gap.pixel):
        return None
    visible = np.maximum(a.grid[:,:,0],b.grid[:,:,0]) > 14
    if visible.sum() < .35*visible.size:
        return None
    left,right = (p.grid[visible].astype(np.float32) for p in (a,b))
    # Center each channel so a global gain/offset or a color wash alone
    # cannot generate evidence, even in the presence of common black bars.
    left -= left.mean(axis=0)
    right -= right.mean(axis=0)
    y0,y1 = left[:,0],right[:,0]
    if (min(y0.std(),y1.std()) < 12
            or float(y0@y1) > .85*cv2.norm(y0)*cv2.norm(y1)):
        return None
    direction = right-left
    y2 = float(direction[:,0]@direction[:,0])
    c2 = float(np.sum(direction[:,1:]**2))
    if y2 < len(left)*16**2 or c2 < len(left)*5**2:
        return None
    phases = [0.]
    error = 0.
    for k in range(start+1,end):
        step = pics[k].grid[visible].astype(np.float32)
        step -= step.mean(axis=0)
        step -= left
        y = float(step[:,0]@direction[:,0])/y2
        c = float(np.sum(step[:,1:]*direction[:,1:]))/c2
        if abs(y-c) > .12 or not -.035 < y-phases[-1] < .20:
            return None
        phases.append(y)
        error = max(error,cv2.norm(step-y*direction)/(y2+c2)**.5)
        if error > .17:
            return None
    if not .8 <= phases[-1] <= 1.035 or not .35 <= phases[r] <= .65:
        return None
    if not _not_motion(a,b):
        return None
    frame = start+next(k for k,x in enumerate(phases) if x >= .5)
    return {"frame":frame, "type":"gradual",
            "score":round(.92-error-outside*.5,4),
            "reasons":["synchronous_color_blend"],
            "evidence":{"start_frame":start,"end_frame":end,
                        "elapsed_ms":round(b.ms-a.ms,3),"fit_error":round(error,4),
                        "flank_ratio":round(outside,4),"changed_fraction":round(gap.area,4)}}


def propose(i:int, pics:dict[int,Picture], changes:dict[int,Change]) -> dict | None:
    """Only supplement the final events, never suppress or relabel a cut."""
    candidate = _reveal(i, pics, changes)
    if candidate:
        return candidate
    # Sparse in time only on the slow branch, independent of chunk offsets.
    if (not .35 < changes[i].block < 10 or changes[i].energy > .13
            or floor(pics[i].ms/80) == floor(pics[i-1].ms/80)):
        return None
    for radius in (19,16,12,9,6):
        candidate = _blend(i,radius,pics,changes)
        if candidate:
            return candidate
    return None

