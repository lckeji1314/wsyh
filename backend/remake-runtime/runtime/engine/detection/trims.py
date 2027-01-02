"""Conservative checks for empty frames at a verified source boundary.

Only absolute frame 0 establishes the source start. Exhausting the ring does
not establish the source end. For a tail hint the caller must supply
hint["source_stop"] (exclusive absolute frame count), after independently
verifying EOF. A crop with unknown extent must leave that field unset.
"""
import cv2
import numpy as np


def _ordinary(event):
    if (not event or event.get("type") != "hard" or type(event.get("frame")) is not int
            or "uncertain_frames" in event.get("evidence", {})):
        return False
    tags = event.get("reasons", ())
    return "abrupt_change" in tags and all(
        tag in ("abrupt_change", "spatial_rearrangement") for tag in tags)


def _empty(p):
    # Test the least downsampled BGR picture available, including all margins.
    # A single color point or short, sub-Canny line can be the entire subject.
    if not p.blank or p.edges or p.level > .20 or p.contrast > .60:
        return False
    peak = int(p.bgr.max())
    if peak == 0:
        return True
    if peak > 2:
        return False
    mask = (p.bgr.max(axis=2) != 0).astype(np.uint8)
    # A tiny localized residual may be a single star or corner mark.
    _, _, w, h = cv2.boundingRect(mask)
    if (mask.mean() > .10 or cv2.countNonZero(mask) < 8
            or w < .5*mask.shape[1] or h < .5*mask.shape[0]):
        return False
    # Permit isolated quantization residuals, never strokes or filled blocks.
    _, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    return bool(stats[1:, cv2.CC_STAT_AREA].max() <= 8 and
                stats[1:, cv2.CC_STAT_WIDTH:cv2.CC_STAT_HEIGHT+1].max() <= 4)


def _settled(first, step, pics, changes):
    """Demand a stable, textured neighbor longer than a very short insert."""
    base = pics[first]
    j = first
    while j in pics:
        p = pics[j]
        if (p.blank or p.level < 24 or p.contrast < 8 or p.edges < 24
                or abs(p.level-base.level) > max(4., .08*base.level)):
            return None
        if j != first:
            edge = max(j, j-step)
            if edge not in changes or changes[edge].energy > .24:
                return None
        if abs(j-first) >= 5 and step*(p.ms-base.ms) >= 70:
            return j
        j += step
    return None


def inspect(i, pics, changes, event):
    """Produce a scalar hint for an ordinary provisional hard cut, if any."""
    if (type(i) is not int or (i > 5 and i+5 in pics)
            or not _ordinary(event) or event["frame"] != i):
        return None
    if i not in changes or i-1 not in pics or i not in pics:
        return None
    if i <= 5 and 0 in pics and pics[i-1].blank:
        edge, start, stop, step, first = "head", 0, i, 1, i
    elif i+5 not in pics and pics[i].blank:
        edge, start, stop, step, first = "tail", i, max(pics)+1, -1, i-1
    else:
        return None
    if not 1 <= stop-start <= 5 or not all(j in pics and _empty(pics[j])
                                           for j in range(start, stop)):
        return None
    # A fixed pattern of low-order points can be an intentional dark card.
    for j in range(start+1, stop):
        a, b = pics[j-1].bgr, pics[j].bgr
        if a.shape != b.shape:
            return None
        if a.any() and b.any():
            old, new = a.any(axis=2), b.any(axis=2)
            if (old & new).sum() > .25 * min(old.sum(), new.sum()):
                return None
    last = _settled(first, step, pics, changes)
    if last is None:
        return None
    lo, hi = min(start, last), max(stop-1, last)
    if any(not 0 < pics[j].ms-pics[j-1].ms <= 80 for j in range(lo+1, hi+1)):
        return None
    # Tail has no sample after EOF. Report the observed span from the last
    # content PTS through the last black PTS, never infer a final duration.
    span = step*(pics[first].ms-pics[start if step > 0 else stop-1].ms)
    if span > 250:
        return None
    return {"frame":i, "edge":edge, "start_frame":start, "stop_frame":stop,
            "observed_ms":round(span, 3), "support_start":lo, "support_stop":hi+1}


def reconcile(events, hints):
    """Review just the outermost events. Leave other objects unmodified."""
    if not events or not hints or any(type(i) is not int for i in hints):
        return events
    removed = set()
    for index in {0, len(events)-1}:
        event = events[index]
        i = event["frame"]
        h = hints.get(i)
        if (not isinstance(h, dict) or h.get("frame") != i or not _ordinary(event)
                or any(type(h.get(k)) is not int for k in
                       ("start_frame", "stop_frame", "support_start", "support_stop"))
                or not 1 <= h["stop_frame"]-h["start_frame"] <= 5):
            continue
        if h.get("edge") == "head":
            if index != 0 or h["start_frame"] != 0 or h["stop_frame"] != i:
                continue
        elif (h.get("edge") != "tail" or index != len(events)-1 or h["start_frame"] != i
              or type(h.get("source_stop")) is not int
              or h.get("source_stop") != h["stop_frame"]):
            continue
        # No nearby insert, bridge, or overlapping gradual may also claim
        # the empty run or the supposedly steady flank.
        for k, other in enumerate(events):
            if index == k:
                continue
            v, f = other.get("evidence", {}), other["frame"]
            a, b = v.get("uncertain_frames", (f, f+1))
            if (min(a, v.get("start_frame", f)) < h["support_stop"]
                    and max(b, v.get("end_frame", f)+1) > h["support_start"]):
                break
        else:
            removed.add(index)
    return [e for j, e in enumerate(events) if j not in removed] if removed else events
