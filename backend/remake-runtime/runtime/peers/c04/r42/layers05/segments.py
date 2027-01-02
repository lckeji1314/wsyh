"""R4.2. One pass over source-bound 04 cores, with no frames held across cores.

A track and each of its later appearances have different identifiers. Nothing
in this module promotes an unassigned region to an identity or a new seed.
"""
from collections import Counter
from hashlib import sha256
import json
import math
import re

from engine.common.errors import check_cancel
from engine.common.serialization import digest
from easing05.fit import tick
from .replay import _fit_layers, _frame, _require, _source, _specs, _text, replay_layers


SCHEMA = "c05.segment.1"
VERSION = "05.segments.1.1"
_SOURCE = ("source_id", "stream_index", "time_base", "display_size", "analysis_size", "targets",
           "source_version", "source_versions", "algorithm_version", "upstream_versions")
_PARENT = ("parent_index_digest", "parent_pixel_digest", "parent_result_digest",
           "parent_binding_digest", "request_digest", "producer_digest")
_PARTS = ("motion", "layers", "replay", "instances", "coverage", "pending_layers")


def _split(key):
    _require(_text(key), "Missing track identity")
    root, mark, suffix = key.partition("@")
    if not mark:
        return root, 1
    _require(_text(root) and re.fullmatch(r"[1-9][0-9]*", suffix) and int(suffix) >= 2,
             "Malformed occurrence identity")
    return root, int(suffix)


def _instances(motion):
    """Only observations enter the instance table. Candidates have no owner."""
    result = {}
    seeds = {t["track_id"]: t for t in motion["targets"]}
    for frame in motion["frames"]:
        seen = set()
        for obs in frame["observations"]:
            key = obs["track_id"]
            root, occurrence = _split(key)
            _require(root in seeds and seeds[root]["source_frame"] <= frame["source_frame"],
                     "Observation has no earlier or current seed")
            _require(key not in seen, "Duplicate observation for one track")
            seen.add(key)
            if key not in result:
                seed = seeds[root]
                result[key] = dict(track_id=key, root_track_id=root, occurrence=occurrence,
                                   root_seed_frame=seed["source_frame"], reseed_of=seed.get("reseed_of"),
                                   selection_basis=seed.get("selection_basis"),
                                   layer_ids=[], observation_slots=0, localized_slots=0,
                                   seed_basis=obs.get("seed_basis"), identity_level_counts={},
                                   identity_status_counts={}, localized_identity_counts={})
            item = result[key]
            item["observation_slots"] += 1
            _require(obs.get("seed_basis")==item["seed_basis"], "Seed changed within instance")
            level = obs.get("identity_level") or "unclassified"
            counts = item["identity_level_counts"]
            counts[level] = counts.get(level, 0) + 1
            status = obs.get("identity_status", "unknown")
            counts = item["identity_status_counts"]
            counts[status] = counts.get(status, 0) + 1
            if obs.get("screen_xywh") is not None and not frame["frame_excluded"]:
                item["localized_slots"] += 1
                counts = item["localized_identity_counts"]
                counts[status] = counts.get(status, 0) + 1
    return result


def _automatic(instances, space):
    _require(space in ("screen", "stabilized"), "Unsupported space")
    return [dict(layer_id=k, track_id=k, space=space) for k in instances]


def instance_specs(motion, *, space="screen"):
    """Full occurrence IDs in first-observation order for fit_layers, including missing boxes."""
    _source(motion)
    return _automatic(_instances(motion), space)


def curves_by_instance(result, *, motion, space="screen"):
    """Validate a layers.1 report and expose bundle + replay under each exact ID.

    Retains the actual coordinate domain. For example a screen-only graphic
    does not gain a stabilized position when requested in that domain.
    """
    _require(space in ("screen", "stabilized"), "Unsupported space")
    rows = replay_layers(result, motion=motion)
    output = {}
    for i, entry in enumerate(result["layers"]):
        if entry["space"] != space:
            continue
        key = entry["track_id"]
        if key in output:
            _require(digest(entry["bundle"]) == digest(output[key]["bundle"]),
                     "Conflicting bundles for the same instance")
            continue
        replay = []
        for row in rows:
            layer = row["layers"][i]
            clock = {k: row[k] for k in ("source_frame", "pts", "effective_pts", "timestamp_source")}
            replay.append(dict(**clock, **{k: layer[k] for k in ("values", "status", "basis", "anchor_frame",
                                                               "identity_level", "seed_basis")}))
        output[key] = dict(bundle=entry["bundle"], replay=replay)
    return output


