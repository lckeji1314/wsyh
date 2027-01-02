"""Read-only PCM contract. This module neither decodes nor resamples media."""
from dataclasses import dataclass
from fractions import Fraction
from hashlib import sha256
import re

import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import digest
from wsyh_d06.clock import check, integer, optional, ratio, time_base


@dataclass(frozen=True, slots=True)
class PCMBlock:
    source_id: str
    stream_index: int
    sample_start: int
    pts: int | str | None
    samples: np.ndarray  # read-only, native float32 [time, channel]
    timestamp_source: str = "pts"
    effective_pts: int | str | None = None


@dataclass(frozen=True, slots=True)
class AudioFormat:
    source_id: str
    stream_index: int
    time_base: str
    container_origin_us: int | None
    source_sample_rate: int
    sample_rate: int
    channels: int
    channel_layout: str | None
    start_pts: int | None
    delay_samples: int | None
    delay_compensated: bool
    result_digest: str
    pcm_time_base: str | None = None

    @classmethod
    def from_result(cls, result, stream_index, *, sample_rate=None, delay_samples=None,
                    delay_compensated=False):
        media=result["media"]
        check(result["status"]=="ok" and result["sha256"]==media["source_id"]
              and re.fullmatch("[0-9a-f]{64}",result["sha256"]), "unverified source")
        ver=result["versions"]
        check((ver["engine"],ver["algorithm"],ver["schema"])==("0.1.3","01.15","1.0"),
              "unsupported source version")
        check(type(stream_index) is int and stream_index>=0 and stream_index!=media["stream_index"],
              "expected an absolute audio stream index")
        streams=[s for s in media["audio_streams"] if s["index"]==stream_index]
        check(len(streams)==1,"unknown or duplicate audio stream")
        info=streams[0]
        time_base(info["time_base"])
        native=integer(info["sample_rate"])
        rate=native if sample_rate is None else integer(sample_rate)
        channels=integer(info["channels"])
        check(8000<=rate<=192000 and 8000<=native<=192000 and 1<=channels<=8,
              "unsupported PCM shape")
        origin=optional(media["container_start_us"])
        if origin is not None:
            check(origin==integer(result["timeline"]["origin_us"]),"conflicting container clock")
        delay=optional(delay_samples)
        if rate==native and delay is None:
            delay=0
        check(type(delay_compensated) is bool,"invalid delay flag")
        return cls(result["sha256"],stream_index,info["time_base"],origin,native,rate,
                   channels,info.get("channel_layout"),optional(info["start_pts"]),
                   delay,delay_compensated,digest(result))

    def instant(self, pts):
        if pts is None or self.container_origin_us is None:
            return None
        if self.delay_samples is None and not self.delay_compensated:
            return None
        delay=0 if self.delay_compensated else self.delay_samples
        return (pts*time_base(self.pcm_time_base or self.time_base)-Fraction(self.container_origin_us,1_000_000)
                -Fraction(delay,self.sample_rate))


@dataclass
class Run:
    sample_start: int
    origin: Fraction | None
    block_rows: list
    reason: str | None

    def at(self, local):
        return None if self.origin is None else self.origin+Fraction(local,self.rate)

    @property
    def rate(self):
        return self.block_rows[0]["sample_rate"]

    def anchor(self, local):
        from bisect import bisect_right
        n=self.sample_start+int(local)
        row=self.block_rows[bisect_right(self.block_rows,n,key=lambda r:r["sample_start"])-1]
        t=self.at(int(local))
        return dict(sample=n,block_pts=row["pts"],sample_in_block=n-row["sample_start"],
                    source_time_s=ratio(t),source_us=None if t is None else round(t*1_000_000))


def observed_blocks(spec, blocks, cancel):
    """Validate each block before use; retain no waveform past the current input."""
    previous = anchor = None
    rate = spec.sample_rate
    unit = time_base(spec.pcm_time_base or spec.time_base)
    tolerance = unit if unit > Fraction(1, rate) else Fraction(0)
    for block in blocks:
        check_cancel(cancel, "audio")
        check(block.source_id == spec.source_id and type(block.stream_index) is int and
              block.stream_index == spec.stream_index, "different audio source or stream")
        array = block.samples
        check(isinstance(array,np.ndarray) and array.dtype==np.float32 and array.ndim==2
              and array.shape[1]==spec.channels and not array.flags.writeable and len(array)>0,
              "read-only float32 PCM [samples,channels] required")
        first = integer(block.sample_start)
        check(first>=0 and (not previous or first>=previous["sample_end_exclusive"]),
              "overlapping sample range")
        pts = optional(block.pts)
        effective = optional(block.effective_pts) if block.effective_pts is not None else pts
        kind = block.timestamp_source
        check((kind=="pts" and pts is not None and pts==effective) or
              (kind in ("best_effort","previous_duration") and pts is None and effective is not None)
              or (kind=="missing" and effective is None and pts is None),"inconsistent PCM timestamp")
        unreliable = pts is None
        reason = "missing_or_estimated_audio_pts" if unreliable else None
        if previous and not reason:
            if first != previous["sample_end_exclusive"]:
                reason = "sample_gap"
            elif previous["unreliable"]:
                reason = "clock_recovery"
            elif pts <= previous["pts"]:
                reason = "repeated_audio_pts" if pts==previous["pts"] else "regressing_audio_pts"
                unreliable = True
            elif abs((pts-anchor["pts"])*unit -
                     Fraction(first-anchor["sample_start"],rate)) > tolerance:
                reason = "audio_pts_discontinuity"
        h = sha256()
        for j in range(0,len(array),8192):
            check_cancel(cancel, "audio")
            chunk = array[j:j+8192]
            check(np.isfinite(chunk).all(),"nonfinite PCM")
            h.update(chunk.tobytes())
        row=dict(sample_start=first,sample_end_exclusive=first+len(array),
                 sample_rate=rate,pts=pts,effective_pts=effective,timestamp_source=kind,
                 unreliable=unreliable,break_reason=reason,pcm_sha256=h.hexdigest())
        if previous is None or reason:
            anchor = row
        if pts is not None and anchor["pts"] is not None and unit > Fraction(1,rate):
            difference=(pts-anchor["pts"])*unit-Fraction(first-anchor["sample_start"],rate)
            row["quantization_residual_s"]=ratio(difference)
            row["clock_anchor_sample"]=anchor["sample_start"]
        previous = row
        yield row, array
