"""Half-open integer domains. No implicit conversion or float time rounding."""
from __future__ import annotations

from dataclasses import dataclass
from collections.abc import Iterable

from .errors import EngineError


@dataclass(frozen=True, slots=True, order=True)
class Span:
    start: int
    end: int

    def __post_init__(self):
        if type(self.start) is not int or type(self.end) is not int or self.end <= self.start:
            raise EngineError("INVALID_SPAN", "区间必须是非空整数半开区间", stage="timeline")

    @property
    def length(self):
        return self.end - self.start

    def __contains__(self, value):
        return self.start <= value < self.end

    def intersect(self, other: Span) -> Span | None:
        a, b = max(self.start, other.start), min(self.end, other.end)
        return Span(a, b) if a < b else None

    def split(self, cuts: Iterable[int]):
        last = self.start
        for k in cuts:
            if type(k) is not int or not last < k < self.end:
                raise EngineError("BAD_BOUNDARIES", "切点越界、重复或顺序错误", stage="detect",
                                  details={"at": k, "after": last, "before": self.end})
            yield Span(last, k)
            last = k
        yield Span(last, self.end)
