"""Bounded waveform analysis. One-second cores carry neighbour context."""
from contextlib import nullcontext, closing
from fractions import Fraction
from hashlib import sha256

import numpy as np

from engine.common.errors import check_cancel
from wsyh_d06.clock import check
from .media_lock import media_slot
from .levels import Meter, unknown
from .pcm import observed_blocks,Run
from .signals import db, windows, silence, onsets, rhythm

# Bounded diagnostic tables, not a duration or waveform-size threshold.
MAX_BLOCKS=100_000
MAX_WINDOWS=120_000
MAX_RUNS=512


class Accumulator:
    def __init__(self,spec,first):
        self.spec=spec
        self.rate=spec.sample_rate
        self.first=first["sample_start"]
        self.origin=None if first["unreliable"] else spec.instant(first["pts"])
        self.reason=first["break_reason"]
        if self.origin is None and not self.reason:
            self.reason="unknown_origin_or_resampler_delay"
        self.rows=[]
        self.power=np.empty(3*self.rate,np.float64)
        self.have=self.skip=self.total=self.base=self.high=self.cores=0
        self.squares=np.zeros(spec.channels,dtype=np.float64)
        self.peak=0.
        self.envelope=[]
        self.events=[]
        self.quiet=[]

    def add(self,chunk):
        vals=chunk.astype(np.float64)
        self.peak=max(self.peak,float(np.abs(vals).max()))
        np.square(vals,out=vals)
        self.squares+=vals.sum(axis=0)
        source=vals.mean(axis=1)
        j=0
        while j<len(source):
            n=min(len(source)-j, len(self.power)-self.have)
            self.power[self.have:self.have+n]=source[j:j+n]
            j+=n
            self.have+=n
            self.total+=n
            self.high=max(self.high,self.have)
            if self.have>=self.skip+2*self.rate:
                self._emit()

    def _emit(self):
        unit=self.rate
        left=self.skip
        right=min(self.have,left+unit)
        begin=self.first+self.base
        power=self.power[:min(self.have,right+unit)]
        origin=None if self.origin is None else self.origin+Fraction(self.base,unit)
        span=Run(begin,origin,self.rows,self.reason)
        self.cores+=1
        # A one-second core always begins at an integral sample for every rate.
        borders,rms=windows(power[left:right],unit,10)
        for j,level in enumerate(rms):
            self.envelope.append(dict(sample_start=begin+left+int(borders[j]),
                sample_end_exclusive=begin+left+int(borders[j+1]),rms=float(level)))
        for item in silence(span,power,minimum_ms=0):
            a=max(item["sample_start"],begin+left)
            b=min(item["sample_end_exclusive"],begin+right)
            if a>=b:
                continue
            if self.quiet and self.quiet[-1][1]==a:
                self.quiet[-1][1]=b
            else:
                self.quiet.append([a,b])
        for event in onsets(span,power):
            if begin+left<=event["sample"]<begin+right:
                self.events.append(event)
        if left:
            self.power[:self.have-left]=self.power[left:self.have]
            self.have-=left
            self.base+=left
        self.skip=right-left

    def finish(self):
        while self.have>self.skip:
            self._emit()
        run=Run(self.first,self.origin,self.rows,self.reason)
        spans=[]
        for left,right in self.quiet:
            if (right-left)*1000>=400*self.rate:
                spans.append(dict(sample_start=left,sample_end_exclusive=right,
                    start_us=run.anchor(left-self.first)["source_us"],
                    end_us=run.anchor(right-self.first)["source_us"]))
        rms=float(np.sqrt(self.squares.mean()/self.total))
        return dict(sample_start=self.first,sample_end_exclusive=self.first+self.total,
                    start=run.anchor(0),end_exclusive=run.anchor(self.total),
                    status="measured" if self.origin is not None else "local_only",reason=self.reason,
                    rms=rms,rms_dbfs=db(rms),sample_peak_dbfs=db(self.peak),
                    channel_rms=np.sqrt(self.squares/self.total).tolist(),rms_windows=self.envelope,
                    silence=spans,onsets=self.events,rhythm=rhythm(self.events,self.rate),
                    cores=self.cores,power_buffer_max_samples=self.high)


def stream_measure(spec,blocks,cancel,provider=None):
    runs,records=[],[]
    state=None
    total=0
    record_digest=sha256()
    envelope_count=0
    with media_slot(cancel), (nullcontext() if provider is not None else Meter(spec,cancel)) as meter:
        iterator=iter(blocks)
        with (closing(iterator) if hasattr(iterator,"close") else nullcontext(iterator)):
            for row,array in observed_blocks(spec,iterator,cancel):
                check(len(records)<MAX_BLOCKS,"block report capacity exceeded")
                if state and row["break_reason"]:
                    runs.append(state.finish())
                    envelope_count+=len(runs[-1]["rms_windows"])
                    state=None
                if state is None:
                    check(len(runs)<MAX_RUNS,"too many clock discontinuities")
                    state=Accumulator(spec,row)
                records.append(row)
                state.rows.append(row)
                for j in range(0,len(array),8192):
                    check_cancel(cancel,"audio")
                    buf=array[j:j+8192]
                    if meter:
                        meter.write(buf)
                    record_digest.update(buf.astype("<f4",copy=False).tobytes())
                    state.add(buf)
                    total+=len(buf)
                    check(envelope_count+len(state.envelope)<=MAX_WINDOWS,"RMS table capacity exceeded")
        if state is not None:
            runs.append(state.finish())
            check(envelope_count+len(state.envelope)<=MAX_WINDOWS,"RMS table capacity exceeded")
        if len(runs)!=1:
            level=unknown("discontinuous_pcm" if runs else "no_pcm")
        elif provider is not None:
            level=provider.meter
        else:
            level=meter.result(total,state.peak)
    checksum=record_digest.hexdigest()
    if provider is not None:
        check(provider.done and total==provider.stats["delivered_samples"] and
              checksum==provider.stats["pcm_sha256"],"decoded waveform receipt mismatch")
    return runs,records,level,dict(samples_per_channel=total,pcm_sha256=checksum,
        max_input_piece_samples=8192,core_samples=spec.sample_rate,
        power_capacity_samples=3*spec.sample_rate,
        observed_power_high_water=max((r["power_buffer_max_samples"] for r in runs),default=0),
        rms_windows=sum(len(r["rms_windows"]) for r in runs))
