"""F09, R4.1. Local CPU evidence on already authorised BGR views.

Use the R4 display and enrolment contract. No product selection, enrolment,
identity propagation, clock inference or approval happens in this module.
"""
import cv2
import numpy as np

from f09_product.appearance import alignment, describe
from r4 import product as _r4

METHOD = "f09.pack_geometry.v4.3"


def _empty_offset(image, plate):
    """Prove an exact whole-image exposure offset on a textured static plate.

    A local residual, masked pixel, flat field, clipping or any geometry
    conflict prevents a decision. Do not fit a tolerant background threshold.
    """
    h, w = image.shape[:2]
    if min(h, w) < 48:
        return None
    offset = image[0, 0].astype(np.int16) - plate[0, 0]
    if not 0 < abs(int(offset[0])) <= 12 or not (offset == offset[0]).all():
        return None
    # Compare in strips to bound temporary allocation on large display frames.
    for start in range(0, h, 64):
        a, b = image[start:start+64], plate[start:start+64]
        if (min(a.min(), b.min()) == 0 or max(a.max(), b.max()) == 255
                or not (a.astype(np.int16) - b == offset).all()):
            return None
    detail = _r4._edges(plate)
    # Require support on every quadrant, with no reliance on a single mark.
    coverage = [round(float(tile.mean()), 6)
                for row in np.array_split(detail, 2)
                for tile in np.array_split(row, 2, axis=1)]
    if not all(.02 <= value <= .45 for value in coverage):
        return None
    return dict(uniform_offset=int(offset[0]), pixels=h*w, residual_max=0,
                quadrant_edge_fraction=coverage)


def _border_obstruction(patch, views):
    """A multicolour border component may hide part of the target geometry.

    Only foreground colours visible at the rim can take part. A single
    component must explain them together, cross a reference edge and leave
    independently measurable agreement outside. No negative views enter here.
    """
    h, w = patch.shape[:2]
    if min(w, h) < 24:
        return None
    rim = _r4._rim(patch).astype(np.int16)
    matte = np.median(rim, axis=0)
    contact = np.abs(rim-matte).max(axis=1) > 20
    if not .035 <= contact.mean() <= .45:
        return None
    values, counts = np.unique(rim[contact], axis=0, return_counts=True)
    tones = values[counts >= max(4, .02*len(rim))]
    if not 2 <= len(tones) <= 4 or np.ptp(tones, axis=0).max() < 32:
        return None
    mark = np.zeros((h, w), np.uint8)
    for tone in tones:
        mark |= cv2.inRange(patch, np.clip(tone-10, 0, 255).astype(np.uint8),
                            np.clip(tone+10, 0, 255).astype(np.uint8))
    _, labels, stats, _ = cv2.connectedComponentsWithStats(mark)
    edge_ids = np.unique(_r4._rim(labels))
    edge_ids = edge_ids[edge_ids > 0]
    if len(edge_ids) != 1:
        return None
    label = int(edge_ids[0])
    x, y, rw, rh, count = map(int, stats[label])
    if not .06*w*h <= count <= .55*w*h:
        return None
    valid = labels != label
    scores = []
    measured = _r4._edges(patch)
    for ref, _ in views:
        target = _r4._edges(cv2.resize(ref, (w, h)))
        if int(target[~valid].sum()) >= max(20, .04*target.sum()):
            scores.append(_r4._alignment(measured, target, valid))
    if not scores or max(scores) < .94:
        return None
    return dict(box_pixels=w*h, observable_pixels=w*h, rim_tones=len(tones),
                residual_xywh_in_roi=[x, y, rw, rh], residual_pixels=count,
                remaining_edge_support=round(max(scores), 5))


def _distinguishing_region(winner, rival, patch, origin, registered):
    """Verify a localized, interior difference defined by two *references*."""
    h, w = patch.shape[:2]
    delta = cv2.absdiff(winner, rival).max(axis=2)
    # After interpolation accept only a stronger mark and prohibit the
    # weaker residuals away from the measured edge bands.
    threshold = 96 if registered else 36
    difference = delta > threshold
    total = int(difference.sum())
    if not .012*w*h < total < .18*w*h or total < 64:
        return None
    # No edge-entering occluder, pose change or global colour shift.
    x, y, rw, rh = cv2.boundingRect(difference.astype(np.uint8))
    if (min(x, y, w-x-rw, h-y-rh) < 2 or rw*rh > .25*w*h
            or total < .25*rw*rh or min(rw, rh) < 5):
        return None
    loser = cv2.absdiff(patch, rival).max(axis=2)
    if int(loser[difference].min()) < threshold - 10:
        return None
    if registered:
        bands = cv2.dilate(_r4._edges(winner) | _r4._edges(rival), np.ones((3, 3), np.uint8))
        if ((delta > 36) & ~difference & (bands == 0)).any():
            return None
    return dict(xywh_display=[origin[0]+x, origin[1]+y, rw, rh],
                discriminative_pixels=total, reference_delta_gt=threshold,
                rival_min_delta=int(loser[difference].min()))


