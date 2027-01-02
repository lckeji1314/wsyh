"""Group the existing C05 bundles without resampling, rendering or decoding.

The input must be a bound motion04.analyze report from a trusted caller. Its
clock can be checked here. Only 04 sees the source pixels and original 01/02/03
reports. Their receipt hashes are carried through and compared, not regenerated.
"""
from copy import deepcopy
from fractions import Fraction
import math
import re

from engine.common.errors import check_cancel
from engine.common.serialization import digest, wire_tick
from easing05 import VERSION as CURVE_VERSION
from easing05.fit import tick
from easing05.multichannel import CHANNELS, fit_channels, replay_channels
from motion04.exchange import PIN


SCHEMA = "c05.layers.1"
VERSION = "05.layers.1.2"
_FRAME_EXTRA = {"repeated_time", "camera_status", "frame_excluded", "camera_reason",
                "pair_status", "observations", "geometry_candidates", "review_required"}
_CLOCK = ("source_frame", "clip_frame", "time_base", "pts", "effective_pts", "timestamp_source")
_COMMON = ("source_id", "stream_index", "time_base", "selection", "start_frame",
           "end_frame_exclusive", "display_size", "source_version", "source_versions",
           "binding_digest", "index_digest", "pixel_digest", "result_digest", "evidence_status")
_INFO = ("layer_id", "track_id", "space", "pivot_uv")


def _require(ok, detail):
    if not ok:
        raise ValueError(detail)


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _frame(value):
    return type(value) is int and value >= 0


def _clock(motion):
    lo, hi = motion["start_frame"], motion["end_frame_exclusive"]
    selection = motion["selection"]
    _require(_frame(lo) and _frame(hi) and lo < hi and len(motion["frames"]) == hi-lo
             and _frame(selection["start_frame"]) and _frame(selection["end_frame"])
             and (lo, hi) == (selection["start_frame"], selection["end_frame"]),
             "Selection is inconsistent with the reported frame span")
    parent = motion["segment"]["parent_selection"] if "segment" in motion else selection
    origin = parent["start_frame"]
    _require(_frame(origin) and _frame(parent["end_frame"]) and origin <= lo < hi <= parent["end_frame"],
             "Selection outside parent")
    refs, previous = [], None
    for j, row in enumerate(motion["frames"]):
        ref = {k: v for k, v in row.items() if k not in _FRAME_EXTRA}
        _require(_frame(ref["source_frame"]) and ref["source_frame"] == lo+j
                 and _frame(ref["clip_frame"]) and ref["clip_frame"] == lo+j-origin
                 and ref["time_base"] == motion["time_base"] and _text(ref["timestamp_source"]),
                 "Wrong frame order or clock")
        now = tick(ref["effective_pts"])
        pts = ref["pts"]
        _require(ref["effective_pts"] == wire_tick(now)
                 and (pts is None or pts == wire_tick(tick(pts)))
                 and ((ref["timestamp_source"]=="pts" and pts == ref["effective_pts"])
                      or (ref["timestamp_source"]=="best_effort" and pts is None
                          and ref.get("best_effort")==ref["effective_pts"])
                      or (ref["timestamp_source"]=="previous_duration" and pts is None
                          and ref.get("best_effort") is None))
                 and type(row["repeated_time"]) is bool and type(row["frame_excluded"]) is bool
                 and (previous is None or (now >= previous and row["repeated_time"] == (now == previous))),
                 "Invalid presentation time")
        refs.append(ref)
        previous = now
    _require(digest(refs) == motion["index_digest"], "04 frame index does not match the bound 01 index")
    return refs


