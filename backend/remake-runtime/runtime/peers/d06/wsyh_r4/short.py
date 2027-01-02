"""Bounded materialization of complete stream records for E's short v1 reader."""
from __future__ import annotations

from fractions import Fraction
from hashlib import sha256

from engine.common.serialization import dumps,digest
from wsyh_d06.clock import check, integer, ratio, wire
from wsyh_d07.signals import rhythm
from .api import audio_file


def full_for_e(path,result,rows,visual,*,stream_index,transitions=None,cancel=None,exclusive_tick=None):
    """Only for short E interchange. One decode, complete block and run evidence."""
    check(visual["schema_version"]=="wsyh.visual_rhythm.v1","requires full short visual evidence")
    items=[]
    def receive(row):
        check(len(items)<4096,"too many records; use streaming D07")
        items.append(row)
    summary=audio_file(path,result,rows,visual,stream_index=stream_index,
        transitions=transitions,cancel=cancel,exclusive_tick=exclusive_tick,emit=receive)
    return summary,materialize(summary,items),items


def materialize(summary,items):
    check(summary["schema_version"]=="wsyh.audio_measurement.stream.v1","unsupported input")
    absent=summary["status"]=="not_applicable"
    out=dict(summary,schema_version="wsyh.audio_measurement.v1",blocks=[],runs=[],
             materialized_from=summary["schema_version"],sample_format="float32_interleaved",
             silence_threshold_dbfs=-38,minimum_silence_ms=400,confidence=None)
    if absent:
        check(not items and summary["stream_index"] is None,"unexpected track")
        return out
    h=sha256()
    blocks,events,quiet,windows=[],[],[],[]
    rate=summary["format"]["sample_rate"]
    for n,packet in enumerate(items):
        check(n==packet["sequence"],"non-contiguous stream ledger")
        h.update((dumps(packet)+"\n").encode())
        kind,row=packet["kind"],packet["data"]
        if kind=="block":
            blocks.append(row)
        elif kind=="onset":
            events.append(row)
        elif kind=="silence":
            quiet.append({**row,**{target:round(Fraction(row[key])*1_000_000) if row[key] else None
                                  for key,target in (("start_s","start_us"),("end_exclusive_s","end_us"))}})
        elif kind=="core":
            windows.extend(row["rms_windows"])
        elif kind=="run_end":
            check(blocks and blocks[0]["sample_start"]==row["sample_start"]
                  and blocks[-1]["sample_end_exclusive"]==row["sample_end_exclusive"],"unclosed stream")
            check(len(windows)<=2000,"short E contract limited to 20 s per run")
            run={**row,"onsets":events,"rms_windows":windows,"silence":quiet,"rhythm":rhythm(events,rate)}
            for target,source,key,b in (("start","start_s","sample_start",blocks[0]),
                                         ("end_exclusive","end_exclusive_s","sample_end_exclusive",blocks[-1])):
                run[target]=dict(sample=row[key],block_pts=b["pts"],sample_in_block=integer(row[key])-integer(b["sample_start"]),
                                 source_time_s=row[source],source_us=round(Fraction(row[source])*1_000_000) if row[source] else None)
            out["runs"].append(run)
            out["blocks"].extend(blocks)
            blocks,events,quiet,windows=[],[],[],[]
        else:
            check(kind=="sync_window","unknown record type")
    check(not (blocks or events or quiet or windows),"truncated records")
    stats=summary["streaming"]
    check(h.hexdigest()==stats["record_digest"] and len(items)==stats["record_count"]
          and len(out["blocks"])==stats["block_count"] and digest(out["blocks"])==stats["pcm_digest"]
          and len(out["runs"])==stats["run_count"],"changed stream ledger")
    check(not summary["av_sync"].get("pairs_in_stream"),"use local summaries for multi-window streams")
    out["pcm_digest"]=stats["pcm_digest"]
    if len(out["runs"])==1:
        out["runs"][0]["channel_rms"]=summary["channel_rms"]
    return wire(out)
