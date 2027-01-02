"""Small binary pipes for FFmpeg. Readers work on Windows anonymous pipes too."""
from __future__ import annotations

import os
import queue
import shutil
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from engine.common.errors import EngineError, check_cancel

# Never hand an input URL, manifest or playlist demuxer to FFmpeg.
_FORMATS = "mov,matroska,avi,flv,mpegts,mpeg,asf,ogg,mxf"
_BAD_WARNINGS = (b"file ended prematurely", b"truncated", b"partial file",
                 b"packet corrupt", b"corrupt decoded frame", b"invalid nal unit",
                 b"invalid data found", b"error while decoding", b"premature end")
_STATS = b"FRAME "


def local_input(path, stage: str) -> Path:
    try:
        name = os.fsdecode(path)
        if (not name or name.replace("\\", "/").startswith("//") or
                ":" in os.path.splitdrive(name)[1] or "://" in name):
            raise ValueError
        source = Path(name).resolve(strict=True)
        if str(source).startswith(("//", "\\\\")) or not source.is_file():
            raise ValueError
        return source
    except (OSError, RuntimeError, ValueError, TypeError) as exc:
        raise EngineError("INVALID_INPUT", "仅支持可读的本地视频文件", stage=stage) from exc


def input_args(source: Path) -> list[str]:
    return ["-protocol_whitelist", "file", "-format_whitelist", _FORMATS,
            "-threads", "1", "-err_detect", "+explode", "-i", str(source)]


def _program(name: str, stage: str) -> str:
    path = shutil.which(os.environ.get("WSYH_" + name.upper()) or name)
    if not path:
        raise EngineError("MEDIA_TOOL_MISSING", f"找不到 {name} 可执行文件", stage=stage)
    return path


@contextmanager
def stream(tool: str, args: list[str], *, stage: str, cancel=None,
           frame_size: int = 0,
           stderr_filter: Callable[[bytes], bytes] | None = None
           ) -> Iterator[Iterator[tuple[bytes, bytes]]]:
    """Pair each raw frame with its pre-encoder stats, or yield ffprobe lines.

    Both pipes must drain concurrently. Bounded queues provide back pressure and
    allow polling cancellation even while an input is being scanned or filtered.
    """
    check_cancel(cancel, stage)
    logging = ["-loglevel", "level+info", "-nostats"] if stderr_filter else [
        "-loglevel", "level+warning"]
    cmd = [_program(tool, stage), "-hide_banner", *logging, *args]
    code = {"probe": "PROBE_FAILED", "index": "INDEX_FAILED",
            "decode": "DECODE_FAILED"}[stage]
    try:
        proc = subprocess.Popen(
            cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as exc:
        raise EngineError("MEDIA_TOOL_MISSING", f"无法启动 {tool}", stage=stage) from exc

    stop = threading.Event()
    outputs = queue.Queue(maxsize=3 if frame_size else 512)
    stats = queue.Queue(maxsize=128)
    failures = []
    deadline = time.monotonic() + 60 if stage == "probe" else None

    def put(q, value):
        while not stop.is_set():
            try:
                q.put(value, timeout=0.1)
                return
            except queue.Full:
                pass

    def pump(pipe, q, stderr):
        try:
            while not stop.is_set():
                binary = frame_size and not stderr
                data = pipe.read(frame_size) if binary else pipe.readline(65536)
                if not data:
                    break
                if not binary and not data.endswith(b"\n"):
                    failures.append("FFmpeg 输出行过长或截断")
                    break
                if stderr:
                    if stderr_filter is not None:
                        try:
                            data = stderr_filter(data)
                        except ValueError as exc:
                            # Only a failure of the optional timestamp parser
                            # authorizes a retry. I/O, FFmpeg errors and broken
                            # pixel streams remain fatal to this operation.
                            failures.append(EngineError(
                                "STREAM_INDEX_UNAVAILABLE", "无法校验流式时间记录",
                                stage=stage, details={"reason":str(exc)}))
                            break
                    if frame_size and data.startswith(_STATS):
                        put(q, data[len(_STATS):])
                    elif any(x in data for x in (b"[error]", b"[fatal]", b"[panic]")) or any(
                            token in data.lower() for token in _BAD_WARNINGS):
                        failures.append(data[:1024].decode("utf-8", "replace").strip())
                        break
                else:
                    put(q, data)
        except (ValueError, OSError) as exc:
            failures.append(str(exc))
        finally:
            put(q, None)

    def poll():
        check_cancel(cancel, stage)
        if failures:
            if isinstance(failures[0], EngineError):
                raise failures[0]
            raise EngineError(code, f"{tool} 读取媒体失败", stage=stage,
                              details={"reason": failures[0]})
        if deadline and time.monotonic() > deadline:
            raise EngineError("PROBE_TIMEOUT", "媒体探测超时", stage=stage)

    def take(q, *, need_stamp=False):
        # A stats record is written *before* its raw frame. A missing side
        # channel must not block forever behind a full pixel queue.
        timeout = time.monotonic() + 10 if need_stamp else None
        while True:
            poll()
            try:
                return q.get(timeout=0.1)
            except queue.Empty:
                if timeout and time.monotonic() > timeout:
                    raise EngineError(code, "未收到图像对应的原始帧信息", stage=stage)

    def records():
        while (data := take(outputs)) is not None:
            stamp = take(stats, need_stamp=True) if frame_size else b""
            if stamp is None or (frame_size and len(data) != frame_size):
                raise EngineError(code, "原始帧或帧时间信息截断", stage=stage)
            yield data, stamp
        if take(stats) is not None:
            raise EngineError(code, "图像数量与帧时间信息数量不一致", stage=stage)
        while proc.poll() is None:
            poll()
            stop.wait(0.03)
        poll()
        if proc.returncode:
            raise EngineError(code, f"{tool} 未正常完成", stage=stage,
                              details={"returncode": proc.returncode})

    workers = [threading.Thread(target=pump, args=(proc.stdout, outputs, False), daemon=True),
               threading.Thread(target=pump, args=(proc.stderr, stats, True), daemon=True)]
    try:
        for worker in workers:
            worker.start()
        yield records()
    finally:
        stop.set()
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        for worker in workers:
            if worker.ident is not None:
                worker.join()
        proc.stdout.close()
        proc.stderr.close()
