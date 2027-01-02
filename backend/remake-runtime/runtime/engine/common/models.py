"""Input settings. The worker accepts local files and explicit frame/time domains."""
from __future__ import annotations
from dataclasses import dataclass
from pathlib import Path
import math

from .errors import EngineError
from .jobs import LOCAL


@dataclass(frozen=True, slots=True)
class AnalysisRequest:
    source: Path
    out: Path | None = None
    stream_index: int | None = None
    start_frame: int | None = None
    end_frame: int | None = None
    start_ms: str | None = None
    end_ms: str | None = None
    long_edge: int = 384
    image_edge: int = 960
    sample_ms: int = 5000
    mode: str = "d2"
    segment_seconds: float = 30.0
    decode: str = "strict"
    images: str | None = None
    cache_dir: Path = LOCAL / "cache" / "engine"
    use_cache: bool = True

    def __post_init__(self):
        if self.images is None:
            object.__setattr__(self, "images", "all" if self.out is not None else "none")
        if self.decode not in ("strict", "stream", "independent"):
            raise EngineError("INVALID_DECODE", "未知媒体解码模式", stage="input")
        if self.mode not in ("d1", "d2") or self.images not in ("all", "anchors", "representative", "none"):
            raise EngineError("INVALID_MODE", "未知算法或图片导出模式", stage="input")
        if not 64 <= self.long_edge <= 768 or not 32 <= self.image_edge <= 4096:
            raise EngineError("INVALID_SIZE", "分析长边须在 64–768，图片长边须在 32–4096", stage="input")
        if (not math.isfinite(self.segment_seconds) or not 0 <= self.segment_seconds <= 86400
                or self.sample_ms < 0 or (self.stream_index is not None and self.stream_index < 0)):
            raise EngineError("INVALID_CONFIG", "分段、流编号或补采参数不合法", stage="input")
        if self.out is None and self.images != "none":
            raise EngineError("OUTPUT_REQUIRED", "导出图片需指定输出目录", stage="input")

    def selection(self):
        return {k: getattr(self, k) for k in ("start_frame", "end_frame", "start_ms", "end_ms")}

    def settings(self):
        return {"mode": self.mode, "long_edge": self.long_edge, "decode": self.decode,
                "segment_seconds": self.segment_seconds, "sample_ms": self.sample_ms}
