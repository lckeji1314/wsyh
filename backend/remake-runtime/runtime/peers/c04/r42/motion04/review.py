"""Identity review and explicit new seeds, without transferring an old identity."""
from .contracts import require, integer, xywh


def reseed_plan(rows):
    starts = {row["track_id"]:row for row in rows}
    consumed = set()
    plan = {}
    for row in rows:
        if "reseed_of" not in row:
            continue
        old = row["reseed_of"]
        require(isinstance(old,str) and old in starts and old not in consumed and
                row.get("selection_basis")=="manual_roi" and
                row["source_frame"] > starts[old]["source_frame"] and
                all(t.get("method","template")=="template" for t in (row,starts[old])),
                "Reseed needs an earlier template, a new ID and an explicit manual ROI")
        consumed.add(old)
        plan.setdefault(row["source_frame"],set()).add(old)
    return plan


def with_reseed(request, *, previous_id, new_id, source_frame, roi_xywh):
    """Only invoke after a user supplies a new ROI on this source. Keeps the original intact."""
    from copy import deepcopy
    require(isinstance(new_id,str) and new_id.strip() and "@" not in new_id and integer(source_frame),
            "Invalid replacement ID or frame")
    result=deepcopy(request)
    seeds={r["track_id"]:r for r in result["targets"]}
    require(previous_id in seeds and new_id not in seeds and len(seeds)<32, "Missing or duplicate seed")
    new=dict(track_id=new_id,source_frame=source_frame,kind=seeds[previous_id].get("kind","unknown"),
             method="template",roi_xywh=list(xywh(roi_xywh,result["display_size"])),
             selection_basis="manual_roi",reseed_of=previous_id)
    result["targets"].append(new)
    reseed_plan(result["targets"])
    return result


def retire(t):
    t.ended=t.geometry_retired=True
    t.interruption=t.previous=t.last_velocity=t.last_position=t.last_seen=None


def separate_geometry(frame,objects,image,now,*,_cache=None):
    """The extra channel has no asserted ID and never feeds an identity-specific fit."""
    if frame["frame_excluded"]:
        return
    k=frame["source_frame"]
    active=[t for t in objects if t.seed<=k and not t.geometry_retired and
            t.method=="template" and t.reference is not None and
            (not t.ended or t.identity_ambiguous or getattr(t,"expired",False))]
    review=[]
    for t in active:
        if t.identity_ambiguous or t.missing_since is not None:
            review.append(dict(track_id=t.identity,reason="indistinguishable" if t.identity_ambiguous
                               else "missing_observation",action="manual_roi_for_new_track"))
    if not review:
        return
    frame["review_required"]=review
    from .geometry import geometric_candidates
    frame["geometry_candidates"]=geometric_candidates(active,image,frame["observations"],now,_cache=_cache)
