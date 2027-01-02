"""Content-addressed staged checkpoints, no pickles and no global state.

The only mutable data lives beneath .local (or an explicitly chosen cache
directory). A completed stage is immutable. Readers verify every file before
use. Independent writers race by renaming their own unique staging directories.
"""
from __future__ import annotations
from contextlib import contextmanager
from pathlib import Path
import os
import re
import shutil
import stat
import tempfile
import time
import uuid

from .errors import EngineError, check_cancel
from .serialization import read_json, write_json, file_digest, digest


def _redirected(path):
    """Check the component itself without resolving a concurrently created parent."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


class StageCache:
    def __init__(self, root, *, enabled=True, cancel=None):
        self.root = Path(root).resolve()
        self.enabled = enabled
        self.cancel = cancel
        self.events = {}
        self.invalid = []

    def _path(self, stage, key):
        if not re.fullmatch("[a-z][a-z0-9_-]{0,24}", stage) or not re.fullmatch("[0-9a-f]{64}", key):
            raise EngineError("CACHE_KEY", "缓存键格式错误", stage="cache")
        path = self.root / stage / key
        if _redirected(path.parent) or _redirected(path):
            raise EngineError("CACHE_LINK", "拒绝重定向的缓存目录", stage="cache")
        return path

    def _manifest(self, directory, names):
        files = {}
        for name in names:
            if not re.fullmatch(r"[A-Za-z0-9_.-]+", name) or name in (".", "..", "manifest.json"):
                raise EngineError("CACHE_FILENAME", "中间产物文件名无效", stage="cache")
            item = directory / name
            if _redirected(item) or not item.is_file():
                raise ValueError("missing stage artifact")
            files[name] = {"size": item.stat().st_size, "sha256": file_digest(item, self.cancel)}
        return files

    def _valid(self, path, names):
        manifest = path / "manifest.json"
        if not path.is_dir() or _redirected(manifest) or not manifest.is_file():
            return False
        try:
            if manifest.stat().st_size > 65536:
                return False
            contents = read_json(manifest)
            return (contents.get("version") == 1 and contents.get("key") == path.name and
                    contents.get("files") == self._manifest(path, names))
        except (OSError, ValueError, AttributeError, TypeError):
            return False

    @contextmanager
    def _publication(self, parent):
        """Serialize only the final check and rename, never a decode or computation.

        The OS releases the lock even if a worker is killed. Keep the persistent
        lock file in place so a new process cannot lock a different inode.
        """
        path = parent / ".publish.lock"
        if _redirected(parent) or _redirected(path):
            raise EngineError("CACHE_LINK", "拒绝重定向的缓存锁", stage="cache")
        with path.open("a+b") as lock:
            if os.name == "nt":
                import msvcrt
                def acquire():
                    lock.seek(0)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                def acquire():
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            deadline = time.monotonic() + 30
            while True:
                check_cancel(self.cancel, "cache")
                try:
                    acquire()
                    break
                except OSError as err:
                    if time.monotonic() > deadline:
                        raise EngineError("CACHE_BUSY", "等待缓存发布锁超时", stage="cache") from err
                    time.sleep(.025)
            yield

    @contextmanager
    def stage(self, stage, identities, names, work):
        key = digest(identities)
        self.events[stage] = "miss" if self.enabled else "disabled"
        target = self._path(stage, key)
        if self.enabled and self._valid(target, names):
            self.events[stage] = "hit"
            yield target, True
            return
        if self.enabled:
            target.parent.mkdir(exist_ok=True, parents=True)
            parent = target.parent
        else:
            parent = Path(work)
        tmp = Path(tempfile.mkdtemp(prefix=".stage-", dir=parent))
        try:
            yield tmp, False
            check_cancel(self.cancel, stage)
            if self.enabled:
                files = self._manifest(tmp, names)
                write_json(tmp / "manifest.json", {"key": key, "version": 1, "files": files})
                with self._publication(parent):
                    # Recheck after our potentially long computation. Another
                    # worker may have already committed a perfectly good result.
                    self._path(stage, key)
                    if not self._valid(target, names):
                        check_cancel(self.cancel, stage)
                        if target.exists():
                            self.invalid.append(stage)
                            target.rename(parent / (".invalid-" + uuid.uuid4().hex))
                        tmp.rename(target)
        finally:
            if tmp.exists():
                shutil.rmtree(tmp)

    def ensure(self, stage, identities, names, work, build):
        """Publish each stage before starting the next one, even on later cancellation."""
        if not self.enabled:
            folder = Path(tempfile.mkdtemp(prefix=stage + "-", dir=work))
            self.events[stage] = "disabled"
            build(folder)
            return folder
        with self.stage(stage, identities, names, work) as (folder, hit):
            if not hit:
                build(folder)
        return self._path(stage, digest(identities))

    def stats(self):
        summary = {}
        if self.root.is_dir():
            for stage in ("index", "measurement"):
                folder = self.root / stage
                if not folder.is_dir() or _redirected(folder):
                    continue
                total = valid = damaged = pending = 0
                for item in folder.iterdir():
                    if _redirected(item) or not item.is_dir():
                        continue
                    if re.fullmatch("[a-f0-9]{64}", item.name):
                        if (item / "manifest.json").is_file():
                            valid += 1
                        else:
                            damaged += 1
                    elif item.name.startswith(".invalid-"):
                        damaged += 1
                    elif item.name.startswith(".stage-"):
                        pending += 1
                    else:
                        continue
                    total += sum(f.stat().st_size for f in item.iterdir() if f.is_file() and not f.is_symlink())
                summary[stage] = {"committed": valid, "pending": pending, "quarantined": damaged, "bytes": total}
        return summary