def _next_state(layers):
    """One record per track/space still measured at the last owned slot."""
    carry = {}
    for entry in layers["layers"]:
        bundle = entry["bundle"]
        last = {k: ch["raw"][-1] for k, ch in bundle["channels"].items()}
        pt = last["x"]
        if pt["unavailable_reason"] or last["y"]["unavailable_reason"]:
            continue
        key, space = entry["track_id"], entry["space"]
        angle = last["rotation_deg"]
        carry[key, space] = dict(
            track_id=key, space=space, motion_digest=bundle["input_digest"],
            source_frame=pt["source_frame"], effective_pts=pt["effective_pts"],
            anchor_frame=pt["anchor_frame"], oriented=last["width"]["measurement_basis"] == "directed_edge",
            scale_x=last["scale_x"]["reference_extent"], scale_y=last["scale_y"]["reference_extent"],
            rotation_deg=angle["value"] if angle["unavailable_reason"] is None else None)
    return carry


def _coverage(layers, rows):
    """Fit error excludes direct raw fallback. Unavailable slots stay in the denominator."""
    for j, entry in enumerate(layers["layers"]):
        channels = {}
        for axis, track in entry["bundle"]["channels"].items():
            misses, fallback, errors, candidates = Counter(), 0, [], 0
            levels = Counter()
            for row, pt in zip(rows, track["raw"], strict=True):
                view = row["layers"][j]
                value = view["values"][axis]
                if value is None:
                    misses[pt["unavailable_reason"]] += 1
                    continue
                levels[view["identity_level"] or "unclassified"] += 1
                if (view["identity_level"]=="candidate" or view["seed_basis"]=="auto_candidate"
                        or view["identity_status"] in ("partial_candidate", "reassociated_candidate")):
                    candidates += 1
                if view["status"][axis] == "raw_fallback":
                    fallback += 1
                else:
                    errors.append(abs(value - pt["value"]))
            count = len(errors) + fallback
            not_applicable = misses["not_applicable"]
            channels[axis] = dict(
                slots=len(rows), available=count, unknown=sum(misses.values())-not_applicable,
                not_applicable=not_applicable, identity_candidate_slots=candidates,
                available_identity_levels=dict(levels),
                unavailable_reasons=dict(misses), coverage=count / len(rows),
                raw_fallback=fallback, curve_samples=len(errors),
                curve_rmse=math.sqrt(math.fsum(v*v for v in errors) / len(errors)) if errors else None,
                curve_max_error=max(errors, default=None))
        yield dict(layer_id=entry["layer_id"], track_id=entry["track_id"],
                   space=entry["space"], channels=channels)


def _parent_key(motion, segment):
    for field in _PARENT:
        _require(_text(segment[field]) and re.fullmatch("[0-9a-f]{64}", segment[field]),
                 "Invalid parent receipt: " + field)
    return digest([{k: motion[k] for k in _SOURCE},
                   {k: segment[k] for k in (*_PARENT, "parent_selection")}])


def _proof(packet, previous):
    motion = packet["motion"]
    seg = motion["segment"]
    return dict(schema_version=SCHEMA, algorithm_version=VERSION,
                ordinal=seg["ordinal"], final=seg["final"], previous_digest=previous,
                core=[motion["start_frame"], motion["end_frame_exclusive"]],
                parent_digest=_parent_key(motion, seg),
                **{k+"_digest": digest(packet[k]) for k in _PARTS})


def _compile(motion, meta, wanted, carry, cancel):
    instances = _instances(motion)
    requested = wanted if wanted is not None else _automatic(instances, "screen")
    active, pending = [], []
    for spec in (_specs(requested) if requested else ()):
        instance = instances.get(spec["track_id"])
        if instance is None:
            pending.append(dict(**spec, reason="no_observation_in_core"))
        else:
            instance["layer_ids"].append(spec["layer_id"])
            active.append(spec)
    layers = _fit_layers(motion, meta, active, carry, cancel)
    check_cancel(cancel, "layers05")
    rows = replay_layers(layers, motion=motion)
    return dict(schema_version=SCHEMA, algorithm_version=VERSION, motion=motion,
                layers=layers, replay=rows, instances=list(instances.values()),
                coverage=list(_coverage(layers, rows)), pending_layers=pending)


