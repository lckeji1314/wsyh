"""Scalar trajectory analysis on exact display times. No interpolation over gaps."""
from fractions import Fraction
import math
import numpy as np
from engine.common.serialization import digest
from engine.common.errors import check_cancel
from . import VERSION
from .models import candidates, evaluate

PARAMS={"linear":0, "ease_in":1, "ease_out":1, "ease_in_out":1,
        "cubic_bezier":4, "spring":2, "bounce":1}
PENALTY=.0005
_UNASSIGNED=("ambiguous_candidate","unverified_candidate")


def tick(value):
    if type(value) is int:
        return value
    if isinstance(value,str) and value.removeprefix("-").isdigit() and len(value)<=40:
        return int(value)
    raise ValueError("Expected a native integer PTS")


def value_of(obs,name,space):
    if obs is None or obs.get("screen_xywh") is None:
        return None
    if name=="rotation_deg":
        # An axis-aligned envelope has no orientation. Require ordered edge evidence.
        q=obs.get("screen_corners_xy")
        if q is None or obs.get("state")!="similarity":
            return None
        if space=="stabilized":
            if obs.get("compensation_status") not in ("measured","anchor"):
                return None
            q=(obs.get("stabilized") or {}).get("corners_xy")
        if not q or len(q)!=4 or math.dist(q[0],q[1])<1e-6:
            return None
        return math.degrees(math.atan2(q[1][1]-q[0][1],q[1][0]-q[0][0]))
    if space=="stabilized":
        if obs.get("compensation_status") not in ("measured","anchor") or not obs.get("stabilized"):
            return None
        field=obs["stabilized"]
        if name in ("x","y"):
            return field["center_xy"][name=="y"]
        if name in ("width","height"):
            q=field["corners_xy"]
            return math.dist(q[0],q[1 if name=="width" else 3])
        return None
    if name in ("x","y"):
        return obs["screen_center_xy"][name=="y"]
    if name in ("width","height"):
        if obs.get("screen_corners_xy") is not None:
            q=obs["screen_corners_xy"]
            return math.dist(q[0],q[1 if name=="width" else 3])
        return obs["screen_xywh"][2 if name=="width" else 3]
    if name=="opacity" and obs.get("opacity_status") in ("measured","estimated"):
        if obs["opacity_status"]=="estimated" and not obs.get("evidence",{}).get("opacity_estimate"):
            return None
        alpha=obs.get("opacity")
        if type(alpha) not in (float,int) or not 0<=alpha<=1:
            raise ValueError("Invalid alpha")
        return alpha
    return None


