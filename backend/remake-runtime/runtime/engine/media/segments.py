"""Independent, overlapping decoder and detector runs on one presentation index."""
from __future__ import annotations

from collections import Counter
from contextlib import closing
from fractions import Fraction

from .. import detection, media
from ..detection.detector import SequenceReview
from ..common.errors import EngineError, check_cancel
from ..common.intervals import Span
from ..common.timebase import MediaClock, Selection
from ._decode import SeekAttempt

# Include both the local decision neighborhood and competing gradual proposals.
_CONTEXT_FRAMES = 120
_CONTEXT_US = 4_500_000
_CONTEXT_SAMPLES = 100
_SEAM_RADIUS = 2


def _ms(clock, i):
    # Match the full detector's input precision. Only wire timestamps are rounded.
    return float(clock.us(i) / 1000)


def segment_spans(clock: MediaClock, selection: Selection, seconds: float):
    """Yield nonempty presentation spans anchored to the exact clip origin.

    Skip empty buckets in one jump, even across a long VFR timestamp gap.
    """
    try:
        width = Fraction(str(seconds)) * 1_000_000
    except (ValueError, ZeroDivisionError) as exc:
        raise ValueError("segment_seconds must be finite and nonnegative") from exc
    if width < 0:
        raise ValueError("segment_seconds must be finite and nonnegative")
    if not width:
        yield selection.frames
        return
    start, stop = selection.frames.start, selection.frames.end
    while start < stop:
        bucket = (clock.us(start) - selection.origin_us) // width
        right = selection.origin_us + (bucket + 1) * width
        end = min(stop, clock.lower_bound(right))
        yield Span(start, end)
        start = end


def _limit(clock, anchor, edge, step, mode, cancel):
    """Outer inclusive frame, clipped only at the actual selection edge."""
    if abs(edge - anchor) <= _CONTEXT_FRAMES:
        return edge
    target = clock.us(anchor) + step * _CONTEXT_US
    if mode == "d2":
        from ..detection.temporal import sample_bucket
        previous = sample_bucket(_ms(clock, anchor))
        # Exclude the partial buckets at both ends of this neighborhood.
        remaining = _CONTEXT_SAMPLES + 1
    else:
        remaining = 0
    for i in range(anchor + step, edge, step):
        if i % 512 == 0:
            check_cancel(cancel, "detect")
        if remaining:
            current = sample_bucket(_ms(clock, i))
            if current != previous:
                remaining -= 1
                previous = current
        if remaining or abs(i - anchor) < _CONTEXT_FRAMES or step * (clock.us(i) - target) < 0:
            continue
        # A left trim at the second frame of a 30 Hz bin must not change even
        # the warm-up sample. Keep scanning to the first frame in that bin.
        if (step < 0 and mode == "d2"
                and sample_bucket(_ms(clock, i - 1)) == sample_bucket(_ms(clock, i))):
            continue
        return i
    return edge


def _run(path, meta, clock, core, window, mode, long_edge, cancel, on_core_frame, seek):
    """One independent window and detector, including a verified end of stream."""
    complete = False

    def inputs():
        nonlocal complete
        expected = window.start
        with closing(media.iter_frames(path, meta, clock.index, start=window.start,
                                       end=window.end, long_edge=long_edge, cancel=cancel,
                                       seek=seek)) as pixels:
            for i, image in pixels:
                check_cancel(cancel, "detect")
                if i != expected or i >= window.end:
                    raise EngineError("FRAME_MISMATCH", "分段帧号不连续或越界", stage="detect",
                                      details={"expected": expected, "actual": i})
                ms = _ms(clock, i)
                if on_core_frame is not None and i in core:
                    on_core_frame(i, ms, image)
                yield i, ms, image
                expected += 1
        complete = expected == window.end

    review = SequenceReview() if mode == "d2" else None
    with closing(inputs()) as frames:
        result = detection.detect(frames, mode=mode, segment_seconds=0,
                                  source_end=window.end == len(clock.index), _deferred=review)
    result["_review"] = review
    if not complete or result["stats"]["frames"] != window.length:
        raise EngineError("FRAME_COUNT_MISMATCH", "独立分段未完整检测", stage="detect",
                          details={"start": window.start, "end": window.end})
    return result


def _near(boundaries, seam):
    return [(b["frame"], b["type"]) for b in boundaries
            if seam - _SEAM_RADIUS <= b["frame"] < seam + _SEAM_RADIUS]


