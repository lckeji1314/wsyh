"""Distributed chromatic animation on a stable composition.

The colored regions themselves must retain their outlines while changing hue
several times. A lone retake with the same composition is left unmodified.
"""
from __future__ import annotations

import cv2
import numpy as np


def _flat_canvas(p):
    # Use joint values, not the mean of a frame containing multiple layers.
    q=p.bgr.astype(np.uint16)>>4
    bins=((q[:,:,0]<<8)+(q[:,:,1]<<4)+q[:,:,2]).ravel()
    freq=np.bincount(bins,minlength=4096)
    key=int(freq.argmax())
    if freq[key]<.25*bins.size:
        return None
    color=np.float32([(key>>8)*16+7.5,((key>>4)&15)*16+7.5,(key&15)*16+7.5])
    fg=np.max(np.abs(p.bgr.astype(np.float32)-color),axis=2)>36
    if not .14<float(fg.mean())<.72:
        return None
    return color,fg


def _edge_recall(p,q):
    if p.edges<64 or q.edges<64:
        return 0.
    return min(np.count_nonzero(p.contour & q.nearby)/p.edges,
               np.count_nonzero(q.contour & p.nearby)/q.edges)


def _shared_shape(a,b):
    if a.bgr.shape!=b.bgr.shape or min(a.contrast,b.contrast)<12:
        return False
    ca,cb=_flat_canvas(a),_flat_canvas(b)
    if ca is None or cb is None or np.max(np.abs(ca[0]-cb[0]))>20:
        return False
    x,y=ca[1],cb[1]
    overlap=float(np.count_nonzero(x&y))/max(1,np.count_nonzero(x|y))
    if overlap<.82:
        return False
    return _edge_recall(a,b)>.77


def veto(i,pics,changes,decision):
    if (not decision or decision["type"]!="hard" or any(
            tag not in ("abrupt_change","spatial_rearrangement") for tag in decision["reasons"])):
        return None
    a,b,d=pics[i-1],pics[i],changes[i]
    if (d.chroma<10 or d.edge>.26 or a.blank or b.blank or not 0<b.ms-a.ms<=165 or
            not _shared_shape(a,b)):
        return None
    # Nearby edit-like steps have to preserve this particular geometry too.
    # Do not veto an isolated palette cut between unrelated static cards.
    steps=1
    seconds=[]
    for sign in (-1,1):
        for gap in range(1,45):
            j=i+sign*gap
            if j not in changes or j-1 not in pics or j not in pics:
                break
            if not 0<=sign*(pics[j].ms-b.ms)<=650:
                break
            step=changes[j]
            if step.energy<.07:
                continue
            if (step.color>.4 or step.chroma<6 or step.edge>.28 or
                    not _shared_shape(pics[j-1],pics[j]) or
                    _edge_recall(b,pics[j if sign>0 else j-1])<.66):
                break
            steps+=1
            seconds.append(pics[j].ms)
            if steps>=4 and max([b.ms,*seconds])-min([b.ms,*seconds])>170:
                return "repeating_palette"
    return None
