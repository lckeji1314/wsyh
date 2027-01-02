"""Co-issue product41 evidence and its original E08 receipt on bounded display arrays.

The caller holds the authorised adoption, actual source pixels and A02 report.
Only the receiver needs E's adapted Source. No generation, approval or fees.
"""
from copy import deepcopy
from pathlib import Path

import numpy as np

from engine.common.serialization import digest, file_digest
from f09_bridge import exchange, visibility
from f09_product import appearance, contracts
from f09_product.contracts import adapt, require, resource
from f09_product.appearance import pixel_id
from r4 import composite, product
import product41


def producer_sources():
    """Content identity of this producer, including its delegated R4 calculations."""
    files = [Path(__file__), *(Path(module.__file__) for module in
             (product41, product, composite, appearance, contracts, exchange, visibility))]
    return {f"{p.parent.name}/{p.name}": file_digest(p) for p in files}


_LOADED = producer_sources()


def _enrolled(snapshot, video):
    chosen, rows, basis = adapt(snapshot)
    adopted = snapshot["adoption"]
    require(adopted.get("sourceId") == video.source_id and
            contracts.integer(adopted.get("streamIndex")) and
            adopted["streamIndex"] == video.stream_index, "ADOPTION_MISMATCH")
    inventory = {resource(r): r for r in snapshot["references"]}
    enrolled = {}
    for row in rows:
        role, name = row["role"], row["resource_id"]
        if role not in ("sku", "alternate"):
            continue
        record = inventory[name]
        # R4 checked selected SKU versions but allowed detached alternate views.
        # This field binds the view to this comparison's authorised target version.
        if role == "alternate":
            require(record.get("targetVersion") == chosen["target_version"],
                    "UNBOUND_ALTERNATE_VERSION")
        enrolled[name] = (role, record.get("pixelSha256"))
    return chosen, basis, enrolled


def frame_packet(result, refs, pixels, receipt, snapshot, views, source_frame, *,
                 transitions, roi_xywh=None, empty_background=None, support_mask=None):
    """Return (e08.f09.frame.4, e08.product_binding.4) for one trusted sample.

    Use bounded batches and original corrected BGR. Rehash each batch against
    the acquisition receipt. Do not infer an observation for an excluded,
    missing or duplicate timestamp. ROI is integer display xywh, half-open.
    """
    from wsyh_e08.contracts import from_records

    require(_LOADED == producer_sources(), "PRODUCER_CHANGED")
    video = from_records(result, refs)
    require(receipt == composite.bind_inputs(result, refs, pixels) and
            receipt["index_digest"] == video.native_index_digest and
            receipt["result_digest"] == video.result_digest, "SOURCE_DRIFT")
    require(type(source_frame) is int and video.start <= source_frame < video.end
            and video.reliable(source_frame), "UNMEASURED_TIME")
    fr, _ = exchange.masks(result, transitions)
    require(all(transitions.get(k) == v for k, v in receipt.items()) and
            transitions.get("selection") == result["selection"] and
            transitions.get("display_size_wh") == list(video.display_size) and
            transitions.get("analysis_size_wh") == list(video.display_size) and
            transitions.get("input_evidence", {}).get("status") == "verified_input_receipt",
            "A_FRAME_MISMATCH")
    require(not exchange.inside(source_frame, fr), "EXCLUDED_FRAME")
    chosen, basis, enrolled = _enrolled(snapshot, video)
    groups = {"sku": {}, "alternate": {}}
    pins = {}
    for name, (role, pin) in enrolled.items():
        if name not in views:
            continue
        image = np.array(views[name], copy=True)
        require(pixel_id(image) == pin, "REFERENCE_PIXEL_MISMATCH")
        groups[role][name] = image
        pins[name] = pin

    j = source_frame - video.start
    row, image = refs[j], pixels[j][1]
    finding = product41.inspect_product(image, groups["sku"], alternatives=groups["alternate"],
                                        roi_xywh=roi_xywh, empty_background=empty_background,
                                        support_mask=support_mask)
    packet = dict(schema_version="e08.f09.frame.4", **receipt,
                  source_id=video.source_id, stream_index=video.stream_index,
                  time_base=video.raw_time_base, source_frame=source_frame, pts=row["pts"],
                  effective_pts=row["effective_pts"], timestamp_source=row["timestamp_source"],
                  selection=deepcopy(result["selection"]), display_size_wh=list(video.display_size),
                  source_versions=deepcopy(result["versions"]), transition_digest=digest(transitions),
                  frame_digest=pixel_id(image), producer=digest(_LOADED),
                  binding=chosen, target_version=chosen["target_version"],
                  target_digest=digest([basis, chosen, pins]), snapshot_digest=digest(snapshot),
                  reference_pixels=pins, missing_views=sorted(enrolled.keys() - pins.keys()),
                  empty_reference=pixel_id(empty_background) if empty_background is not None else None,
                  support_mask_digest=digest(support_mask.tolist()) if support_mask is not None else None,
                  human_confirmation=None, fee_authorized=False, finding=finding)
    require(_LOADED == producer_sources(), "PRODUCER_CHANGED")
    # E08.4 compares PTS to its Python integer clock. Co-issue the digest of
    # that in-memory view *here*, never by re-certifying an imported packet.
    native = (digest(dict(packet, pts=contracts.tick(row["pts"])))
              if isinstance(row["pts"], str) else None)
    packet["digest"] = digest(packet)
    proof = dict(schema_version="e08.product_binding.4", report_digest=digest(finding),
                 packet_digest=packet["digest"], **{k: packet[k] for k in (
                     "producer", "target_digest", "target_version", "source_id", "source_frame",
                     "pts", "frame_digest", "pixel_digest")})
    if native:
        proof["e08_native_digest"] = native
    return packet, proof


