"""Exact index/clock conversion independent of the frame-rate estimate.

The media clock is absolute demuxed presentation time minus the file origin.
If the container does not specify an origin, keep time zero (do not silently
shift the video to its own first frame). A clip has a separate local origin.
"""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
import math

from .errors import EngineError, check_cancel
from .intervals import Span
from .serialization import wire_tick


def _error(code, message, **details):
    return EngineError(code, message, stage="timeline", details=details)


def as_fraction(value) -> Fraction:
    try:
        if isinstance(value, bool):
            raise ValueError
        return Fraction(str(value))
    except (ValueError, ZeroDivisionError, OverflowError) as exc:
        raise _error("INVALID_TIME", "需要有限的时间或时基") from exc


def ms_value(value: Fraction | int) -> float:
    """Convert microseconds to display milliseconds, preserving sub-ms timestamps."""
    return round(float(value / 1000), 6)


@dataclass(frozen=True, slots=True)
class Selection:
    frames: Span
    origin_us: Fraction
    end_us: Fraction

    def to_dict(self):
        return {"start_frame": self.frames.start, "end_frame": self.frames.end,
                "start_ms": ms_value(self.origin_us), "end_ms": ms_value(self.end_us),
                "duration_ms": ms_value(self.end_us - self.origin_us)}