def samples(report,key,name,space,*,_carry=None):
    if space not in ("screen","stabilized") or name not in ("x","y","width","height","opacity","scale_x","scale_y","rotation_deg"):
        raise ValueError("Unsupported trajectory")
    first=report["start_frame"]
    if len(report["frames"])!=report["end_frame_exclusive"]-first:
        raise ValueError("Incomplete report")
    prev_tick=prev_anchor=None
    seen=False
    scale_origin=None
    angle=None
    was_oriented=None
    if _carry is not None:
        # State belongs to exactly one predecessor and one coordinate space.
        # Never prepend a synthetic point or refit a slot owned by another core.
        if (not report.get("segment",{}).get("previous_digest")
                or _carry["motion_digest"]!=report["segment"]["previous_digest"]
                or _carry["source_frame"]!=first-1 or _carry["track_id"]!=key
                or _carry["space"]!=space):
            raise ValueError("Unrelated curve continuation")
        prev_tick=tick(_carry["effective_pts"])
        prev_anchor=_carry["anchor_frame"]
        was_oriented=_carry["oriented"]
        if name in ("scale_x","scale_y"):
            scale_origin=_carry[name]
        if name=="rotation_deg":
            angle=_carry[name]
    for j,row in enumerate(report["frames"]):
        if row["source_frame"]!=first+j or row["time_base"]!=report["time_base"]:
            raise ValueError("Changed source axis")
        matches=[o for o in row["observations"] if o["track_id"]==key]
        if len(matches)>1:
            raise ValueError("Nonunique track observation")
        obs=matches[0] if matches else None
        seen |= obs is not None
        anchor=(obs.get("stabilized") or {}).get("anchor_frame") if obs and space=="stabilized" else None
        t=tick(row["effective_pts"])
        duplicate=prev_tick==t or row["repeated_time"]
        identity=(obs or {}).get("identity_status")
        level=(obs or {}).get("identity_level")
        seed_basis=(obs or {}).get("seed_basis")
        uncertain_id=identity in _UNASSIGNED
        unknown_id=bool(obs and obs.get("screen_xywh") is not None and not uncertain_id
                        and (identity in ("unknown","unassigned") or level=="unknown"
                             or (("segment" in report or report.get("evidence_status")=="bound")
                                 and not identity)))
        unavailable=(row.get("frame_excluded") or uncertain_id or unknown_id or row["timestamp_source"]!="pts"
                     or row["pts"] is None or duplicate)
        # A measured position can start a new local curve without establishing
        # continuity with the previous observation. Never carry an angle or
        # reference size over that break, including at a chunk boundary.
        association_break=bool(obs and (obs.get("association_break") or
                                        obs.get("velocity_status")=="unknown"))
        stop=row["pair_status"]!="eligible" or prev_anchor!=anchor or association_break
        oriented=bool(obs and obs.get("screen_corners_xy"))
        if name in ("width","height") and oriented!=was_oriented:
            stop=True
        was_oriented=oriented
        if stop or unavailable or not obs or obs.get("screen_xywh") is None:
            scale_origin=None
            angle=None
        if uncertain_id or unknown_id:
            # There may be a box but no center or shape owned by this ID.
            # Do not even dereference geometry belonging to a rejected link.
            v=None
        elif name in ("scale_x","scale_y"):
            # Fixed template dimensions do not measure scale.
            raw_size=value_of(obs,"width" if name=="scale_x" else "height",space)
            verified=obs and (obs.get("state") in ("seed","similarity") or
                              "fill_ratio" in obs.get("evidence",{}))
            if raw_size and verified and scale_origin is None and not unavailable:
                scale_origin=raw_size
            v=raw_size/scale_origin if verified and scale_origin and raw_size else None
        else:
            v=value_of(obs,name,space)
        if v is not None and not math.isfinite(v):
            raise ValueError("Nonfinite coordinate")
        reason=None
        if prev_tick is not None and prev_tick>t:
            raise ValueError("Clock reversed")
        if row.get("frame_excluded"):
            reason="excluded_frame"
        elif row["timestamp_source"]!="pts" or row["pts"] is None:
            reason="estimated_or_missing_time"
        elif tick(row["pts"])!=t:
            raise ValueError("PTS differs from clock")
        elif duplicate:
            reason="repeated_time"
        elif identity=="unverified_candidate":
            reason="unverified_association"
        elif uncertain_id:
            reason="indistinguishable_identity"
        elif unknown_id:
            reason="unknown_identity"
        elif ("segment" in report and space=="stabilized" and obs
              and obs.get("compensation_status")=="not_applicable"):
            reason="not_applicable"
        elif v is None:
            reason="no_measurement"
        if name=="rotation_deg":
            if reason is None and angle is not None:
                v=angle+((v-angle+180)%360)-180
            angle=v if reason is None else None
        pt=dict(source_frame=first+j,pts=row["pts"],effective_pts=row["effective_pts"],
                   timestamp_source=row["timestamp_source"],value=v,anchor_frame=anchor,
                   break_before=stop,unavailable_reason=reason,
                   identity_level=level,seed_basis=seed_basis,
                   reference_extent=scale_origin,region_status=(obs or {}).get("region_status","unknown"),
                   measurement_basis=("directed_edge" if oriented else "axis_aligned_box")
                   if name in ("width","height") else None)
        if name in ("x","y") and obs and reason is None:
            # Reserve the short-arc model for directly supported subpixel
            # centers. A template peak, partial ROI or re-link is insufficient.
            if (identity in ("provided","tracked") and level in (None,"direct","human_confirmed")
                    and seed_basis!="auto_candidate"
                    and obs.get("association_status") in (None,"provided","appearance_match")):
                if obs.get("state")=="seed" or (obs.get("state")=="similarity" and oriented):
                    pt["center_support"]=obs["state"]
        yield pt
        prev_tick,prev_anchor=t,anchor
    if not seen:
        raise ValueError("Unknown track_id")


def normalized(rows):
    times=[tick(r["pts"]) for r in rows]
    duration=times[-1]-times[0]
    if duration<=0:
        raise ValueError("Zero elapsed time")
    u=np.array([(t-times[0])/duration for t in times])
    if not np.all(np.diff(u)>0):
        raise ValueError("Indistinguishable normalized times")
    weights=np.diff(u)
    return u,np.r_[weights[0],weights[1:]+weights[:-1],weights[-1]]*.5


