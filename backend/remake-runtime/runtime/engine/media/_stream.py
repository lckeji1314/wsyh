"""Optional one-pass pixel and index production with explicit strict fallback."""
from __future__ import annotations

import re
import secrets
from collections import deque
from collections.abc import Iterator
from contextlib import closing

import numpy as np

from engine.common.errors import EngineError, check_cancel

from ._decode import _pixel_filters, _raw_frames, _shape
from ._index import FrameStamp, _atomic_index
from ._probe import check_source
from ._process import local_input

_INFO = re.compile(rb"^(?:\[[^\]\r\n]+ @ [^\]\r\n]+\] )*\[info\] ")
_FRAME = re.compile(
    rb"n:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+\s+duration:\s*(\d+)\s+"
    rb"duration_time:(\S+)\s+fmt:\S+\s+.*?\bsar:(\d+/\d+) s:(\d+)x(\d+) "
    rb"i:\S+ iskey:([01]) type:\S+"
)


def _unavailable(reason, **details):
    return EngineError("STREAM_INDEX_UNAVAILABLE", "单次解码无法确认完整的源帧时序",
                       stage="decode", details={"reason": reason, **details})


def index_preflight(meta: dict) -> None:
    """Refuse unreliable stream timing before launching a pixel decoder."""
    fmt = meta.get("format_name")
    if fmt in ("flv", "mpeg"):
        name = "FLV" if fmt == "flv" else "MPEG-PS"
        raise _unavailable(f"{name} 流式解码无法核实逐帧像素宽高比", before_decode=True)
    if fmt == "mpegts":
        if meta.get("video_codec") not in ("h264", "hevc", "mpeg2video"):
            raise _unavailable("MPEG-TS 视频编码未经流式时序验证", before_decode=True)
        if not meta.get("ts_in_program"):
            raise _unavailable("MPEG-TS 所选视频无节目表映射", before_decode=True)


class _Timing:
    """Read showinfo *before* any output-only scale and clock rewrite.

    FFmpeg writes av_log messages and pre-encoder stats concurrently on stderr.
    A stats record can interrupt any log line, even between its prefix and body.
    A per-run marker lets us restore that line without treating metadata as stats.
    The pipe reader publishes each showinfo record before the corresponding stats.
    """

    def __init__(self, meta):
        token = secrets.token_hex(12)
        self.prefix = f"IDX{token}-"
        self.marker = self.prefix.encode()
        self.name = f"showinfo@idx{token}"
        self.tag = f"[{self.name} @ ".encode()
        self.time_base = meta["time_base"].encode()
        self.size = meta["raw_width"], meta["raw_height"]
        if meta["rotation"] % 180:
            self.size = self.size[::-1]
        self.partial = b""
        self.configured = False
        self.sar = None
        self.count = 0
        self.pending = deque()

    def __call__(self, data: bytes) -> bytes:
        """Run on the stderr reader thread. Return just stats and diagnostics."""
        before, marker, stats = data.partition(self.marker)
        line = self.partial + before
        if len(line) > 65536:
            raise ValueError("FFmpeg 日志行过长")
        if marker:
            if not stats.startswith(b"FRAME "):
                raise ValueError("编码器统计中断")
            self.partial = line
            return stats
        self.partial = b""
        if line.startswith(self.tag):
            body = line.partition(b"] [info] ")[2].strip()
            if body.startswith(b"config in time_base:"):
                time_base = body.split(b":", 1)[1].split(b",", 1)[0].strip()
                if self.configured or time_base != self.time_base:
                    raise ValueError("源帧时基或滤镜配置改变")
                self.configured = True
            elif body.startswith(b"n:"):
                self._push(body)
        if line.startswith(b"FRAME "):
            raise ValueError("收到无标识的帧统计")
        # Info lines can include arbitrary file names and tags. Do not classify
        # their content (e.g. a title containing "truncated") as a warning.
        return b"" if _INFO.match(line) else line

    def _push(self, body):
        match = _FRAME.match(body)
        if not self.configured or not match or len(self.pending) >= 256:
            raise ValueError("源帧信息缺失、无法解析或超出缓冲区")
        number, best, duration, duration_time, sar, width, height, key = match.groups()
        if ((int(width), int(height)) != self.size or
                self.sar is not None and self.sar != sar):
            raise ValueError("展示帧尺寸或像素宽高比改变")
        ticks = int(duration)
        # AVFrame.duration == 0 means unknown. FFprobe prints N/A for
        # the same frame. Keep the PTS and leave duration absent in both
        # paths, while still rejecting inconsistent diagnostic records.
        if (int(number) != self.count or ticks >= 1 << 63 or
                (not ticks and not re.fullmatch(rb"0(?:\.0+)?", duration_time))):
            raise ValueError("源帧序号或时长无效")
        self.sar = sar
        self.pending.append((self.count, int(best), ticks or None, key == b"1"))
        self.count += 1

    def take(self, frame, pts, expected):
        # The showinfo input clock uses FFmpeg's decoder best-effort timestamp.
        # Accept only pictures where this agrees with the original input PTS
        # attached to the frame by stats_enc_pre. Never derive missing fields.
        if not self.pending:
            raise _unavailable("缺少源帧信息", frame=expected)
        number, best, duration, key = self.pending.popleft()
        if frame != expected or frame != number or pts != best or not -(1 << 63) < best < 1 << 63:
            raise _unavailable("源帧时间戳或序号与输出不一致", frame=expected)
        return FrameStamp(pts, best, duration, key)

    def finish(self, count):
        if not count or self.partial or self.pending or count != self.count:
            raise _unavailable("展示帧数量不一致或输出截断", frames=count)


def iter_indexed_frames(path, meta: dict, dest, *, long_edge: int = 384, cancel=None
                        ) -> Iterator[tuple[int, FrameStamp, np.ndarray]]:
    """Yield (absolute frame number, source stamp, read-only uint8 BGR).

    Only exhausting the iterator publishes dest. Close on early exit. On
    STREAM_INDEX_UNAVAILABLE discard provisional results and restart in strict
    mode (build_index and iter_frames). No fallback or second pass is implicit.
    """
    check_cancel(cancel, "decode")
    source = local_input(path, "decode")
    check_source(source, meta, "decode")
    shape = _shape(meta, long_edge)
    index_preflight(meta)
    # On TS, FFmpeg's heuristic stream discovery can override each frame's
    # SAR with the stream-level value before showinfo sees the frame.
    input_options = ("-nofind_stream_info",) if meta.get("format_name") == "mpegts" else ()
    timing = _Timing(meta)
    filters = f"{timing.name}=checksum=0," + _pixel_filters(*shape)
    with _atomic_index(source, meta, dest, cancel) as writer:
        try:
            with closing(_raw_frames(source, meta, shape, ["-vf", filters], cancel,
                                     timing=timing, input_options=input_options)) as raw:
                for frame, pts, image in raw:
                    stamp = timing.take(frame, pts, writer.count)
                    writer.append(stamp.pts, stamp.best_effort, stamp.duration, stamp.key_frame)
                    yield frame, stamp, image
            timing.finish(writer.count)
        except EngineError as exc:
            if exc.code == "FRAME_MISMATCH":
                raise _unavailable(exc.details.get("reason", exc.message), frame=writer.count,
                                   cause=exc.code) from exc
            raise
