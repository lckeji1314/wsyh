"""Native FFmpeg presentation-order pixels with an independent identity check."""
from __future__ import annotations

import operator
import os
import shutil
import tempfile
from collections.abc import Iterable, Iterator, Sequence
from contextlib import closing
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path

import cv2
import numpy as np

from engine.common.errors import EngineError, check_cancel
from engine.common.jobs import LOCAL
from engine.common.timebase import MediaClock

from ._index import NOPTS, FrameIndex
from ._probe import check_source
from ._process import input_args, local_input, stream

_STATS_FMT = "FRAME {n} {ni} {ptsi} {tbi} {pts} {tb}"
_SEEK_MEMORY_LIMIT = 8 << 20


def _integer(value, name) -> int:
    try:
        if isinstance(value, (bool, np.bool_)):
            raise TypeError
        return operator.index(value)
    except TypeError as exc:
        raise EngineError("INVALID_FRAME_RANGE", f"{name} 必须是整数", stage="decode") from exc


def _shape(meta: dict, long_edge: int) -> tuple[int, int]:
    edge = _integer(long_edge, "long_edge")
    if edge < 1:
        raise EngineError("INVALID_FRAME_RANGE", "long_edge 必须为正整数", stage="decode")
    w, h = meta["width"], meta["height"]
    longest = max(w, h)
    edge = min(edge, longest, max(meta["raw_width"], meta["raw_height"]))
    return tuple(max(1, (v * edge + longest // 2) // longest) for v in (w, h))


def _selection(numbers: Sequence[int], total: int) -> str:
    """Trim by frame number. A balanced select expression handles sparse picks."""
    first, end = numbers[0], numbers[-1] + 1
    if end - first == len(numbers):
        if first == 0 and end == total:
            return ""
        return f"trim=start_frame={first}:end_frame={end},"

    def match(a, b):
        if numbers[b - 1] - numbers[a] == b - a - 1:
            if b == a + 1:
                return f"eq(n,{numbers[a]})"
            return f"between(n,{numbers[a]},{numbers[b - 1]})"
        m = (a + b) // 2
        return f"if(lt(n,{numbers[m]}),{match(a, m)},{match(m, b)})"

    return f"trim=end_frame={end},select='{match(0, len(numbers))}',"


def _pixel_filters(width, height):
    # FFmpeg autorotates before this filter. Target geometry already accounts
    # for the display matrix and SAR, so request exact square-pixel dimensions.
    return f"scale={width}:{height}:flags=lanczos,setsar=1,setpts=N"


def _raw_frames(source, meta, shape, filter_args, cancel, *, timing=None, seek_us=None,
                input_options=()):
    """Single-pass primitive. Raw source PTS is never inferred from frame rate."""
    width, height = shape
    # The output-only N clock keeps the raw muxer monotone on repeated/negative
    # PTS. ni/ptsi/tbi travel with the original input frame through the filters.
    seek_args = [] if seek_us is None else [
        "-seek_timestamp", "1", "-ss", f"{seek_us}us", "-noaccurate_seek"]
    args = [
        "-nostdin", "-xerror", "-copyts", "-filter_threads", "1", *seek_args,
        *input_options, *input_args(source),
        "-map", f"0:{meta['stream_index']}", "-an", "-sn", "-dn", *filter_args,
        "-fps_mode", "passthrough", "-enc_time_base", "demux",
        "-stats_enc_pre", "pipe:2", "-stats_enc_pre_fmt",
        _STATS_FMT if timing is None else timing.prefix + _STATS_FMT,
        "-pix_fmt", "bgr24", "-c:v", "rawvideo", "-threads:v", "1",
        "-f", "rawvideo", "pipe:1",
    ]
    with stream("ffmpeg", args, stage="decode", cancel=cancel,
                frame_size=width * height * 3, stderr_filter=timing) as records:
        for n, (data, stamp) in enumerate(records):
            try:
                out, src, pts, tbi, clock, tb = stamp.decode("ascii").split()
                if (int(out) != n or int(clock) != n or tbi != meta["time_base"] or
                        tb != meta["time_base"]):
                    raise ValueError
                frame, ticks = int(src), int(pts)
            except ValueError as exc:
                raise EngineError("FRAME_MISMATCH", "解码器帧序号或时间基不一致", stage="decode",
                                  details={"output_frame": n}) from exc
            image = np.frombuffer(data, dtype=np.uint8).reshape(height, width, 3)
            yield frame, None if ticks == NOPTS else ticks, image


def _decode(path, meta, index, numbers, long_edge, cancel, scratch=None):
    check_cancel(cancel, "decode")
    source = local_input(path, "decode")
    index.validate(meta)
    check_source(source, meta, "decode")
    w, h = _shape(meta, long_edge)
    if not numbers:
        return
    filters = _selection(numbers, len(index)) + _pixel_filters(w, h)
    filter_args = ["-vf", filters]
    if len(filters) > 12000:  # Keep long sparse selections off the Windows command line.
        script = scratch / "select.txt"
        script.write_text(filters, encoding="ascii")
        filter_args = ["-/filter:v", str(script)]
    seen = 0
    with closing(_raw_frames(source, meta, (w, h), filter_args, cancel)) as raw:
        for frame, pts, image in raw:
            expected = numbers[seen] if seen < len(numbers) else None
            if expected != frame or index[frame].pts != pts:
                raise EngineError("FRAME_MISMATCH", "原始帧编号或时间戳与帧索引不一致", stage="decode",
                                  details={"expected_frame": expected, "actual_frame": frame,
                                           "actual_pts": pts})
            seen += 1
            yield frame, image
    if seen != len(numbers):
        raise EngineError("FRAME_MISMATCH", "图像数量与帧索引不一致", stage="decode",
                          details={"expected": len(numbers), "actual": seen})
    check_source(source, meta, "decode")


@dataclass(slots=True)
class SeekAttempt:
    """Per-window accounting. A zero origin means the strict path was used."""

    clock: MediaClock
    attempted: bool = False
    origin: int = 0
    reason: str | None = None


def _seek_plan(index, meta, start, report, cancel):
    """Only try the verified H.264/MOV path on an unambiguous original clock."""
    if report.clock.index is not index:
        raise EngineError("INVALID_INDEX", "定位时钟与帧索引不一致", stage="decode")
    summary = report.clock.summary()
    if summary["missing_pts"] or summary["duplicate_pts"]:
        report.reason = "ambiguous_pts"
        return None
    if meta["video_codec"] != "h264" or "mov" not in meta.get("format_name", "").split(","):
        report.reason = "unsupported_format"
        return None
    # Seek to the requested picture, *without* FFmpeg's accurate-seek trim.
    # The first decoded picture must then prove the predicted random access point.
    us = int(index[start].pts * Fraction(meta["time_base"]) * 1_000_000)
    if not 0 < us < 1 << 63:
        report.reason = "unsafe_timestamp"
        return None
    for anchor in range(start, 0, -1):
        if not anchor % 512:
            check_cancel(cancel, "decode")
        if index[anchor].key_frame:
            return anchor, us
    report.reason = "no_later_keyframe"
    return None


class _SeekMonitor:
    """Separate a timing-parser rejection from actual media decoder failures."""

    def __init__(self, meta):
        from ._stream import _Timing
        self.timing = _Timing(meta)
        self.prefix = self.timing.prefix
        self.parser_failed = self.warned = False

    def __call__(self, data):
        try:
            diagnostic = self.timing(data)
        except ValueError:
            self.parser_failed = True
            raise
        if b"[warning]" in diagnostic:
            self.warned = True
        return diagnostic


def _stage_seek(source, meta, index, numbers, shape, plan, staged, cancel, monitor):
    """Validate a trial decode in isolation before exposing any of its pixels."""
    anchor, seek_us = plan
    prefix = numbers.start - anchor
    timing = monitor.timing
    # Send the actual first picture through the same provenance channel as the
    # requested pictures. Keep ni (local decoder number) distinct from the
    # filter output counter after select. Only the proven offset maps ni globally.
    filters = (f"trim=end_frame={numbers.stop-anchor},"
               f"select='eq(n,0)+gte(n,{prefix})',{timing.name}=checksum=0,"
               + _pixel_filters(*shape))
    seen = 0
    with closing(_raw_frames(source, meta, shape, ["-vf", filters], cancel,
                             timing=monitor, seek_us=seek_us)) as raw:
        for n, (local, pts, image) in enumerate(raw):
            check_cancel(cancel, "decode")
            i = anchor if n == 0 else numbers.start + seen
            stamp = timing.take(n, pts, n)
            if local != i - anchor or i >= numbers.stop or stamp != index[i]:
                raise EngineError("FRAME_MISMATCH", "输入定位后的原始帧信息不匹配", stage="decode",
                                  details={"expected": i, "local": local, "pts": pts})
            if i >= numbers.start:
                try:
                    staged.write(image)
                except OSError as exc:
                    raise EngineError("SEEK_STORAGE_UNAVAILABLE", "定位暂存失败", stage="decode") from exc
                seen += 1
    timing.finish(seen + int(prefix > 0))
    if monitor.warned:
        raise EngineError("SEEK_WARNING", "输入定位产生解码警告", stage="decode")
    if seen != len(numbers):
        raise EngineError("FRAME_MISMATCH", "输入定位后的图像数量不符", stage="decode")
    check_source(source, meta, "decode")


def _check_space(folder, payload):
    if payload <= _SEEK_MEMORY_LIMIT:
        return
    try:
        folder.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(folder).free < payload:
            raise EngineError("SEEK_STORAGE_UNAVAILABLE", "定位暂存空间不足", stage="decode")
    except OSError as exc:
        raise EngineError("SEEK_STORAGE_UNAVAILABLE", "无法建立定位暂存", stage="decode") from exc


def _replay(staged, numbers, shape, cancel):
    w, h = shape
    size = w * h * 3
    for i in numbers:
        check_cancel(cancel, "decode")
        try:
            data = staged.read(size)
        except OSError as exc:
            raise EngineError("DECODE_FAILED", "暂存的定位帧不可读", stage="decode") from exc
        if len(data) != size:
            raise EngineError("DECODE_FAILED", "暂存的定位帧被截断", stage="decode")
        yield i, np.frombuffer(data, dtype=np.uint8).reshape(h, w, 3)


def _seek_or_decode(path, meta, index, numbers, long_edge, cancel, report):
    check_cancel(cancel, "decode")
    source = local_input(path, "decode")
    index.validate(meta)
    check_source(source, meta, "decode")
    plan = _seek_plan(index, meta, numbers.start, report, cancel)
    if plan is not None:
        shape = _shape(meta, long_edge)
        w, h = shape
        payload = len(numbers) * w * h * 3
        folder = LOCAL / "tmp" / "segments"
        # Stage a single window. No detector or callback sees a trial that may
        # later fail provenance checks, including an EOF mismatch on the last frame.
        with tempfile.SpooledTemporaryFile(max_size=_SEEK_MEMORY_LIMIT, dir=folder) as staged:
            monitor = _SeekMonitor(meta)
            try:
                _check_space(folder, payload)
                report.attempted = True
                _stage_seek(source, meta, index, numbers, shape, plan, staged, cancel, monitor)
                try:
                    if staged.tell() != payload:
                        raise EngineError("FRAME_MISMATCH", "定位暂存帧数不完整", stage="decode")
                    staged.seek(0)
                except OSError as exc:
                    raise EngineError("SEEK_STORAGE_UNAVAILABLE", "定位暂存不可读", stage="decode") from exc
            except EngineError as exc:
                if exc.code == "DECODE_FAILED" and monitor.parser_failed:
                    report.reason = "SEEK_METADATA_UNAVAILABLE"
                elif exc.code in ("FRAME_MISMATCH", "STREAM_INDEX_UNAVAILABLE",
                                  "SEEK_WARNING", "SEEK_STORAGE_UNAVAILABLE"):
                    report.reason = exc.code
                else:
                    raise
            else:
                report.origin = plan[0]
                yield from _replay(staged, numbers, shape, cancel)
                check_source(source, meta, "decode")
                return
    yield from _decode(path, meta, index, numbers, long_edge, cancel)


def iter_frames(path, meta: dict, index: FrameIndex, *, long_edge: int = 384,
                start: int = 0, end: int | None = None, cancel=None, seek: SeekAttempt | None = None
                ) -> Iterator[tuple[int, np.ndarray]]:
    """Yield (absolute frame number, read-only uint8 BGR) for [start, end).

    Only independent windows opt in by supplying a fresh SeekAttempt.
    """
    start = _integer(start, "start")
    end = len(index) if end is None else _integer(end, "end")
    if not 0 <= start <= end <= len(index):
        raise EngineError("INVALID_FRAME_RANGE", "解码范围超出帧索引", stage="decode")
    numbers = range(start, end)
    if seek is not None and start and numbers:
        yield from _seek_or_decode(path, meta, index, numbers, long_edge, cancel, seek)
    else:
        yield from _decode(path, meta, index, numbers, long_edge, cancel)


def _publish(scratch: Path, folder: Path, names, protected, cancel):
    """Keep prior outputs usable on cancellation or a failed replacement."""
    done = []
    try:
        for name in names:
            check_cancel(cancel, "export")
            target = folder / name
            if target.resolve() in protected or target.is_symlink() or target.is_dir():
                raise EngineError("INVALID_OUTPUT", "目标文件不可覆盖", stage="export")
            prior = None
            if target.exists():
                prior = scratch / (name + ".previous")
                os.replace(target, prior)
            done.append((target, prior))
            os.replace(scratch / name, target)
        check_cancel(cancel, "export")
    except BaseException:
        for target, prior in reversed(done):
            if prior is None:
                target.unlink(missing_ok=True)
            else:
                os.replace(prior, target)
        raise


def export_frames(path, meta: dict, index: FrameIndex, indices: Iterable[int], out_dir,
                  *, long_edge: int = 960, cancel=None) -> dict[int, str]:
    """Decode exact original frame numbers, returning one JPEG basename per pick."""
    check_cancel(cancel, "export")
    numbers = sorted({_integer(i, "index") for i in indices})
    if not numbers:
        return {}
    if numbers[0] < 0 or numbers[-1] >= len(index):
        raise EngineError("INVALID_FRAME_RANGE", "导出帧号超出帧索引", stage="export")
    folder = Path(out_dir)
    names = {}
    options = [cv2.IMWRITE_JPEG_QUALITY, 95, cv2.IMWRITE_JPEG_SAMPLING_FACTOR,
               cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444]
    try:
        folder.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=folder, prefix=".frames-") as tmp:
            scratch = Path(tmp)
            with closing(_decode(path, meta, index, numbers, long_edge, cancel, scratch)) as frames:
                for number, image in frames:
                    ok, jpeg = cv2.imencode(".jpg", image, options)
                    if not ok:
                        raise EngineError("EXPORT_FAILED", "JPEG 编码失败", stage="export")
                    name = f"frame_{number:08d}.jpg"
                    (scratch / name).write_bytes(memoryview(jpeg))
                    names[number] = name
            protected = {Path(path).resolve(), index.path.resolve()}
            _publish(scratch, folder, names.values(), protected, cancel)
    except (OSError, cv2.error) as exc:
        raise EngineError("EXPORT_FAILED", "无法导出 JPEG 帧", stage="export") from exc
    return names
