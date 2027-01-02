"""F09 R4.2. In-memory, single-frame SKU evidence on authorised display pixels.

Use the host's pinned R4.1 F and E modules in an isolated process. The commerce
arguments are read-only projections from the caller, never network requests.
This module cannot grant access, submit jobs, approve a SKU or infer speech.
"""
from copy import deepcopy
from pathlib import Path
import re

import numpy as np

from engine.common.serialization import digest, file_digest, wire_tick
from f09_product.appearance import alignment, describe, pixel_id
from f09_product.contracts import adapt, identifier, integer, require, resource, tick
from r4 import product
import handoff09
import product41

VERSION = "09.4.2"
METHOD = "f09.pack_geometry.v4.4"
POLICY = "commerce-video-v1"
BASELINE = ("0.1.3", "01.15", "1.0",
            "c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8")


def producer_sources():
    return {**handoff09.producer_sources(), "sku42.py": file_digest(Path(__file__))}


_LOADED = producer_sources()


def _plate(image, background, supplementary, mask):
    """Only independent, pre-registered *exact* matches can replace a prior plate."""
    if background is not None:
        require(isinstance(background, np.ndarray) and background.shape == image.shape
                and background.dtype == np.uint8 and not np.shares_memory(image, background),
                "INVALID_INDEPENDENT_PLATE")
    if supplementary is None or isinstance(supplementary, dict) and not supplementary:
        return background, {}
    require(isinstance(supplementary, dict) and len(supplementary) <= 8,
            "INVALID_EMPTY_OBSERVATIONS")
    receipts, matched = {}, []
    for key, item in supplementary.items():
        require(identifier(key) and isinstance(item, np.ndarray) and item.shape == image.shape
                and item.dtype == np.uint8 and not np.shares_memory(item, image),
                "INVALID_INDEPENDENT_PLATE")
        receipts[key] = pixel_id(item)
        if (mask is None or isinstance(mask, np.ndarray) and bool(mask.all())) and np.array_equal(image, item):
            matched.append(key)
    if matched:
        # All matching plates are identical. Keep every matching provenance ID.
        background = supplementary[min(matched)]
    return background, dict(registered=receipts, exact_matches=sorted(matched))


def _paint_evidence(patch, approved, alternate):
    """Test whether *every* plausible view contradicts the observed paint.

    Keep the original R4 chroma and geometry tests. In addition, require a
    precise single-colour substitution on the selected SKU, every neutral and
    all details outside that paint unchanged, and no matching rival. This
    resolves a colour conflict only, never which competing SKU was pictured.
    """
    if not approved or not alternate or max(patch.shape[:2]) > 192:
        return None
    if len(approved) + len(alternate) > 12:
        return None
    targets, rivals = product._references(approved), product._references(alternate)
    if len(targets) != len(approved) or len(rivals) != len(alternate):
        return None
    label, _, proof = product._identify(patch, targets, {})
    if label != "wrong_color":
        return None
    reference = targets[proof["reference_id"]][0]
    if patch.shape != reference.shape:
        return None
    changed = np.any(patch != reference, axis=2)
    if not .1 <= changed.mean() <= .75:
        return None
    old, new = reference[changed][0], patch[changed][0]
    if (min(np.ptp(old), np.ptp(new)) < 32
            or np.max(np.abs(old.astype(np.int16)-new)) < 64
            or not np.array_equal(changed, (reference == old).all(axis=2))
            or not np.array_equal(changed, (patch == new).all(axis=2))):
        return None
    matches = {}
    observation = describe(patch)
    target_pins = {pixel_id(ref) for ref, _ in targets.values()}
    for key, (ref, view) in {**targets, **rivals}.items():
        if key in rivals and pixel_id(ref) in target_pins:
            return None
        if alignment(view, observation)[0] < .81:
            continue
        state, _, evidence = product._identify(patch, {key: (ref, view)}, {})
        if state != "wrong_color":
            return None
        matches[key] = dict(edge_support=evidence["edge_support"],
                            ab_distance=evidence["ab_distance"])
    if not rivals.keys() & matches.keys():
        return None
    return dict(target=proof["reference_id"], paint_pixels=int(changed.sum()),
                old_bgr=old.tolist(), observed_bgr=new.tolist(), aligned=matches)


