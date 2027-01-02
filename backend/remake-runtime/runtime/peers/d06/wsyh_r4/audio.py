"""Bounded D07 measurements. No concatenation, no retained per-frame history."""
from __future__ import annotations

from contextlib import closing, nullcontext
from dataclasses import asdict
from fractions import Fraction
from hashlib import sha256
from math import sqrt
from collections import deque
import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import digest, dumps
from wsyh_d06.clock import check, integer, ratio, time_base, wire
from wsyh_d07.media_lock import media_slot
from wsyh_d07.levels import Meter,unknown
from wsyh_d07.pcm import observed_blocks
from wsyh_d07.signals import db, rhythm
from wsyh_d07.streaming import Accumulator
from wsyh_d07.sync import absent,match_points


class ClockMatch:
    """Small groups retain exact consensus. Larger inputs use disjoint time groups.

    Cut ownership uses 12s cores. Sound context straddles the edge by the
    permitted lag; previously matched samples cannot be claimed twice.
    """
    def __init__(self, points, emit, lag_ms, tolerance_ms):
        check(type(lag_ms) is int and type(tolerance_ms) is int and
              1<=tolerance_ms<lag_ms<=2000,"invalid search range")
        self.points=points
        self.emit=emit
        self.lag=lag_ms
        self.tol=tolerance_ms
        self.samples=[]
        self.last_epoch=0
        self.last_sample=-1
        self.last_time=None
        self.margin=Fraction(lag_ms+tolerance_ms,1000)
        self.first=points[0][2] if points else Fraction(0)
        self.cursor=self.groups=self.used=self.matches=0
        self.edge=0
        self._advance_edge()
        self.count=self.max_buffer=0
        self.failure=None
        self.histogram={}
        self.single=None
        self.min_shift=self.max_shift=None
        self.clipped=False

    def key(self,t):
        # Place the first cut well inside the first group.
        return (t-self.first+1)//12

    def _advance_edge(self):
        while self.edge<len(self.points) and self.key(self.points[self.edge][2])==self.last_epoch:
            self.edge+=1

    def add(self,event):
        self.count+=1
        if event["source_time_s"] is None or not self.points or self.failure:
            return
        t=Fraction(event["source_time_s"])
        if self.last_time is not None and t<self.last_time:
            self.failure="nonmonotone_segments"
            return
        self.last_time=t
        # Jump straight to the next occupied visual core across a long gap.
        while self.cursor<len(self.points) and t>self.points[self.edge-1][2]+self.margin:
            self.flush()
        if self.cursor>=len(self.points) or t+self.margin<self.points[self.cursor][2]:
            return
        if len(self.samples)>=256:
            self.clipped=True
            return
        self.samples.append(event)
        self.max_buffer=max(self.max_buffer,len(self.samples))

    def flush(self):
        if self.cursor>=len(self.points):
            return
        while self.cursor<len(self.points) and self.key(self.points[self.cursor][2])<self.last_epoch:
            self.cursor+=1
        start=self.cursor
        while self.cursor<len(self.points) and self.key(self.points[self.cursor][2])==self.last_epoch:
            self.cursor+=1
        if self.cursor>start:
            if self.clipped or self.cursor-start>256:
                trial=absent("dense_event_group")
            else:
                trial=match_points(self.points[start:self.cursor],self.samples,self.lag,self.tol)
            self.groups+=1
            self.single=trial if self.groups==1 else None
            if trial["status"]=="measured":
                self.used+=1
                shift=trial["offset_us"]
                self.histogram[round(shift/1000)]=self.histogram.get(round(shift/1000),0)+1
                for p in trial["pairs"]:
                    off=p["offset_us"]
                    self.min_shift=min(self.min_shift,off) if self.matches else off
                    self.max_shift=max(self.max_shift,off) if self.matches else off
                    check(p["sample"]>self.last_sample,"reused matched sample")
                    self.last_sample=p["sample"]
                    self.matches+=1
            self.emit("sync_window",{"epoch":self.last_epoch,"eligible_cuts":self.cursor-start,
                                    "onsets_buffered":len(self.samples),"overflow":self.clipped,
                                    "local_hypothesis":trial})
        if self.cursor<len(self.points):
            self.last_epoch=self.key(self.points[self.cursor][2])
            self._advance_edge()
            lower=self.points[self.cursor][2]-self.margin
            self.samples=[sample for sample in self.samples if sample["sample"]>self.last_sample
                          and Fraction(sample["source_time_s"])>=lower]
        else:
            self.samples=[]
        self.clipped=False

    def finish(self, continuous):
        while continuous and not self.failure and self.cursor<len(self.points):
            self.flush()
        total=len(self.points)
        why=("no_continuous_audio_clock" if not continuous else self.failure or
             ("no_timed_cuts" if not total else "no_onsets" if not self.count else None))
        if why:
            out=absent(why)
        elif self.single is not None:
            out=self.single.copy()
            if out["status"]=="measured" and self.matches/total<.5:
                out.update(status="unknown",reason="low_cut_coverage",confidence=None,offset_us=None)
        elif not self.matches or self.matches/total<.5 or self.used<2:
            out=absent("insufficient_consistent_windows")
        elif self.max_shift-self.min_shift>2000*self.tol:
            out=absent("window_disagreement")
        else:
            # Weighted median without expanding the window list in memory.
            target=(self.used+1)//2
            for millis,n in sorted(self.histogram.items()):
                target-=n
                if target<=0:
                    break
            center=min(self.min_shift+1000*self.tol,max(self.max_shift-1000*self.tol,millis*1000))
            out=absent(None)
            out.update(status="measured",offset_us=center,method="nonoverlap_12s_consensus",
                       pairs_in_stream=True)
        accepted=self.matches if out["status"]=="measured" else 0
        out.update(eligible_cuts=total,cut_coverage=accepted/total if total else None,
                   matched_pairs=accepted,onset_count=self.count,window_count=self.groups,
                   measured_windows=self.used,max_buffered_events=self.max_buffer)
        return out


