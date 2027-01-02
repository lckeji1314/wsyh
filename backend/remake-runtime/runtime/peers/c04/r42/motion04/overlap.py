"""Recover a partly observed rigid patch only from pixels outside claimed peers."""
from math import ceil,floor
import cv2
import numpy as np
from .tracking import prediction_error, iou
from .support import parts

_PIXEL_TOLERANCE = 22


def _min_support(width, height):
    return max(80, .14 * width * height)


def equivalent(t, peer):
    """Use the same conservative appearance grouping for identity and geometry."""
    return (t.reference is not None and peer.reference is not None and
            t.reference.shape==peer.reference.shape and
            cv2.norm(t.reference,peer.reference,cv2.NORM_L1)/t.reference.size<=5)


def unclaimed_patch(t, image, masks, *, _cache=None):
    """Propose one rigid extent. Verify its pixels independently of ID and motion."""
    regions = tuple(sorted((max(0, floor(x)), max(0, floor(y)), ceil(x+w), ceil(y+h))
                           for x, y, w, h in masks))
    if _cache is None:
        return _verify_residual(t, image, regions)
    # The proof includes display coordinates. Never share a projected result
    # across display scales, even when both trackers use the same BGR pixels.
    query = ("residual", regions, tuple(t.display_scale))
    return _cache.measure(image, t.reference, query, lambda: _verify_residual(t, image, regions))


def _possible_support(tile, image, observed):
    """Conservative upper bound on the support count at *every* translation.

    A matching pixel must lie within tolerance of the unclaimed image range
    in each channel. Ignore all spatial and inter-channel constraints here,
    so a negative result rules out even the most favourable placement.
    """
    minimum = _min_support(tile.shape[1], tile.shape[0])
    if cv2.countNonZero(observed) < minimum:
        return False
    limits = [cv2.minMaxLoc(image[:, :, k], mask=observed)[:2] for k in range(3)]
    lo = tuple(max(0, a - _PIXEL_TOLERANCE) for a, _ in limits)
    hi = tuple(min(255, b + _PIXEL_TOLERANCE) for _, b in limits)
    return cv2.countNonZero(cv2.inRange(tile, lo, hi)) >= minimum


def _verify_residual(t, image, regions):
    # The unmodified image is the sole evidence. Blanked pixels in the proposal
    # workspace cannot contribute to any verification score below.
    observed=np.ones(image.shape[:2],np.uint8)
    for left,top,right,bottom in regions:
        observed[top:bottom,left:right]=0
    if not _possible_support(t.reference, image, observed):
        return None
    masked=image.copy()
    for left,top,right,bottom in regions:
        masked[top:bottom,left:right]=0
    candidate=parts(masked,t.reference)
    if candidate is None:
        return None
    box,_,_,votes=candidate
    x,y,w,h=box
    valid=observed[y:y+h,x:x+w].astype(bool)
    support=pixel_support(t,image,box,valid)
    if support is not None:
        return box,dict(votes,**support)
    return None


def pixel_support(t, image, box, valid):
    """Count support on the original BGR pixels. Return display-space evidence."""
    x,y,w,h=box
    if min(w,h)<6:
        return None
    actual=image[y:y+h,x:x+w]
    matches=valid & (cv2.absdiff(actual,t.reference).max(axis=2)<=_PIXEL_TOLERANCE)
    support=int(matches.sum())
    count=int(valid.sum())
    if support < _min_support(w,h) or support < .88*count:
        return None
    # Store only provably supported rectangles, not the entire inferred box.
    pieces=[]
    sx,sy=t.display_scale
    for r in range(6):
        for c in range(6):
            l,u=c*w//6,r*h//6
            right,bottom=(c+1)*w//6,(r+1)*h//6
            if matches[u:bottom,l:right].all():
                pieces.append([(x+l)*sx,(y+u)*sy,(right-l)*sx,(bottom-u)*sy])
    if len(pieces)<4:
        return None
    return dict(support_pixels=support,observable_pixels=count,total_pixels=w*h,
                visible_regions_xywh=pieces)


def _residual(t, image, masks, peers, now, *, _cache=None):
    if t.last_velocity is None or now is None or t.last_seen is None:
        return None
    if not 0 < now-t.last_seen <= .4 or t.motion_limits is not None:
        return None
    candidate=unclaimed_patch(t,image,(b for _,b in masks),_cache=_cache)
    if candidate is None:
        return None
    box,ev=candidate
    overlaps=[p for p,b in peers if 0<iou(box,b)<.75]
    if not overlaps:
        return None
    error=prediction_error(t,box,now)
    if error is None or error>.2:
        return None
    ev.update(association="peer_residual",prediction_error_ratio=error,
            owner_track_ids=[p.identity for p in overlaps if not p.identity_ambiguous],
            unassigned_peer_slots=[p.identity for p in overlaps if p.identity_ambiguous])
    return box,"partial_support",min(.85,ev["support_pixels"]/ev["total_pixels"]),ev