def _checked(motions, cancel):
    """Verify ordered 04 provenance including the complete 01 index in constant space."""
    previous = parent_key = cursor = last_tick = None
    index, done = sha256(b"["), False
    check_cancel(cancel, "layers05")
    for i, motion in enumerate(motions):
        check_cancel(cancel, "layers05")
        _require(not done, "Unexpected 04 data after final core")
        try:
            meta, refs = _source(motion)
            seg = motion["segment"]
            _require(seg["schema_version"] == "c04.segment.1" and
                     seg["core"] == [motion["start_frame"], motion["end_frame_exclusive"]] and
                     seg["frames_digest"] == digest(motion["frames"]) and
                     seg["events_digest"] == digest(motion["events"]) and
                     len(refs) <= 384 and motion["result_digest"] == seg["parent_result_digest"] and
                     motion["binding_digest"] == digest([seg, motion["pixel_digest"], motion["index_digest"]]),
                     "Invalid 04 core receipt")
            key = _parent_key(motion, seg)
            parent = seg["parent_selection"]
            if i == 0:
                parent_key, cursor = key, parent["start_frame"]
            _require(key == parent_key and _frame(seg["ordinal"]) and seg["ordinal"] == i
                     and seg["previous_digest"] == previous and motion["start_frame"] == cursor,
                     "Changed source, clock, version or predecessor")
            cursor = motion["end_frame_exclusive"]
            done = cursor == parent["end_frame"]
            _require(seg["final"] is done and seg["receipt_status"] ==
                     ("complete" if done else "pending_global_check"), "Incorrect final core marker")
            now = tick(refs[0]["effective_pts"])
            if last_tick is not None:
                _require(now >= last_tick and motion["frames"][0]["repeated_time"] == (now == last_tick),
                         "Invalid presentation time across cores")
                index.update(b",")
            # engine.common.serialization.digest(refs) uses this canonical JSON array.
            index.update(json.dumps(refs, ensure_ascii=False, allow_nan=False, sort_keys=True,
                                    separators=(",", ":")).encode("utf8")[1:-1])
            if done:
                index.update(b"]")
                _require(index.hexdigest() == seg["parent_index_digest"], "Wrong complete 01 index")
            last_tick = tick(refs[-1]["effective_pts"])
            previous = meta["input_digest"]
        except (KeyError, TypeError, IndexError) as exc:
            raise ValueError("Incomplete 04 core or parent provenance") from exc
        yield motion, meta
        del motion, meta, refs, seg, parent
        check_cancel(cancel, "layers05")
    _require(done, "Empty or incomplete 04 core sequence")


def iter_layers(motions, layers=None, *, cancel=None):
    """Yield fitted and validated JSON-safe packets for bounded 04 motion cores.

    Consume to exhaustion before committing a run. Store the last proof_digest
    independently. A caller must also validate 04's own terminal receipt.
    """
    wanted = None if layers is None else list(_specs(layers))
    carry, previous = {}, None
    for motion, meta in _checked(motions, cancel):
        packet = _compile(motion, meta, wanted, carry, cancel)
        carry = _next_state(packet["layers"])
        packet["proof"] = _proof(packet, previous)
        previous = packet["proof_digest"] = digest(packet["proof"])
        check_cancel(cancel, "layers05")
        yield packet
        del packet, motion, meta


def verify_layer_segments(packets, expected_digest, *, cancel=None):
    """Check a saved packet stream against its separately held final proof digest."""
    previous, done = None, False
    for ordinal, packet in enumerate(packets):
        check_cancel(cancel, "layers05")
        proof = _proof(packet, previous)
        _require(not done and packet["schema_version"] == SCHEMA and packet["algorithm_version"] == VERSION
                 and proof["ordinal"] == ordinal and digest(proof) == packet["proof_digest"] == digest(packet["proof"]),
                 "Changed layer packet or order")
        done, previous = proof["final"], packet["proof_digest"]
    _require(done and previous == expected_digest, "Incomplete or different layer packet stream")
    return True