def _source(motion):
    try:
        _require(isinstance(motion, dict) and motion.get("schema_version") == "1.0"
                 and motion.get("evidence_status") == "bound", "Expected a bound 04 report")
        versions = motion["source_versions"]
        _require(versions["implementation"] == PIN and versions["algorithm"] == "01.15"
                 and versions["engine"] == motion["engine_version"] == "0.1.3"
                 and versions["schema"] == "1.0" and _text(motion["algorithm_version"])
                 and _text(motion["source_version"])
                 and all(_text(motion["upstream_versions"][k]) for k in ("transitions", "camera")),
                 "Missing or unsupported upstream versions")
        for key in ("source_id", "input_digest", "binding_digest", "index_digest",
                    "pixel_digest", "result_digest"):
            _require(_text(motion[key]) and re.fullmatch("[a-f0-9]{64}", motion[key]),
                     "Invalid 04 source or receipt: " + key)
        _require(_frame(motion["stream_index"]) and Fraction(motion["time_base"]) > 0
                 and len(motion["display_size"]) == 2
                 and all(_frame(n) and n > 0 for n in motion["display_size"])
                 and motion["axes"] == "x_right_y_down_clockwise_positive"
                 and motion["coordinate_space"] == "display_xywh", "Unsupported 04 geometry")
        refs = _clock(motion)
        meta = {k: deepcopy(motion[k]) for k in _COMMON}
        meta.update(schema_version=SCHEMA, algorithm_version=VERSION,
                    curve_algorithm_version=CURVE_VERSION, input_algorithm=motion["algorithm_version"],
                    input_digest=digest(motion), motion_input_digest=motion["input_digest"],
                    upstream_versions=deepcopy(motion["upstream_versions"]),
                    coordinate_space="display_xy_right_down_cw", position="center_xy",
                    pivot_convention="local_uv_from_top_left_before_clockwise_rotation")
        if "segment" in motion:
            meta.update(segment=deepcopy(motion["segment"]))
        return meta, refs
    except (KeyError, TypeError, ZeroDivisionError, OverflowError) as exc:
        raise ValueError("Incomplete or malformed 04 source") from exc


def _specs(layers):
    _require(isinstance(layers, (list, tuple)) and 0<len(layers)<=32, "Supply 1 to 32 layers")
    seen = set()
    for layer in layers:
        _require(isinstance(layer, dict) and set(layer).issubset(_INFO)
                 and _text(layer.get("layer_id")) and layer["layer_id"] not in seen
                 and _text(layer.get("track_id")) and layer.get("space") in ("screen", "stabilized"),
                 "Invalid or duplicate layer identity")
        seen.add(layer["layer_id"])
        uv = layer.get("pivot_uv", [0.5, 0.5])
        _require(isinstance(uv, (list, tuple)) and len(uv) == 2
                 and all(type(n) in (int, float) and math.isfinite(n) for n in uv),
                 "Expected two finite local pivot ratios")
        yield dict(layer_id=layer["layer_id"], track_id=layer["track_id"],
                   space=layer["space"], pivot_uv=list(uv))


def fit_layers(motion, layers, *, cancel=None):
    """Fit each (track_id, space) once. Independent layer IDs can share a track."""
    check_cancel(cancel, "layers05")
    meta, _ = _source(motion)
    specs = list(_specs(layers))
    return _fit_layers(motion, meta, specs, {}, cancel)


def _fit_layers(motion, meta, specs, carry, cancel):
    cache, entries = {}, []
    for spec in specs:
        check_cancel(cancel, "layers05")
        key = spec["track_id"], spec["space"]
        if key not in cache:
            cache[key] = fit_channels(motion, *key, cancel=cancel, _carry=carry.get(key))
        entry = dict(**spec, bundle=deepcopy(cache[key]))
        entry["identity_digest"] = digest(entry)
        entries.append(entry)
    return dict(**meta, layers=entries, layers_digest=digest([e["identity_digest"] for e in entries]))


def _validated_replay(entry, spec, meta, motion):
    bundle = entry["bundle"]
    _require(digest(dict(**spec, bundle=bundle)) == entry["identity_digest"],
             "Layer binding, pivot or bundle changed")
    expected = {k: meta[k] for k in (*_COMMON, "input_digest", "input_algorithm")}
    expected.update(track_id=spec["track_id"], space=spec["space"], algorithm_version=CURVE_VERSION)
    _require(bundle["coordinate_space"] == meta["coordinate_space"]
             and set(bundle["channels"]) == set(CHANNELS), "Incorrect channel set or axes")
    for packet in (bundle, *bundle["channels"].values()):
        _require(all(packet[k] == v for k, v in expected.items()), "Track or provenance mismatch")
    # Validate the raw observations inside replay_channels so that E's
    # single-bundle entry point enforces the same identity and gap checks.
    return replay_channels(bundle, motion=motion)


