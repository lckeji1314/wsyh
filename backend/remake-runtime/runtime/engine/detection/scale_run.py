"""Forward and backward nesting support for continuous fast changes of scale."""
from __future__ import annotations

import cv2
import numpy as np


def _score(a,b):
    """Estimate crop-to-view transform using originals in the analysis ring."""
    h,w = a.shape[:2]
    if cv2.norm(cv2.meanStdDev(a)[1]) < 10:
        return None
    best=None
    for k in range(5,24):
        s=k/25
        width,height=round(s*w),round(s*h)
        template = cv2.resize(a,(width,height),interpolation=cv2.INTER_AREA)
        _,corr,_,(x,y)=cv2.minMaxLoc(cv2.matchTemplate(b,template,cv2.TM_CCOEFF_NORMED))
        if corr<.58:
            continue
        tile=b[y:y+height,x:x+width]
        residual=cv2.absdiff(template,tile).mean(2)
        area=float((residual<20).mean())
        merit=corr*.65+.35*area
        if area<.52 or merit<.62 or (best is not None and best[0]>=merit):
            continue
        # A partially visible subject must survive in multiple corners.
        region=cv2.resize((residual<25).astype(np.float32),(3,3),interpolation=cv2.INTER_AREA)
        if (region>.45).sum()<5:
            continue
        translation=np.array([(x-.5*(w-width))/w,(y-.5*(h-height))/h])
        best=merit,s,translation
    return best


def _continuity(i,pics,changes,decision):
    if (not decision or decision.get("type")!="hard" or decision.get("frame")!=i or
            any(tag not in ("abrupt_change","spatial_rearrangement") for tag in decision["reasons"])
            or i-1 not in pics or i not in pics or min(pics[i-1].contrast,pics[i].contrast)<4):
        return None
    if not all(j in changes and j in pics and j-1 in pics for j in range(i-2,i+3)):
        return None
    energy=changes[i].energy
    if energy<.27 or max(changes[i-1].energy,changes[i+1].energy)<.15:
        return None
    for sign in (1,-1):
        def score(j):
            left,right=(pics[j-1],pics[j]) if sign>0 else (pics[j],pics[j-1])
            if (not 0<sign*(right.ms-left.ms)<=120 or left.blank or right.blank or
                    changes[j].energy<.11):
                return None
            return _score(left.ycc,right.ycc)
        anchor=score(i)
        if not anchor or anchor[1]>.92:
            continue
        neighbors={}
        for start in (i-1,i,i-2):
            steps=[]
            for j in range(start,start+3):
                if j==i:
                    steps.append(anchor)
                else:
                    if j not in neighbors:
                        neighbors[j]=score(j)
                    if neighbors[j] is None:
                        break
                    steps.append(neighbors[j])
            if len(steps)<3:
                continue
            merit=[s[0] for s in steps]
            # A shared focus should predict the measured translation of
            # successive zoom levels. This falsifies arbitrary nested inserts.
            span=np.asarray([1-t[1] for t in steps])
            offsets=np.stack([t[2] for t in steps])
            center=(span@offsets)/(span@span)
            residual=np.linalg.norm(offsets-span[:,None]*center,axis=1)
            if (max(abs(center))>.58 or max(residual)>.045 or max(span)<.14 or
                    min(merit)<.62 or sum(merit)<2.05):
                continue
            return "nested_motion"
    return None


def trailing(i,pics,changes,decision,pending):
    """Review only a continuing zoom after an already established peak."""
    if not pending or not decision or decision.get("type")!="hard":
        return None
    anchor=pending[-1]
    start=anchor["frame"]
    if (not 1<=i-start<=3 or anchor["type"]!="hard"
            or any(tag not in ("abrupt_change","spatial_rearrangement")
                   for tag in anchor["reasons"])
            or i not in pics or start not in pics
            or not 0<pics[i].ms-pics[start].ms<=160):
        return None
    if any(j not in changes or changes[j].energy<.14 for j in range(start+1,i+1)):
        return None
    return _continuity(i,pics,changes,decision)
