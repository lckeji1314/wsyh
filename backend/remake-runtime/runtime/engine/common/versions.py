"""Version identifiers and actual toolchain provenance."""
from __future__ import annotations
import hashlib
import os
import platform
from pathlib import Path
import shutil
import subprocess
from functools import lru_cache

from engine import __version__
from .errors import EngineError

SCHEMA_VERSION = "1.0"
ALGORITHM_VERSION = "01.15"
INDEX_VERSION = "3"


@lru_cache(maxsize=1)
def implementation_id():
    parent = Path(__file__).resolve().parents[1]
    h = hashlib.sha256()
    for file in sorted(parent.rglob("*.py")):
        h.update(file.relative_to(parent).as_posix().encode())
        h.update(b"\0")
        h.update(file.read_bytes())
    return h.hexdigest()


def tool_path(name):
    raw = os.environ.get("WSYH_" + name.upper()) or name
    path = shutil.which(raw)
    if not path:
        raise EngineError("TOOL_NOT_FOUND", f"缺少 {name}", stage="environment")
    return Path(path).resolve()


@lru_cache(maxsize=8)
def _tool_info(path, size, mtime):
    try:
        proc = subprocess.run([str(path), "-hide_banner", "-version"], stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=10, check=True,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        lines = proc.stdout.decode("utf-8", errors="replace").splitlines()
        return {"version": lines[0], "build_id": hashlib.sha256(proc.stdout).hexdigest(),
                "size": size, "modified_ns": str(mtime)}
    except (OSError, subprocess.SubprocessError, IndexError) as exc:
        raise EngineError("TOOL_FAILED", f"{path.name} 无法运行", stage="environment") from exc


def runtime_info():
    import numpy
    import cv2
    info = {"engine": __version__, "schema": SCHEMA_VERSION, "algorithm": ALGORITHM_VERSION,
            "implementation": implementation_id(), "python": platform.python_version(),
            "opencv": cv2.__version__, "numpy": numpy.__version__}
    for name in ["ffmpeg", "ffprobe"]:
        p = tool_path(name)
        st = p.stat()
        info[name] = _tool_info(p, st.st_size, st.st_mtime_ns)
    return info
