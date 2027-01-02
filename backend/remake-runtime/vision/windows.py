"""Exact frame-identity adapter for a bounded section of the 01 presentation index."""
from fractions import Fraction

from engine.common.intervals import Span
from engine.common.serialization import digest
from engine.common.timebase import ms_value


def require(condition, code):
    if not condition:
        raise ValueError(code)


def tick(value):
    if isinstance(value, str) and len(value) <= 40 and value.removeprefix("-").isdecimal():
        return int(value)
    require(type(value) is int, "INVALID_TICK")
    return value


class SelectionView:
    """04 needs only frame bounds and the original serialized clip description."""

    def __init__(self, selection):
        self.frames = Span(selection["start_frame"], selection["end_frame"])
        self._selection = selection

    def to_dict(self):
        return self._selection.copy()


class IndexedClock:
    """Read 01's actual index rows. No PTS is ever derived from source_ms or duration."""

    def __init__(self, timeline, rows, prev):
        self.tb = Fraction(timeline["time_base"])
        self.file_origin = tick(timeline["origin_us"])
        self._lo = rows[0]["source_frame"]
        self._rows = rows
        self._prev = tick(prev) if prev is not None else None
        if prev is not None:
            require(self._prev <= self.tick(self._lo), "PREVIOUS_TICK_REVERSED")
        self.prev_unknown = bool(self._lo and prev is None and timeline.get("duplicate_pts", 1))

    def tick(self, i):
        if i == self._lo - 1:
            require(not self.prev_unknown, "PREVIOUS_TICK_REQUIRED")
            return self._prev
        require(self._lo <= i < self._lo + len(self._rows), "OUTSIDE_WINDOW")
        return tick(self._rows[i - self._lo]["effective_pts"])

    def us(self, i):
        return self.tick(i) * self.tb * 1_000_000 - self.file_origin

    def ref(self, i, selection):
        require(i in selection.frames and selection.frames.start == self._lo, "BAD_SELECTION")
        return self._rows[i - self._lo].copy()


def prepare(one, refs, images, core, options):
    """Return an unmodified full input or a separately identified local projection."""
    require(0 < len(refs) == len(images) <= 192, "WINDOW_SIZE")
    start, end = one["selection"]["start_frame"], one["selection"]["end_frame"]
    lo = refs[0]["source_frame"]
    hi = lo + len(refs)
    require(start <= lo <= core[0] < core[1] <= hi <= end, "CORE_OUT_OF_RANGE")
    require(lo == start or lo < core[0], "MISSING_LEFT_PAIR_CONTEXT")
    require(one["cuts"] == [e["frame"] for e in one["boundaries"]], "CHANGED_01_CUTS")
    require(one["hard_cuts"] == [e["frame"] for e in one["boundaries"] if e["type"] == "hard"],
            "CHANGED_HARD_CUTS")
    require(all(r["source_frame"] == i and r["clip_frame"] == i - start
                for i, r in enumerate(refs, lo)), "NONCONTIGUOUS_INDEX")
    require(all(not image.flags.writeable for image in images), "MUTABLE_INPUT")
    clock, selection = options.get("clock"), options.get("selection")
    if clock is not None:
        require(str(clock.tb) == one["media"]["time_base"]
                and clock.file_origin == tick(one["timeline"]["origin_us"]), "CLOCK_MISMATCH")
        if selection is not None:
            require(selection.to_dict() == one["selection"], "SELECTION_MISMATCH")
            require(all(clock.ref(i, selection) == r for i, r in enumerate(refs, lo)),
                    "INDEX_MISMATCH")
        require(all(clock.tick(i) == tick(r["effective_pts"]) for i, r in enumerate(refs, lo)),
                "TIMELINE_MISMATCH")
    if (lo, hi) == (start, end):
        records, rows = one, refs
        if clock is not None and selection is not None:
            return records, rows, clock, selection
    else:
        # Every derived window has its own local clip axis and digest. Preserve the full
        # selection digest so its reports cannot be consumed as whole-source evidence.
        unit = Fraction(one["timeline"]["time_base"]) * 1_000_000
        origin = tick(one["timeline"]["origin_us"])
        a = tick(refs[0]["effective_pts"]) * unit - origin
        if hi < end:
            after = clock.tick(hi) if clock is not None else options.get("next_pts")
            require(after is not None, "NEXT_TICK_REQUIRED")
            require(tick(after) >= tick(refs[-1]["effective_pts"]), "NEXT_TICK_REVERSED")
            b = tick(after) * unit - origin
            end_ms, duration = ms_value(b), ms_value(b - a)
        else:
            # This may be a requested decimal crop endpoint between samples.
            # Only use the existing display field for display, never for indexing.
            end_ms = one["selection"]["end_ms"]
            duration = round(end_ms - ms_value(a), 6)
        local = dict(start_frame=lo, end_frame=hi, start_ms=ms_value(a),
                     end_ms=end_ms, duration_ms=duration)
        if clock is not None and selection is not None:
            from engine.common.timebase import Selection
            window = Selection(Span(lo, hi), a, clock.us(hi) if hi < end else selection.end_us)
            local = window.to_dict()
        rows = [dict(r, clip_frame=j, clip_ms=ms_value(tick(r["effective_pts"]) * unit - origin - a))
                for j, r in enumerate(refs)]
        records = {k: one[k] for k in ("status", "frame_exact", "versions", "media", "timeline",
                                       "sha256", "frame_index")}
        if "settings" in one:
            records["settings"] = one["settings"]
        records.update(
            selection=local,
            shots=[dict(shot_id=s["shot_id"], start_frame=max(s["start_frame"], lo),
                        end_frame=min(s["end_frame"], hi)) for s in one["shots"]
                   if s["start_frame"] < hi and s["end_frame"] > lo],
            boundaries=[dict(e, clip_ms=rows[e["frame"] - lo]["clip_ms"])
                        for e in one["boundaries"] if lo < e["frame"] < hi],
            cuts=[k for k in one["cuts"] if lo < k < hi],
            hard_cuts=[k for k in one["hard_cuts"] if lo < k < hi],
            window_parent=dict(selection=one["selection"], parent_result_digest=digest(one),
                               parent_index_slice_digest=digest(refs),
                               left_edge_cut=lo in one["cuts"]))
        if clock is not None and selection is not None:
            require(all(clock.ref(i, window) == r for i, r in enumerate(rows, lo)), "WINDOW_AXIS_MISMATCH")
            return records, rows, clock, window
    prev = clock.tick(lo - 1) if clock is not None and lo else options.get("prev_pts")
    return records, rows, IndexedClock(one["timeline"], rows, prev), SelectionView(records["selection"])

