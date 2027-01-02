"""Host supervision for the offline 5.1 subset. Go owns the process tree."""
import contextlib
import ctypes as c
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import threading
import time

BASE = Path(__file__).resolve().parent
ROOT = BASE / "runtime"
BR = ROOT / "peers"
FROZEN = "c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8"
active = False
sys.path[:0] = [str(ROOT)] + [str(BR / key) for key in ("a02", "camera03", "c04", "d06", "f09")]

import isolation
isolation.install(BASE)


def sha(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def load(path):
    return json.loads(Path(path).read_bytes())


def save(path, data):
    tmp = path.with_suffix(".part")
    with tmp.open("x", encoding="utf8") as f:
        json.dump(data, f, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    os.replace(tmp, path)


def free():
    disk = shutil.disk_usage(BASE).free >> 20
    if os.name == "nt":
        m = (c.c_ulonglong * 8)()
        m[0] = c.sizeof(m)
        if not c.windll.kernel32.GlobalMemoryStatusEx(m):
            raise c.WinError()
        return m[2] >> 20, m[4] >> 20, disk
    data = {row.split(":")[0]: int(row.split()[1]) >> 10
            for row in Path("/proc/meminfo").read_text().splitlines()}
    ram = data["MemAvailable"]
    commit = ram + data["SwapFree"]
    for maximum, used in (("memory.max", "memory.current"),
                          ("memory/memory.limit_in_bytes", "memory/memory.usage_in_bytes")):
        folder = Path("/sys/fs/cgroup")
        if (folder / maximum).is_file():
            limit = (folder / maximum).read_text().strip()
            if limit != "max":
                remaining = (int(limit) - int((folder / used).read_text())) >> 20
                ram, commit = min(ram, remaining), min(commit, remaining)
            break
    return ram, commit, disk


@contextlib.contextmanager
def windows_slot():
    from ctypes import wintypes as w
    lib = c.WinDLL("kernel32", use_last_error=True)
    create = lib.CreateMutexW
    create.argtypes, create.restype = [w.LPVOID, w.BOOL, w.LPCWSTR], w.HANDLE
    wait = lib.WaitForSingleObject
    wait.argtypes, wait.restype = [w.HANDLE, w.DWORD], w.DWORD
    assigned = w.BOOL()
    mask, system = c.c_size_t(), c.c_size_t()
    current = w.HANDLE(-1)
    if not (lib.IsProcessInJob(current, None, c.byref(assigned)) and assigned.value and
            lib.GetProcessAffinityMask(current, c.byref(mask), c.byref(system)) and
            lib.SetProcessAffinityMask(current, c.c_size_t(1 << (mask.value.bit_length() - 1)))):
        raise c.WinError()
    handle = create(None, False, r"Local\WSYH_Remake_R4_Media")
    if not handle:
        raise c.WinError()
    try:
        if wait(handle, 30000) not in (0, 128):
            raise TimeoutError("media slot")
        try:
            yield
        finally:
            lib.ReleaseMutex(w.HANDLE(handle))
    finally:
        lib.CloseHandle(w.HANDLE(handle))


@contextlib.contextmanager
def linux_slot():
    import fcntl
    import resource
    if sys.platform != "linux" or os.getpgid(0) != os.getpid():
        raise OSError("missing process group")
    os.nice(10)
    os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})
    for kind, size in ((resource.RLIMIT_AS, 1 << 30), (resource.RLIMIT_FSIZE, 2 << 30),
                       (resource.RLIMIT_CPU, 480), (resource.RLIMIT_CORE, 0)):
        soft, hard = resource.getrlimit(kind)
        cap = min(x for x in (size, soft, hard) if x >= 0)
        resource.setrlimit(kind, (cap, cap))
    lock = os.open(f"/tmp/wsyh-remake-{os.getuid()}.lock",
                   os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        until = time.monotonic() + 30
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > until:
                    raise TimeoutError("media slot")
                time.sleep(.15)
        yield
    finally:
        os.close(lock)


def monitor(stop):
    while not stop.wait(.3):
        try:
            if any(a < b for a, b in zip(free(), (768, 1024, 512))):
                os._exit(137)
        except Exception:
            os._exit(137)


@contextlib.contextmanager
def media():
    global active
    with (windows_slot() if os.name == "nt" else linux_slot()):
        if any(a < b for a, b in zip(free(), (1024, 2048, 1024))):
            raise OSError("resource limit")
        stop = threading.Event()
        threading.Thread(target=monitor, args=(stop,), daemon=True).start()
        active = True
        try:
            yield
        finally:
            active = False
            stop.set()
