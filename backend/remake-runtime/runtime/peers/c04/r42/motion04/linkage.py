"""Evidence tests on the unwarped observations; never fill an unobserved frame."""
from math import dist
import cv2
import numpy as np

from .overlap import equivalent
from .support import affine_match
from .tracking import iou, RELINK_SECONDS


def refine(track,image,measurement):
    """Use a checked similarity when an integral box leaves visible residuals."""
    box,state,score,ev=measurement
    if (track.method!="template" or track.motion_limits or track.missing_since is not None
            or track.seed_gray is None or box is None or state not in ("observed","partial_support")
            or (state=="observed" and ev.get("correlation",1)>.97)):
        return measurement
    better=affine_match(track.seed_gray,image,track.roi)
    if not better or iou(box,better[0])<.65:
        return measurement
    detail=better[3]
    if detail["inliers"]<10 or detail["aligned_correlation"]<.8:
        return measurement
    # Reject a mere translation with no evidence for a changing shape.
    if abs(detail["scale"]-1.)<.002 and abs(detail["rotation_deg"])<.15:
        return measurement
    if detail["aligned_correlation"]<=ev.get("correlation",0):
        return measurement
    detail["integral_alternative"]=dict(box=box,state=state,score=score)
    return better


def _patch(image,box,reference):
    if box is not None and all(type(n) is int for n in box):
        x,y,w,h=box
        if (h,w)==reference.shape[:2]:
            return image[y:y+h,x:x+w]
    return None


def _distinct_pair(left,right):
    # Evidence must be in a real discriminating region, never the absence of one.
    diff=cv2.absdiff(left,right)
    mask=diff.max(axis=2)>=55
    n=int(mask.sum())
    return mask if n>=max(12,.009*mask.size) else None


def _mutual(t,u,image,boxes,mask):
    if any(b is None for b in boxes) or iou(*boxes)>0:
        return None
    observed=[_patch(image,b,t.reference) for b in boxes]
    if any(p is None for p in observed):
        return None
    # For each current crop ask which seed it supports. For each seed also
    # check that exactly one current crop supports it. A single matching
    # logo duplicated across both objects is deliberately insufficient.
    matrix=np.array([[float(np.mean(cv2.absdiff(seed.reference,p).max(axis=2)[mask]<=22))
                      for p in observed] for seed in (t,u)])
    matches=matrix>=.88
    if (not np.all(matches.sum(axis=0)==1) or not np.all(matches.sum(axis=1)==1)
            or np.any(matrix[~matches]>.15)):
        return None
    choice=np.argmax(matrix,axis=1)
    for s,j in zip((t,u),choice):
        ref=s.reference
        if cv2.norm(ref,observed[j],cv2.NORM_L1)/ref.size>12:
            return None
    return choice,matrix


def resolve_pair(resolved,image,now):
    """Allow reciprocal, disjoint appearance support to resolve a dual loss."""
    items=list(resolved)
    active=[(j,t,o) for j,(t,o) in enumerate(items) if t.method=="template" and not t.ended
            and not t.geometry_retired and t.reference is not None]
    def abstain():
        for _,target,_ in active:
            if getattr(target,"needs_mark",False):
                target.identity_ambiguous=True
        return items
    if len(active)!=2 or now is None:
        return abstain()
    (_,t,v),(_,u,w)=active
    if (t.kind!=u.kind or t.interruption or u.interruption or t.motion_limits or u.motion_limits
            or not equivalent(t,u) or any(x.last_seen is None or not 0<now-x.last_seen<=RELINK_SECONDS
                                          for x in (t,u))):
        return abstain()
    if not (t.identity_ambiguous or u.identity_ambiguous or t.missing_since is not None
            or u.missing_since is not None or getattr(t,"needs_mark",False) or getattr(u,"needs_mark",False)):
        return items
    mask=_distinct_pair(t.reference,u.reference)
    if mask is None:
        return abstain()
    boxes=[v[0],w[0]]
    proof=_mutual(t,u,image,boxes,mask)
    if proof is None:
        return abstain()
    choice,matrix=proof
    for axis,(idx,seed,obs) in enumerate(active):
        selected=int(choice[axis])
        box=boxes[selected]
        distance=None
        if seed.last_position is not None and seed.last_velocity is not None:
            expected=[a+b*float(now-seed.last_seen) for a,b in zip(seed.last_position,seed.last_velocity)]
            distance=dist(expected,[(box[j]+.5*box[j+2])*seed.display_scale[j] for j in range(2)])
        discontinuity=(seed.identity_ambiguous or seed.missing_since is not None or axis!=selected)
        ev=dict(mutual=dict(discriminating_pixels=int(mask.sum()),reciprocal_support=matrix.tolist(),
                            selected=selected,seed_row=axis,trajectory_error_px=distance,
                            continuity_reset=discontinuity))
        if discontinuity:
            seed.previous=seed.last_velocity=seed.last_position=None
            ev["association"]="mutual_relink"
        seed.identity_ambiguous=False
        seed.needs_mark=True
        items[idx]=(seed,(list(box),"observed",None,ev))
    return items


