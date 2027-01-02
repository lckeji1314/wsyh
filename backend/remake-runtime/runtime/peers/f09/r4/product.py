"""Independent occupancy and SKU evidence for *one* authorised display region.

Development scope: upright, tightly framed packs with a flat surround or with
measurable repeated geometry. A proposal in a wide shot is a candidate only.
Identity checks never select the region and never change occupancy. This is
not a generic detector or a business decision. All thresholds are heuristic.
"""
from collections.abc import Mapping

import cv2
import numpy as np

from f09_bridge.visibility import _check_bgr, _distinct, _proposals
from f09_product.appearance import describe, evidence

METHOD = "f09.pack_geometry.v4.2"
_KERNEL = np.ones((3, 3), np.uint8)


def _references(images):
    if not isinstance(images, Mapping):
        raise ValueError("expected bound resource id to BGR mapping")
    prepared = {}
    for name, im in images.items():
        if not isinstance(name, str) or not name.strip():
            raise ValueError("empty reference id")
        _check_bgr(im)
        view = describe(im)
        if view.usable:
            prepared[name] = (im, view)
    return prepared


def _crop(im, box):
    x, y, w, h = box
    return im[y:y+h, x:x+w]


def _box(roi, width, height):
    if roi is None:
        return None
    if (not isinstance(roi, (list, tuple)) or len(roi) != 4 or
            any(isinstance(v, bool) or not isinstance(v, (int, np.integer)) for v in roi)):
        raise ValueError("expected display integer xywh")
    x, y, w, h = map(int, roi)
    if min(x, y) < 0 or min(w, h) <= 0 or x+w > width or y+h > height:
        raise ValueError("roi outside display")
    return [x, y, w, h]


def _edges(im):
    return (cv2.morphologyEx(im, cv2.MORPH_GRADIENT, _KERNEL).max(axis=2) >= 32).astype(np.uint8)


def _rim(im):
    return np.concatenate((im[0], im[-1], im[1:-1, 0], im[1:-1, -1]))


