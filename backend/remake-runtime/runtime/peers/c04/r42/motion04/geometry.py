"""Frame-local, unassigned positions of already seeded rigid appearances."""
from math import ceil, floor

import cv2
import numpy as np

from .overlap import equivalent, pixel_support, unclaimed_patch
from .support import match_response
from .tracking import iou


def _analysis_box(box, scale):
    """Exclude every intersected analysis pixel, including a fractional edge."""
    x, y, w, h = box
    sx, sy = scale
    left, top = floor(x / sx), floor(y / sy)
    return [left, top, ceil((x + w) / sx) - left, ceil((y + h) / sy) - top]


def _full_peaks(t, image, claimed, budget, *, _cache=None):
    """Unoccluded exact-size peaks, or abstain on excess competing evidence."""
    tile = t.reference
    h, w = tile.shape[:2]
    scores = match_response(image, tile, (0, 0, image.shape[1], image.shape[0]), _cache=_cache)

    def reserve(box):
        # These are top-left *search positions*. Partial extents are proposed
        # separately from the pixels outside all reserved rectangles.
        x, y, width, height = box
        scores[max(0, y-h+1):y+height, max(0, x-w+1):x+width] = -1

    for box in claimed:
        reserve(box)
    valid = np.ones((h, w), dtype=bool)
    found = []
    # Bound the number of passes even for a screen full of repeated icons.
    for _ in range(2 * budget + 2):
        _, peak, _, (left, top) = cv2.minMaxLoc(scores)
        if peak < .90:
            return found
        box = [left, top, w, h]
        reserve(box)
        proof = pixel_support(t, image, box, valid)
        if proof is None:
            continue
        if len(found) >= budget:
            # No geometric basis for choosing an arbitrary subset of copies.
            return None
        proof.update(method="template_peak", correlation=round(peak, 6))
        found.append((box, proof))
    return None


def _unassigned(group, box, proof):
    t = group[0]
    sx, sy = t.display_scale
    x, y, w, h = box
    partial = proof["method"] == "unclaimed_reference_pixels"
    return dict(track_id=None, kind=t.kind, template_slots=[s.identity for s in group],
                identity_status="unassigned", region_status="partial_estimate" if partial else "observed",
                screen_xywh=[x*sx, y*sy, w*sx, h*sy],
                screen_center_xy=[(x+w/2)*sx, (y+h/2)*sy],
                confidence=None, visible_fraction=None, evidence=proof)


def geometric_candidates(objects, image, observations, now, *, _cache=None):
    """Additional geometry only. The caller supplies current-shot, initialized seeds.

    Frame/PTS come from the enclosing FrameRef. No time, trajectory, speed limit,
    or identity-specific position is used to select or extrapolate a candidate.
    An old ambiguous projection is ignored, then independently remeasured.
    """
    unresolved = {"ambiguous_candidate", "unverified_candidate", "unassigned", "unknown"}
    located = [o for o in observations if o.get("screen_xywh") is not None
               and o.get("identity_status") not in unresolved]
    taken = {o["track_id"] for o in located}
    groups = []
    for t in sorted(objects, key=lambda s: s.identity):
        if t.method != "template" or t.identity in taken or t.reference is None:
            continue
        tile = t.reference
        if (tile.ndim != 3 or min(tile.shape[:2]) < 6 or tile.shape[0] > image.shape[0]
                or tile.shape[1] > image.shape[1] or tile.std(axis=(0, 1)).max() < 6):
            continue
        for group in groups:
            if t.kind == group[0].kind and equivalent(t, group[0]):
                group.append(t)
                break
        else:
            groups.append([t])

    candidates = []
    for group in groups:
        t = group[0]
        claimed = [_analysis_box(o["screen_xywh"], t.display_scale) for o in located]
        found = _full_peaks(t, image, claimed, len(group), _cache=_cache)
        if found is None:
            continue
        candidates.extend(_unassigned(group, box, proof) for box, proof in found)
        peers = [b for b, o in zip(claimed, located) if o.get("kind") == t.kind]
        peaks = [box for box, _ in found]
        if len(found) == len(group) or not (peaks or peers):
            continue
        # A partial extent requires independent, spatially agreeing matches
        # outside every other visible box, and an actual intersecting peer.
        recovered = unclaimed_patch(t, image, claimed + peaks, _cache=_cache)
        if recovered is not None:
            box, proof = recovered
            if any(0 < iou(box, other) < .75 for other in peaks + peers):
                proof.update(method="unclaimed_reference_pixels")
                candidates.append(_unassigned(group, box, proof))

    # Do not double count a location proposed for competing appearance groups.
    # Within one group the masked residual is permitted to overlap its peer.
    independent = [a for a in candidates if not any(
        a["template_slots"] != b["template_slots"] and iou(a["screen_xywh"], b["screen_xywh"]) > 0
        for b in candidates)]
    return sorted(independent, key=lambda item: item["screen_xywh"])
