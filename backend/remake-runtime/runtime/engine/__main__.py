"""Local JSON worker. Use python -m engine --help from the project directory."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import sys

from . import __version__
from .common.errors import EngineError, check_cancel
from .common.jobs import Job, LOCAL
from .common.serialization import dumps, local_source

# Keep automatic math-library pools from oversubscribing a job.
os.environ["OPENBLAS_NUM_THREADS"] = "1"
os.environ["OMP_NUM_THREADS"] = "1"
os.environ["MKL_NUM_THREADS"] = "1"


class CliParser(argparse.ArgumentParser):
    def error(self, message):
        raise EngineError("INVALID_ARGUMENT", message, stage="cli")


def parser():
    root = CliParser(prog="remake", description="WSYH 本地媒体分析引擎")
    root.add_argument("--version", action="version", version=__version__)
    entries = root.add_subparsers(dest="command", required=True)
    for name in ("probe", "analyze", "inspect-frame", "extract-frames", "cache", "verify"):
        cmd = entries.add_parser(name, allow_abbrev=False)
        cmd.add_argument("--timeout-s", type=float, default=0)
        cmd.add_argument("--cancel-file", type=Path)
        cmd.add_argument("--progress", action="store_true")
        if name == "verify":
            continue
        cmd.add_argument("--cache-dir", type=Path, default=LOCAL / "cache" / "engine")
        if name == "cache":
            cmd.add_argument("action", choices=["info"], nargs="?", default="info")
            continue
        if name == "analyze":
            source = cmd.add_mutually_exclusive_group(required=True)
            source.add_argument("--input", type=Path)
            source.add_argument("--request", type=Path, help="使用 analysis-request.schema.json 的本地文件")
        else:
            cmd.add_argument("--input", required=True, type=Path)
        cmd.add_argument("--stream-index", type=int)
        if name == "probe":
            cmd.add_argument("--indexed", action="store_true", help="逐帧校验并建立索引")
        cmd.add_argument("--no-cache", action="store_true")
        if name == "probe":
            continue
        cmd.add_argument("--out", type=Path, help="不存在或为空的输出目录")
        cmd.add_argument("--summary", action="store_true", help="完整结果写入 --out，仅输出简短回执")
        cmd.add_argument("--image-edge", type=int, default=960)
        if name == "analyze":
            cmd.add_argument("--mode", choices=["d1", "d2"], default="d2")
            cmd.add_argument("--decode", choices=["strict", "stream", "independent"], default="strict",
                             help="严格索引或边解码边建索引。流式模式不能验证时显式回退。")
            cmd.add_argument("--long-edge", type=int, default=384)
            cmd.add_argument("--sample-ms", type=int, default=5000)
            cmd.add_argument("--segment-seconds", type=float, default=30.0)
            cmd.add_argument("--images", choices=["all", "anchors", "representative", "none"])
            cmd.add_argument("--no-images", action="store_const", dest="images", const="none")
            cmd.add_argument("--start-frame", type=int)
            cmd.add_argument("--end-frame", type=int, help="右端点不包含")
            cmd.add_argument("--start-ms")
            cmd.add_argument("--end-ms")
        else:
            cmd.add_argument("--frame", type=int, action="append", default=[])
            cmd.add_argument("--time-ms", action="append", default=[])
            cmd.add_argument("--policy", choices=["display", "nearest", "start"], default="display")
    return root


def _load_request(path):
    from .common.models import AnalysisRequest

    def bad(msg):
        raise EngineError("INVALID_REQUEST", msg, stage="input")

    def unique(keys):
        data = {}
        for name, value in keys:
            if name in data:
                bad("JSON 输入含重复的字段名")
            data[name] = value
        return data

    path = local_source(path)
    if path.stat().st_size > 65536:
        bad("作业 JSON 不得超过 64 KiB")
    try:
        obj = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique,
                         parse_constant=lambda v: bad("不支持非有限值"))
    except (ValueError, RecursionError) as err:
        raise EngineError("INVALID_REQUEST", "无法解析作业 JSON", stage="input") from err
    if not isinstance(obj, dict) or obj.get("schema_version") != "1.0" or not obj.get("input"):
        bad("作业应包含 schema_version=1.0 和 input")
    obj.pop("schema_version")
    types = {"input": (str,), "out": (str,), "images": (str,), "mode": (str,),
             "start_frame": (int,), "end_frame": (int,), "stream_index": (int,),
             "start_ms": (int, float, str), "end_ms": (int, float, str), "decode": (str,),
             "use_cache": (bool,), "sample_ms": (int,), "long_edge": (int,),
             "image_edge": (int,), "segment_seconds": (int, float)}
    for key, value in obj.items():
        if key not in types or type(value) not in types[key]:
            bad(f"未知字段或类型错误 {key}")
        if isinstance(value, str) and (not value or "\x00" in value):
            bad("不允许空字符串或空字符")
        if isinstance(value, (int, float)) and not -2**63 < value < 2**63:
            bad("数值超出范围")
    obj["source"] = local_source(obj.pop("input"))
    if "out" in obj:
        obj["out"] = Path(obj["out"])
    else:
        obj.setdefault("images", "none")
    return AnalysisRequest(**obj)


def execute(args, job):
    from .common.cache import StageCache
    from .common.versions import runtime_info

    if args.command == "verify":
        job.emit("environment", 0, "检查本机工具链")
        return {"status": "ok", "versions": runtime_info()}
    if args.command == "cache":
        return {"status": "ok", "cache": StageCache(args.cache_dir).stats()}
    from .common.models import AnalysisRequest
    from .pipeline import AnalysisSession, analyze, inspect_or_extract
    if args.command == "analyze" and args.request is not None:
        request = _load_request(args.request)
        args.out = request.out
        if args.summary and args.out is None:
            raise EngineError("OUTPUT_REQUIRED", "简短回执需要输出目录", stage="input")
        return analyze(request, job)
    values = {k: v for k, v in vars(args).items() if k in AnalysisRequest.__dataclass_fields__}
    values.update(source=local_source(args.input), use_cache=not args.no_cache)
    if not values.get("images"):
        values["images"] = "all" if args.command == "analyze" and args.out else "none"
    req = AnalysisRequest(**values)
    if getattr(args,"summary",False) and not req.out:
        raise EngineError("OUTPUT_REQUIRED", "简短回执需要输出目录", stage="input")
    if args.command == "probe":
        from . import media
        if not args.indexed:
            from .pipeline import _wire_meta
            meta = _wire_meta(media.probe(req.source, req.stream_index, cancel=job.cancelled), None)
            meta.pop("source_id", None)
            return {"status": "ok", "versions": runtime_info(), "media": meta}
        session = AnalysisSession(req, job)
        with session.timeline() as (clock, sel):
            return session.finish(session.result(clock, sel), clock, sel, None)
    if args.command == "analyze":
        return analyze(req, job)
    return inspect_or_extract(req, job, args.frame, args.time_ms,
                              policy=args.policy, extract=args.command == "extract-frames")


def _response(result, args, max_bytes=12*1024*1024):
    """Keep the runner pipe below 16 MiB without truncating a single shot."""
    compact = getattr(args,"summary",False)
    if not compact:
        body = dumps(result)
        if len(body.encode("utf8")) <= max_bytes:
            return body
    if not getattr(args, "out", None):
        raise EngineError("OUTPUT_REQUIRED", "分析结果较大，请指定 --out 目录以保留完整数据", stage="output")
    return dumps({"status":"ok", "summary":True, "output":str(Path(args.out).resolve()),
                  "result":"result.json", "sha256":result["sha256"],
                  "source_frames":result["timeline"]["frames"],
                  "shot_count":len(result.get("shots", [])), "image_count":len(result.get("images", {})),
                  "warnings":result["warnings"], "elapsed_s":result["elapsed_s"]})


def main(argv=None):
    for output in (sys.stdout, sys.stderr):
        if hasattr(output, "reconfigure"):
            output.reconfigure(encoding="utf-8", errors="backslashreplace")
    job = None
    try:
        argv = sys.argv[1:] if argv is None else argv
        args = parser().parse_args(argv)
        if getattr(args, "request", None) is not None:
            flags = [a.partition("=")[0] for a in argv if a.startswith("--")]
            if flags.count("--request") != 1 or set(flags) - {
                "--request", "--timeout-s", "--cancel-file", "--progress", "--summary"
            }:
                raise EngineError("MIXED_REQUEST", "JSON 作业只可附加进度、超时和取消选项", stage="cli")
        if not math.isfinite(args.timeout_s) or args.timeout_s < 0:
            raise EngineError("INVALID_TIMEOUT", "超时须为非负有限秒数", stage="cli")
        with Job(progress=args.progress, cancel_file=args.cancel_file, timeout=args.timeout_s) as job:
            job.emit("start", 0, "开始本地任务")
            result = execute(args, job)
            if args.command in ("probe", "verify", "cache"):
                check_cancel(job.cancelled, args.command)
            encoded = _response(result, args)
        print(encoded)
        return 0
    except EngineError as exc:
        error = exc
        if error.code == "CANCELLED" and job and job.timeout:
            import time
            if time.monotonic() - job.started >= job.timeout:
                error = EngineError("TIMEOUT", "分析超时", stage=exc.stage)
    except KeyboardInterrupt:
        error = EngineError("CANCELLED", "分析任务已取消", stage="worker")
    except (OSError, MemoryError) as exc:
        error = EngineError("IO_FAILURE" if isinstance(exc, OSError) else "MEMORY_LIMIT",
                            "本地资源访问或分配失败", stage="worker",
                            details={"errno": getattr(exc, "errno", None)})
    except Exception as exc:
        if os.environ.get("WSYH_DEBUG") == "1":
            import traceback
            traceback.print_exc()
        error = EngineError("INTERNAL_ERROR", "处理失败，请查看本地诊断日志",
                            stage="worker", details={"exception": type(exc).__name__})
    print(dumps(error.to_dict()))
    return {"CANCELLED": 130, "TIMEOUT": 124, "INVALID_ARGUMENT": 2}.get(error.code, 1)


if __name__ == "__main__":
    sys.exit(main())
