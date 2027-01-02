"""Container entrypoint. The isolation boundary is the external runtime.

Read one approved UTF-8 program, its protocol v1 input envelope and the
declared package text resources after the host worker has checked the
running container. No package archive is unpacked here.

Every script receives the same envelope on stdin and must print exactly one
protocol v1 output envelope on stdout. Legacy CLI scripts are supported only
through the small built-in adapters below.
"""

import hashlib
import io
import json
import os
import re
import stat
import sys
import unicodedata

PROTOCOL_VERSION = "1"
MAX_PAYLOAD = 2 * 1024 * 1024
MAX_SOURCE = 128 * 1024
MAX_INPUT = 8 * 1024
MAX_BUSINESS_INPUT = 128 * 1024
MAX_OUTPUT = 32 * 1024
MAX_RESOURCES = 16
MAX_RESOURCE_BYTES = 128 * 1024
MAX_RESOURCE_TOTAL = 256 * 1024
MAX_DOCUMENTS = 8
MAX_ISSUES = 200
MAX_ISSUE_TEXT = 500
RESOURCE_ROOT = "/tmp/skill"
DOCUMENT_ROOT = "/tmp/doc"

_TYPE = re.compile(r"[a-z][a-z0-9_]{0,47}")
_REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_ISSUE_CODE = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,47}")
_ERROR_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,47}")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_INPUT_KEYS = {"schemaVersion", "type", "requestId", "params", "documents", "resources"}
_OUTPUT_KEYS = {"schemaVersion", "type", "requestId", "status", "issues", "metrics", "data", "error"}
_ISSUE_KEYS = {"code", "severity", "message", "location"}
_SEVERITIES = ("info", "warning", "error")
_STATUSES = ("ok", "warning", "failed", "error")
_ADAPTERS = ("", "h3_lint")
_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)


class _TooMuchOutput(Exception):
    pass


class _Capture(io.StringIO):
    def __init__(self, limit):
        super().__init__()
        self._limit = limit
        self._size = 0

    def write(self, text):
        if not isinstance(text, str):
            raise TypeError("write() argument must be str")
        self._size += len(text.encode("utf-8", "surrogatepass"))
        if self._size > self._limit:
            raise _TooMuchOutput()
        return super().write(text)


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _reject_constant(_name):
    raise ValueError("non-finite number")


def _loads(text):
    return json.loads(text, object_pairs_hook=_pairs, parse_constant=_reject_constant)


