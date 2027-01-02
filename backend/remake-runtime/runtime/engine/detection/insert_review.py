"""Review a one-frame replacement in a persistent, centered picture area."""
import cv2
import numpy as np

from .photometric import motion_explains, same_structure
from .motion_review import _registration


def inset_return(i, tag, pics):
    """Return evidence for a dense interior image exchange, not a caption.

    A global transform can be supported by the unchanged exterior, even if a
    rectangular inner view is different for one frame. Keep a reviewable
    boundary only when independent interior texture disappears and returns.
    """
    if tag not in ("insert_start","insert_end"):
        return None
    k = i if tag=="insert_start" else i-1
    if not all(j in pics for j in (k-1,k,k+1)):
        return None
    a,m,b=(pics[j] for j in (k-1,k,k+1))
    if (not a.ms < m.ms < b.ms or b.ms-a.ms>160 or a.blank or m.blank or b.blank
            or cv2.norm(a.ycc,b.ycc,cv2.NORM_L1) > 3*a.ycc.size):
        return None
    support = np.minimum(cv2.absdiff(a.ycc,m.ycc),cv2.absdiff(b.ycc,m.ycc)).max(axis=2)
    occupancy = cv2.resize((support>15).astype(np.float32),(24,16),interpolation=cv2.INTER_AREA)
    x,y,w,h = cv2.boundingRect((occupancy>.55).astype(np.uint8))
    if (not .30 <= w*h/occupancy.size <= .76 or w<12 or h<8
            or not x or not y or x+w>=24 or y+h>=16):
        return None
    part=occupancy[y:y+h,x:x+w]
    if (part.mean()<.78 or abs(2*x+w-24)>5 or abs(2*y+h-16)>4
            or occupancy.sum()-part.sum() > .045*occupancy.size):
        return None
    old,mid=(p.ycc[y*4:(y+h)*4,x*4:(x+w)*4,0] for p in (a,m))
    if min(float(old.std()),float(mid.std()))<14:
        return None
    # Reject a gain change, a local camera move and an unchanged image with
    # a sparse graphic. Require independent detail in all four quadrants.
    if same_structure(old,mid) or motion_explains(old,mid):
        return None
    alignment = _registration(old, mid)
    if alignment is not None and alignment[0] > .68 and alignment[2] > .55:
        return None
    for y0 in (0,2*h):
        for x0 in (0,2*w):
            def detail(view):
                tile=view[y0:y0+2*h,x0:x0+2*w].astype(np.float32)
                return tile-cv2.GaussianBlur(tile,(5,5),1.)
            left,right=detail(old),detail(mid)
            if (min(float(left.std()),float(right.std()))<4 or
                    abs(float(cv2.matchTemplate(left,right,cv2.TM_CCOEFF_NORMED)[0,0]))>.30):
                return None
    return {"inner_rect":[x/24,y/16,w/24,h/16],
            "changed_fraction":round(float(part.mean()),4),"review":True}
