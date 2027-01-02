"""Review held-frame jumps using spatially distributed block matches."""
from statistics import median

import cv2
import numpy as np


def _support(left, right):
    h, w = left.shape
    sh, sw = h // 4, w // 5
    if min(sh, sw) < 8 or left.shape != right.shape:
        return 0, 0, 0., 0., 0.
    # A single registration fails under foreground occlusion and parallax.
    # Require several independently textured tiles to support a common shift.
    observations = []
    for y in np.linspace(0, h-sh, 4, dtype=int):
        for x in np.linspace(0, w-sw, 5, dtype=int):
            tile = left[y:y+sh, x:x+sw]
            if cv2.meanStdDev(tile)[1][0,0] < 4.:
                continue
            response = cv2.matchTemplate(right, tile, cv2.TM_CCOEFF_NORMED)
            _, score, _, (u, v) = cv2.minMaxLoc(response)
            dx, dy = u-x, v-y
            if (score < .72 or score - response[y,x] < .25
                    or (dx/w)**2 + (dy/h)**2 < .03**2):
                continue
            observations.append((int(dx),int(dy),score,int(x),int(y)))
    best = (0, 0, 0., 0., 0.)
    for dx, dy, *_ in observations:
        votes = [p for p in observations if abs(p[0]-dx) <= sw*.13 and abs(p[1]-dy) <= sh*.13]
        count, similarity = len(votes), median(p[2] for p in votes)
        span = len({p[3] for p in votes}) + len({p[4] for p in votes})
        best = max(best,(count,span,similarity,dx/w,dy/h))
    return best


def _stutter(i, pics, changes, d):
    """Check for a peak in a continuing movement sampled at uneven intervals."""
    if (d.color > .17 or d.energy > .70 or d.area < .42 or
            abs(d.brightness) > max(8.,.45*d.pixel)):
        return False
    if not any(j in changes and changes[j].energy < .03 and changes[j].pixel < 3.
               for j in (i-1,i+1)):
        return False
    side_steps = []
    for sign in (-1,1):
        active = []
        for n in range(1,25):
            j = i + sign*n
            if j not in changes or j not in pics or abs(pics[j].ms - pics[i].ms) > 310.:
                break
            other = changes[j]
            if other.color > .25 or other.energy > .8:
                break
            if other.energy >= .08:
                active.append(other.energy)
            if len(active) == 4:
                break
        if not active:
            return False
        side_steps.extend(active)
    if len(side_steps) < 4 or d.energy > 2.2*median(side_steps) + .045:
        return False
    return True


def repeated_motion(i, pics, changes, change):
    if not _stutter(i, pics, changes, change):
        return False
    images = [pics[j].ycc[:,:,0] for j in (i-1, i)]
    for left,right in (images,images[::-1]):
        count,span,score,_,_ = _support(left,right)
        if count >= 3 and span >= 4 and score >= .82:
            return True
    return False


def apply_decision(i, pics, changes, decision):
    """Keep insert edges, blank intervals, true local jumps and graduals."""
    if (not decision or decision["type"] != "hard" or any(
            tag not in ("abrupt_change", "spatial_rearrangement")
            for tag in decision["reasons"])):
        return False
    if not 0 < pics[i].ms - pics[i-1].ms <= 150 or pics[i-1].blank or pics[i].blank:
        return False
    return repeated_motion(i, pics, changes, changes[i])
