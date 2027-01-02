"""Time-based jitter evidence. Does not identify physical capture hardware."""
from itertools import groupby
import math
import numpy as np
from engine.common.errors import check_cancel


def profile(block, size, preceding, *, context=0):
    out=dict(start_frame=block[0]["source_frame"],end_frame_exclusive=block[-1]["source_frame"]+1,
             from_frame=block[0]["from_frame"],anchor_frame=block[0]["anchor_frame"],
             start_pts=block[0]["from_pts"],last_pts=block[-1]["pts"],
             kind="unknown",reason="insufficient_duration",frequency_hz=None,
             periodic_share=None,residual_rms_px=None)
    if context:
        owned=block[context]
        out.update(context_start_frame=out["start_frame"],context_pairs=context,
                   start_frame=owned["source_frame"],from_frame=owned["from_frame"],
                   start_pts=owned["from_pts"])
    if len(block)<24 or len(block)-context<6:
        return out
    dt=np.array([r["delta_ms"] for r in block])/1000
    t=np.r_[0.,np.cumsum(dt)]
    if t[-1]<1.2 or np.min(dt)<=0:
        return out
    max_hz=min(10.,.40/dt.max())
    if max_hz < 3:
        out["reason"]="sampling_gap"
        return out
    radius = math.hypot(*size)/2
    # Compare translation, rotation and log-scale as equivalent corner displacement.
    initial = [0.]*4
    if preceding and preceding.get("path_xy_px") is not None and preceding["anchor_frame"]==out["anchor_frame"]:
        initial=[*preceding["path_xy_px"],radius*math.radians(preceding["path_rotation_deg"]),
                 radius*math.log(preceding["path_scale"])]
    signals=np.array([initial]+[[*r["path_xy_px"],radius*math.radians(r["path_rotation_deg"]),
                                radius*math.log(r["path_scale"])] for r in block])
    times=(t-t.mean())/t[-1]
    design=np.stack([np.ones_like(t),times,times**2],axis=1)
    weights=np.sqrt(np.r_[dt[0],(dt[:-1]+dt[1:])/2,dt[-1]])
    def residual(model):
        x = model*weights[:,None]
        y = signals*weights[:,None]
        return float(np.sum((y-x@np.linalg.lstsq(x,y,rcond=None)[0])**2))
    baseline=residual(design)
    rms=math.sqrt(baseline/float(weights@weights))
    out["residual_rms_px"]=rms
    threshold=max(.18,.0006*radius)
    if rms<threshold:
        out.update(kind="quiet",reason="below_noise_floor")
        return out
    best,peak=0.,None
    for hz in np.arange(max(2.,3/t[-1]),max_hz+1e-8,.05):
        phi=t*2*np.pi*hz
        explained=1-residual(np.column_stack((design,np.cos(phi),np.sin(phi))))/baseline
        if explained>best:
            best,peak=explained,float(hz)
    out["periodic_share"]=best
    # Independent local changes prevent a single step/ramp being named handheld.
    v = np.diff(signals,axis=0)/dt[:,None]
    innovation=(v[:-1]-v[1:])*(dt[:-1]*dt[1:]/(dt[:-1]+dt[1:]))[:,None]
    activity=float(np.mean(np.linalg.norm(innovation,axis=1)>threshold))
    out["active_fraction"]=activity
    if context:
        # Context proposes a frequency, but cannot force the tail label.
        # Score velocity error only on intervals actually owned by this block.
        owned=innovation[context:]
        active=float(np.mean(np.linalg.norm(owned,axis=1)>threshold))
        out["owned_active_fraction"]=active
        if active<.10:
            out.update(kind="quiet",reason="inactive_tail")
            return out
        if best>=.78 and peak is not None:
            phi=t*2*np.pi*peak
            features=np.column_stack((design,np.cos(phi),np.sin(phi)))
            fitted=features@np.linalg.lstsq(features*weights[:,None],
                                            signals*weights[:,None],rcond=None)[0]
            delta=np.diff(signals,axis=0)[context:]
            error=delta-np.diff(fitted,axis=0)[context:]
            relative=float(np.sum(error**2)/max(1e-12,np.sum((delta-delta.mean(axis=0))**2)))
            out["owned_relative_error"]=relative
            if relative>.35:
                out.update(reason="incompatible_tail")
                return out
        elif active<.32:
            out.update(reason="ambiguous_tail")
            return out
    if best>=.78 and peak is not None:
        out.update(kind="regular_vibration",frequency_hz=round(peak,5),reason="periodic_fit")
    elif activity>=.32 and best<.55:
        out.update(kind="handheld_like",reason="irregular_high_frequency")
    elif activity<.10:
        out.update(kind="quiet",reason="smooth_trend_or_isolated_change")
    else:
        out["reason"]="ambiguous_residual"
    return out


def profiles(rows,size,cancel):
    def group(row):
        if row["status"]=="measured" and row["clock_status"]=="measured":
            return row["anchor_frame"]
    out=[]
    for anchor,items in groupby(rows,group):
        check_cancel(cancel,"camera03_vibration")
        if anchor is None:
            continue
        batch=list(items)
        # Keep ownership disjoint. Provide a bounded history for short tails.
        for i in range(0,len(batch),192):
            check_cancel(cancel,"camera03_vibration")
            end=min(i+192,len(batch))
            start=i
            while start>0 and end-start<192 and (
                    end-start<48 or sum(x["delta_ms"] for x in batch[start:end])<1600):
                start-=1
            prior = batch[start]["source_frame"] - rows[0]["source_frame"] - 1
            item=profile(batch[start:end],size,rows[prior] if prior>=0 else None,context=i-start)
            if i:
                lo=max(0,i-32)
                before=batch[lo]["from_frame"]-rows[0]["source_frame"]
                seam=profile(batch[lo:min(end,i+32)],size,rows[before])
                item["seam"]={k:seam[k] for k in ("start_frame","end_frame_exclusive","kind","frequency_hz")}
                item["seam"]["agrees_both"]=(item["kind"]==out[-1]["kind"]==seam["kind"]
                      and item["kind"]!="unknown" and (item["frequency_hz"] is None or
                       max(abs(x["frequency_hz"]-item["frequency_hz"]) for x in [out[-1],seam])<=.2))
            out.append(item)
    return out
