"""Read-only 01 -> A02 -> B03 -> C04 -> C05 consumer. No decoding or writes."""
from collections import Counter
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import sys

import engine
from engine.common.errors import EngineError, check_cancel
from engine.common.serialization import digest
from .windows import prepare, require

PACKAGES = {"transitions": "a02", "camera03": "camera03", "motion04": "c04", "easing05": "c04"}
_KEYS = ("02", "03", "04", "05")
_LOADED = {}
from guard import BR as _BRANCHES


def sources(count=4, *, layers=False, stream=False):
    """Verify the actual package origins and take a local read-only code inventory."""
    code = {}
    packages = list(PACKAGES.items())[:count]
    if layers:
        packages.append(("layers05", "c04"))
    if stream:
        packages.append(("camera03_r4", "camera03"))
    for package, branch in packages:
        spec = importlib.util.find_spec(package)
        require(spec is not None and spec.origin, "MISSING_" + package.upper())
        folder = Path(spec.origin).resolve().parent
        require(folder == _BRANCHES / branch / package,
                "AMBIGUOUS_" + package.upper())
        paths = list(folder.glob("*.py"))
        if package == "camera03":
            paths.extend((folder / "upstream").glob("*.py"))
            paths.append(folder.parent / "licenses" / "manifest.json")
        for path in sorted(paths):
            require(path.resolve() == path, "UNEXPECTED_BRANCH_LINK")
            key = path.relative_to(folder.parent.parent).as_posix()
            code[key] = sha256(path.read_bytes()).hexdigest()
    return code


def _published(branch, module, name):
    """Only opt into new APIs if the published source inventory still matches."""
    d = _BRANCHES / branch
    path = d / "exchange_v4" / "manifest.json"
    if not path.is_file():
        return False
    m = json.loads(path.read_text(encoding="utf-8-sig"))
    if (m.get("schema_version") != "wsyh.exchange.v4" or
            m.get("status") not in ("partial", "ready") or
            name not in str(m.get("api", {}).get(module, {})) or not m.get("sources")):
        return False
    for key, expected in m["sources"].items():
        target = (d / key).resolve()
        if (not target.is_relative_to(d) or not target.is_file() or
                sha256(target.read_bytes()).hexdigest() != expected):
            return False
    return True


def camera_api(mode="auto"):
    require(mode in ("auto", "legacy", "stream"), "BAD_CAMERA_API")
    if mode != "legacy" and _published("camera03", "03", "observe_windowed"):
        return "stream"
    require(mode != "stream", "UNVERIFIED_CAMERA_STREAM")
    return "legacy"


def _receipt(one, refs, pixels):
    h = sha256()
    for number, image in pixels:
        h.update(f"{number}:{image.shape}:{image.dtype}:".encode("ascii"))
        h.update(image.tobytes())
    return dict(result_digest=digest(one), index_digest=digest(refs), pixel_digest=h.hexdigest())


def _owned(k, core):
    return core[0] <= k < core[1]


def _entry(key, core, data=None, status="measured", code=None, **extra):
    return dict(module=key, status=status, code=code, core=list(core), data=data, **extra)


def _transitions(one, rows, pixels, core, opts):
    from transitions import analyze
    kwargs = dict(discover=opts.get("discover", False), candidates=opts.get("candidates", ()))
    receipt = _receipt(one, rows, pixels)
    a = analyze(one, rows, pixels, binding=receipt, **kwargs)
    require(a["break_frames"] == one["cuts"], "MISSING_01_CUT")
    require(all(any(s <= k < e for s, e in a["exclude_pair_end_frames"]) for k in one["cuts"]),
            "UNPROTECTED_CUT")
    require(all(a[k] == v for k, v in receipt.items()), "A_RECEIPT_MISMATCH")
    hard = [k for k in one["hard_cuts"] if _owned(k, core)]
    classified = {k for e in a["transitions"] if e["origin"] == "01" and e["type"] == "hard"
                  for k in e["boundary_frames"]}
    conflicts = [k for k in hard if k not in classified]
    unknown = [e["center_frame"] for e in a["transitions"]
               if e["type"] == "unknown" and _owned(e["center_frame"], core)]
    partial = bool(conflicts or unknown)
    return _entry("02", core, a, "partial" if partial else "measured",
                  "HARD_CUT_CLASSIFICATION_CONFLICT" if conflicts else
                  "UNKNOWN_TRANSITIONS" if unknown else None,
                  version=a["algorithm_version"], conflicts=conflicts,
                  coverage={"01_hard": len(hard), "02_hard_matched": len(hard)-len(conflicts),
                            "unknown": unknown}, receipt=receipt)


