"""Cut-time measures on the half-open display clock, independent of pixels."""
from bisect import bisect_left
from fractions import Fraction
from math import ceil

import numpy as np

from .clock import check, integer, ratio
from .editast import _Settings, _split_pacing


def density(ticks, length, step, width):
    """All offsets in ticks, including fractional window edges and a tail."""
    if length is None or length <= 0:
        return []
    check(step > 0 and width >= step, "invalid window")
    check(length / step <= 100_000, "window count exceeds small-run limit")
    rows = []
    left = Fraction(0)
    while left < length:
        right = min(left+width, length)
        count = bisect_left(ticks, right) - bisect_left(ticks, left)
        rows.append((left, right, count))
        if right == length:
            break
        left += step
    return rows


def sections(clip, offsets):
    # Only the selected, unchanged upstream kernel runs here. Differences
    # are computed in int64 relative ticks, never in absolute float seconds.
    n = len(clip.shots)
    if offsets[-1] is None:
        return dict(status="unknown", reason="missing_exclusive_tick", items=[])
    if any(b == a for a,b in zip(offsets, offsets[1:])):
        return dict(status="unknown", reason="zero_duration_shot", items=[])
    if n > 512 or offsets[-1] > np.iinfo(np.int64).max:
        return dict(status="unknown", reason="outside_small_run_limits", items=[])
    # Integral cut times allow us to round the lower duration limit upward.
    cfg = _Settings(min_section_duration=ceil(2 / clip.tb))
    split = _split_pacing(np.array(offsets, dtype=np.int64), 0, n, cfg)
    bounds = [0, *split, n]
    parts = []
    means = [Fraction(offsets[b]-offsets[a], b-a) for a,b in zip(bounds,bounds[1:])]
    for i, (a,b) in enumerate(zip(bounds,bounds[1:])):
        neighbors = means[max(0,i-1):i] + means[i+1:i+2]
        if not neighbors:
            pace = "unclassified"
        elif all(means[i] < v for v in neighbors):
            pace = "faster"
        elif all(means[i] > v for v in neighbors):
            pace = "slower"
        else:
            pace = "intermediate"
        span = clip.interval(clip.shots[a].start, clip.shots[b-1].end)
        parts.append({**span, "first_shot_id":clip.shot_ids[a], "shot_count":b-a,
                      "pace":pace, "mean_shot_us":round(means[i]*clip.tb*1_000_000)})
    return dict(status="ok" if split else "unknown", items=parts,
                reason=None if split else "no_supported_pace_change",
                method="editast_split_pacing", ratio=cfg.pacing_ratio, min_shots=3, min_duration_us=2_000_000)


def pacing(clip, *, target_duration_us=None):
    if target_duration_us is not None:
        target_duration_us = integer(target_duration_us)
        check(target_duration_us > 0, "target duration must be positive")
    first = clip.tick(clip.span.start)
    offsets = [clip.tick(s.start)-first for s in clip.shots]
    total = None if clip.end_tick is None else clip.end_tick-first
    offsets.append(total)
    cuts = offsets[1:-1]
    time_count = bisect_left(cuts, total) if total is not None else None
    duration = total * clip.tb if total else None
    shots = []
    for i, span in enumerate(clip.shots):
        a,b = offsets[i:i+2]
        before, after = (Fraction(v,total) if total else None for v in (a,b))
        record = clip.interval(span.start, span.end)
        record.update(shot_id=clip.shot_ids[i], duration_ticks=None if b is None else b-a,
                      normalized_start=ratio(before), normalized_end=ratio(after),
                      duration_share=ratio(after-before) if total else None)
        if target_duration_us and total:
            record["relative_target_us"] = [round(before*target_duration_us),round(after*target_duration_us)]
        shots.append(record)

    bins = []
    for a,b,count in density(cuts,total,Fraction(1,2)/clip.tb,1/clip.tb):
        bins.append(dict(start_tick_offset=ratio(a), end_tick_offset_exclusive=ratio(b),
                         start_us=round(clip.us(first+a)), end_us=round(clip.us(first+b)),
                         count=count, cuts_per_second=float(count/((b-a)*clip.tb))))
    note = None if total else ("zero_duration" if total == 0 else "missing_exclusive_tick")
    return dict(status="ok" if duration else "unknown", reason=note,
                shot_count=len(shots), internal_cut_count=len(cuts), shots=shots,
                time_domain_cut_count=time_count,
                cuts_per_minute=float(time_count*60/duration) if duration else None,
                window_us=1_000_000, step_us=500_000, density=bins,
                origin="first_selected_display", target_duration_us=target_duration_us,
                sections=sections(clip,offsets))