def _dumps(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _bytes(text):
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError:
        return None


def _plain(text):
    data = _bytes(text)
    if data is None:
        return False
    for char in text:
        if char in "\n\r\t":
            continue
        if unicodedata.category(char) == "Cc":
            return False
    return True


def _valid_resource_path(path):
    if not isinstance(path, str) or not 0 < len(path) <= 512:
        return False
    if not (path.startswith("references/") or path.startswith("assets/")):
        return False
    if "\\" in path or ":" in path or not _plain(path):
        return False
    for part in path.split("/"):
        if part in ("", ".", ".."):
            return False
    return True


def _depth_ok(value, depth):
    if isinstance(value, dict):
        if depth < 0:
            return False
        return all(_depth_ok(item, depth - 1) for item in value.values())
    if isinstance(value, list):
        if depth < 0:
            return False
        return all(_depth_ok(item, depth - 1) for item in value)
    return True


def _valid_input(data, *, business=False):
    if not isinstance(data, dict) or set(data) - _INPUT_KEYS:
        return False
    if data.get("schemaVersion") != PROTOCOL_VERSION:
        return False
    kind, request_id = data.get("type"), data.get("requestId")
    if not isinstance(kind, str) or not _TYPE.fullmatch(kind):
        return False
    if not isinstance(request_id, str) or not _REQUEST_ID.fullmatch(request_id):
        return False
    if not isinstance(data.get("params"), dict):
        return False
    limit = MAX_BUSINESS_INPUT if business else MAX_INPUT
    documents = data.get("documents")
    if documents is None:
        documents = []
    if not isinstance(documents, list) or len(documents) > MAX_DOCUMENTS or (business and len(documents) != 1):
        return False
    names = set()
    for doc in documents:
        if not isinstance(doc, dict) or set(doc) - {"name", "content"}:
            return False
        name, content = doc.get("name", ""), doc.get("content")
        if not isinstance(name, str):
            return False
        if name:
            if not _REQUEST_ID.fullmatch(name) or name in names:
                return False
            names.add(name)
        if not isinstance(content, str):
            return False
        encoded = _bytes(content)
        if encoded is None or not 0 < len(encoded) <= limit or not _plain(content):
            return False
    paths = data.get("resources")
    if paths is None:
        paths = []
    if not isinstance(paths, list) or len(paths) > MAX_RESOURCES:
        return False
    seen = set()
    for path in paths:
        if not _valid_resource_path(path) or path in seen:
            return False
        seen.add(path)
    try:
        return len(_dumps(data["params"]).encode("utf-8")) <= MAX_INPUT and len(_dumps(data).encode("utf-8")) <= limit
    except (TypeError, ValueError):
        return False


def _valid_resources(resources):
    if not isinstance(resources, list) or len(resources) > MAX_RESOURCES:
        return False
    total, previous = 0, ""
    for item in resources:
        if not isinstance(item, dict) or set(item) != {"path", "sha256", "content"}:
            return False
        path, digest, content = item["path"], item["sha256"], item["content"]
        if not _valid_resource_path(path) or path <= previous:
            return False
        previous = path
        if not isinstance(digest, str) or not _SHA256.fullmatch(digest):
            return False
        if not isinstance(content, str) or not _plain(content):
            return False
        encoded = _bytes(content)
        if encoded is None or not 0 < len(encoded) <= MAX_RESOURCE_BYTES:
            return False
        if hashlib.sha256(encoded).hexdigest() != digest:
            return False
        total += len(encoded)
        if total > MAX_RESOURCE_TOTAL:
            return False
    return True


def _write_new(path, data, mode):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _NOFOLLOW, mode)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
    finally:
        os.close(fd)


def _materialize(resources):
    """Copy declared resource text into a fresh read-only scratch tree."""
    os.makedirs(RESOURCE_ROOT, mode=0o755, exist_ok=True)
    for item in resources:
        parts = item["path"].split("/")
        current = RESOURCE_ROOT
        for part in parts[:-1]:
            current = os.path.join(current, part)
            try:
                os.mkdir(current, 0o755)
            except FileExistsError:
                pass
            if not stat.S_ISDIR(os.lstat(current).st_mode):
                raise ValueError("resource directory")
        target = os.path.join(current, parts[-1])
        _write_new(target, item["content"].encode("utf-8"), 0o444)


def _execute(source, argv, stdin_text, stdout_limit):
    out = _Capture(stdout_limit)
    err = _Capture(64 * 1024)
    stdin = io.TextIOWrapper(io.BytesIO(stdin_text.encode("utf-8")), encoding="utf-8")
    saved = sys.stdin, sys.stdout, sys.stderr, sys.argv, sys.__stdin__
    sys.stdin = sys.__stdin__ = stdin
    sys.stdout = out
    sys.stderr = err
    sys.argv = argv
    os.environ["SKILL_RESOURCES_DIR"] = RESOURCE_ROOT
    namespace = {
        "__name__": "__main__",
        "__file__": "skill.py",
        "__package__": None,
        "SKILL_RESOURCES_DIR": RESOURCE_ROOT,
    }
    try:
        exec(compile(source, "skill.py", "exec", dont_inherit=True), namespace)
        code = 0
    except SystemExit as exit_request:
        value = exit_request.code
        code = value if type(value) is int else (0 if value is None else 1)
    finally:
        sys.stdin, sys.stdout, sys.stderr, sys.argv, sys.__stdin__ = saved
    return code, out.getvalue()