def consume(source, packet, proof, expected_snapshot):
    """Check the caller's independent authorised snapshot, then invoke E's actual gate.

    'source' is e08_v4.api.adapt_records(...).source with the original A02
    measurement. 'proof' must be held separately at issuance, never rebuilt.
    """
    from e08_v4.product import frame_gate

    chosen, basis, enrolled = _enrolled(expected_snapshot, source.video)
    pins = packet["reference_pixels"]
    require(packet["snapshot_digest"] == digest(expected_snapshot) and
            digest(packet["binding"]) == digest(chosen) and
            packet["target_version"] == chosen["target_version"] and
            pins.keys() <= enrolled.keys() and
            all(pin and enrolled[name][1] == pin for name, pin in pins.items()) and
            packet["missing_views"] == sorted(enrolled.keys() - pins.keys()) and
            packet["target_digest"] == digest([basis, chosen, pins]), "UNEXPECTED_TARGET")
    require(packet["producer"] == digest(_LOADED) and _LOADED == producer_sources() and
            packet["finding"]["method"] == product41.METHOD, "PRODUCER_CHANGED")
    require(packet["transition_digest"] == digest(source.packets["02"]) and
            packet["result_digest"] == digest(source.raw) and
            proof.get("packet_digest") == packet["digest"] and
            packet["digest"] == digest({k: v for k, v in packet.items() if k != "digest"}),
            "DETACHED_MEASUREMENT")
    if isinstance(packet["pts"], str):
        require(proof["pts"] == packet["pts"] and proof.get("e08_native_digest"),
                "MISSING_NATIVE_RECEIPT")
        pts = contracts.tick(packet["pts"])
        native = dict(packet, pts=pts, digest=proof["e08_native_digest"])
        native_proof = dict(proof, pts=pts, packet_digest=native["digest"])
        decision = frame_gate(source, native, chosen["target_version"], native_proof)
        require(digest(decision["observation"]) == digest(native), "CHANGED_OBSERVATION")
        # Keep the received decision and its provenance lossless on the wire.
        return dict(decision, observation=packet, e08_native_digest=native["digest"])
    return frame_gate(source, packet, chosen["target_version"], proof)
