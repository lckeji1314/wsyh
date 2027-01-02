"""Recheck drift at a fixed in-shot anchor, then compose a consistent matrix chain."""
import math

import numpy as np

from engine.common.errors import check_cancel
from .geometry import components,estimate
from .trajectory import classify


class AnchorReview:
    """Fixed origin plus the most recent supported keyframe. No rescan."""
    def __init__(self, cfg):
        self.cfg = cfg
        self.checks = []
        self.reference = None
        self.anchor = None

    def reset(self):
        self.anchor = self.reference = self.keyframe = None

    def add(self, anchor, before, after, row, previous_tick, tick, raw):
        if row["clock_status"] != "measured":
            self.reset()
            return
        if anchor != self.anchor:
            self.anchor = anchor
            # After an invalid time step wait for a fresh connected anchor.
            if row["source_frame"] != anchor+1:
                self.reset()
                return
            self.reference = before
            self.last_tick = previous_tick
            self.keyframe = None
            self.adjusted = False
            self.prior_correction=np.eye(3)
        i = row["source_frame"]
        elapsed = (tick-self.last_tick)*self.cfg.unit
        endpoint=((i==self.cfg.end-1 or i+1 in self.cfg.cuts) and i-anchor>=20
                  and (elapsed>=.32 or np.array_equal(self.reference,after)))
        if (elapsed*5 < 4 and not endpoint) or i-anchor < 5:
            return
        self.last_tick = tick
        if self.cfg.blocked(anchor,i):
            raise ValueError("Anchor check crossed an exclusion")
        direct,reason,proof = estimate(self.reference,after,self.cfg.size)
        item = dict(anchor_frame=anchor,source_frame=i,pts=row["pts"],applied=False,
                    evidence=proof,reason=reason,disagreement_px=None,reference_frame=anchor)
        self.checks.append(item)
        def supported(data):
            return (data.get("confidence",0)>=.78 and data.get("cells",0)>=10
                    and data.get("inlier_fraction",0)>=.65)
        if not supported(proof) and self.keyframe is not None:
            k,picture,prior = self.keyframe
            if self.cfg.blocked(k,i):
                raise ValueError("Relative reference crossed a boundary")
            relative,issue,info = estimate(picture,after,self.cfg.size)
            item["secondary"] = dict(frame=k,reason=issue,evidence=info)
            if relative is not None and supported(info):
                item.update(primary=proof,evidence=info,reference_frame=k)
                proof=info
                direct=relative@prior
        if direct is None:
            return
        w,h = self.cfg.size
        points = np.array([[x,y,1] for x in (0,w-1) for y in (0,h-1)]).T
        gap = float(np.max(np.linalg.norm(((direct-raw)@points)[:2],axis=0)))
        delta=direct-self.prior_correction@raw
        innovation=float(np.max(np.linalg.norm((delta@points)[:2],axis=0)))
        item.update(disagreement_px=gap, direct_transform=direct.tolist(),
                    innovation_px=innovation,endpoint=endpoint)
        threshold = max(.10,.00035*math.hypot(w,h))
        if not supported(proof):
            item["reason"]="weak_anchor"
        elif (gap>=threshold and item["reference_frame"]==anchor and np.array_equal(self.reference,after)
              and innovation<=.025*math.hypot(w,h) and gap<=.10*math.hypot(w,h)):
            # Byte-identical, textured endpoints with a verified fit close a
            # loop. Still use the ordinary correction gate, never cross cuts.
            self.prior_correction=np.linalg.inv(raw)
            self.adjusted=True
            item.update(applied=True,knot=True,correction=self.prior_correction.tolist(),
                        reason="verified_return")
            self.keyframe=(i,after,np.eye(3))
        elif gap < threshold:
            item["reason"]="below_noise_floor"
            # Fresh alignment with raw motion must retire a stale correction.
            item.update(knot=True,applied=self.adjusted,correction=np.eye(3).tolist())
            self.adjusted=False
            self.prior_correction=np.eye(3)
            self.keyframe=(i,after,raw)
        elif innovation > .025*math.hypot(w,h) or gap > .10*math.hypot(w,h):
            item["reason"]="inconsistent_anchor"
        else:
            # Only small corrections can pass. Do not reverse or collapse axes.
            corr = direct@np.linalg.inv(raw)
            if (np.linalg.norm(corr[:2,:2]-self.prior_correction[:2,:2])>.06
                    or np.linalg.norm(corr[:2,:2]-np.eye(2))>.18):
                item["reason"]="ill_conditioned_correction"
            else:
                item.update(applied=True,knot=True,correction=corr.tolist(),
                            reason="verified_direct" if item["reference_frame"]==anchor else "verified_relative")
                self.adjusted=True
                self.prior_correction=corr
                self.keyframe=(i,after,direct)


