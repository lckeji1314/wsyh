# R4.1 portable adaptation. Preserve the authenticated PCM measurement routine, omit development evidence writers.
"""D-owned evidence writer and a read-only verifier for consumers of real files."""
from __future__ import annotations
from fractions import Fraction
from pathlib import Path
import json
from statistics import median

from engine.common.serialization import dumps,digest,file_digest,read_json
from wsyh_d06.clock import check,integer,time_base,read_clip,wire
from .analyze import analyze
from .provider import ContainerPCM

def measure_file(path, result, rows, visual, *, stream_index=None, output_rate=None,
                 clip_end_tick=None, cancel=None):
    """Consume the exact selected track, with optional clip bounds in video ticks."""
    check(file_digest(path,cancel)==result["sha256"],"media content mismatch")
    check(digest(rows)==visual["input_index_digest"],"stale index")
    clip=read_clip(result,rows,exclusive_tick=clip_end_tick,cancel=cancel)
    if not result["media"]["audio_streams"]:
        check(stream_index is None,"nonexistent audio track")
        doc=analyze(result,None,(),visual=visual)
        doc.update(input_index_digest=digest(rows),timing_status="not_applicable",
                   video_time_base=visual["time_base"],time_base=None)
        return doc
    check(type(stream_index) is int,"select the absolute audio track")
    bounds=None
    if clip.span.start or clip.span.end!=integer(result["timeline"]["frames"]) or clip_end_tick is not None:
        check(clip.end_tick is not None,"exact clip end required")
        bounds=(clip.tick(clip.span.start)*clip.tb,clip.end_tick*clip.tb)
    source=ContainerPCM(path,result,stream_index,output_rate=output_rate,bounds=bounds,cancel=cancel)
    doc=analyze(result,stream_index,source,visual=visual,cancel=cancel)
    doc["clip_clock"]=wire({"source_start_tick":clip.tick(clip.span.start),
                       "source_end_tick_exclusive":clip.end_tick,"time_base":visual["time_base"]})
    doc["sound_scope"]="selected_display" if bounds else "complete_audio_track"
    doc["input_index_digest"]=digest(rows)
    doc["timing_status"]=("not_measurable" if doc["av_sync"]["status"]!="measured" else
                          "aligned" if abs(doc["av_sync"]["offset_us"])<=20000 else "offset_observed")
    return doc