def _refine(finding, image, positive, rivals, plates):
    result = deepcopy(finding)
    result["method"] = METHOD
    if plates:
        result["evidence"]["extra_empty_views"] = plates
    if (result["state"] == "present" and result["identity"] == "unknown"
            and result["identity_reason"] == "ambiguous_reference_geometry"):
        geo = result["evidence"]["geometry"]
        if geo["observable_pixels"] == geo["box_pixels"]:
            proof = _paint_evidence(product._crop(image, result["roi_xywh"]), positive, rivals)
            if proof is not None:
                result.update(identity="wrong_color", identity_reason="all_aligned_views_disagree",
                              review_points=["verify_paint_and_variant_at_display_roi"])
                result["evidence"]["paint"] = proof
    return result


def inspect_product(frame_bgr, references, *, alternatives=None, roi_xywh=None,
                    empty_background=None, support_mask=None, empty_views=None):
    """R4.1-compatible still API. Input references are separately trusted by the caller.

    A missing tracker, mask gap or missing reference is never proof of exit.
    empty_views is an optional map of independent background IDs to BGR arrays.
    """
    plate, provenance = _plate(frame_bgr, empty_background, empty_views, support_mask)
    finding = product41.inspect_product(frame_bgr, references, alternatives=alternatives,
        roi_xywh=roi_xywh, empty_background=plate, support_mask=support_mask)
    return _refine(finding, frame_bgr, references, alternatives, provenance)


def _photos(draft, sku_id, submitted, records):
    """Check the primary + selected SKU prefix against the saved draft and snapshot."""
    skus, raw = draft["skus"], draft["references"]
    require(isinstance(skus, list) and isinstance(raw, list) and isinstance(submitted, list)
            and 2 <= len(submitted) <= 4, "INVALID_REFERENCE_COUNT")
    selected = [s for s in skus if s["id"] == sku_id]
    require(len(selected) == 1 and identifier(selected[0].get("resourceId")), "MISSING_SKU")
    chosen = selected[0]["resourceId"]
    excluded = {s.get("resourceId") for s in skus if s["id"] != sku_id}
    keep = {}
    for role in ("primary", "sku", "detail", "package", "logo"):
        for row in raw:
            key = row.get("resourceId")
            if row.get("role") != role or not identifier(key) or key in excluded:
                continue
            if role == "sku" and key != chosen:
                continue
            keep.setdefault(key, dict(resource_id=key, role=role, view=row.get("view")))
    require(keep and next(iter(keep.values()))["role"] == "primary"
            and keep.get(chosen, {}).get("role") == "sku", "MISSING_APPROVED_PHOTOS")
    photos = list(keep.values())
    photos.insert(1, photos.pop(photos.index(keep[chosen])))
    require(len(submitted) <= len(photos), "INVALID_REFERENCE_COUNT")
    for src, photo in zip(submitted, photos):
        key, role = photo["resource_id"], photo["role"]
        anchor = records.get(key, {})
        require(src.get("storageKey") == "resource:"+key and src.get("id", key) == key
                and src.get("name") == role and anchor.get("role") == role
                and anchor.get("view") == photo["view"], "REFERENCE_SCOPE_MISMATCH")
    return selected[0], photos[:len(submitted)]


def _video(target, task, project_id, adopted):
    """Source video task and original product-image task are different identities."""
    require(target.get("resourceId") == adopted, "STALE_VIDEO_RESOURCE")
    task_id, index = target.get("taskId"), target.get("outputIndex")
    if not task_id:
        require(task is None and task_id in (None, "") and
                ("outputIndex" not in target or integer(index) and index == 0),
                "UNBOUND_VIDEO_OUTPUT")
        return dict(resource_id=adopted, task_id=None, output_index=None)
    require(identifier(task_id) and integer(index) and isinstance(task, dict)
            and task.get("id") == task_id and task.get("status") == "succeeded"
            and task.get("projectId") == project_id and task.get("type") == "canvas_video",
            "STALE_VIDEO_TASK")
    outputs = task.get("outputs")
    # The service flattens video then videos without sorting or filtering.
    # Only accept its complete, ordered projection with an explicit ordinal.
    require(isinstance(outputs, list) and index < len(outputs)
            and all(isinstance(o,dict) and integer(o.get("index")) and o["index"] == position
                    and identifier(o.get("resourceId")) for position,o in enumerate(outputs))
            and outputs[index]["resourceId"] == adopted,
            "STALE_VIDEO_OUTPUT")
    return dict(resource_id=adopted, task_id=task_id, output_index=index,
                ordered_outputs_digest=digest([o["resourceId"] for o in outputs]))


