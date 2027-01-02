"""D07 measurement on an explicitly selected stream of read-only PCM blocks."""
from dataclasses import asdict
from fractions import Fraction

from engine.common.errors import check_cancel
from engine.common.serialization import digest
from wsyh_d06.clock import check, integer, optional, time_base, wire
from wsyh_d06.exchange import PIN
from . import SCHEMA, VERSION
from .levels import unknown
from .pcm import AudioFormat
from .provider import ContainerPCM
from .streaming import stream_measure
from .sync import absent, offsets


def analyze(result, stream_index, blocks, *, visual=None, sample_rate=None,
            delay_samples=None, delay_compensated=False, max_lag_ms=400,
            tolerance_ms=20, cancel=None):
    check_cancel(cancel,"audio")
    media=result["media"]
    check(result["status"]=="ok" and result["frame_exact"] is True and
          media["source_id"]==result["sha256"] and
          result["versions"]["implementation"] in (PIN,"synthetic_clock_only") and
          time_base(media["time_base"])==time_base(result["timeline"]["time_base"]),
          "wrong video identity, implementation or clock")
    source_hash=digest(result)
    if visual is not None:
        check(visual["source_id"]==result["sha256"] and visual["input_result_digest"]==source_hash
              and visual["stream_index"]==media["stream_index"]
              and time_base(visual["time_base"])==time_base(media["time_base"])
              and integer(visual["container_origin_us"])==integer(result["timeline"]["origin_us"]),
              "different visual source or video clock")
        check(visual["frame_clock_digest"]==digest(visual["frames"])
              and visual["original_selection"]==result["selection"]
              and visual["hard_cut_frames"]==result["hard_cuts"]
              and [s["start_frame"] for s in visual["pacing"]["shots"][1:]]==result["cuts"],
              "visual timeline changed")
        check(visual["e_clock_digest"]==digest([{
            k:optional(f[k]) if k!="timestamp_source" else f[k]
            for k in ("source_frame","pts","effective_pts","timestamp_source","duration_ticks")}
            for f in visual["frames"]]),"incorrect native tick binding")
        lo=integer(result["selection"]["start_frame"])
        check(len(visual["frames"])==integer(result["selection"]["end_frame"])-lo,
              "incomplete visual frame clock")
        for k,edge in zip(result["cuts"],result["boundaries"],strict=True):
            f=visual["frames"][integer(k)-lo]
            check(integer(k)==integer(edge["frame"])==integer(f["source_frame"]) and
                  optional(f["pts"])==optional(edge["pts"]),"different visual cut PTS")
    out=dict(schema_version=SCHEMA,algorithm_version=VERSION,source_id=result["sha256"],
             source_versions=result["versions"],input_result_digest=source_hash,
             video_stream_index=media["stream_index"],stream_index=stream_index,
             display_size_wh=[media.get("width"),media.get("height")],
             original_selection=result["selection"],visual_digest=digest(visual) if visual is not None else None,
             silence_threshold_dbfs=-38,minimum_silence_ms=400,confidence=None,blocks=[],runs=[])
    if "audio_streams" not in media:
        return wire({**out,"status":"unknown","reason":"no_audio_metadata",
                     "loudness":unknown("no_audio_metadata"),"av_sync":absent("no_audio_metadata")})
    if not media["audio_streams"]:
        sentinel=object()
        check(stream_index is None and next(iter(blocks),sentinel) is sentinel,"nonexistent track supplied")
        return wire({**out,"status":"not_applicable","reason":"no_audio_stream",
                     "loudness":unknown("no_audio_stream"),"av_sync":absent("no_audio_stream","not_applicable")})
    fmt=AudioFormat.from_result(result,stream_index,sample_rate=sample_rate,
                                delay_samples=delay_samples,delay_compensated=delay_compensated)
    provider=blocks if isinstance(blocks,ContainerPCM) else None
    if provider is not None:
        check(provider.format.result_digest==source_hash and provider.index==stream_index,
              "container belongs to another 01 result")
        check(sample_rate is None and delay_samples is None and not delay_compensated,
              "configure the PCM supplier's output rather than overriding its clock")
        fmt=provider.format
    runs,rows,level,stats=stream_measure(fmt,blocks,cancel,provider)
    if provider is not None:
        out["decode"]=provider.stats
    out.update(format=asdict(fmt),time_base=fmt.pcm_time_base or fmt.time_base,blocks=rows,
               streaming=stats,
               pcm_digest=digest(wire(rows)),sample_format="float32_interleaved")
    if not runs:
        return wire({**out,"status":"unknown","reason":"no_pcm",
                     "loudness":unknown("no_pcm"),"av_sync":absent("no_pcm")})
    first=optional(result["timeline"]["first_pts"])
    v0=(first*time_base(media["time_base"])-Fraction(fmt.container_origin_us,1_000_000)
        if first is not None and fmt.container_origin_us is not None else None)
    a0=(fmt.start_pts*time_base(fmt.time_base)-Fraction(fmt.container_origin_us,1_000_000)
        if fmt.start_pts is not None and fmt.container_origin_us is not None else None)
    first_observed=runs[0]["start"]["source_us"]
    out.update(video_first_pts=first,video_time_base=media["time_base"],
               audio_start_minus_video_start_us=None if v0 is None or a0 is None else round((a0-v0)*1_000_000),
               first_pcm_source_us=first_observed)
    out["runs"]=runs
    out["loudness"]=level
    check_cancel(cancel,"audio")
    out["av_sync"]=offsets(visual,out["runs"],max_lag_ms,tolerance_ms)
    out["status"]="measured" if (len(runs)==1 and first_observed is not None
                                   and out["loudness"]["status"]=="measured"
                                   and out["av_sync"]["status"]=="measured") else "partial"
    return wire(out)
