"""Local, content-based motion tests for provisional edit candidates."""
import cv2
import numpy as np

from .photometric import same_structure, progress, motion_explains
from .features import difference


def _palette(a,b):
    hist = []
    for img in (a,b):
        p = img.astype(np.uint16)>>4
        bins = (p[:,:,0]<<8)+(p[:,:,1]<<4)+p[:,:,2]
        hist.append(np.bincount(bins.ravel(), minlength=4096))
    common = np.minimum(*hist) / float(a.shape[0]*a.shape[1])
    return float(common.max()), float(common.sum())


def graphic_or_reflection(i, pics, changes, d):
    """Detect foreground animation on the same plate or glare over persistent structure."""
    if d.color > .30 or i-1 not in pics or i not in pics:
        return None
    p,q = pics[i-1], pics[i]
    if p.bgr.shape != q.bgr.shape:
        return None
    if (max((changes[j].energy for j in (i-1,i+1) if j in changes), default=0) < .09):
        return None
    stable = cv2.absdiff(p.bgr,q.bgr).mean(axis=2) < 14
    area=float(stable.mean())
    if area < .20:
        return None
    bg,overlap=_palette(p.bgr,q.bgr)
    if (area>.48 and overlap>.73 and d.edge<.32 and d.color<.16
            and same_structure(p.ycc[:,:,0],q.ycc[:,:,0])):
        return "persistent_detail"
    if (bg>.36 and area>.36 and overlap>.68 and d.color <.18):
        return "constant_backdrop"
    if (bg>.20 and area>.36 and overlap>.66
            and motion_explains(p.ycc[:,:,0],q.ycc[:,:,0])):
        return "scaling_graphic"
    # Motion continues after a much stronger, earlier content change.
    if (d.color < .15 and overlap>.62 and area>.24 and d.energy<.63
            and any(j in changes and changes[j].energy>1.8*d.energy
                    and changes[j].color > 2*d.color for j in range(i-2,i+3) if j!=i)):
        return "adjacent_motion"
    return None


def mixed_frame(i,pics,changes):
    """Two abrupt steps spanning exactly one mixed frame at a change of take."""
    if not all(j in changes for j in (i-2,i-1,i,i+1,i+2,i+3)):
        return False
    if max(changes[j].energy for j in (i-2,i-1,i+2,i+3))>.09:
        return False
    a,b=changes[i],changes[i+1]
    # Let the stronger second step own the edge when a mixed field is still
    # dominated by the old scene. This guard never removes a primary cut.
    if a.energy < b.energy:
        return False
    if min(a.energy,b.energy)<.12 or min(a.area,b.area)<.55:
        return False
    early,blend,late=(pics[j] for j in (i-1,i,i+1))
    change=difference(early,late)
    if change.energy<.35 or change.correlation>.60 or change.area < .75:
        return False
    axis=[x.ycc[:,:,0] for x in (early,blend,late)]
    p=float(progress(axis,0,2,0,2)[1])
    if not .18 < p < .82:
        return False
    rest=cv2.addWeighted(axis[0],1-p,axis[2],p,0)
    residual=cv2.norm(rest,axis[1],cv2.NORM_L1)/max(1,cv2.norm(axis[0],axis[2],cv2.NORM_L1))
    return residual < .18
