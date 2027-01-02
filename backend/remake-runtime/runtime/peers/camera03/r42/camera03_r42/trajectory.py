"""Time-domain summaries of contiguous measurements. No interpolation across gaps."""
from itertools import groupby
import math

import numpy as np

from .upstream.editast import _lstsq


def classify(delta, seconds, size):
    if seconds <= 0:
        return ["unknown"]
    x,y,z,r = delta/seconds
    w,h = size
    names = []
    if abs(x)/w >= .01:
        names.append("right" if x>0 else "left")
    if abs(y)/h >= .01:
        names.append("down" if y>0 else "up")
    if abs(z) >= .018:
        names.append("enlarge" if z>0 else "shrink")
    if abs(r) >= 1.2:
        names.append("clockwise" if r>0 else "counterclockwise")
    return names or ["static"]


def zoom_center(ds, dt, size):
    """EditAST's nested-model idea with physical dt and explicit abstention."""
    if len(ds)<8 or dt.sum()<.30 or abs(ds[:,2].sum())<.025 or np.max(abs(ds[:,3]))>.12:
        return None
    t = dt.cumsum() - .5*dt
    tau = (t-t.mean())/dt.sum()
    ratio = np.expm1(ds[:,2])
    scales = np.exp(ds[:,2].cumsum())
    pan = np.column_stack((dt*scales,dt*scales*tau))
    shift = ds[:,0] + 1j*ds[:,1]
    a = _lstsq(pan,shift)
    b = _lstsq(np.column_stack((ratio,pan)),shift)
    if a is None or b is None or a[1]<=1e-10 or b[1]>.5*a[1]:
        return None
    beta,sse,inv = b
    offset = np.array([beta[0].real,beta[0].imag])
    uncertainty = math.sqrt(max(0,sse*inv[0,0]/(2*(len(dt)-3))))
    if np.linalg.norm(offset) < 3*uncertainty or np.linalg.norm(offset)*abs(ratio.sum())<.01*size[0]:
        return None
    anchor = .5-offset/size
    if (anchor<0).any() or (anchor>1).any():
        return None
    remaining = (ds[:,:2]-ratio[:,None]*offset)/scales[:,None]
    return dict(center_xy_normalized=anchor.tolist(), standard_error_px=uncertainty,
                translation_after_zoom_xy_px=remaining.sum(axis=0).tolist(),
                model="fixed_center_linear_pan_velocity", physical_origin=None)


def annotate_jitter(rows):
    """Local departure from a constant velocity. Unavailable across bad clocks and cuts."""
    for row in rows:
        row["jitter_residual_xy_px"] = None
    # In a streaming block row zero may be the delayed measured tail from
    # the previous block. The full track's initial anchor still fails the gate.
    for k in range(len(rows)-1):
        mid,right = rows[k],rows[k+1]
        if (mid["status"]!="measured" or right["status"]!="measured"
                or mid["anchor_frame"]!=right["anchor_frame"]
                or mid["clock_status"]!="measured" or right["clock_status"]!="measured"):
            continue
        # Midpoint path errors at non-uniform time steps. The left velocity
        # already includes the anchor's implicit (0,0) at a restart.
        dt1,dt2 = mid["delta_ms"],right["delta_ms"]
        residual = (np.array(mid["velocity_xy_px_s"])-right["velocity_xy_px_s"])
        mid["jitter_residual_xy_px"] = (residual*dt1*dt2/(1000*(dt1+dt2))).tolist()


def summarize(rows, size):
    """Segments own pair tails. Duration is elapsed time between both endpoint stamps."""
    spans = []
    key = lambda r:(r["shot_id"],r["anchor_frame"],r["status"],tuple(r["directions"]),r["reason"])
    for (shot,anchor,status,labels,reason), block in groupby(rows,key):
        data = list(block)
        a,b = data[0],data[-1]
        seg = dict(shot_id=shot,anchor_frame=anchor,status=status,reason=reason,
                   start_frame=a["source_frame"],end_frame_exclusive=b["source_frame"]+1,
                   from_frame=a["from_frame"],from_pts=a["from_pts"],to_pts=b["pts"],
                   directions=list(labels),duration_ms=None,confidence=None,zoom_fit=None,
                   jitter_rms_px=None,phase="unknown" if status=="unknown" else status)
        if status=="measured" and labels!=("unknown",):
            dt = np.array([r["delta_ms"] for r in data])/1000
            ds = np.array([[*r["shift_xy_px"], math.log(r["scale"]), r["rotation_deg"]] for r in data])
            seg.update(duration_ms=round(float(dt.sum()*1000),9),
                       confidence=min(r["confidence"] for r in data),
                       phase="static" if labels==("static",) else "moving",
                       zoom_fit=zoom_center(ds,dt,size))
            valid = [r["jitter_residual_xy_px"] for r in data[:-1]
                     if r["jitter_residual_xy_px"] is not None]
            if len(valid)>=3:
                residual = np.asarray(valid)
                seg["jitter_rms_px"] = float(np.sqrt(np.mean(np.sum(residual**2,axis=1))))
        spans.append(seg)
    for before,stop,after in zip(spans,spans[1:],spans[2:]):
        if (stop["phase"]=="static" and before["phase"]==after["phase"]=="moving"
                and before["anchor_frame"]==stop["anchor_frame"]==after["anchor_frame"]):
            stop["phase"]="pause"
    return spans
