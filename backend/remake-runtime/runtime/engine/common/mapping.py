"""Independent edit provenance. Integer microseconds, exact rational interpolation.

An edge represents one affine interval mapping. Several edges may share an
operation or destination for overlays, split/merge, replacement or retiming.
The source interval is retained even when the rendered asset changes.
"""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
import re

from .intervals import Span
from .errors import EngineError
from .serialization import wire_tick

AXES = ("source", "clip", "target", "rendered")
OPERATIONS = frozenset(("keep", "trim", "split", "merge", "insert", "remove",
                        "retime", "replace", "reorder", "composite"))


def _endpoint(value):
    """Accept an exact integer or its canonical decimal wire encoding."""
    if type(value) is int:
        return value
    if isinstance(value, str) and re.fullmatch(r"0|-?[1-9][0-9]{0,39}", value):
        return int(value)
    raise EngineError("INVALID_MAPPING", "时间端点必须是整数微秒或规范的十进制整数字符串", stage="timeline")


@dataclass(frozen=True, slots=True)
class Link:
    operation_id: str
    operation: str
    source_id: str | None = None
    asset_id: str | None = None
    source: Span | None = None
    clip: Span | None = None
    target: Span | None = None
    rendered: Span | None = None

    def __post_init__(self):
        def bad():
            raise EngineError("INVALID_MAPPING", "时间映射操作与来源区间不一致", stage="timeline")

        if not isinstance(self.operation_id, str) or not self.operation_id.strip() or self.operation not in OPERATIONS:
            bad()
        if any(not isinstance(s, Span) for s in (getattr(self, k) for k in AXES) if s is not None):
            bad()
        if self.operation == "insert":
            if self.source is not None or self.source_id or self.clip is not None or not self.target:
                bad()
        elif not self.source or not self.source_id:
            bad()
        if self.operation == "remove":
            if self.target or self.rendered:
                bad()
        elif self.operation == "trim":
            if not self.clip:
                bad()
        elif not self.target:
            bad()
        if self.operation == "replace" and not self.asset_id:
            bad()
        if self.rendered and not self.target:
            bad()

    def translate(self, value: int | Fraction, from_axis: str, to_axis: str) -> Fraction | None:
        if from_axis not in AXES or to_axis not in AXES:
            raise EngineError("INVALID_AXIS", "未知时间轴", stage="timeline")
        a, b = getattr(self, from_axis), getattr(self, to_axis)
        if not a or not b or value not in a:
            return None
        return b.start + Fraction(value - a.start) * b.length / a.length

    def to_dict(self):
        spans = {k: [wire_tick(p.start), wire_tick(p.end)] if (p := getattr(self, k)) else None for k in AXES}
        return {"operation_id": self.operation_id, "operation": self.operation,
                "source_id": self.source_id, "asset_id": self.asset_id, **spans}

    @classmethod
    def from_dict(cls, obj):
        row = dict(obj)
        for k in AXES:
            if row.get(k) is not None:
                raw = row[k]
                if not isinstance(raw, (tuple, list)) or len(raw) != 2:
                    raise EngineError("INVALID_MAPPING", "时间区间格式不正确", stage="timeline")
                row[k] = Span(*map(_endpoint, raw))
        try:
            return cls(**row)
        except TypeError as err:
            raise EngineError("INVALID_MAPPING", "映射字段无效", stage="timeline") from err


@dataclass(frozen=True, slots=True)
class TimelineMapping:
    links: tuple[Link, ...]

    def map(self, value, from_axis, to_axis, *, source_id=None):
        """Return *all* matching links in stable order. No phantom time for a deletion."""
        for link in self.links:
            if source_id is not None and source_id != link.source_id:
                continue
            t = link.translate(value, from_axis, to_axis)
            if t is not None:
                yield link, t

    def to_dict(self):
        return {"unit": "us", "links": [link.to_dict() for link in self.links]}

    @classmethod
    def from_dict(cls, obj):
        if obj.get("unit") != "us" or not isinstance(obj.get("links"), list):
            raise EngineError("INVALID_MAPPING", "映射表需要微秒单位和区间列表", stage="timeline")
        return cls(tuple(Link.from_dict(link) for link in obj["links"]))
