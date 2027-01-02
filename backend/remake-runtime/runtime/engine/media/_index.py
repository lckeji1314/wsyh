"""Versioned fixed-width presentation-order index, little-endian on disk."""
from __future__ import annotations

import hashlib
import json
import mmap
import operator
import os
import struct
import tempfile
import zlib
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from engine.common.errors import EngineError, check_cancel

from ._probe import check_source, optional_int
from ._process import input_args, local_input, stream

_MAGIC = b"WSYHFI1\0"
_HEADER = struct.Struct("<8sQ32sI")  # magic, count, source/stream identity, record CRC
_ROW = struct.Struct("<qqqB")       # signed pts, best effort, duration, key flag
NOPTS = -(1 << 63)                 # FFmpeg's AV_NOPTS_VALUE
_ENTRIES = (
    "frame=stream_index,key_frame,pts,best_effort_timestamp,duration,width,height,"
    "sample_aspect_ratio:frame_side_data=:frame_tags=:"
    "stream=index,nb_read_frames,time_base:stream_tags=:stream_disposition=:stream_side_data="
)


@dataclass(frozen=True, slots=True)
class FrameStamp:
    pts: int | None
    best_effort: int | None
    duration: int | None
    key_frame: bool

    @property
    def effective_pts(self) -> int | None:
        return self.pts if self.pts is not None else self.best_effort


def _signature(meta: dict) -> bytes:
    fields = ("source_id", "stream_index", "time_base", "video_codec", "raw_width",
              "raw_height", "width", "height", "sar", "rotation")
    key = json.dumps([meta[k] for k in fields], separators=(",", ":"))
    return hashlib.sha256(key.encode("utf-8")).digest()


class FrameIndex:
    """Random access by zero-based display frame number. Close before replacing."""

    def __init__(self, dest, meta: dict):
        self.path = Path(dest)
        self._signature = _signature(meta)
        try:
            with self.path.open("rb") as fh:
                magic, count, source, crc = _HEADER.unpack(fh.read(_HEADER.size))
                if (magic != _MAGIC or count == 0 or source != self._signature or
                        os.fstat(fh.fileno()).st_size != _HEADER.size + count * _ROW.size):
                    raise ValueError
                self._map = mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ)
            with memoryview(self._map)[_HEADER.size:] as records:
                actual = zlib.crc32(records)
            if actual != crc:
                self.close()
                raise ValueError
            self._count = count
        except (OSError, struct.error, ValueError, OverflowError) as exc:
            raise EngineError("INVALID_INDEX", "帧索引损坏或与源视频流不匹配", stage="index") from exc

    def validate(self, meta: dict):
        if self._map.closed or _signature(meta) != self._signature:
            raise EngineError("INVALID_INDEX", "帧索引已关闭或与视频流不匹配", stage="index")

    def __len__(self) -> int:
        return self._count

    def __getitem__(self, number: int) -> FrameStamp:
        number = operator.index(number)
        if number < 0:
            number += self._count
        if number < 0 or number >= self._count:
            raise IndexError(number)
        if self._map.closed:
            raise EngineError("INVALID_INDEX", "帧索引已关闭", stage="index")
        pts, best, duration, key = _ROW.unpack_from(self._map, _HEADER.size + number * _ROW.size)
        return FrameStamp(None if pts == NOPTS else pts, None if best == NOPTS else best,
                          None if duration == NOPTS else duration, bool(key))

    def close(self):
        self._map.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def _timestamp(field: bytes | int | None) -> int:
    value = optional_int(field)
    return NOPTS if value is None else value