class LiveCore(Accumulator):
    """Reuse D07's 1s core and neighbouring context. Flush all row lists per core."""
    def __init__(self,spec,first,emit,matcher,stats):
        super().__init__(spec,first)
        self.emit=emit
        self.matcher=matcher
        self.stats=stats
        self.last_onset=None
        self.beats=deque(maxlen=24)

    def instant(self,n):
        return None if self.origin is None else self.origin+Fraction(n-self.first,self.rate)

    def _silence(self,lo,hi):
        if (hi-lo)*1000 < 400*self.rate:
            return
        self.emit("silence",dict(sample_start=lo,sample_end_exclusive=hi,
                  start_s=ratio(self.instant(lo)),end_exclusive_s=ratio(self.instant(hi))))
        self.stats["silence_count"]+=1
        self.stats["quiet_samples"]+=hi-lo

    def _emit(self):
        start=self.first+self.base+self.skip
        super()._emit()
        end=self.first+self.base+self.skip
        self.stats["core_count"]+=1
        self.stats["rms_windows"]+=len(self.envelope)
        # The one-bin tail of a silent run is carried, not the entire history.
        for a,b in self.quiet[:-1]:
            self._silence(a,b)
        del self.quiet[:-1]
        if self.quiet and self.quiet[-1][1]<end:
            self._silence(*self.quiet.pop())
        for event in self.events:
            k=event["sample"]
            check(start<=k<end,"onset outside owning core")
            if self.last_onset is not None and (k-self.last_onset)*1000<30*self.rate:
                self.stats["suppressed_overlap_candidates"]+=1
                continue
            self.last_onset=k
            self.stats["onset_count"]+=1
            self.matcher.add(event)
            self.emit("onset",event)
            self.beats.append(event)
        track=rhythm(list(self.beats),self.rate) if self.beats and end-self.beats[-1]["sample"]<=self.rate else {}
        self.emit("core",dict(sample_start=start,sample_end_exclusive=end,
                  start_s=ratio(self.instant(start)),end_exclusive_s=ratio(self.instant(end)),
                  rms_windows=self.envelope,bpm=track.get("bpm"),meter=track.get("meter"),
                  rhythm_status=track.get("status","unknown")))
        self.envelope=[]
        self.events.clear()
        # Keep only blocks that can contribute to remaining history.
        discard=0
        while discard<len(self.rows) and self.rows[discard]["sample_end_exclusive"]<=self.first+self.base:
            discard+=1
        if discard:
            del self.rows[:discard]

    def close_run(self):
        while self.have>self.skip:
            self._emit()
        if self.quiet:
            self._silence(*self.quiet.pop())
        self.emit("run_end",dict(sample_start=self.first,sample_end_exclusive=self.first+self.total,
            start_s=ratio(self.origin),end_exclusive_s=ratio(self.instant(self.first+self.total)),
            status="measured" if self.origin is not None else "local_only",reason=self.reason,
            rms=float(np.sqrt(self.squares.mean()/self.total)),sample_peak_dbfs=db(self.peak),
            cores=self.cores))


