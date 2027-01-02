"""Conservative product visibility from display pixels. No inferred SKU or ground truth."""
from collections.abc import Mapping

import cv2
import numpy as np


METHOD = "f09.pixel_support.v1"
_KERNEL = np.ones((3, 3), np.uint8)


def _check_bgr(value):
    if not (isinstance(value, np.ndarray) and value.ndim == 3 and value.shape[2] == 3
            and value.dtype == np.uint8 and min(value.shape[:2]) > 0):
        raise ValueError("expected non-empty uint8 BGR image")


def _proposals(image, ref):
    """At native scale retain a second spatially distinct match to catch duplicates."""
    h, w = ref.shape[:2]
    if h > image.shape[0] or w > image.shape[1]:
        return
    cost = cv2.matchTemplate(image, ref, cv2.TM_SQDIFF)
    for _ in range(2):
        residual, _, (x, y), _ = cv2.minMaxLoc(cost)
        if not np.isfinite(residual):
            break
        yield [x, y, w, h]
        cost[max(0, y-h//2):y+h//2+1, max(0, x-w//2):x+w//2+1] = np.inf


def _compare(image, support, ref, box, key):
    x, y, w, h = box
    observed = image[y:y+h, x:x+w]
    valid = support[y:y+h, x:x+w]
    if ref.shape[:2] != (h, w):
        ref = cv2.resize(ref, (w, h), interpolation=cv2.INTER_LINEAR)
    # Require matched neighbourhoods on actual colour boundaries. Shared blank
    # space around a pack must not be enough to recover its track.
    detail = cv2.morphologyEx(ref, cv2.MORPH_GRADIENT, _KERNEL).max(axis=2) >= 32
    matched = (cv2.absdiff(ref, observed).max(axis=2) <= 14) & valid
    reliable = cv2.erode(matched.astype(np.uint8), _KERNEL) > 0
    supported = int((reliable & detail).sum())
    area = int(matched.sum())
    mismatch = valid & ~matched
    evidence = dict(roi_xywh=box, reference_id=key, box_pixels=w*h,
                    observable_pixels=int(valid.sum()), matching_pixels=area,
                    detail_pixels=int(detail.sum()), matching_detail_pixels=supported)
    if area < .45*w*h or supported < max(8, .35*evidence["detail_pixels"]):
        return dict(evidence, state="unknown", reason="insufficient_matching_detail")
    if not mismatch.any():
        reason = "matched_view" if valid.all() else "limited_observation"
        return dict(evidence, state="present", reason=reason)
    # A large coherent intrusion from outside the box is evidence of possible
    # obstruction. Interior label changes and dispersed errors remain unresolved.
    _, _, stats, _ = cv2.connectedComponentsWithStats(mismatch.astype(np.uint8))
    a, b, width, height, count = map(int, stats[1:][stats[1:, cv2.CC_STAT_AREA].argmax()])
    evidence.update(residual_xywh=[x+a, y+b, width, height], residual_pixels=count)
    touches = a == 0 or b == 0 or a+width == w or b+height == h
    if touches and count >= .08*w*h and count >= .9*int(mismatch.sum()):
        return dict(evidence, state="occluded", reason="border_obstruction_candidate")
    return dict(evidence, state="unknown", reason="ambiguous_view_change")


def _distinct(left, right):
    x, y, w, h = left
    a, b, width, height = right
    overlap = max(0, min(x+w, a+width)-max(x, a)) * max(0, min(y+h, b+height)-max(y, b))
    return overlap < .5*min(w*h, width*height)


def estimate(frame_bgr, references, *, roi_xywh=None, empty_background=None, support_mask=None):
    """Compare tight views of one authorized target in a display BGR frame.

    ROI uses integer [x,y,width,height] with exclusive upper bounds. With no
    ROI only native-size views are searched. Background must be independently
    known empty at this viewpoint. Mask zero means unobservable. The estimated
    visible fraction covers matched observable box pixels, not physical surface.
    Thresholds are development heuristics, not calibrated probabilities.
    """
    _check_bgr(frame_bgr)
    h, w = frame_bgr.shape[:2]
    if not isinstance(references, Mapping):
        raise ValueError("expected authorized reference mapping")
    for key, image in references.items():
        if not isinstance(key, str) or not key:
            raise ValueError("expected nonempty reference id")
        _check_bgr(image)
    box = None
    if roi_xywh is not None:
        if (not isinstance(roi_xywh, (tuple, list)) or len(roi_xywh) != 4
                or any(not isinstance(i, (int, np.integer)) or isinstance(i, bool) for i in roi_xywh)):
            raise ValueError("expected integer xywh")
        box = list(map(int, roi_xywh))
        x, y, width, height = box
        if min(x, y) < 0 or min(width, height) < 1 or x+width > w or y+height > h:
            raise ValueError("roi outside display frame")
    if support_mask is None:
        support = np.ones((h, w), dtype=bool)
    elif (isinstance(support_mask, np.ndarray) and support_mask.dtype == np.uint8
          and support_mask.shape == (h, w)):
        support = support_mask != 0
    else:
        raise ValueError("expected full frame uint8 observation mask")
    empty = False
    if empty_background is not None:
        _check_bgr(empty_background)
        if empty_background.shape != frame_bgr.shape:
            raise ValueError("background dimensions differ")
        empty = bool(support.all() and np.array_equal(empty_background, frame_bgr))

    base = dict(method=METHOD, basis="algorithm_estimate", state="unknown",
                visible_fraction=None, roi_xywh=box, reference_id=None,
                localization="supplied_roi" if box else "native_scale_search",
                frame_observable_pixels=int(support.sum()), empty_scene_match=empty)
    if not references:
        return dict(base, reason="missing_reference")
    if not support.any():
        return dict(base, reason="no_observation")
    search = frame_bgr
    if box is None and not support.all():
        search = frame_bgr.copy()
        search[~support] = 0
    candidates = []
    for key, ref in sorted(references.items()):
        if min(ref.shape[:2]) < 8 or (box and min(box[2:]) < 8):
            continue
        for region in ([box] if box else _proposals(search, ref)):
            candidates.append(_compare(frame_bgr, support, ref, region, key))
    accepted = [item for item in candidates if item["state"] != "unknown"]
    if empty:
        if accepted:
            return dict(base, reason="conflicting_empty_scene")
        return dict(base, state="absent", reason="verified_empty_scene",
                    roi_xywh=None, visible_fraction=0.0)
    if not candidates:
        return dict(base, reason="no_usable_scale")

    def ratio(item):
        return item["matching_pixels"] / item["box_pixels"]

    best = max(accepted or candidates, key=ratio)
    if not accepted:
        if box:
            return {**base, **best}
        return dict(base, reason="no_reliable_location", best_match_fraction=round(ratio(best), 6))
    for other in accepted:
        if ratio(best)-ratio(other) <= .035 and _distinct(best["roi_xywh"], other["roi_xywh"]):
            return dict(base, reason="multiple_locations", distinct_candidates=2)
    return {**base, **best, "visible_fraction": round(ratio(best), 6)}
