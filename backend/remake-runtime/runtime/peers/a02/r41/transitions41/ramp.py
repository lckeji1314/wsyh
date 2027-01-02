"""A bounded cross-window detector for slow, two-endpoint linear dissolves.

The small projection retains only a maximum of 768 colour signatures. It does
not classify arbitrary motion as an edit on the strength of a long active run.
"""
from __future__ import annotations
from collections import deque
from fractions import Fraction

import cv2
import numpy as np
from engine.common.serialization import wire_tick
from .contracts import tick
from .masks import masks

MAX_SIGNATURES=768


def anchor(row):
    raw=row["pts"]
    return dict(source_frame=row["source_frame"],pts=None if raw is None else wire_tick(tick(raw)),
                effective_pts=wire_tick(tick(row["effective_pts"])),source_ms=row["source_ms"],
                clip_ms=row["clip_ms"],timestamp_source=row["timestamp_source"],duplicate_pts=False)


class SlowMix:
    """Consume each frame once, independently of the overlapping pixel windows."""
    def __init__(self,time_base,first,stop):
        self.unit=Fraction(time_base)
        self.first,self.stop=first,stop
        self.tail=deque(maxlen=3)
        self.active=[]
        self.overflow=False
        self.issues=[]
        self.found=[]
        self.max_kept=0
        self.still=0

    def push(self,ref,image):
        # Float pooling before resize distinguishes slow progress from quantized holds.
        sig=cv2.resize(image.astype(np.float32),(16,12),interpolation=cv2.INTER_AREA)
        sample=anchor(ref),sig
        idx=ref["source_frame"]
        if self.tail:
            delta=float(np.mean(np.abs(sig-self.tail[-1][1])))
            static=delta<1e-5
            if self.active or self.overflow:
                if static and self.still:
                    if self.active:
                        self._close()
                    self.active=[]
                    self.overflow=False
                elif not static and self.active:
                    if len(self.active)+1+int(bool(self.still))>MAX_SIGNATURES:
                        self.issues.append({"reason":"signature_limit","start_frame":
                                            self.active[0][0]["source_frame"]+1,"observed_until":idx})
                        self.active=[]
                        self.overflow=True
                    else:
                        # A repeated image is not a missing display frame.
                        if self.still:
                            self.active.append(self.tail[-1])
                        self.active.append(sample)
                elif self.overflow:
                    self.issues[-1]["observed_until"]=idx
            elif not static and self.still>=2 and delta < 8:
                self.active=[self.tail[-1],sample]
            self.still=self.still+1 if static else 0
        self.tail.append(sample)
        self.max_kept=max(self.max_kept,len(self.active))

    def finish(self):
        if len(self.active)>=24:
            self.issues.append({"reason":"missing_right_flank",
                                "start_frame":self.active[0][0]["source_frame"]+1,
                                "observed_until":self.stop-1})

    def _close(self):
        if len(self.active)<24:
            return
        first,last=self.active[0][0],self.active[-1][0]
        if last["source_frame"]-first["source_frame"]+1!=len(self.active):
            return
        left,right=self.active[0][1],self.active[-1][1]
        diff=right-left
        scale=float(np.mean(np.abs(diff)))
        if scale<10 or min(left.std(),right.std())<7:
            return
        # Exposure changes keep the same centered, normalized picture.
        x=left-float(left.mean())
        y=right-float(right.mean())
        corr=np.sum(x*y)/np.sqrt(np.sum(x*x)*np.sum(y*y))
        if corr>.88:
            return
        denom=float(np.sum(diff*diff))
        phase=[]
        errors=[]
        for _,point in self.active:
            alpha=float(np.sum((point-left)*diff))/denom
            phase.append(alpha)
            errors.append(float(np.mean(np.abs(point-left-alpha*diff)))/scale)
        if (max(errors)>.115 or min(np.diff(phase))<-.018 or max(np.diff(phase))>.12
                or sum(.2<u<.8 for u in phase)<8):
            return
        if any(tick(p[0]["effective_pts"])>=tick(q[0]["effective_pts"])
               for p,q in zip(self.active,self.active[1:])):
            self.issues.append({"reason":"non_advancing_mix_clock","start_frame":first["source_frame"]+1,
                                "observed_until":last["source_frame"]})
            return
        if any(item[0]["timestamp_source"]!="pts" for item in self.active):
            self.issues.append({"reason":"estimated_mix_clock","start_frame":first["source_frame"]+1,
                                "observed_until":last["source_frame"]})
            return
        center=next(i for i,x in enumerate(phase) if x>=.5)
        s,c,e=(self.active[i][0] for i in (1,center,-1))
        a,k,z=(row["source_frame"] for row in (s,c,e))
        frames,pairs=masks(self.first,self.stop,a,z)
        duration=float((tick(e["effective_pts"])-tick(s["effective_pts"]))*self.unit*1000)
        self.found.append(dict(type="dissolve",start_frame=a,center_frame=k,end_frame_exclusive=z,
              start_pts=s["pts"],center_pts=c["pts"],end_pts_exclusive=e["pts"],boundary_frames=[],
              anchors=dict(start=s,center=c,end_exclusive=e),duration_ms=round(duration,6),
              source_start_ms=s["source_ms"],source_end_ms=e["source_ms"],
              clip_start_ms=s["clip_ms"],clip_end_ms=e["clip_ms"],
              extent_known=True,direction="not_applicable",strength=round(scale/255,6),
              confidence=.74,confidence_kind="uncalibrated",uncertainty_reasons=[],
              evidence_status="measured",exclude_frames=frames,exclude_pair_end_frames=pairs,
              evidence=dict(method="streamed_endpoint_projection",signatures=len(phase),
                            old_anchor=a-1,new_anchor=z,peak_residual=round(max(errors),6),
                            center_rule="first_half_progress",stable_flanks=True)))