def _silhouette(im, edge):
    """The observed contour alone can support occupancy even for a new SKU."""
    h, w = edge.shape
    rim = _rim(im)
    matte = np.median(rim, axis=0).astype(np.int16)
    fg = (np.abs(im.astype(np.int16) - matte).max(axis=2) > 20).astype(np.uint8)
    contact = float(_rim(fg).mean())
    info = {"rim_contact": round(contact, 5)}
    # Clipped silhouettes and border intrusions need a separate measurement.
    if contact > .01:
        return False, info
    contours, _ = cv2.findContours(fg, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return False, info
    contour = max(contours, key=cv2.contourArea)
    x, y, width, height = cv2.boundingRect(contour)
    if x == 0 or y == 0 or x+width == w or y+height == h:
        return False, info
    mask = cv2.drawContours(np.zeros_like(fg), [contour], 0, 1, cv2.FILLED)
    interior = cv2.erode(mask, _KERNEL, iterations=max(2, min(w, h)//32))
    detail = int((edge & interior).sum())
    area = float(mask.mean())
    solidity = cv2.contourArea(contour) / max(1., cv2.contourArea(cv2.convexHull(contour)))
    outside = int((fg & (1-mask)).sum())
    info.update(contour_xywh_in_roi=[x, y, width, height], area_fraction=round(area, 5),
                solidity=round(solidity, 5), interior_detail_px=detail, outside_px=outside)
    compact = (.15 <= area <= .90 and solidity >= .72 and outside <= .035*w*h and
               width >= .35*w and height >= .35*h and
               abs(x+width/2-w/2) <= .14*w and abs(y+height/2-h/2) <= .14*h and
               max(20, .5*(width+height)) <= detail <= .55*int(interior.sum()))
    return bool(compact), info


def _alignment(observed, template, valid):
    """Bidirectional edge coverage on a measured subset, ignoring colour."""
    inside = cv2.erode(valid.astype(np.uint8), _KERNEL) > 0
    actual = observed & inside
    expected = template & inside
    counts = (int(actual.sum()), int(expected.sum()))
    pixels = min(counts)
    if pixels < max(30, .015*valid.size):
        return 0.
    if max(counts) > .30*int(inside.sum()):
        # Dilating dense detail saturates the whole mask, even across
        # unrelated textures. Demand agreement at the observed coordinates.
        return int((actual & expected).sum()) / max(counts)
    def fraction(a, b):
        return int((a & cv2.dilate(b, _KERNEL)).sum()) / int(a.sum())
    return min(fraction(actual, expected), fraction(expected, actual))


def _obstruction(im, valid, edges, templates):
    """A coherent region entering through a side needs independent edges beyond it."""
    if not valid.all():
        return None
    h, w = valid.shape
    rim = _rim(im).astype(np.int16)
    foreground = rim[np.abs(rim-np.median(rim, axis=0)).max(axis=1) > 20]
    if not .035*len(rim) <= len(foreground) <= .45*len(rim):
        return None
    # Use the observed border colour. A changed label entirely inside the pack
    # and an unobserved mask are never evidence of this type of obstruction.
    delta = np.abs(im.astype(np.int16)-np.median(foreground, axis=0)).max(axis=2)
    _, labels, stats, _ = cv2.connectedComponentsWithStats((delta <= 18).astype(np.uint8))
    for label in np.unique(_rim(labels)):
        if label == 0:
            continue
        x, y, width, height, n = map(int, stats[label])
        if not .06*w*h <= n <= .55*w*h:
            continue
        visible = labels != label
        match = max(_alignment(edges, ref, visible) for ref in templates)
        if match >= .9:
            return dict(residual_xywh_in_roi=[x, y, width, height], residual_pixels=n,
                        remaining_edge_support=round(match, 5))
    return None


def _measure(im, valid, views):
    h, w = valid.shape
    details = dict(box_pixels=w*h, observable_pixels=int(valid.sum()))
    if min(h, w) < 24 or valid.mean() < .45:
        return "unknown", "insufficient_observation", None, details
    edges = _edges(im)
    if valid.all():
        complete, silhouette = _silhouette(im, edges)
        details.update(silhouette)
        if complete:
            return "present", "closed_pack_contour", 1., details
    edge_fn = _edges
    if edges[valid].mean() > .55:
        def sparse(image):
            return cv2.Canny(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), 40, 95) > 0
        edge_fn = sparse
        edges = sparse(im).astype(np.uint8)
    templates = [edge_fn(cv2.resize(t, (w, h))).astype(np.uint8) for t, _ in views]
    support = max(_alignment(edges, ref, valid) for ref in templates)
    details["edge_support"] = round(support, 5)
    if support >= .94:
        reason = "observed_edge_geometry" if valid.all() else "limited_observation"
        return "present", reason, round(float(valid.mean()), 6), details
    intrusion = _obstruction(im, valid, edges, templates)
    if intrusion:
        details.update(intrusion)
        fraction = 1 - intrusion["residual_pixels"]/(w*h)
        return "occluded", "border_obstruction_candidate", round(fraction, 6), details
    return "unknown", "insufficient_geometry", None, details


def _locate(im, valid, views, box):
    if box is not None:
        return [box]
    h, w = valid.shape
    field = _edges(im)
    field[cv2.erode(valid.astype(np.uint8), _KERNEL) == 0] = 0
    regions = {}
    for ref, _ in views:
        rh, rw = ref.shape[:2]
        if (rh, rw) == (h, w):
            regions[(0, 0, w, h)] = None
        elif rh <= h and rw <= w:
            for candidate in _proposals(field, _edges(ref)):
                regions[tuple(candidate)] = None
    # A wrong shape may have no matching interior edges. Retain compact
    # native-size islands on an independently observed surrounding matte.
    if valid.all() and any(r.shape[:2] != (h, w) for r, _ in views):
        matte = np.median(_rim(im), axis=0).astype(np.int16)
        fg = (np.abs(im.astype(np.int16)-matte).max(axis=2) > 20).astype(np.uint8)
        contours, _ = cv2.findContours(fg, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for contour in sorted(contours, key=cv2.contourArea, reverse=True)[:8]:
            x, y, rw, rh = cv2.boundingRect(contour)
            for ref, _ in views:
                th, tw = ref.shape[:2]
                # A pair of packs may share the surrounding matte. Centre a
                # native window on each visible island, even for an unseen SKU.
                if .35*tw <= rw <= tw <= w and .35*th <= rh <= th <= h:
                    px = min(w-tw, max(0, round(x+(rw-tw)/2)))
                    py = min(h-th, max(0, round(y+(rh-th)/2)))
                    regions[(px, py, tw, th)] = None
    return [list(region) for region in regions]


def _identify(im, positive, negative):
    def records(views):
        # Geometry is primary in appearance.evidence. Resolve tied *approved*
        # views by measured pixel agreement, never by dictionary order.
        def residual(item):
            ref = item[1][0]
            return float(cv2.absdiff(im, cv2.resize(ref, im.shape[:2][::-1])).mean())
        return [({"resource_id": k, "view": k}, v)
                for k, (_, v) in sorted(views.items(), key=residual)]
    observed = describe(im)
    targets, alternates = records(positive), records(negative)
    detail = evidence(observed, targets, alternates)
    label, reason = detail["appearance"], detail["reason"]
    if label == "wrong_variant":
        check = evidence(observed, alternates, [])
        detail["alternate_appearance"] = check
        if check["appearance"] != "consistent":
            return "unknown", "alternate_not_confirmed", detail
    elif label in ("consistent", "wrong_color"):
        ref = cv2.resize(positive[detail["reference_id"]][0], im.shape[:2][::-1])
        changed = cv2.absdiff(ref, im).max(axis=2) > 25
        if label == "consistent" and changed.mean() > .012:
            return "unknown", "unresolved_package_detail", detail
        if label == "wrong_color":
            neutral = np.ptp(ref, axis=2) < 18
            if neutral.mean() < .1 or changed[neutral].mean() > .1:
                return "unknown", "uncontrolled_colour_shift", detail
    else:
        return "unknown", reason, detail
    return label, reason, detail


def inspect_product(frame_bgr, references, *, alternatives=None, roi_xywh=None,
                    empty_background=None, support_mask=None):
    """Return JSON-ready estimates on uint8 BGR pixels, with no I/O or mutation.

    references and alternatives must be separate authorised resource maps.
    roi_xywh is a half-open integer display box. With no box search only at
    native reference scale. A full-frame uint8 mask of zero marks missing
    observations. visible_fraction measures observed non-intruded *box* area,
    not physical surface or tracker confidence. Only a verified empty view at
    this exact camera pose can support absence. No association is inferred
    between multiple distinct candidates. Callers bind source, SKU and clock.
    """
    _check_bgr(frame_bgr)
    h, w = frame_bgr.shape[:2]
    box = _box(roi_xywh, w, h)
    if support_mask is None:
        valid = np.ones((h, w), bool)
    elif (isinstance(support_mask, np.ndarray) and support_mask.dtype == np.uint8
          and support_mask.shape == (h, w)):
        valid = support_mask != 0
    else:
        raise ValueError("expected a full-frame uint8 observation mask")
    empty = False
    if empty_background is not None:
        _check_bgr(empty_background)
        if empty_background.shape != frame_bgr.shape:
            raise ValueError("empty background shape mismatch")
        empty = bool(valid.all() and np.array_equal(empty_background, frame_bgr))
    if alternatives is None:
        alternatives = {}
    positive, negative = _references(references), _references(alternatives)
    if references.keys() & alternatives.keys():
        raise ValueError("conflicting resource roles")
    base = dict(schema_version="f09.product.v4", method=METHOD, basis="algorithm_estimate",
                localization="supplied_roi" if box else "native_scale_search",
                state="unknown", identity="unknown", identity_reason="insufficient_visibility",
                roi_xywh=box, visible_fraction=None, fraction_basis="observed_unobstructed_box",
                evidence={"empty_scene_match": empty})
    if not positive:
        return dict(base, reason="missing_usable_target_reference", identity_reason="missing_reference")
    if not valid.any():
        return dict(base, reason="no_observation")
    # Negative enrolment may alter identity only, including on masked views.
    views = list(positive.values())
    candidates = []
    for roi in _locate(frame_bgr, valid, views, box):
        patch = _crop(frame_bgr, roi)
        state, reason, fraction, detail = _measure(patch, _crop(valid, roi), views)
        if state != "unknown":
            candidates.append((roi, state, reason, fraction, detail))
        elif box:
            base["evidence"]["geometry"] = detail
    if empty:
        if candidates:
            return dict(base, reason="conflicting_empty_scene")
        return dict(base, state="absent", reason="verified_empty_scene", roi_xywh=None,
                    visible_fraction=0., identity_reason="no_product_to_compare")
    if not candidates:
        return dict(base, reason="insufficient_geometry" if box else "no_reliable_location")
    chosen = max(candidates, key=lambda row: (row[1] == "present", row[3],
                                              row[4].get("edge_support", 0.)))
    roi, state, reason, fraction, detail = chosen
    if any(_distinct(roi, row[0]) for row in candidates):
        base["evidence"]["candidates_xywh"] = [row[0] for row in candidates]
        return dict(base, reason="multiple_locations")
    base["evidence"]["geometry"] = detail
    if state == "present" and detail["observable_pixels"] == detail["box_pixels"]:
        label, why, match = _identify(_crop(frame_bgr, roi), positive, negative)
        base.update(identity=label, identity_reason=why)
        base["evidence"]["appearance"] = match
    return dict(base, state=state, roi_xywh=roi, reason=reason, visible_fraction=fraction)