def measure(fmt,blocks,points,*,emit=None,provider=None,cancel=None,
            max_lag_ms=400,tolerance_ms=20,measure_loudness=True):
    """At most 3s of power, one core of RMS data and 256 onset records per group."""
    stats=dict(samples_per_channel=0,block_count=0,run_count=0,core_count=0,
        silence_count=0,quiet_samples=0,rms_windows=0,onset_count=0,observed_power_high_water=0,
        power_capacity_samples=3*fmt.sample_rate,peak_retained_blocks=0,suppressed_overlap_candidates=0)
    pcm=sha256()
    ledger=sha256(b"[")
    packet_hash=sha256()
    used=0
    def send(kind,body):
        nonlocal used
        check_cancel(cancel,"audio")
        used+=1
        if emit is not None:
            packet=wire(dict(kind=kind,sequence=used-1,data=body))
            packet_hash.update((dumps(packet)+"\n").encode())
            emit(packet)
    matcher=ClockMatch(points,send,max_lag_ms,tolerance_ms)
    sums=np.zeros(fmt.channels,dtype=np.float64)
    peak=0.
    state=None
    first=end=None
    meter_needed=provider is None and measure_loudness
    with (media_slot(cancel) if meter_needed else nullcontext()), (Meter(fmt,cancel) if meter_needed else nullcontext()) as meter:
        data=iter(blocks)
        with (closing(data) if hasattr(data,"close") else nullcontext()):
            for row,array in observed_blocks(fmt,data,cancel):
                if stats["block_count"]:
                    ledger.update(b",")
                ledger.update(dumps(dict(sorted(wire(row).items()))).encode())
                stats["block_count"]+=1
                if state and row["break_reason"]:
                    # Uncommitted hypotheses cannot borrow evidence from another run.
                    matcher.failure="no_continuous_audio_clock"
                    matcher.samples.clear()
                    state.close_run()
                    state=None
                if state is None:
                    state=LiveCore(fmt,row,send,matcher,stats)
                    stats["run_count"]+=1
                    if stats["run_count"]==1:
                        first=state.origin
                check(len(state.rows)<4096,"PCM fragments too small, coalesce consecutive samples")
                state.rows.append(row)
                send("block",row)
                stats["peak_retained_blocks"]=max(stats["peak_retained_blocks"],len(state.rows))
                for j in range(0,len(array),8192):
                    check_cancel(cancel,"audio")
                    chunk=array[j:j+8192]
                    pcm.update(chunk.astype("<f4",copy=False).tobytes())
                    if meter:
                        meter.write(chunk)
                    state.add(chunk)
                    stats["observed_power_high_water"]=max(stats["observed_power_high_water"],state.high)
                    stats["samples_per_channel"]+=len(chunk)
                # Total sums are independent of waveform duration.
                peak=max(state.peak,peak)
                if state.origin is not None:
                    end=state.instant(state.first+state.total)
                if row["sample_end_exclusive"]!=state.first+state.total:
                    raise ValueError("discontinuous sample support within run")
                sums[:]=state.squares
        if state:
            state.close_run()
        total=stats["samples_per_channel"]
        if not total:
            levels=unknown("no_pcm")
        elif stats["run_count"]!=1:
            levels=unknown("discontinuous_pcm")
        elif provider is not None:
            levels=provider.meter
        elif meter:
            levels=meter.result(total,peak)
        else:
            levels=unknown("meter_disabled")
    ledger.update(b"]")
    stats.update(pcm_sha256=pcm.hexdigest(),pcm_digest=ledger.hexdigest())
    if provider is not None:
        check(provider.done and total==provider.stats["delivered_samples"] and
              stats["pcm_sha256"]==provider.stats["pcm_sha256"],"incomplete waveform")
    continuous=stats["run_count"]==1 and first is not None and end is not None
    sync=matcher.finish(continuous)
    if emit is None and sync.get("pairs_in_stream"):
        sync["pairs_in_stream"]=False
    stats.update(record_digest=packet_hash.hexdigest() if emit is not None else None,
                 record_count=used if emit is not None else 0)
    return dict(streaming=stats,format=asdict(fmt),loudness=levels,
                rms=float(np.sqrt(sums.mean()/total)) if continuous else None,
                channel_rms=np.sqrt(sums/total).tolist() if continuous else None,
                sample_peak_dbfs=db(peak) if total else None,av_sync=sync,
                support_start_s=ratio(first) if continuous else None,
                support_end_exclusive_s=ratio(end) if continuous else None)
