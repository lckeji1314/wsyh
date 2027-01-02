"""Shared, finite Windows media slot. All branches use the same local name."""
from contextlib import contextmanager
import ctypes
import os
from threading import RLock, local
from time import monotonic

from engine.common.errors import check_cancel

NAME = r"Local\WSYH_Remake_R4_Media"
_thread = local()
_local = RLock()


@contextmanager
def media_slot(cancel=None, timeout=30):
    deadline=monotonic()+timeout
    while not _local.acquire(timeout=.1):
        check_cancel(cancel,"audio")
        if monotonic()>=deadline:
            raise TimeoutError("R4 local slot occupied")
    try:
        if getattr(_thread, "held", False):
            yield
            return
        if os.name != "nt":
            # Only the Windows inter-process contract is defined this round.
            raise RuntimeError("R4 Windows media lock not available")
        from ctypes import wintypes as w
        lib = ctypes.WinDLL("kernel32", use_last_error=True)
        create, wait, release, close = (lib.CreateMutexW, lib.WaitForSingleObject,
                                         lib.ReleaseMutex, lib.CloseHandle)
        create.argtypes, create.restype = [w.LPVOID, w.BOOL, w.LPCWSTR], w.HANDLE
        wait.argtypes, wait.restype = [w.HANDLE,w.DWORD], w.DWORD
        for fn in (close,release):
            fn.argtypes, fn.restype = [w.HANDLE], w.BOOL
        handle = create(None,False,NAME)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            while True:
                check_cancel(cancel,"audio")
                state = wait(handle,100)
                if state in (0,128):  # acquired, including a previous abandoned owner
                    break
                if state != 258:
                    raise ctypes.WinError(ctypes.get_last_error())
                if monotonic() >= deadline:
                    raise TimeoutError("R4 media slot occupied")
            _thread.held=True
            try:
                yield
            finally:
                _thread.held=False
                if not release(handle):
                    raise ctypes.WinError(ctypes.get_last_error())
        finally:
            close(handle)
    finally:
        _local.release()