def recover_partial(resolved, image, now, *, _cache=None):
    """Only an unambiguous, observed peer can own pixels. No prediction is emitted."""
    result=list(resolved)
    # A hand, a different kind of object or an unresolved slot can still
    # occlude the subject. A mask alone is not an identity claim.
    masks=[(t,obs[0]) for t,obs in result if obs[0] is not None]
    owners=[(t,box) for t,(box,state,score,_) in result if
            box is not None and state=="observed" and score is not None and score>=.9]
    if not owners:
        return result
    alternatives={}
    for j,(t,(box,state,_,ev)) in enumerate(result):
        if box is not None or state!="assignment_conflict" or t.method!="template" or t.ended:
            continue
        peers=[(p,b) for p,b in owners if p.kind==t.kind and p is not t]
        if peers:
            match=_residual(t,image,masks,peers,now,_cache=_cache)
            if match is not None:
                alternatives[j]=match
    for j,match in alternatives.items():
        if any(i!=j and iou(match[0],other[0])>.4 for i,other in alternatives.items()):
            continue
        overlap_slots=match[3]["owner_track_ids"]+match[3]["unassigned_peer_slots"]
        if any(k!=j and o[0] is not None and p.kind==result[j][0].kind and
               p.identity not in overlap_slots and iou(o[0],match[0])>.4
               for k,(p,o) in enumerate(result)):
            continue
        result[j]=(result[j][0],match)
    return result


def check_crossing(resolved):
    """Retain observed geometry as a hypothesis, never certify indistinguishable IDs."""
    items=list(resolved)
    keyed={t.identity:(j,t,o) for j,(t,o) in enumerate(items)}
    refused=set()
    # Both sides masked out means that even distinct return locations cannot
    # resolve identity. A simultaneous weak loss differs from two still-present
    # peaks with compatible, separate histories.
    conflicts=[t for t,obs in items if t.method=="template" and obs[0] is None and
               obs[1] in ("assignment_conflict","weak_match","outside_motion_bounds",
                          "unverified_relink_time","association_expired")]
    for j,t in enumerate(conflicts):
        for other in conflicts[:j]:
            if t.kind==other.kind and equivalent(t,other):
                t.identity_ambiguous=other.identity_ambiguous=True
    # In a two-template contest a single peak can be nearer one predicted
    # trajectory while the other object is entirely hidden. Once residual
    # verification has failed, that proximity alone cannot name the survivor.
    # Restrict this to the unique competing peer, never a distant third copy.
    for t,(box,status,_,_) in items:
        if t.method!="template" or box is not None or status!="assignment_conflict":
            continue
        peers=[(p,o) for p,o in items if p is not t and p.method=="template"
               and t.kind==p.kind and equivalent(t,p)]
        if len(peers)==1:
            peer,observation=peers[0]
            if observation[0] is not None and observation[3].get("association")=="motion_disambiguated":
                t.identity_ambiguous=peer.identity_ambiguous=True
    for j,(t,(box,status,_,e)) in enumerate(items):
        if box is None or status!="partial_support" or e.get("association")!="peer_residual":
            continue
        slots=e["owner_track_ids"]+e["unassigned_peer_slots"]
        peers=[keyed[s] for s in slots if equivalent(t,keyed[s][1])]
        for k,other,_ in peers:
            if (t.missing_since is not None or other.missing_since is not None or
                    t.identity_ambiguous or other.identity_ambiguous or len(peers)>1):
                t.identity_ambiguous=other.identity_ambiguous=True
                # A role inversion at a joint disappearance contradicts
                # straight-through assignment. Never continue these IDs.
                if other.occluder==t.identity and (t.missing_since is not None or other.missing_since is not None):
                    refused.update([j,k])
        if len(peers)==1:
            t.occluder=peers[0][1].identity
    # An ambiguity can arise on this frame, after geometric verification.
    for _,(_,_,_,ev) in items:
        if ev.get("association")=="peer_residual":
            owners=ev["owner_track_ids"]
            ev["unassigned_peer_slots"].extend(s for s in owners if keyed[s][1].identity_ambiguous)
            ev["owner_track_ids"]=[s for s in owners if not keyed[s][1].identity_ambiguous]
    for j,(t,observation) in enumerate(items):
        if j in refused:
            t.ended=True
            yield t,(None,"depth_order_conflict",None,{"association":"unresolved_after_collision"})
        else:
            yield t,observation
