"""Read-only D entry points. Mainline passes immutable rows and optional sinks."""
from __future__ import annotations
from fractions import Fraction
from dataclasses import replace
from time import perf_counter

from engine.common.errors import check_cancel
from engine.common.serialization import file_digest
from engine.common.versions import implementation_id
from wsyh_d06.clock import check,integer,optional,time_base,wire
from wsyh_d07.pcm import AudioFormat
from wsyh_d07.provider import ContainerPCM
from wsyh_d07.sync import absent
from . import PIN,AUDIO_VERSION
from .audio import measure
from .visual import visual_stream,SCHEMA as VISION,_document_digest

__all__=["visual_stream","audio_file","audio_stream","measure_short"]


def _clock(result, rows, visual, transitions, exclusive_tick, cancel):
    """Validate 01 with a streaming index pass; never reopen a picture stream."""
    expected=_document_digest(visual,cancel)
    v=visual_stream(result,rows,transitions=transitions,exclusive_tick=exclusive_tick,cancel=cancel)
    for key in ("source_id","stream_index","time_base","input_result_digest",
                "input_index_digest","display_size_wh","container_origin_us"):
        check(visual[key]==v[key],"06/01 identity or clock conflict: "+key)
    check(visual.get("transition_digest")==v["transition_digest"],"A mask missing or mismatched")
    if visual["schema_version"]==VISION:
        check(visual["selection"]==v["selection"] and
              visual["source_versions"]==v["source_versions"] and
              visual["first_selected_effective_pts"]==v["first_selected_effective_pts"]
              and visual["end_tick_exclusive"]==v["end_tick_exclusive"],"wrong 06 selection")
        check(len(visual["hard_cut_times"])==len(v["hard_cut_times"]),"changed hard-cut count")
        for orig,typed in zip(v["hard_cut_times"],visual["hard_cut_times"],strict=True):
            check(all(orig[k]==typed[k] for k in ("source_frame","pts","effective_pts","timestamp_source"))
                  and type(typed["eligible"]) is bool and (orig["eligible"] or not typed["eligible"]),
                  "different hard cut or upgraded clock evidence")
            orig["eligible"] &= typed["eligible"]
    else:
        check(visual["schema_version"]=="wsyh.visual_rhythm.v1" and
              visual["source_versions"]["implementation"]==result["versions"]["implementation"] and
              visual["original_selection"]==result["selection"] and
              visual["hard_cut_frames"]==result["hard_cuts"] and
              all(k in result["versions"] and result["versions"][k]==t
                  for k,t in visual["source_versions"].items()) and
              visual["frame_clock_digest"]==_document_digest(visual["frames"],cancel),
              "incompatible or stale full 06")
        lo=integer(result["selection"]["start_frame"])
        check(len(visual["frames"])==integer(result["selection"]["end_frame"])-lo,"missing visual frames")
        for point in v["hard_cut_times"]:
            i=integer(point["source_frame"])
            row=visual["frames"][i-lo]
            check(row["pts"]==point["pts"] and row["source_frame"]==i,"wrong 06 event PTS")
            if any(integer(a)<=i<=integer(b) for a,b in visual["excluded_transition_frames"]):
                point["eligible"]=False
    unit=time_base(v["time_base"])
    origin=Fraction(integer(v["container_origin_us"]),1_000_000)
    points=[(integer(a["source_frame"]),integer(a["pts"]),integer(a["pts"])*unit-origin)
            for a in v["hard_cut_times"] if a["eligible"]]
    first=integer(v["first_selected_effective_pts"])*unit
    end=optional(v["end_tick_exclusive"])
    bounds=(first,end*unit) if end is not None else None
    return v,expected,points,bounds