def _short_arc(rows,u,y,w):
    """Fit y(u)=u+a*u*(1-u). One parameter, fixed original endpoints.

    Store the exact degree-elevated form using the existing Bezier wire
    contract. Inversion by consumers still runs against the same PTS.
    """
    if (len(rows)<5 or not all(r.get("center_support") in ("seed","similarity") for r in rows)
            or not all(r["center_support"]=="similarity" for r in rows[1:])
            or np.any(np.diff(y)<0)):
        return None
    h=u*(1-u)
    denom=float(w@(h*h))
    if denom<1e-12:
        return None
    a=float(w@(h*(y-u)))/denom
    if not 0<abs(a)<1:
        return None
    return dict(x1=1/3,y1=(1+a)/3,x2=2/3,y2=(2+a)/3)


def fit_one(rows,unit,epsilon):
    x=np.asarray([r["value"] for r in rows],float)
    start,end=rows[0],rows[-1]
    dt=tick(end["pts"])-tick(start["pts"])
    def point(r):
        return {k:r[k] for k in ("source_frame","pts","value")}
    seg=dict(start_frame=start["source_frame"],end_frame_exclusive=end["source_frame"]+1,
             duration_ms=float(dt*unit*1000),anchor_frame=start["anchor_frame"],
             keyframes=[point(start),point(end)] if len(rows)>1 else [point(start)],
             kind="raw",params={},fit_status="unknown",reason="insufficient_samples",
             rmse=None,max_error=None,normalized_rmse=None,overshoot_pct=None)
    if len(rows)<2:
        return seg
    u,w=normalized(rows)
    amp=float(np.ptp(x))
    delta=x[-1]-x[0]
    if amp<=epsilon:
        err=np.abs(x-x[0])
        seg.update(kind="hold",fit_status="measured",reason=None,
                   rmse=float(np.sqrt(w@(err**2))),max_error=float(max(err)))
        return seg
    if amp<4*epsilon:
        seg["reason"]="low_amplitude"
        return seg
    if abs(delta)<=max(epsilon,.08*amp):
        seg["reason"]="near_return"
        return seg
    if len(rows)<4:
        return seg
    y=(x-x[0])/delta
    seg["overshoot_pct"]=float(max(0.,max(y)-1)*100)
    seg["anticipation_pct"]=float(max(0.,-min(y))*100)
    # Keep fitting memory bounded. Audit all original observations on replay.
    idx=np.unique(np.linspace(0,len(y)-1,min(128,len(y)),dtype=int))
    valid=[]
    # An admissible linear candidate has no complexity penalty. A nonlinear
    # model cannot win if even its zero-error floor exceeds that linear cost.
    upper=float(np.sqrt(w@(((u-y)*delta)**2)))/amp
    search={m for m in ("cubic_bezier","spring","bounce")
            if len(y)>=PARAMS[m]+4 and PARAMS[m]*PENALTY<=upper+1e-12}
    options=[(m,p,PARAMS[m],None) for m,p in candidates(u[idx],y[idx],w[idx],search=search)]
    if upper>=PENALTY:
        p=_short_arc(rows,u,y,w)
        if p is not None:
            options.append(("cubic_bezier",p,1,"constant_acceleration"))
    for model,p,nparams,profile in options:
        if len(y)<max(4,nparams+4):
            continue
        try:
            estimate=evaluate(model,p,u)
        except ValueError:
            continue
        if not np.isfinite(estimate).all():
            continue
        diff=(estimate-y)*delta
        error=float(np.sqrt(w@(diff**2)))
        maximum=float(np.max(np.abs(diff)))
        # Prefer a lower-dimensional description for nearly equal fits.
        valid.append((error/amp+nparams*PENALTY,model,p,error,maximum,profile))
    if not valid:
        seg["reason"]="no_identifiable_model"
        return seg
    valid.sort(key=lambda z:z[0])
    _,model,p,err,maximum,profile=valid[0]
    seg["best_candidate"]=model
    seg.update(rmse=err,max_error=maximum,normalized_rmse=err/amp)
    if err/amp>.04 or maximum/amp>.10:
        seg["reason"]="replay_error"
        return seg
    seg.update(kind=model,params=p,fit_status="fitted",reason=None)
    if profile is not None:
        seg.update(profile=profile,free_parameters=1)
    if model=="spring":
        seg["omega_rad_s"]=p["omega"]/float(dt*unit)
    return seg