def _clean_text(text):
    text = text.encode("utf-8", "replace").decode("utf-8")
    return "".join(" " if ch not in "\n\r\t" and unicodedata.category(ch) == "Cc" else ch for ch in text)


def _clip(text, limit):
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text
    return data[:limit].decode("utf-8", "ignore")


def _finalize(out):
    issues = out.get("issues")
    while True:
        try:
            body = _dumps(out).encode("utf-8")
        except (TypeError, ValueError, UnicodeEncodeError):
            return None
        if len(body) <= MAX_OUTPUT:
            return body
        if not issues:
            return None
        issues.pop()
        metrics = out.get("metrics")
        if isinstance(metrics, dict):
            metrics["dropped"] = metrics.get("dropped", 0) + 1


def _validate_output(out, kind, request_id):
    if not isinstance(out, dict) or set(out) - _OUTPUT_KEYS:
        return None
    if out.get("schemaVersion") != PROTOCOL_VERSION or out.get("type") != kind or out.get("requestId") != request_id:
        return None
    status = out.get("status")
    if status not in _STATUSES:
        return None
    issues = out.get("issues")
    if issues is None:
        issues = []
    if not isinstance(issues, list) or len(issues) > MAX_ISSUES:
        return None
    clean = []
    for issue in issues:
        if not isinstance(issue, dict) or set(issue) - _ISSUE_KEYS:
            return None
        code, severity, message, location = issue.get("code"), issue.get("severity"), issue.get("message"), issue.get("location", "")
        if not isinstance(code, str) or not _ISSUE_CODE.fullmatch(code) or severity not in _SEVERITIES:
            return None
        if not isinstance(message, str) or not isinstance(location, str):
            return None
        if not 0 < len(_bytes(message) or b"") <= MAX_ISSUE_TEXT or not _plain(message):
            return None
        if len(_bytes(location) or b"") > 200 or (location and not _plain(location)):
            return None
        item = {"code": code, "severity": severity, "message": message}
        if location:
            item["location"] = location
        clean.append(item)
    result = {"schemaVersion": PROTOCOL_VERSION, "type": kind, "requestId": request_id, "status": status}
    if clean:
        result["issues"] = clean
    for field in ("metrics", "data"):
        if field not in out:
            continue
        value = out[field]
        if not isinstance(value, dict) or not _depth_ok(value, 23):
            return None
        result[field] = value
    error = out.get("error")
    if status == "error":
        if not isinstance(error, dict) or set(error) != {"code", "message"}:
            return None
        code, message = error["code"], error["message"]
        if not isinstance(code, str) or not _ERROR_CODE.fullmatch(code):
            return None
        if not isinstance(message, str) or not 0 < len(_bytes(message) or b"") <= MAX_ISSUE_TEXT or not _plain(message):
            return None
        result["error"] = {"code": code, "message": message}
    elif error is not None:
        return None
    return result


