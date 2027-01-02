# R4.1 portable adaptation. Resolve PCM scratch files in the current job. No writes to the packaged peer.
"""Local FFmpeg EBU R128 measurement on native interleaved PCM only."""
from functools import lru_cache
import os
import re
import subprocess
from pathlib import Path
from queue import Queue, Empty, Full
from threading import Thread, Event
from time import monotonic

from engine.common.versions import tool_path
from engine.common.serialization import file_digest
from engine.common.errors import EngineError,check_cancel

FFMPEG_SHA="ad8f211bc894755e0061c55ab280ae00e8d3d4f15a8cc4372b24cfa247b5942e"
LAYOUTS={"mono":1,"stereo":2,"5.1":6,"5.1(side)":6,"7.1":8}


@lru_cache(maxsize=2)
def checked_binary(path,size,mtime,expected=FFMPEG_SHA):
    return file_digest(path)==expected


def unknown(reason):
    return dict(status="unknown",reason=reason,integrated_lufs=None,true_peak_dbtp=None)


class Meter:
    """Incremental native PCM input. Never open another decoder for ContainerPCM."""
    def __init__(self,spec,cancel=None):
        self.spec=spec
        self.proc=None
        self.log=None
        self.problem=None
        self.cancel=cancel
        self.writer=None
        self.queue=Queue(maxsize=2)
        self.stop=Event()
        self.done=Event()

    def _drain(self):
        try:
            while not self.stop.is_set():
                try:
                    data=self.queue.get(timeout=.05)
                except Empty:
                    continue
                if data is None:
                    self.proc.stdin.close()
                    return
                self.proc.stdin.write(data)
        except OSError:
            self.problem="ebur128_pipe_failed"
        finally:
            self.done.set()

    def _offer(self,data):
        deadline=monotonic()+12
        while not self.problem:
            check_cancel(self.cancel,"audio")
            if self.done.is_set() or self.proc.poll() is not None:
                self.problem="ebur128_pipe_closed"
                break
            if monotonic()>=deadline:
                self.problem="ebur128_write_timeout"
                break
            try:
                self.queue.put(data,timeout=.05)
                return
            except Full:
                continue

    def __enter__(self):
        import tempfile
        spec=self.spec
        if spec.sample_rate!=spec.source_sample_rate:
            self.problem="requires_native_rate"
        elif LAYOUTS.get(spec.channel_layout)!=spec.channels:
            self.problem="unknown_or_inconsistent_channel_layout"
        else:
            try:
                binary=tool_path("ffmpeg")
                st=binary.stat()
                if not checked_binary(binary,st.st_size,st.st_mtime_ns):
                    self.problem="unverified_ffmpeg_build"
                    return self
                args=[str(binary),"-hide_banner","-nostats","-nostdin","-loglevel","info",
                      "-filter_threads","1","-filter_complex_threads","1","-threads","1",
                      "-f","f32le","-ar",str(spec.sample_rate),"-ac",str(spec.channels),
                      "-channel_layout",spec.channel_layout,"-i","pipe:0",
                      "-af","ebur128=peak=true:dualmono=0:framelog=verbose",
                      "-threads","1","-f","null","-"]
                tmp=Path(os.environ["TMP"]).resolve()
                self.log=tempfile.TemporaryFile(dir=tmp)
                env=os.environ.copy()
                env.pop("FFREPORT",None)
                self.proc=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,
                    stderr=self.log,env=env,cwd=tmp,creationflags=subprocess.CREATE_NO_WINDOW)
                self.writer=Thread(target=self._drain,daemon=True)
                self.writer.start()
            except (OSError,EngineError) as exc:
                self.problem="ffmpeg_"+type(exc).__name__
            except BaseException:
                self.__exit__()
                raise
        return self

    def write(self,chunk):
        if self.proc and not self.problem:
            self._offer(chunk.astype("<f4",copy=False).tobytes())

    def result(self,count,peak):
        if self.problem:
            return unknown(self.problem)
        if count*10 < 4*self.spec.sample_rate:
            return unknown("less_than_400_ms")
        if not peak:
            return unknown("digital_silence")
        try:
            self._offer(None)
            deadline=monotonic()+12
            while not self.problem and (not self.done.is_set() or self.proc.poll() is None):
                check_cancel(self.cancel,"audio")
                if monotonic()>deadline:
                    return unknown("ebur128_finish_timeout")
                self.stop.wait(.025)
            if self.problem:
                return unknown(self.problem)
            if self.proc.returncode:
                return unknown("ebur128_failed")
            self.log.seek(max(0,self.log.tell()-8192))
            return parse_summary(self.log.read().decode("utf8","replace"))
        except (OSError,subprocess.TimeoutExpired):
            return unknown("ebur128_failed")

    def __exit__(self,*exc):
        self.stop.set()
        try:
            if self.proc:
                if self.proc.poll() is None:
                    self.proc.kill()
                self.proc.wait(timeout=5)
                if self.writer and self.writer.ident is not None:
                    self.writer.join(timeout=2)
                    if self.writer.is_alive():
                        raise RuntimeError("audio writer did not terminate")
                try:
                    self.proc.stdin.close()
                except OSError:
                    pass
        finally:
            if self.log:
                self.log.close()


def parse_summary(log):
    if "Summary:" not in log:
        return unknown("missing_ebu_summary")
    final=log.rsplit("Summary:",1)[-1]
    loud=re.search(r"\bI:\s+([-+]?\d+(?:\.\d+)?) LUFS",final)
    peak=re.search(r"\bPeak:\s+([-+]?\d+(?:\.\d+)?) dBFS",final)
    lu=float(loud[1]) if loud and float(loud[1])>-70 else None
    tp=float(peak[1]) if peak else None
    complete=lu is not None and tp is not None
    return dict(status="measured" if complete else "partial" if lu is not None or tp is not None else "unknown",
                integrated_lufs=lu,true_peak_dbtp=tp,method="ffmpeg_ebur128_true_peak",
                dual_mono=False,ffmpeg_sha256=FFMPEG_SHA,
                reason=None if complete else "gated_or_missing_measurement")