class MediaClock:
    """Read the disk-backed index in O(1) per frame and O(log N) per time query."""

    def __init__(self, index, meta, cancel=None):
        self.index = index
        self.n = len(index)
        if not self.n:
            raise _error("EMPTY_VIDEO", "所选视频流没有可展示帧")
        self.tb = as_fraction(meta["time_base"])
        if self.tb <= 0:
            raise _error("INVALID_TIME_BASE", "视频时基无效")
        self.us_per_tick = self.tb * 1_000_000
        self.file_origin = int(meta.get("container_start_us") or 0)
        self.ms_per_tick = float(self.tb * 1000)
        self._overrides: dict[int, int] = {}
        self._flags = {"duplicate_pts": 0, "estimated_pts": 0, "missing_pts": 0}
        prev = None
        last_delta = None
        min_delta = None
        max_delta = None
        for i in range(self.n):
            if not (i % 1024):
                check_cancel(cancel, "timeline")
            frame = index[i]
            tick = frame.pts
            if tick is None:
                self._flags["missing_pts"] += 1
                tick = frame.best_effort
                if tick is None:
                    if prev is not None and (index[i-1].duration or 0) > 0:
                        tick = prev + index[i-1].duration
                    else:
                        raise _error("UNRESOLVED_PTS", "缺少可靠时间戳和相邻帧时长", frame=i)
                self._flags["estimated_pts"] += 1
                if tick != frame.effective_pts:
                    self._overrides[i] = tick
            if prev is not None:
                delta = tick - prev
                if delta < 0:
                    raise _error("TIMESTAMP_DISCONTINUITY", "展示时序倒退，已拒绝无依据的时间修复",
                                 frame=i, pts=wire_tick(tick), previous_pts=wire_tick(prev))
                if delta == 0:
                    self._flags["duplicate_pts"] += 1
                else:
                    last_delta = delta
                    min_delta = min(min_delta, delta) if min_delta else delta
                    max_delta = max(max_delta, delta) if max_delta else delta
            prev = tick
        self._flags["min_delta_ticks"] = wire_tick(min_delta)
        self._flags["max_delta_ticks"] = wire_tick(max_delta)
        # A one-tick difference is also consistent with quantized CFR.
        self._flags["variable_intervals"] = bool(max_delta and max_delta > min_delta + 1)
        self._flags["container_origin_known"] = meta.get("container_start_us") is not None
        last = index[self.n-1]
        if (last.duration or 0) > 0:
            self.end_tick = prev + last.duration
            self.end_basis = "frame_duration"
        elif (meta.get("start_pts") is not None and meta.get("duration_ts") is not None
              and meta["start_pts"] + meta["duration_ts"] > prev):
            self.end_tick = meta["start_pts"] + meta["duration_ts"]
            self.end_basis = "stream_duration"
        elif last_delta:
            self.end_tick = prev + last_delta
            self.end_basis = "estimated_last_interval"
        else:
            raise _error("UNKNOWN_VIDEO_END", "无法确认末帧展示时长", frame=self.n-1)

    def tick(self, i: int) -> int:
        if i == self.n:
            return self.end_tick
        if not 0 <= i < self.n:
            raise _error("FRAME_OUT_OF_RANGE", "展示帧编号越界", frame=i, frames=self.n)
        if i in self._overrides:
            return self._overrides[i]
        f = self.index[i]
        return f.pts if f.pts is not None else f.effective_pts

    def us(self, i: int) -> Fraction:
        return self.tick(i) * self.us_per_tick - self.file_origin

    def ms(self, i: int) -> float:
        return ms_value(self.us(i))

    def midpoint_frame(self, span: Span, *, end_us: Fraction | None = None) -> int:
        """Choose exactly in the rational clock, including VFR and repeated PTS.

        Comparing against rounded JSON milliseconds breaks [2, 5) at 30 fps.
        Find the two presentation times surrounding the midpoint and always
        choose the earliest frame when distances or native timestamps tie.
        """
        if span.start < 0 or span.end > self.n:
            raise _error("FRAME_OUT_OF_RANGE", "中帧区间越界")
        left = self.us(span.start)
        right = self.us(span.end) if end_us is None else Fraction(end_us)
        if right < self.us(span.end-1) or right > self.us(span.end):
            raise _error("TIME_OUT_OF_RANGE", "终点不属于指定帧区间")
        doubled_midpoint = left + right
        upper = self.lower_bound(doubled_midpoint / 2)
        options = {max(span.start, min(i, span.end-1)) for i in (upper-1, upper)}
        best = min(options, key=lambda i: (abs(2*self.us(i)-doubled_midpoint), i))
        return max(span.start, self.lower_bound(self.us(best)))

    def summary(self):
        return {**self._flags, "time_base": str(self.tb), "frames": self.n,
                "first_pts": wire_tick(self.index[0].pts), "first_ms": self.ms(0),
                "end_ms": self.ms(self.n), "end_basis": self.end_basis,
                "end_tick": wire_tick(self.end_tick), "origin_us": wire_tick(self.file_origin)}

    def lower_bound(self, us, *, right=False):
        """First frame starting at/after (strictly after if right=True) an exact time."""
        tick = (us + self.file_origin) / self.us_per_tick
        target = math.floor(tick) + 1 if right else math.ceil(tick)
        lo, hi = 0, self.n
        while lo < hi:
            mid = (lo + hi) // 2
            if self.tick(mid) < target:
                lo = mid + 1
            else:
                hi = mid
        return lo

    def locate(self, time_ms, *, policy="display"):
        us = as_fraction(time_ms) * 1000
        if us < self.us(0) or us >= self.us(self.n):
            raise _error("TIME_OUT_OF_RANGE", "时间超出视频展示范围")
        left = self.lower_bound(us)
        if policy == "display":
            hit = self.lower_bound(us, right=True) - 1
            # Ambiguity is visible to callers, even just after the duplicate.
            if hit > 0 and self.tick(hit-1) == self.tick(hit):
                raise _error("AMBIGUOUS_PTS", "重复 PTS 无法唯一定位，请指定帧号",
                             first_frame=self.lower_bound(self.us(hit)), last_frame=hit)
            return hit
        if policy == "nearest":
            found = min((i for i in (left-1, left) if 0 <= i < self.n),
                        key=lambda i: (abs(self.us(i)-us), i))
            return self.lower_bound(self.us(found))
        if policy == "start":
            if left < self.n:
                return left
            raise _error("TIME_OUT_OF_RANGE", "指定时间之后没有新帧")
        raise _error("INVALID_POLICY", "未知查找方式")

    def select(self, *, start_frame=None, end_frame=None, start_ms=None, end_ms=None):
        if (start_frame is not None or end_frame is not None) and (start_ms is not None or end_ms is not None):
            raise _error("MIXED_RANGE", "一次选区使用同一单位")
        if start_ms is not None or end_ms is not None:
            a = self.us(0) if start_ms is None else as_fraction(start_ms) * 1000
            b = self.us(self.n) if end_ms is None else as_fraction(end_ms) * 1000
            if a >= b or b > self.us(self.n) or a < min(0, self.us(0)):
                raise _error("TIME_OUT_OF_RANGE", "裁片时间不在源视频范围内")
            left, right = self.lower_bound(a), self.lower_bound(b)
        else:
            left = 0 if start_frame is None else start_frame
            right = self.n if end_frame is None else end_frame
            if not (0 <= left < right <= self.n):
                raise _error("FRAME_OUT_OF_RANGE", "裁片帧区间越界或为空")
            a, b = self.us(left), self.us(right)
        if right <= left:
            raise _error("EMPTY_CLIP", "该区间没有起始于其中的展示帧")
        return Selection(Span(left, right), a, b)

    def ref(self, i, selection: Selection):
        if i not in selection.frames:
            raise _error("FRAME_OUT_OF_RANGE", "帧不属于所选区间", frame=i)
        f = self.index[i]
        t = self.us(i)
        return {"source_frame": i, "clip_frame": i - selection.frames.start,
                "pts": wire_tick(f.pts), "best_effort": wire_tick(f.best_effort),
                "effective_pts": wire_tick(self.tick(i)), "duration_ticks": wire_tick(f.duration),
                "time_base": str(self.tb), "source_ms": ms_value(t),
                "clip_ms": ms_value(t - selection.origin_us), "key_frame": bool(f.key_frame),
                "timestamp_source": ("pts" if f.pts is not None else
                                     "best_effort" if f.best_effort is not None else "previous_duration")}