def split_runs(rows,unit,epsilon):
    """Share one pivot key while assigning every display slot only once."""
    if len(rows)<2:
        return [fit_one(rows,unit,epsilon)]
    values=np.array([v["value"] for v in rows])
    if np.ptp(values)<4*epsilon:
        return [fit_one(rows,unit,epsilon)]
    pauses=[]
    i=0
    while i<len(rows)-1:
        j=i+1
        while j<len(rows) and abs(values[j]-values[i])<=epsilon*.5:
            j+=1
        if j-i>=3 and (tick(rows[j-1]["pts"])-tick(rows[i]["pts"]))*unit>=Fraction(3,25):
            pauses.append((i,j-1))
        i=j
    edges=sorted({0,len(rows)-1,*[n for pair in pauses for n in pair]})
    sections=[]
    for lo,hi in zip(edges,edges[1:]):
        part=fit_one(rows[lo:hi+1],unit,epsilon)
        if part["kind"]=="raw" and hi-lo>=6:
            y=values[lo:hi+1]
            pivot=max((int(y.argmax()),int(y.argmin())),key=lambda k:min(abs(y[k]-y[0]),abs(y[k]-y[-1])))
            if 3<=pivot<=hi-lo-3 and min(abs(y[pivot]-y[0]),abs(y[pivot]-y[-1]))>=.35*np.ptp(y):
                p=lo+pivot
                children=[fit_one(rows[lo:p+1],unit,epsilon),fit_one(rows[p:hi+1],unit,epsilon)]
                if all(c["kind"]!="raw" for c in children):
                    sections.extend(children)
                    continue
        sections.append(part)
    for seg,following in zip(sections,sections[1:]):
        seg["end_frame_exclusive"]=following["start_frame"]
    return sections


def fit_track(report,track_id,property_name="x",space="screen",*,cancel=None):
    return _fit_track(report,track_id,property_name,space,cancel=cancel,
                      motion_digest=digest(report),carry=None)


def needs_review(rows):
    return any(v.get("identity_level")=="candidate" or v.get("seed_basis")=="auto_candidate"
               for v in rows)


def _fit_track(report,track_id,property_name,space,*,cancel,motion_digest,carry):
    if report.get("schema_version")!="1.0" or not report.get("source_id"):
        raise ValueError("Unrecognized 04 report")
    unit=Fraction(report["time_base"])
    if unit<=0:
        raise ValueError("Invalid time base")
    raw=list(samples(report,track_id,property_name,space,_carry=carry))
    ratio=property_name in ("scale_x","scale_y","opacity")
    epsilon=.002 if ratio else .15
    run,segments=[],[]
    for pt in raw:
        check_cancel(cancel,"easing05")
        if run and (pt["break_before"] or pt["unavailable_reason"]):
            segments.extend(split_runs(run,unit,epsilon))
            run=[]
        if pt["unavailable_reason"] is None:
            run.append(pt)
    if run:
        segments.extend(split_runs(run,unit,epsilon))
    for seg in segments:
        lo=seg["start_frame"]-report["start_frame"]
        hi=seg["keyframes"][-1]["source_frame"]-report["start_frame"]+1
        if needs_review(raw[lo:hi]):
            seg["identity_review_required"]=True
    check_cancel(cancel,"easing05")
    meta={k:report[k] for k in ("source_id","stream_index","time_base","start_frame",
           "end_frame_exclusive","display_size","source_version")}
    return dict(**meta,schema_version="1.0",algorithm_version=VERSION,
                input_algorithm=report["algorithm_version"],input_digest=motion_digest,
                index_digest=report.get("index_digest"),binding_digest=report.get("binding_digest"),
                source_versions=report.get("source_versions"),pixel_digest=report.get("pixel_digest"),
                result_digest=report.get("result_digest"),
                evidence_status=report.get("evidence_status","unverified"),
                selection=report.get("selection"),space=space,track_id=track_id,property=property_name,
                unit="ratio" if ratio else "deg_clockwise" if property_name=="rotation_deg" else "display_px",
                segments=segments,raw=raw)


def replay(result):
    """Evaluate serialized parameters at the original integer ticks only."""
    output=[None]*len(result["raw"])
    for seg in result["segments"]:
        a=seg["start_frame"]-result["start_frame"]
        b=seg["end_frame_exclusive"]-result["start_frame"]
        rows=result["raw"][a:b]
        keys=seg["keyframes"]
        if seg["kind"]=="raw":
            output[a:b]=[r["value"] for r in rows]
        elif seg["kind"]=="hold":
            output[a:b]=[keys[0]["value"]]*len(rows)
        else:
            start=tick(keys[0]["pts"])
            dt=tick(keys[-1]["pts"])-start
            u=np.array([(tick(r["pts"])-start)/dt for r in rows])
            values=evaluate(seg["kind"],seg["params"],u)
            output[a:b]=(keys[0]["value"]+(keys[-1]["value"]-keys[0]["value"])*values).tolist()
    return output
