"""Persistent faint artwork against digital black, not a brightness-only test."""

import cv2
import numpy as np

from .dark_edits import _black


def _stationary(start,direction,pics,*,is_black):
    origin=pics[start]
    sample=origin.ycc[:,:,0]
    reference=max(1.,cv2.norm(sample))
    j=start
    while j+direction in pics:
        j+=direction
        p=pics[j]
        if not p.blank:
            return False
        if is_black:
            if not _black(p):
                return False
        elif cv2.norm(sample,p.ycc[:,:,0])>.20*reference:
            return False
        if abs(j-start)>=5 and direction*(p.ms-origin.ms)>=500:
            return True
    return False


def propose(i,pics,changes):
    """Resolve two nominally blank frames only when one has stable detail."""
    a,b=pics[i-1],pics[i]
    if not a.blank or not b.blank or b.ms<=a.ms or b.ms-a.ms>150:
        return None
    # The both-empty case is very frequent on black leaders.
    if max(a.edges,b.edges)<45 or abs(a.contrast-b.contrast)<1.8:
        return None
    if _black(a):
        blank,detail,step=i-1,i,1
    elif _black(b):
        blank,detail,step=i,i-1,-1
    else:
        return None
    target=pics[detail]
    signal=target.ycc[:,:,0]
    h,w=signal.shape
    region=np.s_[h//4:3*h//4,w//4:3*w//4]
    foreground=signal>=12
    count=int(foreground.sum())
    center=int(np.count_nonzero(target.contour[region]))
    if (count<48 or not 0 < target.level <= 5 or target.edges < 45
            or center<.60*target.edges or foreground[region].sum()<.60*count
            or foreground.any(axis=0).sum()<w*.14 or foreground.any(axis=1).sum()<h*.10):
        return None
    if not (_stationary(blank,-step,pics,is_black=True) and
            _stationary(detail,step,pics,is_black=False)):
        return None
    return {"frame":i,"type":"hard","score":.48,"reasons":["faint_slate_change"],
            "evidence":{"start_frame":i-1,"end_frame":i,"lit_pixels":count,
                        "center_edges":center,**changes[i].evidence()}}
