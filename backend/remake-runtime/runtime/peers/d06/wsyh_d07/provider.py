# R4.1 portable adaptation. Resolve PCM scratch files in the current job. No writes to the packaged peer.
"""Read-only, single-audio-decode supplier. No video codec is opened here."""
from __future__ import annotations

from collections import deque, OrderedDict
from dataclasses import replace
from contextlib import closing
from fractions import Fraction
from hashlib import sha256
import json
import math
import os
from pathlib import Path
from queue import Empty, Full, Queue
import re
import subprocess
from threading import Event, Thread
from time import monotonic

import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import file_digest
from engine.common.versions import tool_path
from engine.media import probe
from engine.media._probe import check_source
from engine.media._process import local_input, input_args
from wsyh_d06.clock import integer, optional, check, time_base, wire
from .levels import FFMPEG_SHA, checked_binary, unknown, parse_summary, LAYOUTS
from .media_lock import media_slot
from .pcm import PCMBlock, AudioFormat

TMP=Path(os.environ["TMP"]).resolve()
FFPROBE_SHA="9df3b0b5275e830961df6d94e1f7a71121a7abd5ff708e9fec8a0b6084a55015"
LIMIT=2<<20
# Process-local and accessed only while holding the media slot. Never retain
# paths, waveforms or user tags. In-memory receipts are revalidated on use.
_PROBES=OrderedDict()
STAMP=re.compile(rb"ashowinfo@(src|pcm)[^]]*\]\s+n:(\d+) pts:([^ ]+).*?fmt:(\S+) channels:(\d+) chlayout:(.*?) rate:(\d+) nb_samples:(\d+)")


def executable(tool):
    path=tool_path(tool)
    stat=path.stat()
    check(checked_binary(path,stat.st_size,stat.st_mtime_ns,
                         FFMPEG_SHA if tool=="ffmpeg" else FFPROBE_SHA), "unexpected media tool")
    return str(path)


def environment():
    env=os.environ.copy()
    env.pop("FFREPORT",None)
    for k in ("TEMP","TMP","TMPDIR"):
        env[k]=str(TMP)
    return env


def _headers(path,index,cancel=None):
    # Packet timing is separate from decoded frame timing, especially for AAC.
    args=[executable("ffprobe"),"-v","error","-select_streams",str(index),
          "-read_intervals","%+#2","-show_entries",
          "stream=index,codec_name,start_pts,time_base,duration_ts,sample_rate,channels,channel_layout:"
          "packet=pts,duration:packet_side_data=side_data_type,skip_samples,discard_padding",
          "-of","json",*input_args(path)]
    check_cancel(cancel,"audio")
    with subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                         env=environment(),cwd=TMP,creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        deadline=monotonic()+15
        try:
            while True:
                check_cancel(cancel,"audio")
                try:
                    raw,_=proc.communicate(timeout=.1)
                    break
                except subprocess.TimeoutExpired:
                    if monotonic()>=deadline:
                        raise TimeoutError("audio packet probe timed out")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate(timeout=5)
    check(proc.returncode==0 and len(raw)<=65536,"audio packet probe failed")
    doc=json.loads(raw)
    check(len(doc["streams"])==1 and doc["streams"][0]["index"]==index,"wrong selected track")
    return doc


def _pump(proc,cancel,timeout,on_decoder=None):
    """Bound both pipe queues. Poll cancellation even on a stalled child."""
    events=Queue(16)
    stop=Event()
    def put(value):
        while not stop.is_set():
            try:
                events.put(value,timeout=.1)
                return
            except Full:
                continue
    def drain(tag, pipe):
        try:
            while not stop.is_set():
                data=pipe.read1(32768) if tag=="bytes" else pipe.readline(16384)
                if not data:
                    break
                put((tag,data))
        except OSError as exc:
            put(("error",exc))
        finally:
            put((tag,None))
    workers=[Thread(target=drain,args=(tag,pipe),daemon=True)
             for tag,pipe in (("bytes",proc.stdout),("log",proc.stderr))]
    expiry=monotonic()+timeout
    try:
        if on_decoder is not None:
            on_decoder(proc.pid)
        for worker in workers:
            worker.start()
        closed=set()
        while len(closed)<2:
            check_cancel(cancel,"audio")
            if monotonic()>expiry:
                raise TimeoutError("audio decoder timed out")
            try:
                tag,body=events.get(timeout=.1)
            except Empty:
                continue
            if tag=="error":
                raise body
            if body is None:
                closed.add(tag)
            else:
                yield tag,body
        proc.wait(timeout=4)
    finally:
        stop.set()
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=5)
        for worker in workers:
            if worker.ident is not None:
                worker.join(timeout=3)
        proc.stdout.close()
        proc.stderr.close()