def _pivot(spec, sample, obs):
    values = sample["values"]
    x, y = values["x"], values["y"]
    if x is None or y is None:
        return None, "missing_position"
    u, v = spec["pivot_uv"]
    if (u, v) == (0.5, 0.5):
        return [x, y], "center"
    w, h, angle = (values[k] for k in ("width", "height", "rotation_deg"))
    if (w is None or h is None or angle is None or min(w, h) <= 0
            or any(sample["basis"][k] != "directed_edge" for k in ("width", "height"))):
        return None, "missing_directed_geometry"
    # Do not imply that a mirrored, sheared or projective quad is a rotated rectangle.
    q = obs["screen_corners_xy"] if spec["space"] == "screen" else obs["stabilized"]["corners_xy"]
    a, b, c, d = q
    p, r = b[0]-a[0], b[1]-a[1]
    s, t = d[0]-a[0], d[1]-a[1]
    if (p*t-r*s <= 0 or abs(p*s+r*t) > 1e-6*math.hypot(p, r)*math.hypot(s, t)
            or math.dist(c, (b[0]+s, b[1]+t)) > 1e-6*max(w, h)):
        return None, "non_rectangular_projection"
    theta = math.radians(angle)
    dx, dy = (u-0.5)*w, (v-0.5)*h
    point = [x+dx*math.cos(theta)-dy*math.sin(theta), y+dx*math.sin(theta)+dy*math.cos(theta)]
    _require(all(math.isfinite(z) for z in point), "Non-finite pivot")
    return point, "directed_rectangle"


def replay_layers(result, *, motion):
    """Return one row per original 01 slot. pts_seconds is an exact rational string."""
    meta, refs = _source(motion)
    try:
        _require(digest({k: result[k] for k in meta}) == digest(meta), "Different motion or layer source")
        entries = result["layers"]
        _require(digest([e["identity_digest"] for e in entries]) == result["layers_digest"],
                 "Layer order or membership changed")
        specs = [] if not entries and "segment" in motion else _specs(
            [{k: e[k] for k in _INFO} for e in entries])
        unit = Fraction(meta["time_base"])
        rows = []
        for ref, frame in zip(refs, motion["frames"], strict=True):
            seconds = str(tick(ref["pts"])*unit) if ref["timestamp_source"] == "pts" else None
            rows.append(dict(**ref, pts_seconds=seconds, repeated_time=frame["repeated_time"],
                             frame_excluded=frame["frame_excluded"], pair_status=frame["pair_status"],
                             layers=[]))
            if "review_required" in frame:
                rows[-1]["review_required"] = deepcopy(frame["review_required"])
        for spec, entry in zip(specs, entries, strict=True):
            samples_at_pts = _validated_replay(entry, spec, meta, motion)
            for row, sample, frame in zip(rows, samples_at_pts, motion["frames"], strict=True):
                _require(all(sample[k] == row[k] for k in (*_CLOCK[:1], *_CLOCK[3:])),
                         "Layer clock differs from 01")
                obs = next((o for o in frame["observations"] if o["track_id"] == spec["track_id"]), {})
                pivot, basis = _pivot(spec, sample, obs)
                row["layers"].append(dict(**spec, anchor_frame=sample["anchor_frame"],
                                          values=sample["values"], status=sample["status"],
                                          basis=sample["basis"], pivot_xy=pivot, pivot_basis=basis,
                                          identity_status=obs.get("identity_status", "unknown"),
                                          identity_level=sample["identity_level"],
                                          seed_basis=sample["seed_basis"],
                                          region_status=obs.get("region_status", "unknown")))
        return rows
    except (KeyError, IndexError, TypeError, ZeroDivisionError, OverflowError) as exc:
        raise ValueError("Incomplete or malformed layer bundle") from exc