def _adapter_h3_lint(source, data):
    kind, request_id = data["type"], data["requestId"]
    documents = data.get("documents") or []
    params = data["params"]

    def invalid(message):
        return {
            "schemaVersion": PROTOCOL_VERSION,
            "type": kind,
            "requestId": request_id,
            "status": "error",
            "error": {"code": "E_INPUT", "message": message},
        }

    if len(documents) != 1:
        return invalid("该脚本需要且只接受一个待校验文档（documents）")
    if set(params) - {"duration", "aspect", "whole"}:
        return invalid("参数只支持 duration、aspect 和 whole")
    duration = params.get("duration")
    if duration is not None:
        if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not 0 < duration <= 600:
            return invalid("duration 必须是 0 到 600 之间的秒数")
    aspect = params.get("aspect")
    if aspect is not None and aspect not in ("9:16", "16:9"):
        return invalid("aspect 只支持 9:16 或 16:9")
    whole = params.get("whole", False)
    if not isinstance(whole, bool):
        return invalid("whole 必须是布尔值")

    try:
        os.makedirs(DOCUMENT_ROOT, mode=0o700, exist_ok=True)
        suffix = ".json" if documents[0].get("name", "").lower().endswith(".json") else ".md"
        document = os.path.join(DOCUMENT_ROOT, "input" + suffix)
        _write_new(document, documents[0]["content"].encode("utf-8"), 0o600)
    except OSError:
        return invalid("无法准备待校验文档")

    argv = ["h3_lint.py", document, "--json"]
    if duration is not None:
        argv += ["--duration", repr(duration) if isinstance(duration, float) else str(duration)]
    if aspect is not None:
        argv += ["--aspect", aspect]
    if whole:
        argv += ["--whole"]
    code, stdout = _execute(source, argv, "", 1024 * 1024)
    if code == 2:
        return invalid("脚本无法读取输入文档，请检查文档内容与参数")
    if code not in (0, 1):
        raise ValueError("unexpected exit code")
    report = _loads(stdout)
    if not isinstance(report, dict):
        raise ValueError("report")
    fail, warn, segments, items = report.get("fail"), report.get("warn"), report.get("segments"), report.get("items")
    if type(fail) is not int or type(warn) is not int or type(segments) is not int or not isinstance(items, list):
        raise ValueError("report fields")
    fails, warns = [], []
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("report item")
        level, code_text, message = item.get("level"), item.get("code"), item.get("msg")
        if level not in ("PASS", "WARN", "FAIL") or not isinstance(code_text, str) or not isinstance(message, str):
            raise ValueError("report item fields")
        if level == "PASS":
            continue
        if not _ISSUE_CODE.fullmatch(code_text):
            code_text = "H_UNKNOWN"
        text = _clip(_clean_text(message).strip(), MAX_ISSUE_TEXT) or code_text
        entry = {"code": code_text, "severity": "error" if level == "FAIL" else "warning", "message": text}
        (fails if level == "FAIL" else warns).append(entry)
    status = "failed" if fail > 0 else ("warning" if warn > 0 else "ok")
    metrics = {"fail": fail, "warn": warn, "segments": segments, "reported": len(items)}
    return {
        "schemaVersion": PROTOCOL_VERSION,
        "type": kind,
        "requestId": request_id,
        "status": status,
        "issues": fails + warns,
        "metrics": metrics,
    }


def _emit(body):
    sys.stdout.buffer.write(body)
    sys.stdout.buffer.flush()


def main():
    payload = sys.stdin.buffer.read(MAX_PAYLOAD + 1)
    if not 0 < len(payload) <= MAX_PAYLOAD:
        return 2
    try:
        request = _loads(payload.decode("utf-8"))
    except Exception:
        return 2
    if not isinstance(request, dict):
        return 2
    business = request.pop("business", False)
    if type(business) is not bool or set(request) != {"source", "input", "resources", "adapter"}:
        return 2
    source, data, resources, adapter = request["source"], request["input"], request["resources"], request["adapter"]
    if not isinstance(source, str) or not 0 < len(_bytes(source) or b"") <= MAX_SOURCE:
        return 2
    if not _valid_input(data, business=business) or not _valid_resources(resources) or adapter not in _ADAPTERS:
        return 2
    # The input may only reference resources that were actually injected for
    # this request; the application already enforces the same subset rule.
    injected = {item["path"] for item in resources}
    if any(path not in injected for path in (data.get("resources") or [])):
        return 2
    _materialize(resources)

    if adapter == "h3_lint":
        body = _finalize(_adapter_h3_lint(source, data))
        if body is None:
            return 1
        _emit(body)
        return 0

    code, captured = _execute(source, ["skill.py"], _dumps(data) + "\n", MAX_OUTPUT * 2)
    if code != 0:
        return 1
    try:
        raw = _loads(captured)
    except Exception:
        return 1
    out = _validate_output(raw, data["type"], data["requestId"])
    if out is None:
        return 1
    body = _finalize(out)
    if body is None:
        return 1
    _emit(body)
    return 0


if __name__ == "__main__":
    try:
        status = main()
    except BaseException:
        # Do not copy tracebacks, program text or inputs to worker logs.
        status = 1
    sys.exit(status)
