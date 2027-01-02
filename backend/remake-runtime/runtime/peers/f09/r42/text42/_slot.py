"""WSYH R4.2 adaptation of verified RC2 guard.py: local mutex only, finite wait, caller-owned temp."""
import ctypes as c,contextlib,tempfile,time,shutil
k=c.WinDLL('kernel32',use_last_error=True)
H=c.c_void_p
def fn(name,args,ret=c.c_int):
    f=getattr(k,name);f.argtypes=args;f.restype=ret;return f
close=fn('CloseHandle',[H])
wait=fn('WaitForSingleObject',[H,c.c_uint],c.c_uint)
release=fn('ReleaseMutex',[H])
def free():
    m=(c.c_ulonglong*8)();m[0]=64
    if not k.GlobalMemoryStatusEx(m):raise c.WinError()
    return [m[2]>>20,m[4]>>20,shutil.disk_usage(tempfile.gettempdir()).free>>20]
@contextlib.contextmanager
def media(timeout=15,minimum=(1024,2048,1024),cancel=lambda:False):
    k.SetPriorityClass(k.GetCurrentProcess(),0x4000)
    h=fn('CreateMutexW',[H,c.c_int,c.c_wchar_p],H)(None,0,r'Local\WSYH_Remake_R4_Media')
    if not h:raise c.WinError()
    end=time.monotonic()+timeout
    try:
        while time.monotonic()<end:
            if cancel():raise InterruptedError()
            if any(a<b for a,b in zip(free(),minimum)):
                time.sleep(.5);continue
            state=wait(h,150)
            if state in (0,128):
                try:
                    if all(a>=b for a,b in zip(free(),minimum)):
                        yield
                        return
                finally:
                    if not release(h):raise c.WinError()
            elif state!=258:raise c.WinError()
        raise TimeoutError(('RESOURCE_OR_SLOT',free()))
    finally:close(h)
