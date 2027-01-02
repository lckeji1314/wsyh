"""Separate a temporary, positively identified flash from irreversible shot changes."""
from math import dist, hypot
import cv2
import numpy as np
from .contracts import integer


def flash_tails(a, cuts, excluded, tails):
    """Only an exact rejected-flash interval may retain a private appearance reference."""
    safe = {}
    for r in a.get("rejected_candidates", []):
        if not isinstance(r,dict):
            continue
        e = r.get("evidence") or {}
        s,t = r.get("start_frame"), r.get("end_frame_exclusive")
        support=(e.get("stable_flanks") is True or e.get("recovery_basis") in
                 ("registered_overlap","motion_fit","low_endpoint_delta"))
        if not (r.get("type")=="none" and r.get("evidence_status")=="rejected"
                and e.get("rejection")=="same_scene_flash" and support
                and integer(s) and integer(t) and s<t and e.get("old_anchor")==s-1
                and e.get("new_anchor")==t and (s,t) in excluded and (s,t+1) in tails):
            continue
        if any(s<=k<=t for k in cuts):
            continue
        if any((x,y)!=(s,t) and x<=t and y>s for x,y in excluded):
            continue
        if any((x,y)!=(s,t+1) and x<=t and y>s for x,y in tails):
            continue
        if any(s<=k<=t for event in a.get("transitions",[]) for k in event["boundary_frames"]):
            continue
        if any(event.get("start_frame") is not None and event["start_frame"]<=t
               and (event.get("end_frame_exclusive") or event["start_frame"])>=s
               for event in a.get("transitions",[])):
            continue
        safe[s]=t
    return safe


def suspend(track, i, flash, now):
    if track.ended or track.seed>=i:
        return
    if track.interruption is not None and i<=track.interruption["until"]:
        return
    # All motion extrapolation expires at this boundary, including private hints.
    allow=(i in flash and track.method=="template" and track.previous is not None
           and track.last_seen is not None and now is not None and now>track.last_seen
           and track.last_position is not None and track.missing_since is None)
    if allow:
        track.interruption=dict(start=i,until=flash[i],before=i-1,
                                center=track.last_position,time=track.last_seen)
    track.ended=not allow
    track.previous=track.last_velocity=track.last_position=track.last_dt=None
    track.last_seen=track.missing_since=None


def tile_support(target,image,box):
    """Fraction of informative reference tiles that still visibly match."""
    if target.method!="template" or box is None:
        return None
    x,y,w,h=box
    if not all(type(k) is int for k in box) or (h,w)!=target.reference.shape[:2]:
        return None
    patch=image[y:y+h,x:x+w]
    if patch.shape!=target.reference.shape or min(w,h)<12:
        return None
    total=present=0
    matched=[]
    sx,sy=target.display_scale
    # Same seed remains immutable after initialization. Texture belongs to
    # the seed, while support is always verified on the incoming frame.
    if getattr(target,"support_seed",None) is not target.reference:
        target.support_seed=target.reference
        target.support_tiles={(ix,iy) for iy in range(4) for ix in range(4)
            if target.reference[iy*h//4:(iy+1)*h//4,ix*w//4:(ix+1)*w//4].std(axis=(0,1)).max()>=6}
    same=cv2.norm(patch,target.reference,cv2.NORM_INF)==0
    for iy in range(4):
        for ix in range(4):
            section=np.s_[iy*h//4:(iy+1)*h//4,ix*w//4:(ix+1)*w//4]
            ref=target.reference[section]
            if (ix,iy) not in target.support_tiles:
                continue
            total+=1
            actual=patch[section]
            similarity=1.0 if same else cv2.matchTemplate(actual,ref,cv2.TM_CCOEFF_NORMED)[0,0]
            if same or (similarity>=.72 and cv2.norm(actual,ref,cv2.NORM_L1)/ref.size<=42):
                present+=1
                # Integer source tile coordinates converted to display edges.
                # Only identify whole tiles where every pixel agrees.
                if same or cv2.absdiff(actual,ref).max()<=22:
                    matched.append([(x+ix*w//4)*sx,(y+iy*h//4)*sy,
                        ((ix+1)*w//4-ix*w//4)*sx,((iy+1)*h//4-iy*h//4)*sy])
    if total<8:
        return None
    return {"method":"reference_tile_support","supported_tiles":present,
            "informative_tiles":total,"grid_tiles":16,"support_fraction":present/total,
            "visible_regions_xywh":matched}


def visibility(t,image,box,state):
    # Correlation and area coverage are deliberately different fields.
    if box is None or state=="seed" or t.method!="template":
        return dict(status="unknown",method=None,estimate=None,reason=state)
    measured=tile_support(t,image,box)
    if measured is None:
        return dict(status="unknown",method=None,estimate=None,reason="no_aligned_appearance")
    return dict(status="estimated",estimate=measured["support_fraction"],**measured)


def reacquire(t,image,i,now,peers):
    """Only search after the flash. No propagated motion, patch votes or trajectory extrapolation."""
    info=t.interruption
    proof=dict(previous_frame=info["before"],gap_start=info["start"],
               excluded_until=info["until"],basis="same_scene_flash")
    def abstain(why):
        t.ended=True
        return None,why,None,proof
    if now is None or not 0<float(now-info["time"])<=.40:
        return abstain("unverified_flash_interval")
    # Equivalent templates cannot establish which of the two returned, even if
    # only one instance is now visible.
    for peer in peers:
        if peer is t or peer.geometry_retired or peer.method!="template" or peer.reference is None:
            continue
        if (peer.reference.shape==t.reference.shape and
                cv2.matchTemplate(t.reference,peer.reference,cv2.TM_CCOEFF_NORMED)[0,0]>.9):
            return abstain("indistinguishable_peer")
    _,_,w,h=t.roi
    if t.reference.std(axis=(0,1)).max()<6:
        return abstain("insufficient_identity_texture")
    scores=cv2.matchTemplate(image,t.reference,cv2.TM_CCOEFF_NORMED)
    _,peak,_,(x,y)=cv2.minMaxLoc(scores)
    scores[max(0,y-2):y+3,max(0,x-2):x+3]=-1
    second=cv2.minMaxLoc(scores)[1]
    box=[x,y,w,h]
    support=tile_support(t,image,box)
    sx,sy=t.display_scale
    jump=dist(info["center"],((x+w/2)*sx,(y+h/2)*sy))
    proof.update(correlation=round(peak,6),runner_up=round(second,6),
                 support=support,jump_px=jump)
    if (peak<.88 or peak-second<.13 or support is None or support["support_fraction"]<.75
            or jump>hypot(w*sx,h*sy)):
        return abstain("unverified_return")
    if t.motion_limits and jump>t.motion_limits[0]*float(now-info["time"])+max(sx,sy):
        return abstain("outside_motion_bounds")
    return box,"reidentified",round(min(.95,peak),5),proof