class ContainerPCM:
    """A single-use, verified iterator. Native track ticks are retained separately."""
    def __init__(self, path, result, stream_index, *, output_rate=None,
                 bounds=None, cancel=None, timeout=90, stamp_limit=4096, on_stamp=None,
                 on_decoder=None,measure_loudness=True,reuse_probe=False):
        self.path=local_input(path,"decode")
        self.result=result
        self.cancel=cancel
        self.timeout=timeout
        check(type(stamp_limit) is int and 0<=stamp_limit<=4096, "invalid stamp retention")
        self.stamp_limit=stamp_limit
        self.on_stamp=on_stamp
        self.on_decoder=on_decoder
        check(type(measure_loudness) is bool,"invalid loudness flag")
        self.measure_loudness=measure_loudness
        self.reuse_probe=reuse_probe
        self.probe_hit=False
        self.index=stream_index
        self.format=AudioFormat.from_result(result,stream_index,sample_rate=output_rate,
                                           delay_samples=0 if output_rate is None else None,
                                           delay_compensated=True)
        self.native_tb=time_base(self.format.time_base)
        self.rate=self.format.sample_rate
        self.resampled=self.rate!=self.format.source_sample_rate
        self.output_tb=Fraction(1,self.rate) if self.resampled else self.native_tb
        self.format=replace(self.format,pcm_time_base=str(self.output_tb))
        if bounds is not None:
            check(len(bounds)==2 and all(isinstance(x,Fraction) for x in bounds)
                  and bounds[0]<bounds[1],"clip needs exact absolute time bounds")
        self.bounds=bounds
        self.stats={}
        self.done=False
        self.started=False
        self.meter=unknown("not_measured")

    def __iter__(self):
        check(not self.started,"audio provider is single use")
        self.started=True
        with media_slot(self.cancel):
            executable("ffmpeg")
            executable("ffprobe")
            check(file_digest(self.path,self.cancel)==self.result["sha256"],"wrong media bytes")
            check_cancel(self.cancel,"audio")
            video=self.result["media"]["stream_index"]
            st=self.path.stat()
            key=(self.result["sha256"],video,self.index,st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,
                 FFMPEG_SHA,FFPROBE_SHA)
            cached=_PROBES.get(key) if self.reuse_probe else None
            if cached is not None:
                meta,headers=cached
                check_source(self.path,meta,"decode")
                _PROBES.move_to_end(key)
                self.probe_hit=True
            else:
                meta=probe(self.path,video,cancel=self.cancel)
            for k in ("stream_index","width","height","time_base"):
                check(meta[k]==self.result["media"][k],"wrong video metadata")
            check(optional(self.result["media"]["container_start_us"])==meta["container_start_us"],
                  "wrong container origin")
            entry=next((s for s in meta["audio_streams"] if s["index"]==self.index),None)
            wire_entry=next(s for s in self.result["media"]["audio_streams"] if s["index"]==self.index)
            check(entry is not None and wire(entry)==wire_entry,"changed audio track metadata")
            if cached is None:
                headers=_headers(self.path,self.index,self.cancel)
            check_cancel(self.cancel,"audio")
            yield from self._decode(headers)
            check_source(self.path,meta,"decode")
            check(file_digest(self.path,self.cancel)==self.result["sha256"],"changed media bytes")
            if self.reuse_probe and not self.probe_hit:
                _PROBES[key]=(meta,headers)
                while len(_PROBES)>8:
                    _PROBES.popitem(last=False)
            self.done=True

    def _decode(self,headers):
        f=self.format
        sr=f.source_sample_rate
        native=str(self.native_tb)
        start=optional(headers["streams"][0].get("start_pts"))
        duration=optional(headers["streams"][0].get("duration_ts"))
        codec=headers["streams"][0]["codec_name"]
        chain=f"[0:{self.index}]asettb=expr={native},ashowinfo@src,asettb=expr=1/{sr}"
        lower=upper=None
        if self.bounds:
            lower,upper=[math.ceil(t*sr) for t in self.bounds]
        # Do not count encoder tail samples beyond the declared playable duration.
        if codec=="aac" and duration is not None and start is not None:
            playable=math.ceil((start+duration)*self.native_tb*sr)
            upper=playable if upper is None else min(upper,playable)
        if lower is not None:
            chain+=f",atrim=start_pts={lower}"
        if upper is not None:
            chain+=f",atrim=end_pts={upper}"
        meter=(self.measure_loudness and not self.resampled and LAYOUTS.get(f.channel_layout)==f.channels)
        if meter:
            chain+=",asplit=2[flow][meter];[meter]ebur128=peak=true:dualmono=0:framelog=verbose,anullsink;[flow]"
        else:
            chain+=","
        if self.resampled:
            chain+=f"aresample={self.rate}:async=0,"
        chain+=f"aformat=sample_fmts=flt,asettb=expr={self.output_tb},ashowinfo@pcm[out]"
        args=[executable("ffmpeg"),"-nostdin","-nostats","-hide_banner","-loglevel","info",
              "-copyts","-filter_threads","1","-filter_complex_threads","1",*input_args(self.path),
              "-filter_complex",chain,"-map","[out]","-threads:a","1","-c:a","pcm_f32le",
              "-flush_packets","1","-f","f32le","pipe:1"]
        trace=deque(maxlen=32)
        pending=deque()
        summaries={k:dict(frames=0,samples=0,first_pts=None,last_pts=None,discontinuities=0)
                   for k in ("src","pcm")}
        raw=bytearray()
        delivered=0
        sample_peak=0.
        waveform=sha256()
        timeline_hash=sha256()
        audit=[]
        high=0
        process=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,env=environment(),cwd=TMP,creationflags=subprocess.CREATE_NO_WINDOW)
        with closing(_pump(process,self.cancel,self.timeout,self.on_decoder)) as items:
            for tag,line in items:
                if tag=="bytes":
                    raw.extend(line)
                    high=max(high,len(raw))
                    check(high<=LIMIT,"audio byte queue overflow")
                else:
                    match=STAMP.search(line)
                    if not match:
                        trace.append(line.decode("utf8","replace"))
                        continue
                    label,number,tick,fmt,nc,layout,hz,count=match.groups()
                    lane=label.decode()
                    n,channels,rate,num=map(int,(number,nc,hz,count))
                    pts=None if tick==b"NOPTS" else int(tick)
                    stat=summaries[lane]
                    check(n==stat["frames"] and channels==f.channels and
                          rate==(sr if lane=="src" else self.rate) and 0<num<=rate,
                          "frame sequence, rate or channel mismatch")
                    if f.channel_layout:
                        check(layout.decode()==f.channel_layout,"audio layout changed")
                    unit=self.native_tb if lane=="src" else self.output_tb
                    if n==0:
                        stat["first_pts"]=pts
                    elif pts is None or stat["last_pts"] is None or abs(
                        (pts-stat["last_pts"])*unit-Fraction(stat["last_count"],rate)
                    )>(unit if unit>Fraction(1,rate) else 0):
                        stat["discontinuities"]+=1
                    stat.update(frames=n+1,samples=stat["samples"]+num,last_pts=pts,last_count=num)
                    if lane=="src":
                        timeline_hash.update(f"{n},{pts},{num},{rate}\n".encode())
                        if self.on_stamp is not None:
                            self.on_stamp(n,pts,num)
                        if len(audit)<self.stamp_limit:
                            audit.append([n,pts,num])
                    else:
                        check(fmt==b"flt","unexpected float representation")
                        pending.append((pts,num))
                        check(len(pending)<=256,"audio stamp queue overflow")
                while pending:
                    pts,num=pending[0]
                    size=num*f.channels*4
                    if len(raw)<size:
                        break
                    pending.popleft()
                    payload=bytes(raw[:size])
                    del raw[:size]
                    waveform.update(payload)
                    array=np.frombuffer(payload,dtype="<f4").reshape(num,f.channels)
                    sample_peak=max(sample_peak,float(np.max(np.abs(array))))
                    yield PCMBlock(f.source_id,self.index,delivered,pts,array,
                                   "pts" if pts is not None else "missing")
                    delivered+=num
        check(process.returncode==0,"audio decode failed: "+"".join(trace)[-550:])
        check(not pending and not raw and delivered==summaries["pcm"]["samples"],
              "unpaired timestamps or incomplete PCM")
        check(summaries["src"]["frames"] or not delivered,"source timestamp stream absent")
        if not self.resampled and not self.bounds and codec!="aac":
            check(summaries["src"]["samples"]==delivered,"lost or duplicated samples")
        if meter and delivered*10>=4*sr and sample_peak>0:
            self.meter=parse_summary("".join(trace))
        elif not self.measure_loudness:
            self.meter=unknown("meter_disabled")
        elif self.resampled:
            self.meter=unknown("requires_native_rate")
        elif not meter:
            self.meter=unknown("unknown_or_inconsistent_channel_layout")
        else:
            self.meter=unknown("digital_silence" if not sample_peak else "less_than_400_ms")
        self.stats=wire(dict(schema_version="d07.decode.v1",source_id=f.source_id,stream_index=f.stream_index,
            codec=codec,source_time_base=f.time_base,pcm_time_base=str(self.output_tb),
            sample_rate=self.rate,source_sample_rate=sr,channel_layout=f.channel_layout,
            channels=f.channels,format="float32_interleaved",container_origin_us=f.container_origin_us,
            packet_probe=headers,stamps=summaries,first_pcm_pts=summaries["pcm"]["first_pts"],
            delivered_samples=delivered,
            native_frame_stamps=audit,stamp_fields=["frame","pts","sample_count"],
            stamps_complete=len(audit)==summaries["src"]["frames"],native_stamp_sha256=timeline_hash.hexdigest(),
            pcm_sha256=waveform.hexdigest(),pcm_bytes=delivered*f.channels*4,
            trim_sample_pts=[lower,upper],resampled=self.resampled,
            resampling_clock="filter_output_pts" if self.resampled else "native",
            resampler_delay_samples=None if self.resampled else 0,
            resampler_delay_compensated=self.resampled,pcm_queue_high_water_bytes=high,
            decoder_calls=1,ffmpeg_sha256=FFMPEG_SHA,ffprobe_sha256=FFPROBE_SHA))