def commerce_scope(snapshot, review):
    """Project/target projections supplied by the owner, never fetched by F.

    review = {project, target, videoTask?}. The project carries its saved draft
    and plan, and the target contains only the selected request attachments.
    The host independently holds this projection on issue and consumption.
    """
    chosen, roles, _ = adapt(snapshot)
    project, target = review["project"], review["target"]
    draft, plan = project["draft"], project.get("plan")
    request = target["request"]
    revision = project.get("revision")
    require(integer(revision) and revision > 0 and integer(target.get("projectRevision"))
            and target["projectRevision"] == revision
            and target.get("roundId") == project.get("activeRoundId") == chosen["round_id"]
            and target.get("skuId") == chosen["sku_id"]
            and target.get("policyVersion") == POLICY
            and request.get("projectId") == project.get("id") == chosen["project_id"],
            "STALE_PROJECT_OR_TARGET")
    video = _video(target, review.get("videoTask"), project["id"], chosen["adopted_resource_id"])
    inputs = request["input"]
    videos = inputs["referenceVideos"]
    require(isinstance(videos, list) and len(videos) == 1
            and videos[0].get("storageKey") == "resource:"+video["resource_id"]
            and videos[0].get("id", video["resource_id"]) == video["resource_id"],
            "STALE_VIDEO_ATTACHMENT")
    inventory = {resource(r): r for r in snapshot["references"]}
    sku, submitted = _photos(draft, chosen["sku_id"], inputs["referenceImages"], inventory)
    allowed = {r["resource_id"] for r in roles if r["role"] in ("sku", "primary")}
    other_skus = {s.get("resourceId") for s in draft["skus"] if s["id"] != chosen["sku_id"]}
    require(not allowed.intersection(other_skus), "OTHER_SKU_AS_TARGET")
    require(all(p["resource_id"] in allowed for p in submitted if p["role"] in ("primary","sku")),
            "WRONG_PRODUCT_PHOTO")
    for photo in submitted:
        ref = inventory[photo["resource_id"]]
        require(ref.get("targetVersion") == chosen["target_version"]
                and ref.get("productId") == chosen["product_id"]
                and ref.get("skuId") == chosen["sku_id"], "STALE_PHOTO")
    # Preserve only the selected business facts. Never copy credentials, prompts,
    # task settings, quotes, URLs or a server-side permission into the packet.
    empty_views = review.get("independentEmptyViews", {})
    require(isinstance(empty_views,dict) and len(empty_views) <= 9
            and not empty_views.keys() & inventory.keys()
            and all(identifier(k) and isinstance(v,str) and re.fullmatch("[0-9a-f]{64}",v)
                    for k,v in empty_views.items()), "INVALID_PLATE_PROVENANCE")
    script = target.get("script")
    if script is not None:
        shots = script["shots"]
        require(isinstance(shots, list) and len(shots) <= 12, "INVALID_SCRIPT")
        script = dict(goal=script.get("goal"), shots=[dict(goal=s.get("goal"),
                      description=s.get("description"), voiceover_target=s.get("voiceover"))
                      for s in shots])
    facts = None if plan is None else dict(confirmed_facts=plan.get("confirmedFacts"),
                                           uncertain_facts=plan.get("uncertainFacts"))
    fields = ("name", "color", "spec", "packaging", "claims", "price", "modelNumber",
              "expectedQuantity")
    summary = dict(schema_version="f09.commerce_scope.v42", policy_version=POLICY,
        project_id=project["id"], project_revision=revision, round_id=chosen["round_id"],
        product_id=chosen["product_id"], sku_id=chosen["sku_id"],
        sku={dict(modelNumber="model_number",expectedQuantity="expected_quantity").get(k,k): sku[k]
             for k in fields if k in sku},
        target_version=chosen["target_version"], video=video, submitted_photos=submitted,
        independent_empty_views=empty_views, planning_model_digest=digest(review.get("planningModel")),
        draft_digest=digest(draft), plan_digest=digest(plan), plan=facts, script_target_only=script,
        script_digest=digest(target.get("script")), snapshot_digest=digest(snapshot),
        speech_status="unknown", human_confirmation=None, fee_authorized=False,
        manual_review_required=True)
    return deepcopy(summary)


def _check_plates(scope, pin, extra):
    declared = scope["independent_empty_views"]
    require(pin is None or pin in declared.values(), "UNBOUND_EMPTY_REFERENCE")
    require(all(declared.get(k)==v for k,v in extra.get("registered",{}).items()),
            "UNBOUND_EMPTY_REFERENCE")


