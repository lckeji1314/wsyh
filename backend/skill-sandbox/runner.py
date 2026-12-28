"""Container entrypoint. The isolation boundary is the external runtime.

Read one approved UTF-8 program and its JSON input after the host worker
has checked the running container. No package archive is unpacked here.
"""

import io
import json
import sys


def main():
    payload = sys.stdin.buffer.read(1_048_577)
    if not 0 < len(payload) <= 1_048_576:
        return 2
    request = json.loads(payload.decode("utf-8"))
    if not isinstance(request, dict) or set(request) != {"source", "input"}:
        return 2
    source = request["source"]
    if not isinstance(source, str) or not 0 < len(source.encode("utf-8")) <= 131_072:
        return 2
    if not isinstance(request["input"], dict):
        return 2

    data = json.dumps(request["input"], ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    stream = io.TextIOWrapper(io.BytesIO(data.encode("utf-8") + b"\n"), encoding="utf-8")
    sys.stdin = sys.__stdin__ = stream
    sys.argv = ["skill.py"]
    namespace = {"__name__": "__main__", "__file__": "skill.py", "__package__": None}
    exec(compile(source, "skill.py", "exec", dont_inherit=True), namespace)
    return 0


if __name__ == "__main__":
    try:
        status = main()
    except SystemExit as exit_request:
        # Allow a conventional main() to exit successfully. The worker still
        # requires exactly one valid JSON object on stdout.
        code = exit_request.code
        status = 0 if code is None or (type(code) is int and code == 0) else 1
    except BaseException:
        # Do not copy tracebacks, program text or inputs to worker logs.
        status = 1
    sys.exit(status)