def _contrast(patch, roi, approved, alternates, *, registered=False):
    """Break a shape tie only using a fully matched, distinct pack detail.

    All aligned competitors of the opposing role must contradict the chosen
    view on a compact region. Contradictory enrolment or unrelated evidence
    cannot be resolved by dictionary order. This checks registered *views*,
    not product text, brand semantics or the hidden sides of the package.
    """
    if not approved or not alternates:
        return None
    a, _, support_a = _r4._identify(patch, approved, {})
    b, _, support_b = _r4._identify(patch, alternates, {})
    if (a == "consistent") == (b == "consistent"):
        return None
    if a == "consistent":
        label, winners, rivals, selected = "consistent", approved, alternates, support_a
    else:
        label, winners, rivals, selected = "wrong_variant", alternates, approved, support_b
    key = selected["reference_id"]
    size = patch.shape[:2][::-1]
    winner = cv2.resize(winners[key][0], size)
    residual = int(cv2.absdiff(patch, winner).max())
    if residual > 10:
        return None
    observation = describe(patch)
    regions = {}
    for rival_id, (view, descriptor) in sorted(rivals.items()):
        rival = cv2.resize(view, size)
        # Suppress cross-role duplicates even if rescaling lost edge detail.
        if int(cv2.absdiff(winner, rival).max()) <= 20:
            return None
        if alignment(descriptor, observation)[0] < .81:
            continue
        region = _distinguishing_region(winner, rival, patch, roi, registered)
        if not region:
            return None
        regions[rival_id] = region
    if not regions:
        return None
    return dict(identity=label, selected_id=key, winner_max_delta=residual,
                rivals=regions, selected_appearance=selected)


def _registered(patch, views):
    """Fit a small in-plane pose on matte-backed views, retaining each warp."""
    h, w = patch.shape[:2]
    target = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY).astype(np.float32)
    observed = describe(patch)
    catalog, poses = {}, {}
    for key, (image, descriptor) in sorted(views.items()):
        ref = cv2.resize(image, (w, h))
        rim = _r4._rim(ref)
        matte = np.median(rim, axis=0)
        ambiguous = alignment(descriptor, observed)[0] >= .81
        if np.abs(rim-matte).max() > 10:
            if ambiguous:
                return {}, {}
            continue
        gray = cv2.cvtColor(ref, cv2.COLOR_BGR2GRAY).astype(np.float32)
        try:
            score, inverse = cv2.findTransformECC(
                target, gray, np.eye(2, 3, dtype=np.float32), cv2.MOTION_AFFINE,
                (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 1e-6), None, 5)
        except cv2.error:
            if ambiguous:
                return {}, {}
            continue
        pose = cv2.invertAffineTransform(inverse)
        if not (np.isfinite(pose).all() and np.isfinite(score)):
            return {}, {}
        linear = pose[:, :2]
        hi, lo = np.linalg.svd(linear, compute_uv=False)
        center = np.array([(w-1)/2, (h-1)/2])
        angle = np.degrees(np.arctan2(linear[1, 0], linear[0, 0]))
        if (score < .98 or np.linalg.det(linear) <= 0 or lo < .8 or hi > 1.2
                or hi > 1.02*lo or abs(angle) > 22
                or np.linalg.norm(linear @ center + pose[:, 2] - center) > .06*min(h, w)):
            if ambiguous:
                return {}, {}
            continue
        warped = cv2.warpAffine(ref, pose, (w, h), borderValue=tuple(map(int, matte)))
        view = describe(warped)
        if not view.usable or np.abs(_r4._rim(warped)-matte).max() > 10:
            return {}, {}
        catalog[key] = (warped, view)
        poses[key] = dict(resized_reference_to_roi=pose.tolist(), ecc=float(score))
    return catalog, poses


def _pose_evidence(patch, roi, approved, alternates):
    """Pose fitting supplies candidates only. Demand the same strict full
    pixel and local rival checks as a native registration.
    """
    if max(patch.shape[:2]) > 192 or len(approved) + len(alternates) > 12:
        return None
    positive, positive_poses = _registered(patch, approved)
    if not positive:
        return None
    if alternates:
        negative, negative_poses = _registered(patch, alternates)
        proof = _contrast(patch, roi, positive, negative, registered=True)
        if not proof:
            return None
        proof["poses"] = {**positive_poses, **negative_poses}
        return proof
    verdict, _, detail = _r4._identify(patch, positive, {})
    if verdict != "consistent":
        return None
    key = detail["reference_id"]
    residual = int(cv2.absdiff(patch, positive[key][0]).max())
    if residual > 10:
        return None
    return dict(identity=verdict, selected_id=key, winner_max_delta=residual,
                selected_appearance=detail, poses=positive_poses)