def _bind_views(scope, snapshot, pins, primary_pin, usable):
    """R4.1 enrolment excludes the primary photo. Bind that evidence separately.

    Only the issuing side can measure descriptor usability. The receiver
    verifies its receipt, the same resource inventory and both required keys.
    """
    primary, selected = (p["resource_id"] for p in scope["submitted_photos"][:2])
    _, roles, _ = adapt(snapshot)
    registered = {r["resource_id"]:r["role"] for r in roles
                  if r["role"] in ("sku","alternate") or r["resource_id"]==primary}
    available = dict(pins)
    if primary_pin is not None:
        row = next(r for r in snapshot["references"] if resource(r)==primary)
        require(primary_pin == row.get("pixelSha256") and isinstance(primary_pin,str)
                and re.fullmatch("[0-9a-f]{64}",primary_pin), "PRIMARY_PIXEL_MISMATCH")
        available[primary] = primary_pin
    require(set(usable) <= available.keys() <= registered.keys(), "UNBOUND_VIEW_CHECK")
    scope.update(primary_pixel_digest=primary_pin, registered_views=registered,
                 usable_views=sorted(usable), missing_views=sorted(registered.keys()-available.keys()),
                 unusable_views=sorted(available.keys()-set(usable)),
                 used_sku_views=sorted(k for k in usable if registered[k]=="sku"),
                 comparison_only_views=sorted(k for k in usable if registered[k]=="alternate"))
    for key, role in ((primary,"primary_photo"),(selected,"selected_sku_photo")):
        if key not in usable:
            return ("missing_" if key not in available else "unusable_")+role
    return None


def _sample(result, refs, frame):
    shot = next(s for s in result["shots"] if s["start_frame"] <= frame < s["end_frame"])
    row = refs[frame-result["selection"]["start_frame"]]
    require(tick(row["pts"]) is not None and tick(row["effective_pts"]) == tick(row["pts"])
            and row["timestamp_source"] == "pts" and row["source_frame"] == frame,
            "UNMEASURED_TIME")
    return dict(shot_id=shot["shot_id"], shot_start_frame=shot["start_frame"],
                shot_end_frame_exclusive=shot["end_frame"], start_frame=frame,
                end_frame_exclusive=frame+1, pts=row["pts"], time_base=row["time_base"],
                duration_ticks=wire_tick(tick(row.get("duration_ticks"))),
                scope="sample_only", coordinate_space="display_xywh_right_down")


def frame_packet(result, refs, pixels, receipt, snapshot, views, source_frame, *,
                 transitions, review, roi_xywh=None, empty_background=None,
                 support_mask=None, empty_views=None):
    """Measure now, returning a new E08.4 packet + separate caller-held receipt.

    Only accepts the live acquired input, never re-certifies a saved finding.
    The direct R4.1 frame_packet / consume remain separate unchanged entry points.
    """
    require(producer_sources() == _LOADED, "PRODUCER_CHANGED")
    require(tuple(result["versions"].get(k) for k in ("engine","algorithm","schema","implementation"))
            == BASELINE, "UNSUPPORTED_CLOCK_VERSION")
    scope = commerce_scope(snapshot, review)
    start, end = result["selection"]["start_frame"], result["selection"]["end_frame"]
    require(integer(source_frame) and start <= source_frame < end, "UNMEASURED_TIME")
    require(0 < len(refs) == len(pixels) == end-start <= 192, "INVALID_WINDOW")
    require(sum(im.size for _, im in pixels) <= 72_000_000, "PIXEL_BUDGET")
    image = pixels[source_frame-start][1]
    plate, plates = _plate(image, empty_background, empty_views, support_mask)
    _check_plates(scope, pixel_id(empty_background) if empty_background is not None else None, plates)
    base, _ = handoff09.frame_packet(result, refs, pixels, receipt, snapshot, views,
        source_frame, transitions=transitions, roi_xywh=roi_xywh,
        empty_background=plate, support_mask=support_mask)
    enrolled = {resource(row): row["role"] for row in snapshot["references"]}
    ids = base["reference_pixels"]
    positive = {key: views[key] for key in ids if enrolled[key] == "sku"}
    rivals = {key: views[key] for key in ids if enrolled[key] == "alternate"}
    primary = scope["submitted_photos"][0]["resource_id"]
    supplied = {**positive, **rivals}
    primary_pin = None
    if primary in views:
        supplied[primary] = views[primary]
        primary_pin = pixel_id(views[primary])
    # Use the same actual usability gate as the delegated geometry routine.
    issue = _bind_views(scope,snapshot,ids,primary_pin,product._references(supplied))
    finding = _refine(base["finding"], image, positive, rivals, plates)
    if issue is not None:
        finding.update(identity="unknown", identity_reason=issue,
                       review_points=["recover_usable_primary_and_selected_sku_photos"])
        # The old shape pass can still measure presence. Discard any identity
        # clues it inferred solely from an extra angle.
        for key in ("appearance","contrast","registration","paint","alternate_detail_reason"):
            finding["evidence"].pop(key,None)
    packet = dict(base, finding=finding, producer=digest(_LOADED),
        parent_packet_digest=base["digest"], commerce=scope,
        sample=_sample(result, refs, source_frame), algorithm_version=VERSION,
        analysis_size_wh=deepcopy(transitions["analysis_size_wh"]))
    del packet["digest"]
    proof = dict(schema_version="e08.product_binding.4", report_digest=digest(finding),
                 **{k:packet[k] for k in ("producer","target_digest","target_version",
                  "source_id","source_frame","pts","frame_digest","pixel_digest")})
    if isinstance(packet["pts"], str):
        proof["e08_native_digest"] = digest(dict(packet, pts=tick(packet["pts"])))
    packet["digest"] = proof["packet_digest"] = digest(packet)
    require(producer_sources() == _LOADED and pixel_id(image) == packet["frame_digest"]
            and (primary_pin is None or pixel_id(views[primary])==primary_pin)
            and all(pixel_id(views[k]) == pin for k, pin in ids.items())
            and digest(snapshot) == packet["snapshot_digest"], "PRODUCER_CHANGED")
    return packet, proof


