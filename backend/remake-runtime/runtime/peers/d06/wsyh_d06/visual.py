"""Single-pass display-frame evidence. No decoder, tracking or sound input."""
from dataclasses import dataclass
from fractions import Fraction

import numpy as np

from .clock import check, integer, optional


@dataclass(frozen=True, slots=True)
class Pixels:
    source_frame: int
    pts: int | str | None
    bgr: np.ndarray | None


def exclusions(clip, result, transitions):
    """Tail-frame barriers. A transition sidecar can add but never remove one."""
    reasons = {}
    def mark(k, why):
        if clip.span.start < k < clip.span.end:
            reasons.setdefault(k, set()).add(why)
    hard = set(map(integer, result["hard_cuts"]))
    for b in map(integer, result["cuts"]):
        mark(b, "hard_cut" if b in hard else "shot_boundary")
    if transitions is not None:
        clip.matches(transitions)
        if transitions["schema_version"] == "draft-02.1":
            lo,hi = clip.span.start,clip.span.end
            check(transitions["source_range"] == [lo,hi], "wrong transition window")
            check([integer(k) for k in transitions["break_frames"]] == list(map(integer,result["cuts"])),
                  "wrong transition cut inventory")
            axes = transitions["coordinates"]
            check([axes[t] for t in ("space","x","y","rotation")] ==
                  ["display_pixels","right","down","clockwise"], "wrong transition coordinates")
            # Discovery hints are not edits. Only the mandatory top-level
            # masks participate. Protect both neighbours of excluded pixels.
            for name, extra in (("exclude_frames",1), ("exclude_pair_end_frames",0)):
                check(isinstance(transitions[name],list), "missing top-level mask")
                for region in transitions[name]:
                    check(isinstance(region,list) and len(region)==2, "invalid exclusion")
                    a,b = map(integer,region)
                    check(lo <= a < b <= hi, "exclusion outside selected frames")
                    for tail in range(max(lo+1,a), min(b+extra,hi)):
                        mark(tail,"transition_mask")
            return reasons
        check(transitions["schema_version"] == "d06.transition_input.v1", "unknown transition schema")
        for t in transitions["transitions"]:
            if t["type"] == "hard":
                b = integer(t["boundary_frame"])
                check(0 < b < integer(result["timeline"]["frames"]), "invalid hard transition")
                mark(b, "hard_cut")
            elif t["type"] == "gradual":
                s,e = integer(t["start_frame"]), integer(t["end_frame_exclusive"])
                check(0 <= s < e <= integer(result["timeline"]["frames"]), "invalid gradual transition")
                for tail in range(max(s,clip.span.start+1),min(e+1,clip.span.end)):
                    mark(tail, "gradual")
            else:
                raise ValueError("unmapped transition type")
    return reasons


def pixels_ok(image, shape):
    check(isinstance(image, np.ndarray) and image.dtype == np.uint8 and image.ndim == 3
          and image.shape[2] == 3 and 0 < min(image.shape[:2]) and max(image.shape[:2]) <= 768,
          "need 01 display-corrected uint8 BGR analysis pixels, max edge 768")
    check(shape is None or image.shape == shape, "pixel geometry changed")


def compare(previous, current):
    delta = np.subtract(current, previous, dtype=np.int16)
    np.abs(delta, out=delta)
    mad = float(delta.mean()) / 255
    # Reject thin moving edges as a pause even when the global mean is low.
    exact = not delta.any()
    near = mad <= 1 / 255 and float(np.max(delta)) <= 6
    return mad, exact, near


def pause_span(clip, start, end):
    if start is None:
        return None
    first, last = clip.tick(start), clip.tick(end)
    if (last-first) * clip.tb < Fraction(3,10):
        return None
    # Pair activity is supported only up to the start of the final image.
    event = clip.interval(start, end)
    return {**event,"last_observed_frame":end,"classification":"low_activity",
            "editing_freeze":"unknown","confidence":None}


def visual(clip, barrier, frames, cancel):
    motion = {"status":"unknown", "reason":"no_03_04_motion_input", "value":None}
    result = {"status":"unknown", "reason":"missing_pixels", "motion_energy":motion,
              "confidence":None, "unit":"normalized_bgr_mad_per_second",
              "roi":None, "pairs":None, "pauses":None,
              "repeat_count":None, "near_repeat_count":None,
              "frame_pair_count":clip.span.length-1}
    if clip.span.length == 1:
        result.update(status="not_applicable", reason="single_frame")
    if frames is None:
        return result
    from engine.common.errors import check_cancel

    pairs, pauses = [], []
    previous = previous_stamp = shape = anchor = run = None
    valid = repeats = near_repeats = 0
    for stamp, item in zip(clip.stamps, frames, strict=True):
        check_cancel(cancel, "rhythm")
        i = stamp.source_frame
        check(integer(item.source_frame) == i and optional(item.pts) == stamp.pts,
              "pixel identity changed")
        frame = item.bgr
        if frame is not None:
            pixels_ok(frame, shape)
            shape = frame.shape
        if previous_stamp is not None:
            flags = set(barrier.get(i, ()))
            dt = stamp.effective_pts - previous_stamp.effective_pts
            if dt == 0:
                flags.add("duplicate_pts")
            if stamp.pts is None or previous_stamp.pts is None:
                flags.add("estimated_time")
            if frame is None or previous is None:
                flags.add("missing_pixels")
            row = {**clip.interval(i-1,i), "source_frame":i, "pts":stamp.pts, "delta_ticks":dt,
                   "status":"unknown" if flags else "ok", "flags":sorted(flags),
                   "value":None,"mad":None,"exact_repeat":None,"near_repeat":None}
            low = near = False
            if not flags:
                mad, exact, near = compare(previous, frame)
                row.update(mad=mad, value=mad/float(dt*clip.tb),
                           exact_repeat=exact, near_repeat=near and not exact)
                valid += 1
                repeats += int(exact)
                near_repeats += int(near and not exact)
                low = near and (anchor is None or compare(anchor, frame)[2])
            if low and run is None:
                run, anchor = i-1, previous
            elif not low and run is not None:
                span = pause_span(clip,run,i-1)
                if span:
                    pauses.append(span)
                if near:
                    run, anchor = i-1, previous
                else:
                    run = anchor = None
            pairs.append(row)
        # The provider may recycle an array immediately on next().
        previous = None if frame is None else frame.copy()
        previous_stamp = stamp
    if run is not None:
        span = pause_span(clip,run,clip.span.end-1)
        if span:
            pauses.append(span)
    if shape:
        result["roi"] = {"format":"xywh", "coordinates":[0,0,shape[1],shape[0]],
                         "space":"display_analysis_pixels"}
    result.update(pairs=pairs, pauses=pauses if valid else None, valid_pairs=valid,
                  repeat_count=repeats if valid else None,
                  near_repeat_count=near_repeats if valid else None)
    if valid:
        incomplete = any(set(row["flags"]) & {"estimated_time","duplicate_pts","missing_pixels"}
                         for row in pairs)
        result.update(status="partial" if incomplete else "ok",
                      reason="incomplete_pairs" if incomplete else None)
    elif pairs:
        result["reason"] = "no_valid_pairs"
    return result