def _camera(one, rows, pixels, a, core, opts, stream):
    if stream:
        from camera03_r4.stream import observe_windowed
        b = observe_windowed(one, rows, pixels, transitions=a, cancel=opts.get("cancel"),
                             core_size=opts.get("camera_core",96), overlap=opts.get("camera_overlap",16))
    else:
        from camera03.pipeline import observe
        b = observe(one, rows, pixels, transitions=a, cancel=opts.get("cancel"))
    require(b["transition_identity"] == "bound" and b["transition_digest"] == digest(a),
            "UNBOUND_CAMERA")
    counts = Counter()
    for r, ref in zip(b["steps"], rows, strict=True):
        k = r["source_frame"]
        require(all(r[t] == ref[t] for t in ("source_frame", "clip_frame", "pts", "effective_pts",
                                             "timestamp_source")), "CAMERA_FRAME_MISMATCH")
        if _owned(k, core):
            counts[r["status"]] += 1
        if r["status"] == "measured":
            require(k not in one["cuts"] and not any(s <= k < e for s,e in a["exclude_pair_end_frames"]),
                    "CAMERA_CROSSES_MASK")
    require(sum(counts.values()) == core[1] - core[0], "MISSING_CAMERA_ROW")
    status = ("partial" if counts["unknown"] else "measured") if counts["measured"] else (
        "unknown" if counts["unknown"] else "not_applicable")
    return _entry("03", core, b, status,
                  {"not_applicable":"NO_ELIGIBLE_CAMERA_PAIRS", "unknown":"NO_RELIABLE_CAMERA_PAIRS",
                   "partial":"UNRESOLVED_CAMERA_PAIRS"}.get(status),
                  version=b["algorithm_version"], coverage=dict(counts),
                  api="camera03_r4.stream.observe_windowed" if stream else "camera03.pipeline.observe")


def _seeds(options, one, records):
    sel = one["selection"]
    requested = options.get("targets")
    if requested is None and options.get("seed") is not None:
        seed = options["seed"]
        if isinstance(seed, dict):
            target = dict(seed)
        else:
            target = dict(roi_xywh=list(seed))
        defaults = dict(track_id="a", source_frame=sel["start_frame"], kind="unknown", method="template")
        requested = [defaults | target]
    if not requested:
        return [], "NO_TARGET_SEED"
    require(isinstance(requested, list) and len(requested) <= 32, "INVALID_TARGET_COUNT")
    for target in requested:
        require(type(target["source_frame"]) is int and
                sel["start_frame"] <= target["source_frame"] < sel["end_frame"], "SEED_OUT_OF_RANGE")
    clip = records["selection"]
    local = [t for t in requested if clip["start_frame"] <= t["source_frame"] < clip["end_frame"]]
    return local, "NO_SEED_IN_WINDOW"


def _motion(one, rows, pixels, clock, selection, targets, a, b, code, core, opts):
    from motion04.exchange import bind
    from motion04.analyze import analyze
    proof = bind(one, rows, pixels, a, b, code)
    request = dict(source_id=one["sha256"], source_version=one["versions"]["implementation"],
                   stream_index=one["media"]["stream_index"], time_base=one["media"]["time_base"],
                   display_size=a["display_size_wh"], analysis_size=a["analysis_size_wh"],
                   targets=targets)
    if "motion_limits" in opts:
        request["motion_limits"] = opts["motion_limits"]
    m = analyze(iter(pixels), clock, selection, request, transitions=a, camera=b,
                binding=proof, cancel=opts.get("cancel"))
    require(m["binding_digest"] == proof["binding_digest"] and m["index_digest"] == digest(rows),
            "MOTION_RECEIPT_MISMATCH")
    counts = Counter()
    per_target = {t["track_id"]: Counter() for t in targets}
    for row in m["frames"]:
        k = row["source_frame"]
        if k in one["cuts"]:
            require(row["pair_status"] == "excluded", "MOTION_CROSSES_CUT")
        if any(s <= k < e for s, e in a["exclude_pair_end_frames"]):
            require(row["pair_status"] == "excluded", "MOTION_CROSSES_PAIR_MASK")
        if any(s <= k < e for s, e in a["exclude_frames"]):
            require(row["frame_excluded"], "MOTION_DROPPED_MASK")
        for obs in row["observations"]:
            if row["pair_status"] == "excluded":
                require(obs["screen_velocity_px_s"] is None and obs["stabilized_velocity_px_s"] is None,
                        "MOTION_VELOCITY_ON_MASK")
            seed = next(t["source_frame"] for t in targets
                        if t["track_id"] == obs["track_id"].split("@")[0])
            if obs["screen_center_xy"] is not None:
                require(not any(seed < cut <= k for cut in one["cuts"]), "REUSED_ID_AFTER_CUT")
                require(not row["frame_excluded"], "MOTION_ON_MASKED_FRAME")
                if _owned(k, core):
                    counts["seed" if k == seed else "located"] += 1
                    per_target[obs["track_id"].split("@")[0]][obs["identity_status"]] += 1
        if _owned(k, core):
            counts["frames_with_location"] += int(any(o["screen_center_xy"] is not None
                                                    for o in row["observations"]))
            counts["excluded_frames"] += int(row["frame_excluded"])
    counts["core_frames"] = core[1] - core[0]
    counts["unlocated_frames"] = counts["core_frames"] - counts["frames_with_location"] - counts["excluded_frames"]
    status = "unknown" if not counts["located"] else "partial" if counts["unlocated_frames"] else "measured"
    return _entry("04", core, m, status, {"unknown":"NO_TRACKED_POSITION", "partial":"TRACK_GAPS"}.get(status),
                  version=m["algorithm_version"], c_binding=proof, request=request, coverage=dict(counts),
                  identity_states={t:dict(hist) for t,hist in per_target.items()})


