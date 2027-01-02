"""Conservative screening of conflicting rim and interior motion."""
import numpy as np
import cv2
from .geometry import estimate
from .support import stationary, outside_model, better_alignment
from .geometry import to_display


def fit(prev,curr,size,roi=None):
    model,reason,proof=_primary(prev,curr,size)
    if reason in ('static_rim_conflict','low_support_fixed_edges','competing_motion',
                  'inconsistent_perimeter','ambiguous_support') or (
                  model is not None and not np.array_equal(model,np.eye(3))
                  and proof.get('inlier_fraction',1)<.88):
        check=stationary(prev,curr,size,roi)
        if check is not None:
            check.update(primary_reason=reason,primary_method=proof.get('method'),
                         primary_inliers=proof.get('inliers'))
            model,reason,proof=np.eye(3),None,check
    # A second spatial hypothesis is independent of the large-window LK fit.
    # Only let a strong rival veto a measured motion on *visible* opposing edges.
    if (reason in ('static_rim_conflict','competing_motion','low_support_fixed_edges',
                   'inconsistent_perimeter','ambiguous_support') or
            (model is not None and proof['method']!='distributed_static_background' and
             (proof['inlier_fraction']<.92 or np.linalg.norm(model[:2,2])>3))):
        rival=outside_model(prev,curr,size,roi)
        if rival is not None:
            outer,info,supported=rival
            alternative=to_display(outer,prev.shape,size)
            use=model is None
            if model is not None:
                w,h=size
                points=np.array([[0,0,1],[w-1,0,1],[0,h-1,1],[w-1,h-1,1]]).T
                gap=np.linalg.norm(((alternative-model)@points)[:2],axis=0)
                use=float(np.median(gap))>1.5*max(w/prev.shape[1],h/prev.shape[0])
                if not use and supported and proof['inlier_fraction']<.92:
                    use=better_alignment(prev,curr,model,outer,size,roi)
                if use and not supported:
                    proof.pop('confidence',None)
                    proof['conflicting_exterior']=info
                    model,reason=None,'conflicting_planes_without_interior'
            if use and supported:
                info.update(primary_reason=reason,primary_method=proof.get('method'))
                model,reason,proof=alternative,None,info
    if roi is not None:
        proof.update(candidate_roi_analysis_xywh=list(roi),candidate_identity='unconfirmed',
                     candidate_usage='static_support_exclusion_only')
    return model,reason,proof


def _primary(prev,curr,size):
    m,reason,proof=estimate(prev,curr,size)
    if m is None:
        return m,reason,proof
    h,w=curr.shape
    if proof["method"]=="perimeter_lk":
        return m,reason,proof
    # In the large-window LK fit an interior object can carry almost all corners.
    # Compare the original and motion-predicted rim with no reflected padding.
    sx,sy=size[0]/w,size[1]/h
    basis=np.array([[sx,0,(sx-1)/2],[0,sy,(sy-1)/2],[0,0,1.]])
    local=np.linalg.inv(basis)@m@basis
    corners=np.array([[0,0,1],[0,h-1,1],[w-1,0,1],[w-1,h-1,1]]).T
    margin=max(3,round(.043*min(w,h)))
    bands=(np.s_[:margin,:],np.s_[-margin:,:],np.s_[:,:margin],np.s_[:,-margin:])
    if np.max(np.linalg.norm(((local-np.eye(3))@corners)[:2],axis=0))<1.15:
        # When a subject travels across the image, the other side can yield
        # a biased near-identity fit from a thin sliver of visible background.
        # Reject that fit if two opposite textured edges are exactly fixed.
        if proof["inlier_fraction"]<.85 and not np.array_equal(m,np.eye(3)):
            fixed=[np.array_equal(prev[b],curr[b]) and prev[b].std()>7 for b in bands]
            if (fixed[0] and fixed[1]) or (fixed[2] and fixed[3]):
                proof.pop("confidence",None)
                return None,"low_support_fixed_edges",proof
        return m,reason,proof
    warped=cv2.warpAffine(prev,local[:2],(w,h))
    valid=cv2.warpAffine(np.full_like(prev,255),local[:2],(w,h))==255
    conflicts=set()
    for index,region in enumerate(bands):
        ok=valid[region]
        if ok.sum()<max(32,.28*ok.size):
            continue
        a,b,c=(im[region][ok].astype(np.float32) for im in (prev,curr,warped))
        if min(a.std(),b.std())<7:
            continue
        # Every veto must be spatially supported by genuine visible content.
        same=float(np.mean(np.abs(a-b)))
        moved=float(np.mean(np.abs(c-b)))
        if same<max(2.5,.13*float(b.std())) and moved>max(7,3*same):
            conflicts.add(index)
    proof["conflicting_static_edges"]=len(conflicts)
    opposite={0,1}<=conflicts or {2,3}<=conflicts
    if len(conflicts)>=3 or opposite:
        proof.pop("confidence",None)
        return None,"static_rim_conflict",proof
    return m,reason,proof


def summarize_quality(rows, windows):
    """Direction is image-centre travel in the display plane, not rig travel."""
    eligible=[r for r in rows if r["status"]!="not_applicable"]
    measured=[r for r in eligible if r["status"]=="measured"]
    valid=[r for r in measured if r["clock_status"]=="measured"]
    from collections import Counter
    endpoints=[]
    previous=None
    for row in rows:
        if row["status"]!="measured":
            previous=None
            continue
        if row["anchor_frame"]!=previous:
            endpoints.append(dict(anchor_frame=row["anchor_frame"]))
        previous=row["anchor_frame"]
        endpoints[-1].update(source_frame=row["source_frame"],pts=row["pts"],
            path_xy_px=row["path_xy_px"],scale=row["path_scale"],rotation_deg=row["path_rotation_deg"])
    return dict(frames=len(rows),possible_pairs=len(rows)-1,eligible_pairs=len(eligible),
        measured_pairs=len(measured),clock_valid_pairs=len(valid),
        coverage=len(measured)/len(eligible) if eligible else None,
        confidence_ge_0_8=sum(v["confidence"]>=.8 for v in measured)/len(eligible) if eligible else None,
        inlier_p95_over_time_px=float(np.percentile([r["evidence"]["error_p95_px"] for r in measured],95))
            if measured else None,
        rejected=dict(Counter(x["reason"] for x in eligible if x["status"]=="unknown")),
        directions=dict(Counter(k for v in valid for k in v["directions"])),
        endpoints=endpoints,original_anchor_reaches_end=bool(rows[-1]["status"]=="measured" and
            rows[-1]["anchor_frame"]==rows[0]["source_frame"]),window_count=len(windows))
