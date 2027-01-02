"""Extract the one video stream used by every downstream operation."""
from __future__ import annotations

import hashlib
import json
from decimal import Decimal, ROUND_HALF_UP
from fractions import Fraction
from pathlib import Path

from engine.common.errors import EngineError

from ._process import input_args, local_input, stream

_ENTRIES = (
    "stream=index,codec_name,codec_type,width,height,coded_width,coded_height,"
    "pix_fmt,r_frame_rate,avg_frame_rate,time_base,start_pts,start_time,duration_ts,"
    "duration,nb_frames,sample_aspect_ratio,channels,channel_layout,sample_rate:"
    "stream_disposition=default,attached_pic,timed_thumbnails,still_image:"
    "stream_side_data=rotation:stream_tags=rotate:format=format_name,start_time,duration"
)


def _identity(source: Path, stage: str) -> tuple[str, int]:
    """Detect file changes between passes without serializing a local path."""
    try:
        info = source.stat()
    except OSError as exc:
        raise EngineError("INVALID_INPUT", "无法读取源文件", stage=stage) from exc
    key = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
    return hashlib.sha256(str(key).encode()).hexdigest(), info.st_size


def check_source(source: Path, meta: dict, stage: str) -> None:
    if _identity(source, stage)[0] != meta["source_id"]:
        raise EngineError("SOURCE_CHANGED", "源文件与探测时的文件不一致", stage=stage)


def optional_int(value) -> int | None:
    return None if value in (None, "N/A", b"N/A") else int(value)


def _units(value, factor: int) -> int | None:
    if value in (None, "N/A"):
        return None
    return int((Decimal(value) * factor).to_integral_value(rounding=ROUND_HALF_UP))


def _audio(s: dict) -> dict:
    return {
        "index": s["index"], "codec_name": s.get("codec_name"),
        "sample_rate": optional_int(s.get("sample_rate")),
        "channels": s.get("channels"), "channel_layout": s.get("channel_layout"),
        "time_base": s.get("time_base"), "start_pts": optional_int(s.get("start_pts")),
        "start_time_us": _units(s.get("start_time"), 1_000_000),
        "duration_ms": _units(s.get("duration"), 1000),
        "default": bool(s.get("disposition", {}).get("default")),
    }


def _choose_video(streams: list[dict], requested: int | None) -> dict:
    candidates = [
        s for s in streams if s.get("codec_type") == "video"
        and not any(s.get("disposition", {}).get(k)
                    for k in ("attached_pic", "timed_thumbnails", "still_image"))
    ]
    if requested is not None:
        for s in candidates:
            if type(requested) is int and s["index"] == requested:
                return s
        raise EngineError("INVALID_STREAM", "指定的绝对流编号不是可用的视频流", stage="probe")
    if not candidates:
        raise EngineError("NO_VIDEO_STREAM", "找不到可用的视频流", stage="probe")
    # Match the common default-track convention. Ties go to the larger picture,
    # then the first stream. No downstream command relies on FFmpeg auto-selection.
    return max(candidates, key=lambda s: (
        s.get("disposition", {}).get("default", 0),
        s.get("width", 0) * s.get("height", 0), -s["index"],
    ))


def _video_info(video: dict) -> dict:
    w, h = video["width"], video["height"]
    if min(w, h) <= 0 or Fraction(video["time_base"]) <= 0:
        raise ValueError
    sar = video.get("sample_aspect_ratio")
    ratio = Fraction(1) if sar in (None, "N/A", "0:1") else Fraction(sar.replace(":", "/"))
    if ratio <= 0:
        raise ValueError
    rotation = next((d["rotation"] for d in video.get("side_data_list", []) if "rotation" in d),
                    video.get("tags", {}).get("rotate", "0"))
    angle = Decimal(rotation)
    if angle % 90:
        raise EngineError("UNSUPPORTED_ROTATION", "仅支持直角倍数的显示旋转", stage="probe",
                          details={"rotation": str(angle)})
    display_w = max(1, int(w * ratio + Fraction(1, 2)))
    display_h = h
    if angle % 180:
        display_w, display_h = display_h, display_w
    return {
        "stream_index": video["index"], "video_codec": video["codec_name"],
        "width": display_w, "height": display_h,
        "coded_width": video.get("coded_width") or w,
        "coded_height": video.get("coded_height") or h,
        "raw_width": w, "raw_height": h, "pix_fmt": video.get("pix_fmt"),
        "rotation": int(angle), "sar": f"{ratio.numerator}:{ratio.denominator}",
        "time_base": video["time_base"], "start_pts": optional_int(video.get("start_pts")),
        "stream_start_us": _units(video.get("start_time"), 1_000_000),
        "stream_duration_ms": _units(video.get("duration"), 1000),
        "duration_ts": optional_int(video.get("duration_ts")),
        "nb_frames": optional_int(video.get("nb_frames")),
        "avg_frame_rate": video.get("avg_frame_rate", "0/0"),
        "r_frame_rate": video.get("r_frame_rate", "0/0"),
    }


def probe(path, stream_index: int | None = None, *, cancel=None) -> dict:
    """Return JSON-safe source metadata. Stream indices are absolute.

    width/height describe square-pixel display, raw_* the decoded pre-rotation
    picture. Container and stream timing are separate, including unknown values.
    """
    source = local_input(path, "probe")
    source_id, size = _identity(source, "probe")
    args = ["-show_entries", _ENTRIES, "-of", "json", *input_args(source)]
    result = bytearray()
    with stream("ffprobe", args, stage="probe", cancel=cancel) as lines:
        for data, _ in lines:
            result.extend(data)
            if len(result) > 4 * 1024 * 1024:
                raise EngineError("PROBE_FAILED", "媒体元数据过大", stage="probe")
    try:
        parsed = json.loads(result)
        streams = parsed["streams"]
        fmt = parsed["format"]
        meta = _video_info(_choose_video(streams, stream_index))
        if fmt["format_name"] == "mpegts":
            meta["ts_in_program"] = any(
                member.get("index") == meta["stream_index"]
                for program in parsed.get("programs", [])
                for member in program.get("streams", [])
            )
        meta.update({
            "audio_streams": [_audio(s) for s in streams if s.get("codec_type") == "audio"],
            "container_start_us": _units(fmt.get("start_time"), 1_000_000),
            "duration_ms": _units(fmt.get("duration"), 1000),
            "format_name": fmt["format_name"], "source_id": source_id, "size_bytes": size,
        })
    except (KeyError, ValueError, ArithmeticError, TypeError) as exc:
        raise EngineError("PROBE_FAILED", "媒体元数据缺失或无效", stage="probe") from exc
    check_source(source, meta, "probe")
    return meta
