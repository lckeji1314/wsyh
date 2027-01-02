"""Reject a second spike only when a blurred mirror seam continues through it.

Strong edited motion may contain a reflection moving from one edge of the
frame to the other. A short event by itself is never grounds for removal.
"""
from __future__ import annotations
import cv2
import numpy as np


def _mirror(image, axis):
    # Sample across the entire image height orthogonal to the seam. Avoid
    # antialiased gutters and require actual texture in the reflected region.
    if axis:
        image = image.T
    image = image[::3].astype(np.float32)
    width = image.shape[1]
    span = max(8,round(width*.08))
    if width < 2*span+4:
        return None
    centers = np.arange(span,width-span)[:,None]
    offset = np.arange(span)
    strip = image.T
    before = strip[centers-offset-1]
    deviation = np.abs(before-before.mean(axis=1,keepdims=True)).mean(axis=(1,2))
    errors = []
    for half in (0,1):
        after = strip[centers+offset+half]
        errors.append(np.abs(before-after).mean(axis=(1,2)))
    loss = np.minimum(*errors) / np.maximum(deviation,1.)
    loss[deviation<4.] = np.inf
    winner = int(np.argmin(loss))
    if loss[winner] >= .45:
        return None
    return float(centers[winner,0]/width),float(loss[winner])


def eligible(event):
    return (event is not None and event["type"]=="hard" and
            all(x in ("abrupt_change","spatial_rearrangement") for x in event["reasons"]))


def trailing_duplicate(i,pics,changes):
    """Review consecutive provisional cuts at i-1 and i, with real motion on both flanks."""
    if (i-4 not in pics or i+3 not in pics or
        not 0 < pics[i].ms-pics[i-2].ms <= 175 or
        min(changes[j].energy for j in range(i-2,i+2)) < .22 or
        max(changes[j].color for j in (i-1,i))>.43 or
        any(pics[j].blank for j in range(i-2,i+2))):
        return None
    def gray(j):
        return cv2.cvtColor(pics[j].bgr,cv2.COLOR_BGR2GRAY)
    def sharpness(img):
        return float(cv2.Laplacian(img,cv2.CV_32F).var())
    mid=gray(i-1)
    normal=min(max(sharpness(gray(j)) for j in group) for group in
               ((i-4,i-3),(i+2,i+3)))
    ratio=sharpness(mid)/max(1.,normal)
    if ratio > .42 or normal<80:
        return None
    for axis in (0,1):
        positions=[_mirror(frame,axis) for frame in (gray(i-2),mid,gray(i))]
        if any(v is None for v in positions):
            continue
        left,center,right = (v[0] for v in positions)
        # The feature must move monotonically across a substantial part of
        # the view. A static centered symmetric subject cannot satisfy this.
        if ((center-left)*(right-center)>0 and min(abs(center-left),abs(right-center))>.035
                and abs(right-left)>.32 and abs(center-.5)<abs(right-.5)):
            return {"reflection_positions":[round(v[0],4) for v in positions],
                    "max_error":round(max(v[1] for v in positions),4),
                    "sharpness_ratio":round(ratio,4),"trailing_frame":i}
    return None


def review(events,pairs):
    """Prioritize explicit insert/bridge evidence and never edit a dense run."""
    if not pairs:
        return events
    seen={p["frame"]:p for p in events}
    removed=set()
    for i,evidence in pairs.items():
        first,second=seen.get(i-1),seen.get(i)
        if not (eligible(first) and eligible(second)) or i-2 in seen or i+1 in seen:
            continue
        first["evidence"]["reflected_motion"]=evidence
        first["reasons"].append("reflected_motion_peak")
        removed.add(i)
    return [p for p in events if p["frame"] not in removed]