def detect_segmented(path, meta, clock: MediaClock, selection: Selection, *, mode="d2",
                     segment_seconds=30.0, long_edge=384, cancel=None, on_core_frame=None,
                     use_seek=True) -> dict:
    """Emit each absolute cut and each core pixel once. Context affects decisions only.

    Work counters include repeated analysis. Only frames/segments count ownership.
    The callback is synchronous and should write into the caller's staging area.
    """
    if mode not in ("d1", "d2"):
        raise ValueError("mode must be d1 or d2")
    source = selection.frames
    boundaries, warnings, seams = [], [], []
    counts = Counter(frames=0, segments=0, decoder_starts=0, detector_frames=0,
                     trim_prefix_frames=0, overlap_frames=0, seek_attempts=0,
                     seek_successes=0, seek_fallbacks=0, seek_skipped_frames=0)
    origins, reasons = [], Counter()
    previous = previous_review = None
    review = SequenceReview() if mode == "d2" else None
    for core in segment_spans(clock, selection, segment_seconds):
        check_cancel(cancel, "detect")
        if core.start != source.start + counts["frames"]:
            raise EngineError("FRAME_MISMATCH", "独立分段有遗漏或重叠", stage="detect")
        left = _limit(clock, core.start, source.start, -1, mode, cancel)
        right = _limit(clock, core.end - 1, source.end - 1, 1, mode, cancel)
        window = Span(left, right + 1)
        seek = SeekAttempt(clock) if use_seek and left else None
        item = _run(path, meta, clock, core, window, mode, long_edge, cancel, on_core_frame, seek)
        check_cancel(cancel, "detect")

        # Do not sort, collapse close cuts or conceal an out-of-order detector.
        local = item["boundaries"]
        last = window.start
        for boundary in local:
            i = boundary["frame"]
            if type(i) is not int or not last < i < window.end:
                raise EngineError("BAD_BOUNDARIES", "分段切点越界、重复或乱序", stage="detect",
                                  details={"at": i, "after": last, "before": window.end})
            last = i
            if i in core:
                boundaries.append(boundary)
        if previous is not None:
            current = _near(local, core.start)
            if previous != current:
                raise EngineError("SEGMENT_DISAGREEMENT", "独立分段接缝判断不一致", stage="detect",
                                  details={"seam": core.start, "left": previous, "right": current})
            seams.append(core.start)
        if review is not None:
            local_review = item["_review"]
            if (previous_review is not None and
                    previous_review != local_review.signature(core.start, _SEAM_RADIUS)):
                raise EngineError("SEGMENT_DISAGREEMENT", "独立分段复核证据不一致", stage="detect",
                                  details={"seam": core.start})
            previous_review = local_review.signature(core.end, _SEAM_RADIUS)
            review.claim(local_review, core)
        previous = _near(local, core.end)
        for warning in item["warnings"]:
            if warning not in warnings:
                warnings.append(warning)
        counts.update({k: v for k, v in item["stats"].items() if k not in ("frames", "segments", "mode")})
        origin = seek.origin if seek else 0
        attempted = bool(seek and seek.attempted)
        retry = int(attempted and not origin)
        origins.append(origin)
        if seek and seek.reason:
            reasons[seek.reason] += 1
        counts.update(frames=core.length, segments=1, decoder_starts=1 + retry,
                      detector_frames=window.length, overlap_frames=window.length - core.length,
                      trim_prefix_frames=window.start - origin, seek_attempts=int(attempted),
                      seek_successes=int(origin > 0), seek_fallbacks=retry, seek_skipped_frames=origin)

    if counts["frames"] != source.length:
        raise EngineError("FRAME_COUNT_MISMATCH", "分段未覆盖选区全部帧", stage="detect")
    if review is not None:
        check_cancel(cancel, "detect")
        source_stop = source.end if source.end == len(clock.index) else None
        boundaries = review.finish(boundaries, counts, source_stop)
        check_cancel(cancel, "detect")
    # Reuse the downstream splitter's strict ordering/coverage invariant.
    for _ in source.split(b["frame"] for b in boundaries):
        pass
    return {"boundaries": boundaries, "warnings": warnings,
            "stats": dict(counts, mode=mode, seams=seams, decode_origins=origins,
                          seek_reasons=dict(reasons))}