class _IndexWriter:
    """Use the same wire format and checksum for both decoder paths."""

    def __init__(self, out):
        self.out = out
        self.count = self.crc = 0
        out.write(bytes(_HEADER.size))

    def append(self, pts, best, duration, key):
        row = _ROW.pack(_timestamp(pts), _timestamp(best), _timestamp(duration), key)
        self.out.write(row)
        self.crc = zlib.crc32(row, self.crc)
        self.count += 1

    def finish(self, meta):
        if not self.count:
            raise EngineError("INDEX_FAILED", "视频无可解码帧", stage="index")
        self.out.seek(0)
        self.out.write(_HEADER.pack(_MAGIC, self.count, _signature(meta), self.crc))


def _write_records(rows, writer, meta):
    """Also require the trailing count from the same ffprobe pass.

    nb_frames in a container can count packets discarded by an edit list. It is
    deliberately not used as the number of displayed pictures.
    """
    finished = False
    sar = None
    for data, _ in rows:
        line = data.strip()
        if not line:
            continue
        kind, *parts = line.split(b"|")
        if finished:
            raise ValueError
        if kind in (b"program", b"stream_group"):
            # MPEG-TS repeats the selected stream under its program.
            continue
        fields = dict(p.split(b"=", 1) for p in parts if p)
        if kind == b"stream":
            if (int(fields[b"index"]) != meta["stream_index"] or
                    fields[b"time_base"].decode() != meta["time_base"] or
                    optional_int(fields[b"nb_read_frames"]) != writer.count):
                raise ValueError
            finished = True
            continue
        if kind != b"frame" or int(fields[b"stream_index"]) != meta["stream_index"]:
            raise ValueError
        size = int(fields[b"width"]), int(fields[b"height"])
        current_sar = fields[b"sample_aspect_ratio"]
        if size != (meta["raw_width"], meta["raw_height"]) or (
                sar is not None and current_sar != sar):
            raise EngineError("VARIABLE_GEOMETRY", "视频中途改变尺寸或像素宽高比", stage="index",
                              details={"frame": writer.count, "width": size[0], "height": size[1]})
        sar = current_sar
        key = int(fields[b"key_frame"])
        if key not in (0, 1):
            raise ValueError
        writer.append(fields[b"pts"], fields[b"best_effort_timestamp"], fields[b"duration"], key)
    if not finished or not writer.count:
        raise EngineError("INDEX_FAILED", "视频无可解码帧或帧索引输出截断", stage="index")


@contextmanager
def _atomic_index(source, meta, dest, cancel):
    """Publish only on normal exit, after the producer has confirmed EOF."""
    dest = Path(dest)
    tmp = None
    try:
        if dest.resolve() == source:
            raise EngineError("INVALID_OUTPUT", "帧索引不能覆盖源视频", stage="index")
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False, suffix=".partial") as out:
            tmp = Path(out.name)
            writer = _IndexWriter(out)
            yield writer
            writer.finish(meta)
            out.flush()
            os.fsync(out.fileno())
        check_source(source, meta, "index")
        check_cancel(cancel, "index")
        os.replace(tmp, dest)
        tmp = None
    except OSError as exc:
        raise EngineError("INDEX_WRITE_FAILED", "无法写入帧索引", stage="index") from exc
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def build_index(path, meta: dict, dest, *, cancel=None) -> FrameIndex:
    """Decode the chosen stream once via ffprobe and atomically publish its index."""
    check_cancel(cancel, "index")
    source = local_input(path, "index")
    check_source(source, meta, "index")
    # Match FFmpeg display cropping even when the left offset is unaligned.
    args = ["-flags", "+unaligned", "-select_streams", str(meta["stream_index"]), "-show_frames",
            "-count_frames", "-show_streams", "-show_entries", _ENTRIES,
            "-of", "compact=p=1:nk=0", *input_args(source)]
    try:
        with _atomic_index(source, meta, dest, cancel) as writer:
            with stream("ffprobe", args, stage="index", cancel=cancel) as rows:
                _write_records(rows, writer, meta)
    except (ValueError, KeyError, struct.error) as exc:
        raise EngineError("INDEX_FAILED", "帧索引字段或解码帧数校验失败", stage="index") from exc
    return FrameIndex(dest, meta)
