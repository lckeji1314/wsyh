"""Inspect texture when coarse geometry gives a plausible exposure match."""
from __future__ import annotations

import cv2
import numpy as np

from .illumination import consistent_gain
from .motion_guard import assess_motion
from .photometric import motion_explains, same_structure


def _fine_match(a, b):
    """Correlation of detail peaks allowing small local camera displacement.

    A repeated layout can have the same bright and dark regions while its fine
    structure is independent. Weak texture cannot decide the ambiguity.
    """
    x, y = [p.astype(np.float32) for p in (a,b)]
    detail = []
    for image in (x,y):
        high=image-cv2.GaussianBlur(image,(0,0),1.3)
        # Remove the shared horizontal and vertical components before
        # matching. A horizon can otherwise mark an entire row as similar.
        high=high-high.mean(axis=1,keepdims=True)
        high-=high.mean(axis=0,keepdims=True)
        detail.append(high)
    if min(cv2.meanStdDev(p)[1][0,0] for p in detail) < 3:
        return None
    # One shared horizon or border can dominate whole-image correlation.
    # Clip its energy and require independent evidence in several regions.
    left,right = (np.clip(img,-14.,14.) for img in detail)
    h,w=left.shape
    scores=[]
    support=set()
    for row in range(3):
        for col in range(4):
            y0,y1 = row*h//3,(row+1)*h//3
            x0,x1 = col*w//4,(col+1)*w//4
            patch=left[y0:y1,x0:x1]
            other=right[y0:y1,x0:x1]
            if min(cv2.meanStdDev(img)[1][0,0] for img in (patch,other)) < 2.5:
                continue
            region=right[max(0,y0-5):min(h,y1+5),max(0,x0-5):min(w,x1+5)]
            similarity=cv2.minMaxLoc(cv2.matchTemplate(region,patch,cv2.TM_CCOEFF_NORMED))[1]
            scores.append(similarity)
            if similarity < .36:
                support.add((row,col))
    if (len(support)<5 or len(support)<.60*len(scores)
            or len({row for row,_ in support})<2 or len({col for _,col in support})<2):
        return None
    return float(np.median(scores))


def propose(i,pics,changes):
    """Called only for rejected exposure candidates, never near flash covers."""
    d=changes[i]
    a,b=pics[i-1],pics[i]
    if (a.blank or b.blank or d.area < .60 or d.spread < .60
            or d.energy < .33 or d.color < .11 or not 0 < b.ms-a.ms <= 130
            or a.bgr.shape!=b.bgr.shape):
        return None
    # Both views must be established. A one-frame return, oscillation or
    # motion that continues through this step must remain under primary review.
    for direction in (-1,1):
        count=0
        for step in range(1,7):
            j=i+step*direction
            if j not in changes or j not in pics or pics[j].blank:
                return None
            if changes[j].energy > .20*d.energy:
                return None
            count+=1
            if count>=2 and abs(pics[j].ms-b.ms)>=48:
                break
        else:
            return None
    x,y=a.ycc[:,:,0],b.ycc[:,:,0]
    peak=_fine_match(x,y)
    if peak is None or same_structure(x,y) or consistent_gain(a.bgr,b.bgr):
        return None
    if motion_explains(x,y):
        return None
    geometry=assess_motion(a.bgr,b.bgr)
    if geometry["reliable"] and geometry["continuity"] >= .65:
        return None
    return {"frame":i,"type":"hard","score":.61,
            "reasons":["independent_fine_structure"],
            "evidence":{**d.evidence(),"start_frame":i-1,"end_frame":i,
                        "detail_correlation":round(float(peak),4),"motion":geometry}}