def finalize(rows,size,cancel,continuation=None):
    """Distribute small endpoint corrections in presentation time, never over a break."""
    left,prior,angle,corrected,prev_v,prev_dt = (
        continuation if continuation is not None else (None,None,0.,False,None,None))
    for k,row in enumerate(rows):
        if k%64==0:
            check_cancel(cancel,"camera03_path")
        if row["status"]!="measured":
            prev_v=None
            continue
        i = row["source_frame"]
        if row["anchor_frame"]==i-1:
            left = np.eye(3)
            prior = np.eye(3)
            angle=0.
            prev_v=None
            corrected=False
        current = np.asarray(row["raw_cumulative_transform"])
        was_adjusted=corrected
        mod = row.pop("_correction",None)
        if mod is not None:
            left = mod
            corrected=not np.array_equal(left,np.eye(3))
        if mod is None:
            # Keep the last corrected pose, not a fixed display-space offset.
            # A held left correction would conjugate the next measured step.
            step=np.asarray(row["raw_background_transform"])
            if corrected:
                current=step@prior
        else:
            current=left@current
            step=(current@np.linalg.inv(prior) if corrected or was_adjusted
                  else np.asarray(row["raw_background_transform"]))
        d = components(step,size)
        path = components(current,size)
        delta = d.copy()
        delta[:2] = path[:2] - components(prior,size)[:2]
        angle += float(d[3])
        dt = row["delta_ms"]/1000
        row.update(background_transform=step.tolist(),inverse_background_transform=np.linalg.inv(step).tolist(),
                   cumulative_transform=current.tolist(),inverse_cumulative_transform=np.linalg.inv(current).tolist(),
                   inverse_available=True,shift_xy_px=d[:2].tolist(),scale=math.exp(d[2]),
                   rotation_deg=float(d[3]),path_xy_px=path[:2].tolist(),
                   path_scale=math.exp(path[2]),path_rotation_deg=angle,
                   drift_adjusted=corrected,directions=classify(delta,dt,size))
        if dt:
            v = delta[:2]/dt
            row.update(velocity_xy_px_s=v.tolist(),log_scale_rate_s=float(d[2]/dt),
                       rotation_rate_deg_s=float(d[3]/dt))
            if prev_v is not None:
                row["acceleration_xy_px_s2"]=((v-prev_v)*2/(prev_dt+dt)).tolist()
            prev_v,prev_dt=v,dt
        else:
            prev_v=None
        prior=current
    return left,prior,angle,corrected,prev_v,prev_dt


def refine(rows,checks,size,cancel):
    base = rows[0]["source_frame"]
    previous = {}
    for item in checks:
        if not item.get("knot"):
            continue
        anchor = item["anchor_frame"]
        start,left = previous.get(anchor,(anchor,np.eye(3)))
        end = item["source_frame"]
        target = np.asarray(item["correction"])
        if not item["applied"]:
            previous[anchor] = end,target
            continue
        a,b = (int(rows[k-base]["effective_pts"]) for k in (start,end))
        for i in range(start+1,end+1):
            row = rows[i-base]
            if row["anchor_frame"]!=anchor or row["clock_status"]!="measured" or b<=a:
                raise ValueError("Invalid correction interval")
            u = (int(row["effective_pts"])-a)/(b-a)
            row["_correction"] = left+u*(target-left)
            row["confidence"]=min(row["confidence"],item["evidence"]["confidence"])
        previous[anchor] = end,target
    finalize(rows,size,cancel)