def _review(result, has_negative, has_plate):
    """Concrete review requests. A measurable discrepancy is still not a decision."""
    reason, state = result["reason"], result["state"]
    if state == "absent":
        return ["confirm_empty_view_and_expected_presence"]
    if state == "occluded":
        return ["inspect_obstruction_and_request_unoccluded_view"]
    if state == "unknown":
        return [{"missing_usable_target_reference": "verify_authorised_target_pixels",
                 "multiple_locations": "bind_product_track_or_display_roi",
                 "conflicting_empty_scene": "check_empty_reference_conflict",
                 "no_observation": "restore_missing_observation"}.get(
            reason, "verify_observation_and_empty_view" if has_plate else
            "inspect_tracking_or_supply_verified_empty_view")]
    if result["identity"] == "unknown":
        if result["visible_fraction"] < 1:
            return ["recover_complete_observation"]
        if result["identity_reason"] == "ambiguous_reference_geometry":
            return ["inspect_conflicting_reference_detail"]
        return ["check_visible_pack_detail",
                "verify_alternate_and_target_views" if has_negative else "request_bound_alternate"]
    return ["confirm_target_version_and_visual_comparison"]


def inspect_product(frame_bgr, references, *, alternatives=None, roi_xywh=None,
                    empty_background=None, support_mask=None):
    """R4-compatible f09.product.v4 result for one authorised display frame.

    Empty background is an independently supplied, verified same-pose plate.
    Masks mark observed pixels, never hand labels or tracker confidence.
    Optional roi_xywh is a half-open display rectangle. Full acquisition
    context, approved SKU, output, version and source binding belong to the
    producer of the enclosing E packet, before calling this pixel function.
    """
    result = _r4.inspect_product(frame_bgr, references, alternatives=alternatives,
                                 roi_xywh=roi_xywh, empty_background=empty_background,
                                 support_mask=support_mask)
    result["method"] = METHOD
    evidence = result["evidence"]
    full = support_mask is None or bool(support_mask.all())
    if (full and result["reason"] in ("no_reliable_location", "insufficient_geometry")
            and empty_background is not None):
        proof = _empty_offset(frame_bgr, empty_background)
        if proof:
            result.update(state="absent", reason="verified_empty_offset", roi_xywh=None,
                          visible_fraction=0., identity_reason="no_product_to_compare")
            # Preserve R4's exact-match flag, record the transform separately.
            evidence["empty_offset"] = proof
    if full and result["reason"] in ("insufficient_geometry", "no_reliable_location",
                                      "border_obstruction_candidate", "verified_empty_scene",
                                      "verified_empty_offset"):
        approved = _r4._references(references)
        h, w = frame_bgr.shape[:2]
        box = result["roi_xywh"] or _r4._box(roi_xywh, w, h)
        if box is None and all(image.shape[:2] == (h, w) for image, _ in approved.values()):
            box = [0, 0, w, h]
        if box is not None:
            detail = _border_obstruction(_r4._crop(frame_bgr, box), approved.values())
            prior = evidence.get("geometry", {}).get("residual_pixels", 0)
            if detail is not None and detail["residual_pixels"] > prior:
                if result["state"] == "absent":
                    result.update(state="unknown", reason="conflicting_empty_scene",
                                  identity_reason="insufficient_visibility",
                                  roi_xywh=box, visible_fraction=None)
                else:
                    fraction = 1 - detail["residual_pixels"]/detail["box_pixels"]
                    result.update(state="occluded", reason="multitone_border_obstruction",
                                  roi_xywh=box, visible_fraction=round(fraction, 6))
                evidence["geometry"] = detail
    if result["state"] == "present" and result["identity"] == "wrong_variant":
        # R4's alternate geometry check need not exclude an unregistered
        # change on a small label. Apply the same detailed match as for a SKU.
        item = _r4._crop(frame_bgr, result["roi_xywh"])
        verdict, why, _ = _r4._identify(item, _r4._references(alternatives), {})
        if verdict != "consistent":
            result.update(identity="unknown", identity_reason="alternate_detail_unconfirmed")
            evidence["alternate_detail_reason"] = why
    if (result["state"] == "present" and result["identity"] == "unknown"
            and result["identity_reason"] in ("ambiguous_reference_geometry", "weak_alignment")):
        roi = result["roi_xywh"]
        # R4 only computes identity for fully observed regions. Check again
        # on counts, not a rounded fraction or tracking score.
        geometry = evidence["geometry"]
        if geometry["observable_pixels"] == geometry["box_pixels"]:
            patch = _r4._crop(frame_bgr, roi)
            approved = _r4._references(references)
            rivals = _r4._references(alternatives or {})
            proof = _contrast(patch, roi, approved, rivals)
            if proof:
                evidence["contrast"] = proof
                result.update(identity=proof["identity"], identity_reason="bound_local_detail")
            elif result["reason"] == "closed_pack_contour":
                proof = _pose_evidence(patch, roi, approved, rivals)
                if proof:
                    evidence["registration"] = proof
                    result.update(identity=proof["identity"], identity_reason="bound_pose_detail")
    result["review_points"] = _review(result, bool(alternatives), empty_background is not None)
    return result