def _run(result,rows,visual,track,*,path=None,blocks=None,transitions=None,exclusive_tick=None,
         output_rate=None,delay_samples=None,delay_compensated=False,pcm_time_base=None,emit=None,cancel=None,
         max_lag_ms=400,tolerance_ms=20,measure_loudness=True,timeout=120,on_decoder=None):
    check_cancel(cancel,"audio")
    start=perf_counter()
    declared=result["versions"]["implementation"]
    check(implementation_id()==PIN and (declared==PIN or
          (path is None and declared=="synthetic_clock_only")), "unapproved 01")
    check(visual is not None,"provide a declared 06 report; index-only 06 is supported")
    clock,vhash,points,bounds=_clock(result,rows,visual,transitions,exclusive_tick,cancel)
    media=result["media"]
    check("audio_streams" in media,"01 audio metadata missing")
    out=dict(schema_version="wsyh.audio_measurement.stream.v1",algorithm_version=AUDIO_VERSION,
             source_id=result["sha256"],video_stream_index=media["stream_index"],
             stream_index=track,video_time_base=clock["time_base"],video_first_pts=result["timeline"]["first_pts"],
             display_size_wh=clock["display_size_wh"],source_versions=result["versions"],
             input_result_digest=clock["input_result_digest"],input_index_digest=clock["input_index_digest"],
             original_selection=result["selection"],visual_digest=vhash,
             container_origin_us=clock["container_origin_us"],evidence_mode="stream" if emit else "summary",
             transition_digest=visual.get("transition_digest"),video_decoder_calls=0,
             input_kind="clock_fixture" if declared!=PIN else "analysis_01")
    if not media["audio_streams"]:
        check(track is None and blocks is None,"audio supplied for missing track")
        if path is not None:
            check(file_digest(path,cancel)==out["source_id"],"foreign file")
        return wire({**out,"status":"not_applicable","timing_status":"not_applicable",
                     "reason":"no_audio_stream","av_sync":absent("no_audio_stream","not_applicable"),
                     "time_base":None,"coverage":{"status":"not_applicable","ratio":None}})
    check(type(track) is int,"select exactly one audio stream by absolute index")
    check(stream_index_valid(media,track),"incorrect audio track")
    check(bounds is not None and bounds[0]<bounds[1],"supply exact selected exclusive_tick")
    lo,hi=bounds
    origin=Fraction(integer(clock["container_origin_us"]),1_000_000)
    sel=result["selection"]
    trim=(integer(sel["start_frame"])!=0 or integer(sel["end_frame"])!=integer(result["timeline"]["frames"])
          or hi!=integer(result["timeline"]["end_tick"])*time_base(clock["time_base"]))
    provider=None
    if path is not None:
        check(blocks is None and pcm_time_base is None and delay_samples is None and
              not delay_compensated,"file clock comes from the decoder")
        provider=ContainerPCM(path,result,track,output_rate=output_rate,
                   bounds=bounds if trim else None,cancel=cancel,timeout=timeout,stamp_limit=0,
                   on_decoder=on_decoder,measure_loudness=measure_loudness,reuse_probe=True)
        fmt=provider.format
        blocks=provider
    else:
        check(blocks is not None,"no PCM blocks")
        fmt=AudioFormat.from_result(result,track,sample_rate=output_rate,
                                    delay_samples=delay_samples,delay_compensated=delay_compensated)
        if fmt.sample_rate!=fmt.source_sample_rate:
            check(pcm_time_base is not None,"resampled PCM requires explicit output time base")
        if pcm_time_base is not None:
            fmt=replace(fmt,pcm_time_base=str(time_base(pcm_time_base)))
    prepared=perf_counter()
    measured=measure(fmt,blocks,points,emit=emit,provider=provider,cancel=cancel,
                     max_lag_ms=max_lag_ms,tolerance_ms=tolerance_ms,measure_loudness=measure_loudness)
    inspected=perf_counter()
    check_cancel(cancel,"audio")
    check(_document_digest(visual,cancel)==vhash and
          _document_digest(result,cancel)==out["input_result_digest"],"inputs changed during analysis")
    check(not transitions or _document_digest(transitions,cancel)==clock["transition_digest"],
          "transition evidence changed")
    audio_start=Fraction(measured["support_start_s"]) if measured["support_start_s"] is not None else None
    audio_end=Fraction(measured["support_end_exclusive_s"]) if measured["support_end_exclusive_s"] is not None else None
    known=audio_start is not None and audio_end is not None and "unknown_container_origin" not in clock["warnings"]
    span=hi-lo
    overlap=max(Fraction(0),min(hi-origin,audio_end)-max(lo-origin,audio_start)) if known else None
    fraction=None if overlap is None else float(overlap/span)
    coverage={"status":"unknown" if not known else "complete" if overlap==span else "partial",
              "ratio":fraction,"overlap_us":None if not known else round(overlap*1_000_000),
              "selected_us":round(span*1_000_000)}
    if trim and known and provider is None:
        check(audio_start>=lo-origin and audio_end<=hi-origin+Fraction(1,fmt.sample_rate),
              "shared PCM must already match the selected video interval")
    sync=measured["av_sync"]
    if not known or not overlap:
        sync=measured["av_sync"]=absent("unverified_or_disjoint_audio_clock")
    verdict=("not_measurable" if sync["status"]!="measured" else
             "aligned" if abs(sync["offset_us"])<=1000*tolerance_ms else "offset_observed")
    native0=fmt.start_pts
    video0=optional(result["timeline"]["first_pts"])
    relative=None if native0 is None or video0 is None else round(1_000_000*(
        native0*time_base(fmt.time_base)-video0*time_base(clock["time_base"])))
    out.update(measured)
    out.update(time_base=fmt.pcm_time_base or fmt.time_base,coverage=coverage,timing_status=verdict,
               audio_start_minus_video_start_us=relative,clip_start_tick=clock["first_selected_effective_pts"],
               clip_end_tick_exclusive=clock["end_tick_exclusive"],
               first_pcm_source_us=round(audio_start*1_000_000) if known else None,
               audio_decoder_calls=1 if provider else 0,
               status="unknown" if not measured["streaming"]["samples_per_channel"] else
               "measured" if fraction==1 and sync["status"]=="measured" else "partial",
               elapsed_s={"binding":prepared-start,"audio":inspected-prepared,
                          "postcheck":perf_counter()-inspected})
    if provider:
        out["decode"]=provider.stats
        out["metadata_cache_hit"]=provider.probe_hit
    return wire(out)


def stream_index_valid(media,track):
    return track != media["stream_index"] and sum(
        type(s["index"]) is int and s["index"]==track for s in media["audio_streams"])==1


def audio_file(path,result,rows,visual,*,stream_index=None,**kwargs):
    """Read only audio from the bound container. No video pass, no sidecar writes."""
    return _run(result,rows,visual,stream_index,path=path,**kwargs)


def audio_stream(result,rows,visual,blocks,*,stream_index,**kwargs):
    """Already clocked PCMBlock iterator. No media decoder. Caller owns the sink."""
    return _run(result,rows,visual,stream_index,blocks=blocks,**kwargs)


def measure_short(path,result,rows,visual,*,stream_index=None,**kwargs):
    """Explicit, unabridged compatibility path for short E review. Not a stream."""
    from wsyh_d07.bundle import measure_file
    return measure_file(path,result,rows,visual,stream_index=stream_index,**kwargs)