def relink(t,box,state,evidence,image,now):
    """Screen a reappearance against the pre-loss observation in both directions."""
    if t.method!="template" or box is None or t.identity_ambiguous:
        return True
    if "mutual" in evidence:
        return True
    if t.missing_since is None:
        return True
    if state!="observed":
        evidence["return_basis"]="local_geometry_only"
        return True
    patch=_patch(image,box,t.reference)
    previous=getattr(t,"last_patch",None)
    if patch is None or previous is None:
        evidence["return_basis"]="no_cycle_reference"
        return True
    # Search back into a small, immutable pre-loss neighbourhood. Do not
    # derive or publish velocities between the two sides of the gap.
    old,x,y=previous
    _,reverse,_,origin=cv2.minMaxLoc(cv2.matchTemplate(old,patch,cv2.TM_CCOEFF_NORMED))
    delta=cv2.absdiff(t.reference,patch)
    pixels=float(np.mean(delta.max(axis=2)<=32))
    forward=evidence.get("correlation",0)
    accepted=(forward>=.84 and reverse>=.84 and dist(origin,(x,y))<=1.5 and pixels>=.70)
    evidence["return_check"]=dict(forward=forward,reverse=round(reverse,6),
            reverse_error=dist(origin,(x,y)),pixel_agreement=pixels,accepted=accepted)
    return accepted


def remember(t,image,box,state):
    if (t.method!="template" or state not in ("observed","seed","temporal_match") or t.identity_ambiguous
            or t.ended or _patch(image,box,t.reference) is None):
        return
    x,y,w,h=box
    l,b=max(0,x-5),max(0,y-5)
    t.last_patch=(image[b:y+h+5,l:x+w+5].copy(),x-l,y-b)


def annotate(t,sample,origin,returning,was_missing,time,blocked):
    """Four distinct notions: position, continuity, association and explicit identity."""
    box=sample["screen_xywh"]
    kind=sample["identity_status"]
    visual=sample["evidence"]
    if kind!="ambiguous_candidate" and box is not None and visual.get("association")=="mutual_relink":
        kind=sample["identity_status"]="reassociated_candidate"
        sample["association_status"]="mutual_appearance_candidate"
    if kind!="ambiguous_candidate" and box is not None and visual.get("return_check"):
        kind=sample["identity_status"]="reassociated_candidate"
        sample["association_status"]="cycle_relink_candidate"
    if visual.get("return_basis") and kind!="ambiguous_candidate" and box is not None:
        if kind!="partial_candidate":
            kind=sample["identity_status"]="reassociated_candidate"
        sample["association_status"]="local_return_candidate"
    if visual.get("return_check",{}).get("accepted") is False:
        kind=sample["identity_status"]="unverified_candidate"
        sample["association_status"]="rejected_appearance"
    broken=(blocked or box is None or returning or was_missing or time is None
            or kind in ("unknown","ambiguous_candidate","unverified_candidate")
            or visual.get("mutual",{}).get("continuity_reset",False))
    if broken:
        sample.update(screen_velocity_px_s=None,stabilized_velocity_px_s=None,velocity_status="unknown")
    if box is None or kind in ("unknown","ambiguous_candidate","unverified_candidate"):
        level="unknown"
    elif origin=="confirmed_roi" and sample["state"]=="seed":
        level="human_confirmed"
    elif origin=="auto_candidate" or sample["association_status"] not in ("provided","appearance_match"):
        level="candidate"
        if origin=="auto_candidate" and sample["association_status"] in ("provided","appearance_match"):
            sample["association_status"]="automatic_roi_candidate"
    else:
        level="direct"
    sample.update(seed_basis=origin,identity_level=level,association_break=broken,
                  continuity_status="observed_pair" if sample["screen_velocity_px_s"] is not None
                  else "unknown" if not blocked else "not_applicable")
    for space in ("screen","stabilized"):
        speed=sample[space+"_velocity_px_s"]
        last=getattr(t,"prior_"+space,None)
        acc=None
        if speed is not None and last is not None and time is not None and time>last[0]:
            acc=[(v-u)/float(time-last[0]) for v,u in zip(speed,last[1])]
        sample[space+"_acceleration_px_s2"]=acc
        setattr(t,"prior_"+space,(time,tuple(speed)) if speed is not None else None)
