"""Read the 01 wire format. Never derive an index from presentation time."""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
import re

from engine.common.intervals import Span
from engine.common.errors import check_cancel
from engine.common.serialization import wire_tick
from engine.common.timebase import ms_value


def integer(value):
    if type(value) is int:
        return value
    if isinstance(value, str) and re.fullmatch(r"-?(?:0|[1-9][0-9]{0,39})", value):
        return int(value)
    raise ValueError("expected integer or decimal integer string")


def check(ok, message):
    if not ok:
        raise ValueError(message)


def ratio(value):
    if value is None:
        return None
    return f"{value.numerator}/{value.denominator}"


def wire(value):
    if type(value) is int:
        return wire_tick(value)
    if isinstance(value, dict):
        return {k: wire(v) for k, v in value.items()}
    if isinstance(value, (tuple, list)):
        return [wire(v) for v in value]
    return value


def time_base(s):
    check(isinstance(s, str) and re.fullmatch(r"[1-9][0-9]{0,19}(?:/[1-9][0-9]{0,19})?", s),
          "invalid time_base")
    return Fraction(s)


def optional(value):
    return None if value is None else integer(value)


@dataclass(frozen=True, slots=True)
class Stamp:
    source_frame: int
    pts: int | None
    effective_pts: int
    timestamp_source: str
    best_effort: int | None
    duration_ticks: int | None


@dataclass(frozen=True)
class Clip:
    source_id: str
    stream: int
    tb: Fraction
    origin: int
    span: Span
    stamps: tuple[Stamp, ...]
    shots: tuple[Span, ...]
    shot_ids: tuple[str, ...]
    end_tick: int | None
    end_basis: str

    def tick(self, frame):
        if frame == self.span.end:
            return self.end_tick
        check(frame in self.span, "frame not in selection")
        return self.stamps[frame-self.span.start].effective_pts

    def us(self, tick):
        return None if tick is None else tick * self.tb * 1_000_000 - self.origin

    def interval(self, a, b):
        start, end = self.tick(a), self.tick(b)
        return dict(start_frame=a, end_frame_exclusive=b,
                    start_effective_pts=start, end_effective_pts_exclusive=end,
                    start_us=round(self.us(start)),
                    end_us=None if end is None else round(self.us(end)),
                    duration_us=None if end is None else round(self.us(end)-self.us(start)))

    def matches(self, side):
        check(side["source_id"] == self.source_id and integer(side["stream_index"]) == self.stream
              and time_base(side["time_base"]) == self.tb, "different source, stream or time base")


def read_clip(result, rows, *, exclusive_tick=None, cancel=None):
    check(result["status"] == "ok" and result["frame_exact"] is True, "01 frame identity unavailable")
    media, timeline, selection = (result[k] for k in ("media", "timeline", "selection"))
    source = result["sha256"]
    check(isinstance(source, str) and re.fullmatch("[0-9a-f]{64}", source) and
          media["source_id"] == source, "source identity mismatch")
    tb = time_base(timeline["time_base"])
    check(tb == time_base(media["time_base"]), "inconsistent time base")
    origin = integer(timeline["origin_us"])
    check(media.get("container_start_us") is None or integer(media["container_start_us"]) == origin,
          "different container origins")
    stream = integer(media["stream_index"])
    lo, hi, total = (integer(v) for v in
                     (selection["start_frame"], selection["end_frame"], timeline["frames"]))
    check(stream >= 0 and 0 <= lo < hi <= total, "invalid stream or selection")
    span = Span(lo, hi)
    cuts = [integer(k) for k in result["cuts"]]
    check(cuts == sorted(set(cuts)) and all(lo < k < hi for k in cuts), "invalid cuts")
    hard = [integer(k) for k in result["hard_cuts"]]
    check(hard == sorted(set(hard)) and set(hard) <= set(cuts), "invalid hard cuts")
    spans = tuple(span.split(cuts))
    ids = []
    for shot, interval in zip(result["shots"], spans, strict=True):
        check((integer(shot["start_frame"]), integer(shot["end_frame"])) ==
              (interval.start, interval.end), "shots do not partition selected frames")
        ids.append(shot["shot_id"])
    check(all(isinstance(s, str) and s for s in ids) and len(set(ids)) == len(ids), "bad shot_id")

    stamps = []
    for i, row in zip(range(lo, hi), rows, strict=True):
        if (i-lo) % 128 == 0:
            check_cancel(cancel, "rhythm")
        check(integer(row["source_frame"]) == i and integer(row["clip_frame"]) == i-lo,
              "non-contiguous display sequence")
        check(time_base(row["time_base"]) == tb, "frame time_base differs")
        pts = optional(row["pts"])
        value = integer(row["effective_pts"])
        best = optional(row["best_effort"])
        duration = optional(row["duration_ticks"])
        kind = row["timestamp_source"]
        if pts is not None:
            check(kind == "pts" and pts == value, "inconsistent raw PTS")
        elif best is not None:
            check(kind == "best_effort" and best == value, "inconsistent best effort timestamp")
        else:
            check(i > 0 and kind == "previous_duration", "missing timestamp provenance")
            if stamps:
                last = stamps[-1]
                check(last.duration_ticks is not None and last.duration_ticks > 0
                      and value == last.effective_pts + last.duration_ticks, "inconsistent estimate")
        check(not stamps or value >= stamps[-1].effective_pts, "nonmonotone presentation clock")
        stamps.append(Stamp(i, pts, value, kind, best, duration))

    terminal = integer(timeline["end_tick"])
    check(stamps[-1].effective_pts <= terminal, "index exceeds file clock")
    if lo == 0:
        check(stamps[0].pts == optional(timeline["first_pts"]), "index first PTS mismatch")
    if hi == total and timeline["end_basis"] == "frame_duration":
        check(stamps[-1].duration_ticks is not None and stamps[-1].duration_ticks > 0 and
              stamps[-1].effective_pts + stamps[-1].duration_ticks == terminal,
              "index final PTS or duration mismatch")

    # A cropped frame_index.jsonl does not contain frame hi. Never use the
    # average FPS or the rounded wire milliseconds to invent its timestamp.
    end, basis = None, "missing_exclusive_tick"
    if hi == total and (exclusive_tick is None or integer(exclusive_tick) == terminal):
        end, basis = terminal, timeline["end_basis"]
    elif exclusive_tick is not None:
        end, basis = integer(exclusive_tick), "provided_exclusive_tick"
    if end is not None:
        check(stamps[-1].effective_pts <= end <= integer(timeline["end_tick"]), "bad exclusive tick")
        expected = ms_value(tb * end * 1_000_000 - origin)
        if selection.get("end_ms") is not None and expected != selection["end_ms"]:
            check(exclusive_tick is None, "provided endpoint conflicts with selection")
            end, basis = None, "missing_exclusive_tick"
    clip = Clip(source, stream, tb, origin, span, tuple(stamps), spans, tuple(ids), end, basis)
    if "boundaries" in result:
        hard_set = set(hard)
        for event, frame in zip(result["boundaries"], cuts, strict=True):
            check(integer(event["frame"]) == frame and optional(event["pts"]) == stamps[frame-lo].pts,
                  "cut/clock mismatch")
            if "type" in event:
                check((event["type"] == "hard") == (frame in hard_set), "hard cut mismatch")
    return clip
