"""D06 forward-only measurement on a caller's immutable 01 display stream.

A successful return commits the evidence. Until then all records delivered to
emit are provisional, including when a digest fails on the very last frame.
The caller owns both iterators, any decoder and any output staging.
"""
from __future__ import annotations

from bisect import bisect_left
from fractions import Fraction
from hashlib import sha256
from json import JSONEncoder
from math import ceil, sqrt
import re

from engine.common.errors import check_cancel
from engine.common.intervals import Span
from engine.common.serialization import digest
from engine.common.timebase import ms_value
from wsyh_d06 import EDITAST
from wsyh_d06.clock import Stamp, check, integer, optional, ratio, time_base, wire
from wsyh_d06.exchange import PIN, _hash_pixels
from wsyh_d06.pacing import sections
from wsyh_d06.visual import Pixels, compare, pixels_ok


SCHEMA = "wsyh.visual_rhythm.stream.v1"
VERSION = "0.3.0-d06.4"
_JSON = JSONEncoder(sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
_SHA = re.compile(r"[0-9a-f]{64}")


def _document_digest(value, cancel):
    """Match 01 digest without constructing a JSON string for the whole report."""
    # The v1 adapter already materializes small short-form reports. Let the
    # native JSON encoder handle those, never the streaming history.
    if (isinstance(value,list) and len(value)<=192 or isinstance(value,dict)
            and value.get("schema_version")=="wsyh.visual_rhythm.v1"
            and len(value.get("frames",()))<=192):
        check_cancel(cancel,"rhythm")
        return digest(value)
    h = sha256()
    for n, token in enumerate(_JSON.iterencode(value)):
        if n % 4096 == 0:
            check_cancel(cancel, "rhythm")
        h.update(token.encode("utf-8"))
    return h.hexdigest()


class _ArrayDigest:
    def __init__(self):
        self.h = sha256(b"[")
        self.count = 0

    def add(self, row):
        if self.count:
            self.h.update(b",")
        self.h.update(_JSON.encode(row).encode("utf-8"))
        self.count += 1

    def finish(self):
        self.h.update(b"]")
        return self.h.hexdigest()


class _Clock:
    """Keep only shot-boundary ticks for the existing D06 sections kernel."""

    def __init__(self, result):
        self.r = result
        m, t, s = (result[k] for k in ("media", "timeline", "selection"))
        self.versions = v = result["versions"]
        check((v["engine"], v["algorithm"], v["schema"]) == ("0.1.3", "01.15", "1.0")
              and v["implementation"] in (PIN, "synthetic_clock_only"), "unsupported 01 version")
        self.fixture = v["implementation"] != PIN or result.get("input_kind") == "contract_fixture"
        check(result["status"] == "ok" and result["frame_exact"] is True, "unusable 01 result")
        self.source_id = result["sha256"]
        check(_SHA.fullmatch(self.source_id) and m["source_id"] == self.source_id, "wrong 01 source")
        self.stream, self.tb = integer(m["stream_index"]), time_base(t["time_base"])
        check(time_base(m["time_base"]) == self.tb, "inconsistent time base")
        self.origin = integer(t["origin_us"])
        self.known_origin = t.get("container_origin_known") is True and m.get("container_start_us") is not None
        check(m.get("container_start_us") is None or integer(m["container_start_us"]) == self.origin,
              "inconsistent container origin")
        self.size = None
        if "width" in m or "height" in m:
            self.size = [integer(m["width"]), integer(m["height"])]
            check(min(self.size) > 0, "invalid display dimensions")
        self.total = integer(t["frames"])
        lo, hi = integer(s["start_frame"]), integer(s["end_frame"])
        check(self.stream >= 0 and 0 <= lo < hi <= self.total, "invalid stream or selection")
        self.span = Span(lo, hi)
        self.cuts = [integer(x) for x in result["cuts"]]
        self.hard = [integer(x) for x in result["hard_cuts"]]
        self.hard_set = set(self.hard)
        check(self.cuts == sorted(set(self.cuts)) and all(lo < i < hi for i in self.cuts)
              and self.hard == sorted(self.hard_set) and self.hard_set.issubset(self.cuts), "invalid cuts")
        self.shots = list(self.span.split(self.cuts))
        self.shot_ids = []
        for doc, span in zip(result["shots"], self.shots, strict=True):
            check((integer(doc["start_frame"]), integer(doc["end_frame"])) == (span.start, span.end),
                  "shot partition mismatch")
            self.shot_ids.append(doc["shot_id"])
        check(all(isinstance(k, str) and k for k in self.shot_ids)
              and len(set(self.shot_ids)) == len(self.shots), "invalid shot identifiers")
        self.events = {}
        if "boundaries" in result:
            for b, k in zip(result["boundaries"], self.cuts, strict=True):
                check(integer(b["frame"]) == k and
                      ("type" not in b or (b["type"] == "hard") == (k in self.hard_set)),
                      "wrong 01 boundary")
                self.events[k] = optional(b["pts"])
        self.ticks = {}
        self.cuts_set = set(self.cuts)
        self.anchors = []
        self.warnings = set()
        if not self.known_origin:
            self.warnings.add("unknown_container_origin")
        if self.fixture:
            self.warnings.add("contract_fixture")

    def matches(self, packet):
        check(packet["source_id"] == self.source_id and integer(packet["stream_index"]) == self.stream
              and time_base(packet["time_base"]) == self.tb, "different source, stream or time base")
        if "selection" in packet:
            check(packet["selection"] == self.r["selection"], "different source selection")
        if "display_size_wh" in packet:
            check(packet["display_size_wh"] == self.size, "different display geometry")
        if "source_versions" in packet:
            v = packet["source_versions"]
            check(all(v.get(k) == self.versions[k] for k in ("engine", "algorithm", "implementation"))
                  and all(self.versions.get(k) == x for k, x in v.items()), "different 01 versions")

    def read(self, i, row, prev):
        check(integer(row["source_frame"]) == i and integer(row["clip_frame"]) == i - self.span.start,
              "non-contiguous display sequence")
        check((row["time_base"] == self.r["timeline"]["time_base"] or time_base(row["time_base"]) == self.tb)
              and row.get("source_id", self.source_id) == self.source_id
              and integer(row.get("stream_index", self.stream)) == self.stream, "different index source")
        pts, best = optional(row["pts"]), optional(row["best_effort"])
        tick, kind = integer(row["effective_pts"]), row["timestamp_source"]
        if pts is not None:
            check(kind == "pts" and tick == pts, "inconsistent raw PTS")
        elif best is not None:
            check(kind == "best_effort" and tick == best, "inconsistent best effort")
        else:
            check(i > 0 and kind == "previous_duration", "missing timestamp provenance")
            if prev is not None:
                check((prev.duration_ticks or 0) > 0 and tick == prev.effective_pts + prev.duration_ticks,
                      "inconsistent estimate")
        if pts is None:
            self.warnings.add("estimated_time")
        if prev is None:
            if i == 0:
                check(pts == optional(self.r["timeline"]["first_pts"]), "wrong first PTS")
            self.ticks[i] = tick
        else:
            check(tick >= prev.effective_pts, "backward display clock")
            if tick == prev.effective_pts:
                self.warnings.add("duplicate_pts")
                if prev.source_frame in self.hard_set:
                    anchor = self.anchors[-1]
                    anchor["eligible"] = False
                    if "duplicate_pts" not in anchor["reasons"]:
                        anchor["reasons"].append("duplicate_pts")
        if i in self.cuts_set:
            check(self.events.get(i, pts) == pts, "cut/index PTS mismatch")
            self.ticks[i] = tick
        return Stamp(i, pts, tick, kind, best, optional(row["duration_ticks"]))

    def barrier(self, stamp, prev, masked, uncertain):
        k = stamp.source_frame
        flags = ["transition_mask"] if masked else []
        if k in self.hard_set:
            flags.append("hard_cut")
            reasons = []
            if not self.known_origin:
                reasons.append("unknown_container_origin")
            if stamp.pts is None:
                reasons.append("estimated_time")
            if stamp.effective_pts == prev.effective_pts:
                reasons.append("duplicate_pts")
            if uncertain:
                reasons.append("transition_mask")
            self.anchors.append(dict(source_frame=k, pts=stamp.pts, effective_pts=stamp.effective_pts,
                                     timestamp_source=stamp.timestamp_source, eligible=not reasons, reasons=reasons))
        elif k in self.cuts_set:
            flags.append("shot_boundary")
        return flags

    def close(self, last, exclusive_tick):
        t, s = self.r["timeline"], self.r["selection"]
        end = integer(t["end_tick"])
        final = self.span.end == self.total
        check(last.effective_pts <= end, "index exceeds file clock")
        if final and t["end_basis"] == "frame_duration":
            check((last.duration_ticks or 0) > 0 and last.effective_pts + last.duration_ticks == end,
                  "inconsistent final frame duration")
        provided = optional(exclusive_tick)
        basis = t["end_basis"] if final else "missing_exclusive_tick"
        if provided is not None:
            check(last.effective_pts <= provided <= end, "invalid exclusive tick")
            if not final or provided != end:
                basis = "provided_exclusive_tick"
            end = provided
        elif not final:
            end = None
        if end is not None and s.get("end_ms") is not None and ms_value(self.us(end)) != s["end_ms"]:
            check(provided is None, "exclusive tick disagrees with selection")
            end, basis = None, "missing_exclusive_tick"
        if end is None or basis.startswith("estimated"):
            self.warnings.add(basis)
        if last.source_frame in self.hard_set and (
                end == last.effective_pts or
                (end is None and t.get("duplicate_pts") != 0)):
            # An equal right edge excludes the cut from [start,end). A
            # cropped index may hide the other occurrence of its final PTS.
            anchor = self.anchors[-1]
            anchor["eligible"] = False
            anchor["reasons"].append("empty_final_shot" if end is not None else "unknown_right_neighbor")
        self.ticks[self.span.end] = end
        return end, basis

    def us(self, tick):
        return tick * self.tb * 1_000_000 - self.origin

    def interval(self, a, b):
        x, y = self.ticks[a], self.ticks[b]
        return dict(start_frame=a, end_frame_exclusive=b, start_effective_pts=x, end_effective_pts_exclusive=y,
                    start_us=round(self.us(x)), end_us=round(self.us(y)) if y is not None else None,
                    duration_us=round((y-x)*self.tb*1_000_000) if y is not None else None)

    def pacing(self, end):
        first = self.ticks[self.span.start]
        length = None if end is None else end - first
        offsets = [self.ticks[s.start] - first for s in self.shots] + [length]
        shots = []
        for i, span in enumerate(self.shots):
            a, b = offsets[i:i+2]
            shots.append(dict(**self.interval(span.start, span.end), shot_id=self.shot_ids[i],
                              duration_ticks=None if b is None else b-a,
                              normalized_start=ratio(Fraction(a, length)) if length else None,
                              normalized_end=ratio(Fraction(b, length)) if length else None,
                              duration_share=ratio(Fraction(b-a, length)) if length else None))
        # Same 1 s / 0.5 s D06 grid. Each cut votes in at most two bins.
        # Empty bins need no storage, even for a very long single shot.
        peak = per_minute = None
        if length:
            seconds = length * self.tb
            bins = max(1, ceil(2 * seconds) - 1)
            counts = {0: 0}
            n = 0
            for tick in offsets[1:-1]:
                if tick < length:
                    n += 1
                    k = int(tick * self.tb * 2)
                    for j in (k-1, k):
                        if 0 <= j < bins:
                            counts[j] = counts.get(j, 0) + 1
            per_minute = float(60 * n / seconds)
            best = None
            for j, count in counts.items():
                start = Fraction(j, 2)
                stop = min(start+1, seconds)
                rate = count / (stop-start)
                if best is None or rate > best:
                    best = rate
                    peak = dict(count=count, cuts_per_second=float(rate),
                                start_tick_offset=ratio(start/self.tb), end_tick_offset_exclusive=ratio(stop/self.tb))
        return dict(status="ok" if length else "unknown", shot_count=len(shots), shots=shots,
                    internal_cut_count=len(self.cuts), cuts_per_minute=per_minute, peak_density=peak,
                    window_us=1_000_000, step_us=500_000, sections=sections(self, offsets))


class _Mask:
    """Sweep sorted half-open regions. Never expand a mask to a set of frames."""

    def __init__(self, doc, key, clock):
        regions = doc[key]
        check(isinstance(regions, list), "missing top-level transition mask")
        lo, hi = clock.span.start, clock.span.end
        start = lo
        for region in regions:
            check(isinstance(region, list) and len(region) == 2, "invalid region")
            a, b = map(integer, region)
            check(start <= a < b <= hi, "unsorted or out-of-range transition mask")
            start = a
        self.regions = iter(regions)
        self.next = next(self.regions, None)
        self.extra = int(key == "exclude_frames")
        self.stop = self.uncertain_stop = lo
        self.hard = clock.hard

    def at(self, i):
        while self.next is not None and integer(self.next[0]) <= i:
            a, b = map(integer, self.next)
            self.stop = max(self.stop, b + self.extra)
            # A hard boundary itself is a pair barrier, but may anchor audio.
            # Excluded pictures and wider mixed masks cannot anchor it.
            if self.extra or bisect_left(self.hard, b) - bisect_left(self.hard, a) < b-a:
                self.uncertain_stop = max(self.uncertain_stop, b + self.extra)
            self.next = next(self.regions, None)
        return i < self.stop, i < self.uncertain_stop


def _masks(clock, a, result_digest):
    if a is None:
        clock.warnings.add("no_transition_ranges")
        return ()
    check(a.get("schema_version") == "draft-02.1" and a.get("algorithm_version")
          and _SHA.fullmatch(a.get("implementation_sha256", ""))
          and _SHA.fullmatch(a.get("index_digest", "")) and _SHA.fullmatch(a.get("pixel_digest", ""))
          and a.get("result_digest") == result_digest, "unbound A report")
    clock.matches(a)
    axes = a["coordinates"]
    check(a["selection"] == clock.r["selection"] and "source_versions" in a
          and a["source_range"] == [clock.span.start, clock.span.end]
          and list(map(integer, a["break_frames"])) == clock.cuts, "A selection or cuts mismatch")
    check(clock.size and axes["roi_xywh"] == [0, 0, *clock.size] and
          [axes[k] for k in ("space", "x", "y", "rotation")] ==
          ["display_pixels", "right", "down", "clockwise"], "wrong A coordinates")
    return tuple(_Mask(a, key, clock) for key in ("exclude_frames", "exclude_pair_end_frames"))


class _Pairs:
    def __init__(self, clock, core, emit):
        self.clock, self.core, self.emit = clock, core, emit
        self.records = _ArrayDigest() if emit is not None else None
        self.pending = self.left = self.previous = self.anchor = self.start = None
        self.total = self.blocked = self.valid = self.missing = self.uncertain = 0
        self.exact = self.near = self.pauses = self.peaks = self.peak_candidates = self.measured_ticks = 0
        self.squared = self.sum = 0.0
        self.maximum = self.peak = None

    def flush(self, following=None, ending=False):
        row = self.pending
        if row is None:
            return
        value, current = row["value"], row["source_frame"] in self.core
        if current:
            peak = None
            if value is not None and self.left is not None and following is not None:
                self.peak_candidates += 1
                peak = value > self.left and value > following
                if peak:
                    self.peaks += 1
            pause = None
            if ending and self.start is not None:
                delta = row["effective_pts"] - self.start.effective_pts
                if delta * self.clock.tb >= Fraction(3, 10):
                    self.pauses += 1
                    pause = dict(start_frame=self.start.source_frame, start_pts=self.start.pts,
                                 end_frame_exclusive=row["source_frame"], duration_ticks=delta,
                                 classification="low_activity", editing_freeze="unknown")
            if self.emit is not None:
                record = wire(dict(**row, local_peak=peak, pause=pause))
                self.records.add(record)
                self.emit(record)
        self.left = value

    def push(self, prev, stamp, frame, flags):
        i = stamp.source_frame
        dt = stamp.effective_pts - prev.effective_pts
        blocked = bool(flags)
        if dt == 0:
            flags.append("duplicate_pts")
        if prev.pts is None or stamp.pts is None:
            flags.append("estimated_time")
        if frame is None or self.previous is None:
            flags.append("missing_pixels")
        if i in self.core:
            self.total += 1
            if blocked:
                self.blocked += 1
            elif "duplicate_pts" in flags or "estimated_time" in flags:
                self.uncertain += 1
            elif flags:
                self.missing += 1
        if frame is None and self.emit is None:
            # Index-only audio binding does not need a provisional record.
            return
        mad = value = exact = near = None
        if not flags:
            mad, exact, near = compare(self.previous, frame)
            value = mad / float(dt*self.clock.tb)
        low = near and (self.anchor is None or exact or compare(self.anchor, frame)[2])
        self.flush(value, ending=not low)
        if not low:
            self.anchor = self.start = None
        if near and self.start is None:
            self.anchor, self.start = self.previous, prev
        if i in self.core and not flags:
            self.valid += 1
            self.exact += int(exact)
            self.near += int(near and not exact)
            self.squared += value*value*dt
            self.sum += value*dt
            self.measured_ticks += dt
            if self.maximum is None or value > self.maximum:
                self.maximum = value
                self.peak = dict(source_frame=i, pts=stamp.pts, value=value) if value else None
        self.pending = dict(kind="visual_pair", source_frame=i, pts=stamp.pts, effective_pts=stamp.effective_pts,
                            timestamp_source=stamp.timestamp_source, duration_ticks=stamp.duration_ticks,
                            best_effort=stamp.best_effort, from_frame=prev.source_frame, from_pts=prev.pts,
                            from_effective_pts=prev.effective_pts, from_timestamp_source=prev.timestamp_source,
                            delta_ticks=dt, flags=sorted(flags), status="not_applicable" if blocked else
                            "unknown" if flags else "measured", value=value, mad=mad, exact_repeat=exact,
                            near_repeat=near and not exact)

    def summary(self):
        eligible = self.total-self.blocked
        status = ("not_applicable" if not eligible else "unknown" if not self.valid else
                  "measured" if self.valid == eligible else "partial")
        ticks = self.measured_ticks
        return dict(status=status, coverage=dict(frame_pair_count=self.total, excluded_pairs=self.blocked,
                    uncertain_clock_pairs=self.uncertain, missing_pixel_pairs=self.missing,
                    eligible_pairs=eligible, valid_pairs=self.valid, ratio=self.valid/eligible if eligible else None,
                    local_peak_candidates=self.peak_candidates),
                    energy=dict(unit="normalized_bgr_mad_per_second", measured_ticks=ticks,
                                mean=self.sum/ticks if ticks else None, rms=sqrt(self.squared/ticks) if ticks else None,
                                maximum=self.maximum, peak=self.peak),
                    repeat_count=self.exact if ticks else None, near_repeat_count=self.near if ticks else None,
                    pause_count=self.pauses if ticks else None,
                    local_peak_count=self.peaks if self.peak_candidates else None,
                    record_count=self.records.count if self.records else 0,
                    record_digest=self.records.finish() if self.records else None)


def visual_stream(result, rows, pixels=None, *, transitions=None, pixel_meta=None,
                  core=None, emit=None, cancel=None, exclusive_tick=None):
    """Consume the selected index and optional BGR iterable once in lockstep.

    core limits pair tails, local peaks and pause end tails only. Hard cuts,
    pacing, clocks and all input digests always refer to the full selection.
    No implicit decoding. Cancel or any exception invalidates sink output.
    """
    check_cancel(cancel, "rhythm")
    clock = _Clock(result)
    lo, hi = clock.span.start, clock.span.end
    if core is None:
        core = [lo, hi]
    check(isinstance(core, (tuple, list)) and len(core) == 2, "expected core [start,end)")
    a, b = map(integer, core)
    check(lo <= a < b <= hi, "core outside selected range")
    r_hash = _document_digest(result, cancel)
    masks = _masks(clock, transitions, r_hash)
    transition_hash = _document_digest(transitions, cancel) if transitions is not None else None
    if pixels is not None:
        check(isinstance(pixel_meta, dict) and pixel_meta.get("display_corrected") is True
              and pixel_meta.get("pixel_format") == "bgr24", "expected declared display-corrected bgr24")
    if pixel_meta is not None:
        clock.matches(pixel_meta)
        check(pixel_meta.get("result_digest", r_hash) == r_hash, "unexpected pixel source result")
    meta_hash = digest(pixel_meta)
    pairs = _Pairs(clock, Span(a, b), emit)
    index, raster = _ArrayDigest(), sha256()
    prev = shape = None
    indexes = range(lo, hi)
    if pixels is None:
        clock.warnings.add("missing_pixels")
        inputs = ((i, row, None) for i, row in zip(indexes, rows, strict=True))
    else:
        inputs = zip(indexes, rows, pixels, strict=True)
    for i, row, item in inputs:
        check_cancel(cancel, "rhythm")
        index.add(row)
        stamp = clock.read(i, row, prev)
        frame = None
        if pixels is not None:
            if isinstance(item, Pixels):
                check(optional(item.pts) == stamp.pts, "wrong pixel PTS")
                number, frame = item.source_frame, item.bgr
            else:
                number, frame = item
            check(integer(number) == i, "wrong pixel order")
            pixels_ok(frame, shape)
            check(not frame.flags.writeable, "expected read-only BGR pixels")
            if shape is None:
                shape = frame.shape
                size = list(shape[1::-1])
                for doc in (pixel_meta, transitions):
                    if doc is not None:
                        check(doc.get("analysis_size_wh", size) == size, "analysis raster mismatch")
            _hash_pixels(raster, i, frame)
        if prev is not None:
            masked = uncertain = False
            for mask in masks:
                hit, avoid = mask.at(i)
                masked |= hit
                uncertain |= avoid
            pairs.push(prev, stamp, frame, clock.barrier(stamp, prev, masked, uncertain))
        # The upstream iterator may immediately recycle its backing buffer.
        pairs.previous = frame.copy() if frame is not None else None
        prev = stamp
    pairs.flush(ending=True)
    end, basis = clock.close(prev, exclusive_tick)
    check_cancel(cancel, "rhythm")
    index_hash = index.finish()
    raster_hash = raster.hexdigest() if pixels is not None else None
    for doc in (pixel_meta, transitions):
        if doc is not None:
            check(doc.get("index_digest", index_hash) == index_hash, "index digest mismatch")
            if raster_hash is not None or doc is pixel_meta:
                check(doc.get("pixel_digest", raster_hash) == raster_hash, "pixel digest mismatch")
    check(_document_digest(result, cancel) == r_hash and digest(pixel_meta) == meta_hash and
          (transitions is None or _document_digest(transitions, cancel) == transition_hash),
          "source metadata changed during consumption")
    visual = pairs.summary()
    if visual["status"] in ("partial", "unknown"):
        clock.warnings.add("incomplete_pairs")
    pacing = clock.pacing(end)
    check_cancel(cancel, "rhythm")
    return wire(dict(schema_version=SCHEMA, algorithm_version=VERSION, source_id=clock.source_id,
                     stream_index=clock.stream, time_base=ratio(clock.tb), source_versions=clock.versions,
                     selection=result["selection"], core=[a, b], input_result_digest=r_hash,
                     input_index_digest=index_hash, pixel_digest=raster_hash, pixel_meta_digest=meta_hash
                     if pixel_meta else None, transition_digest=transition_hash,
                     transition_version=transitions["algorithm_version"] if transitions else None,
                     evidence_binding="contract_fixture" if clock.fixture else
                     "native_A" if transitions and pixels is not None else
                     "native_A_index_only" if transitions else "caller_supplied",
                     display_size_wh=clock.size, analysis_size_wh=list(shape[1::-1]) if shape else None,
                     first_selected_effective_pts=clock.ticks[lo], end_tick_exclusive=end, end_basis=basis,
                     container_origin_us=clock.origin, hard_cut_times=clock.anchors, pacing=pacing,
                     editast_commit=EDITAST, warnings=sorted(clock.warnings), confidence=None,
                     status="partial" if clock.warnings else "ok", visual_status=visual.pop("status"), **visual))