def consume(source, packet, proof, expected_snapshot, expected_review):
    """Validate independent receiver inputs and call E's actual read-only frame gate."""
    from e08_v4.product import frame_gate
    chosen, basis, enrolled = handoff09._enrolled(expected_snapshot, source.video)
    pins = packet["reference_pixels"]
    scope = commerce_scope(expected_snapshot, expected_review)
    require(pins.keys() <= enrolled.keys() and all(v and v == enrolled[k][1] for k,v in pins.items())
            and packet["missing_views"] == sorted(enrolled.keys()-pins.keys())
            and packet["target_digest"] == digest([basis, chosen, pins])
            and digest(packet["binding"]) == digest(chosen)
            and packet["snapshot_digest"] == digest(expected_snapshot)
            and packet["target_version"] == chosen["target_version"], "STALE_SKU")
    measured = packet["commerce"]
    issue = _bind_views(scope,expected_snapshot,pins,measured["primary_pixel_digest"],
                        measured["usable_views"])
    require(issue is None or (packet["finding"]["identity"]=="unknown"
            and packet["finding"]["identity_reason"]==issue), "UNSUPPORTED_IDENTITY")
    _check_plates(scope,packet["empty_reference"],
                  packet["finding"]["evidence"].get("extra_empty_views",{}))
    require(digest(packet["commerce"]) == digest(scope), "STALE_REVIEW")
    require(packet["producer"] == digest(_LOADED) and _LOADED == producer_sources()
            and packet["algorithm_version"] == VERSION and packet["finding"]["method"] == METHOD,
            "PRODUCER_CHANGED")
    require(packet["transition_digest"] == digest(source.packets["02"])
            and packet["result_digest"] == digest(source.raw)
            and proof["packet_digest"] == packet["digest"]
            and packet["digest"] == digest({k:v for k,v in packet.items() if k!="digest"})
            and proof["pts"] == packet["pts"], "DETACHED_MEASUREMENT")
    sample = packet["sample"]
    i = packet["source_frame"]
    require(integer(i) and source.video.start <= i < source.video.end
            and sample["start_frame"] == i and sample["end_frame_exclusive"] == i+1
            and sample["pts"] == packet["pts"] and source.video.reliable(i)
            and source.video.stamp(i).pts == tick(packet["pts"]), "UNMEASURED_TIME")
    shot = next(s for s in source.video.shots if s.span.start <= i < s.span.end)
    require((shot.key,shot.span.start,shot.span.end) == (sample["shot_id"],sample["shot_start_frame"],
            sample["shot_end_frame_exclusive"]) and sample["time_base"] == source.video.raw_time_base
            and sample["duration_ticks"] == wire_tick(source.video.stamp(i).duration_ticks)
            and sample["scope"] == "sample_only", "STALE_SHOT")
    if isinstance(packet["pts"], str):
        require(proof.get("e08_native_digest"), "MISSING_NATIVE_RECEIPT")
        native = dict(packet, pts=tick(packet["pts"]), digest=proof["e08_native_digest"])
        receipt = dict(proof, pts=native["pts"], packet_digest=native["digest"])
        gate = frame_gate(source, native, chosen["target_version"], receipt)
        return dict(gate, observation=packet, e08_native_digest=native["digest"])
    return frame_gate(source, packet, chosen["target_version"], proof)