def _curves(motion, core, opts):
    from easing05 import VERSION
    from easing05.multichannel import fit_channels, replay_channels
    ids = sorted({obs["track_id"] for r in motion["frames"] for obs in r["observations"]})
    reports, coverage = {}, {}
    modeled, raw = 0, 0
    for track in ids:
        reports[track], coverage[track] = {}, {}
        for space in ("screen", "stabilized"):
            bundle = fit_channels(motion, track, space, cancel=opts.get("cancel"))
            replay = replay_channels(bundle, motion=motion)
            reports[track][space] = bundle
            coverage[track][space] = {name:dict(Counter(r["status"][name] for r in replay
                                      if _owned(r["source_frame"], core))) for name in bundle["channels"]}
            for point in replay:
                if _owned(point["source_frame"], core) and point["values"]["x"] is not None:
                    if point["status"]["x"] == "raw_fallback":
                        raw += 1
                    else:
                        modeled += 1
    unknown = sum(hist.get("unknown", 0) for spaces in coverage.values()
                  for channels in spaces.values() for hist in channels.values())
    status = ("partial" if unknown else "measured") if modeled else "partial" if raw else "unknown"
    code = "CHANNEL_GAPS" if unknown and modeled else (
        "NO_REPLAY" if status == "unknown" else "RAW_FALLBACK_ONLY" if raw and not modeled else None)
    result = _entry("05", core, reports, status, code, version=VERSION, coverage=coverage)
    if opts.get("layers") is not None:
        from layers05 import fit_layers, replay_layers
        specs = opts["layers"]
        require(isinstance(specs, list) and 0 < len(specs) <= 32 and
                all(layer["track_id"] in reports for layer in specs), "INVALID_LAYER_TRACKS")
        layers = fit_layers(motion, specs, cancel=opts.get("cancel"))
        for layer in layers["layers"]:
            original = reports[layer["track_id"]][layer["space"]]
            require(digest(original) == digest(layer["bundle"]), "LAYER_CURVE_MISMATCH")
        replay = replay_layers(layers, motion=motion)
        result.update(layers=layers, layer_replay=replay)
    return result


def measure(one: dict, refs: list[dict], images: list, core: tuple[int, int],
            modules: set[str], options: dict) -> dict:
    """Inputs must come from one immutable decoding session. Return prerequisites too."""
    requested = set(modules).intersection(_KEYS)
    if not requested:
        return {}
    keys = _KEYS[:1 + max(_KEYS.index(k) for k in requested)]
    out = {}
    layers = "05" in keys and options.get("layers") is not None
    cancel = options.get("cancel")
    key = "02"
    try:
        require(sys.dont_write_bytecode, "RUN_WITH_B")
        check_cancel(cancel, "vision")
        records, rows, clock, selection = prepare(one, refs, images, core, options)
        pixels = tuple((r["source_frame"], im) for r, im in zip(rows, images, strict=True))
        mode = options.get("camera_api", "legacy")
        stream = "03" in keys and camera_api(mode) == "stream"
        if layers:
            require(_published("c04", "05", "fit_layers"), "UNVERIFIED_C05_LAYERS")
        code = sources(len(keys), layers=layers, stream=stream)
        require(all(_LOADED.get(k, sha) == sha for k, sha in code.items()), "SOURCE_CHANGED_RESTART")
        _LOADED.update(code)
        out["02"] = _transitions(records, rows, pixels, core, options)
        a = out["02"]["data"]
        if "03" in keys:
            key = "03"
            check_cancel(cancel, "camera03")
            out[key] = _camera(records, rows, pixels, a, core, options, stream)
        if "04" in keys:
            key = "04"
            targets, missing = _seeds(options, one, records)
            if not targets:
                for k in keys[2:]:
                    out[k] = _entry(k, core, status="unknown", code=missing)
            else:
                out[key] = _motion(records, rows, pixels, clock, selection, targets, a,
                                   out["03"]["data"], code, core, options)
                if "05" in keys:
                    key = "05"
                    out[key] = _curves(out["04"]["data"], core, options)
        check_cancel(cancel, "vision")
        require(sources(len(keys), layers=layers, stream=stream) == code, "SOURCE_CHANGED_RESTART")
    except (EngineError, ValueError, KeyError, IndexError, TypeError, ImportError) as exc:
        if getattr(exc, "code", None) in ("CANCELLED", "TIMEOUT") or str(exc) == "SOURCE_CHANGED_RESTART":
            raise
        reason = getattr(exc, "code", None) or (str(exc) if isinstance(exc, ValueError)
                  and str(exc).replace("_", "").isalnum() and str(exc).isupper() else "INVALID_" + key)
        out[key] = _entry(key, core, status="error", code=reason, detail=str(exc)[:160])
        for k in keys:
            out.setdefault(k, _entry(k, core, status="unknown", code="MISSING_UPSTREAM_" + key))
    return out

