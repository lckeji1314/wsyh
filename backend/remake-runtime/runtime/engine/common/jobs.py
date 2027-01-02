"""Per-invocation, cancellable I/O and atomic result delivery."""
from __future__ import annotations

from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import time

from .errors import EngineError, check_cancel
from .serialization import dumps

ROOT = Path(__file__).resolve().parents[2]
LOCAL = ROOT / ".local"


class Job:
    def __init__(self, *, progress=False, timeout=0, cancel_file=None):
        self.started = time.monotonic()
        self.timeout = timeout
        marker = cancel_file or os.environ.get("WSYH_CANCEL_FILE")
        self.marker = Path(marker) if marker else None
        self.stopped = False
        self._last_poll = 0.0
        self._verbose = progress
        self._old = {}
        self.work = None
        self.timings = {}

    def _stop(self, *_):
        self.stopped = True

    def cancelled(self, *, force=False):
        now = time.monotonic()
        if self.timeout and now - self.started >= self.timeout:
            self.stopped = True
        if self.marker and (force or now - self._last_poll > 0.05):
            self._last_poll = now
            if self.marker.is_file():
                self.stopped = True
        return self.stopped

    def emit(self, stage, progress, message):
        check_cancel(self.cancelled, stage)
        if self._verbose:
            print(dumps({"stage": stage, "progress": round(progress, 5), "message": message}),
                  file=sys.stderr, flush=True)

    def __enter__(self):
        parent = Path(os.environ.get("WSYH_JOB_TMP", LOCAL / "jobs")).resolve()
        parent.mkdir(exist_ok=True, parents=True)
        self.work = Path(tempfile.mkdtemp(prefix="work-", dir=parent))
        import threading
        if threading.current_thread() is threading.main_thread():
            for sig in (signal.SIGINT, signal.SIGTERM):
                self._old[sig] = signal.signal(sig, self._stop)
        return self

    def __exit__(self, *exc):
        for sig, original in self._old.items():
            signal.signal(sig, original)
        if self.work and self.work.exists():
            shutil.rmtree(self.work)

    @contextmanager
    def timed(self, stage):
        start = time.perf_counter()
        try:
            yield
        finally:
            self.timings[stage] = round(time.perf_counter() - start, 6)


@contextmanager
def publish(out, *, before_commit=None):
    """Never clobber existing user data. Commit a whole directory on success."""
    if out is None:
        yield None
        if before_commit is not None:
            before_commit()
        return
    raw = Path(out).absolute()
    if raw.is_symlink() or (hasattr(raw, "is_junction") and raw.is_junction()):
        raise EngineError("OUTPUT_LINK", "输出位置不能是链接", stage="output")
    path = raw.resolve()
    if path.exists() and (not path.is_dir() or any(path.iterdir())):
        raise EngineError("OUTPUT_EXISTS", "输出目录包含已有文件，拒绝覆盖", stage="output")
    path.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".wsyh-", dir=path.parent))
    try:
        yield staging
        replace_empty = path.exists()
        if replace_empty and (not path.is_dir() or any(path.iterdir())):
            raise EngineError("OUTPUT_EXISTS", "输出位置已被占用", stage="output")
        # Validate after all writes/cleanup, before touching a caller's empty directory.
        if before_commit is not None:
            before_commit()
        if replace_empty:
            path.rmdir()
        staging.rename(path)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
