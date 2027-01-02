"""Public, side-effect-free D06 entrypoint for one 01 result and index."""
from dataclasses import asdict

from engine.common.errors import check_cancel
from engine.common.serialization import digest

from . import EDITAST, SCHEMA, VERSION
from .clock import check, read_clip, wire
from .pacing import pacing
from .visual import exclusions, visual
from .exchange import check_reports, consume_pixels, motion_curves


def analyze(result, rows, *, pixels=None, pixel_meta=None, transitions=None,
            camera=None, motion=None, receipt=None,
            exclusive_tick=None, target_duration_us=None, cancel=None):
    """Return independent JSON data. Input iterators are consumed once."""
    versions = result["versions"]
    from .exchange import PIN
    check(versions["engine"] == "0.1.3" and versions["algorithm"] == "01.15"
          and versions["schema"] == "1.0" and versions["implementation"] in (PIN,"synthetic_clock_only"),
          "expected 01 baseline 0.1.3/01.15/v1.0 or declared clock fixture")
    check_cancel(cancel, "rhythm")
    rows = tuple(rows)
    clip = read_clip(result, rows, exclusive_tick=exclusive_tick, cancel=cancel)
    context = check_reports(result,rows,clip,transitions,camera,motion,receipt)
    if pixels is not None:
        check(pixel_meta is not None and pixel_meta.get("pixel_format") == "bgr24"
              and pixel_meta.get("display_corrected") is True, "pixel format or geometry not declared")
        clip.matches(pixel_meta)
        pixels = consume_pixels(pixels,clip,context)
    masks = exclusions(clip, result, transitions)
    measured = visual(clip, masks, pixels, cancel)
    cam,subject = motion_curves(clip,masks,camera,motion)
    missing = [key for key,v in (("camera_motion",cam),("subject_motion",subject))
               if v["status"] not in ("measured","not_applicable")]
    if cam["valid_count"] or subject["valid_count"]:
        measured["motion_energy"] = dict(status="partial" if missing else "measured",
            unit="px_per_second", value={"camera_rms":cam["rms"],"subject_rms":subject["rms"]})
    cadence = pacing(clip, target_duration_us=target_duration_us)
    previous = None
    frames = []
    warnings = set()
    for index, stamp in enumerate(clip.stamps):
        if not index % 128:
            check_cancel(cancel, "rhythm")
        repeated = previous == stamp.effective_pts
        if repeated:
            warnings.add("duplicate_pts")
        if stamp.pts is None:
            warnings.add("estimated_time")
        frames.append({**asdict(stamp), "duplicate_pts":repeated,
                       "source_us":round(clip.us(stamp.effective_pts))})
        previous = stamp.effective_pts
    if clip.end_tick is None or clip.end_basis.startswith("estimated"):
        warnings.add(clip.end_basis)
    if not result["timeline"].get("container_origin_known", False):
        warnings.add("unknown_container_origin")
    if transitions is None:
        warnings.add("no_transition_ranges")
    if measured["status"] in ("unknown", "partial"):
        warnings.add(measured["reason"])
    if cadence["reason"]:
        warnings.add(cadence["reason"])
    check_cancel(cancel, "rhythm")
    return wire({
        "schema_version":SCHEMA, "algorithm_version":VERSION,
        "source_id":clip.source_id, "stream_index":clip.stream,
        "time_base":f"{clip.tb.numerator}/{clip.tb.denominator}",
        "source_versions":{k:versions.get(k) for k in ("engine","algorithm","schema","implementation")},
        "editast_commit":EDITAST, "input_result_digest":digest(result),
        "transition_digest":digest(transitions) if transitions is not None else None,
        "transition_version":transitions.get("algorithm_version") if transitions is not None else None,
        "status":"partial" if warnings or missing else "ok",
        "unavailable_inputs":missing, "input_index_digest":digest(rows),
        "display_size_wh":context["display_size_wh"],"original_selection":dict(result["selection"]),
        "e_clock_digest":digest([{k:getattr(stamp,k) for k in (
            "source_frame","pts","effective_pts","timestamp_source","duration_ticks")}
            for stamp in clip.stamps]),
        "evidence_binding":context,
        "frame_clock_digest":digest(wire(frames)),
        "hard_cut_frames":list(result["hard_cuts"]),
        "excluded_transition_frames":transitions["exclude_frames"] if transitions is not None
              and transitions["schema_version"]=="draft-02.1" else
              [[t["start_frame"],t["end_frame_exclusive"]] for t in
               (transitions or {}).get("transitions",[]) if t["type"]=="gradual"],
        "warnings":sorted(warnings), "container_origin_us":clip.origin,
        "end_basis":clip.end_basis, "selection":clip.interval(clip.span.start, clip.span.end),
        "frames":frames, "pacing":cadence, "visual":measured,
        "excluded_transition_tails":[{"source_frame":i,"flags":sorted(tags)}
                                     for i,tags in sorted(masks.items())],
        "time_uncertainty_us":None, "confidence":None,
        "confidence_kind":"uncalibrated", "camera_motion":cam,
        "subject_motion":subject,
        "edited_speed":{"status":"unknown","value":None}
    })
