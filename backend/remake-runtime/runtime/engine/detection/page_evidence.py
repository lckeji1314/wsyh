"""Separate a visible page exchange from a burst of genuine edits."""
from bisect import bisect_left, bisect_right


def _linked(peak, candidate):
    if peak["type"]!="hard" or any(tag not in ("abrupt_change","blank_bridge","spatial_rearrangement")
                                    for tag in peak["reasons"]):
        return False
    ev = candidate["evidence"]
    a,b = ev["plateau"]
    center = peak["frame"]
    lo,hi = peak["evidence"].get("uncertain_frames",(center,center+1))
    # Only a jump that actually coincides with passage through the empty
    # backdrop can be a single high step inside the measured replacement.
    return max(a,lo)<min(b,hi)


def reconcile(events, candidates):
    """Keep insert edges and all isolated positions.

    A verified distributed foreground clears, passes through a blank plate and
    builds up a different page. Merge only one spike at the observed blank and
    its optional single, nested weak ramp. Keep the spike's original position
    and the preceding evidence for review. Never collapse two hard cuts.
    """
    if not candidates:
        return events
    coordinates=[e["frame"] for e in events]
    removed=set()
    updates={}
    for candidate in candidates:
        if candidate["reasons"]!=["staged_page_replacement"]:
            continue
        ev=candidate["evidence"]
        a,b=ev["start_frame"],ev["end_frame"]
        left=bisect_left(coordinates,a)
        right=bisect_right(coordinates,b)
        if right-left not in (1,2):
            continue
        current=events[left:right]
        hard=[e for e in current if e["type"]=="hard"]
        if len(hard)!=1 or not _linked(hard[0],candidate):
            continue
        peak=hard[0]
        point=peak["frame"]
        if point in updates or point in removed:
            continue
        ramps=[e for e in current if e["type"]=="gradual"]
        if any(e["reasons"]!=["sustained_spatial_change"] or
               e["evidence"]["start_frame"]<a or e["evidence"]["end_frame"]>b or
               e["evidence"]["end_frame"]-e["evidence"]["start_frame"] > .5*(b-a)
               for e in ramps):
            continue
        details=dict(ev, original_peak=peak, included_ramps=ramps,
                     observed_plateau_frame=candidate["frame"])
        if "uncertain_frames" in peak["evidence"]:
            details["uncertain_frames"]=peak["evidence"]["uncertain_frames"]
        updates[point]={**candidate, "frame":point, "evidence":details}
        removed.update(e["frame"] for e in ramps)
    return [updates.get(e["frame"],e) for e in events if e["frame"] not in removed]
