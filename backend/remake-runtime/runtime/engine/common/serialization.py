"""Strict UTF-8 JSON exchange. Large native timestamps remain lossless in JS."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import uuid

from .errors import check_cancel, EngineError

SAFE_JS_INT = (1 << 53) - 1


def wire_tick(value):
    return str(value) if value is not None and abs(value) > SAFE_JS_INT else value


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def digest(obj):
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def file_digest(path, cancel=None):
    h = hashlib.sha256()
    with open(path, "rb") as stream:
        while block := stream.read(1024 * 1024):
            check_cancel(cancel, "fingerprint")
            h.update(block)
    return h.hexdigest()


def write_json(path, obj):
    target = Path(path)
    tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        with tmp.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(dumps(obj) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


def read_json(path):
    with open(path, encoding="utf-8") as stream:
        return json.load(stream)


def local_source(path) -> Path:
    raw = os.fspath(path)
    if not raw or "://" in raw or raw.startswith(("//", "\\\\")) or "\x00" in raw:
        raise EngineError("LOCAL_INPUT_REQUIRED", "只接受本地常规媒体文件", stage="input")
    try:
        p = Path(raw).resolve(strict=True)
        if not p.is_file() or str(p).startswith(("//", "\\\\")):
            raise OSError
        if not p.stat().st_size:
            raise EngineError("EMPTY_MEDIA", "输入文件为空", stage="input")
        return p
    except (OSError, ValueError) as exc:
        raise EngineError("INPUT_NOT_FOUND", "本地输入不存在或不可访问", stage="input") from exc
