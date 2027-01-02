"""Offline business-shape projection. No files, media decoding, IDs, tickets or service calls."""
from __future__ import annotations

from fractions import Fraction
from hashlib import sha256
from math import isfinite
from copy import deepcopy
import json
import re

SCHEMA = "wsyh.offline.business.42"
FROZEN = "c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8"
A41 = "149ea4e3b8bbda906047231a48e0cd266cc35831164997886a1ca7c06e32850c"
STAMP = re.compile(r"[0-9a-f]{64}")
SAFE = 2**53 - 1


class _Invalid(ValueError):
    pass


def _require(ok, code):
    if not ok:
        raise _Invalid(code)


def _poll(cancel):
    if cancel is not None and cancel():
        raise InterruptedError("CANCELLED")


def _digest(value):
    encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
    return sha256(encoded.encode("utf8")).hexdigest()


def _num(v):
    return type(v) is int or (type(v) is float and isfinite(v))


def _tick(v):
    _require(type(v) is int or (isinstance(v,str) and re.fullmatch(r"-?[0-9]{1,40}",v)), "INVALID_TICK")
    return int(v)


def _wire(v):
    return str(v) if abs(v)>SAFE else v


def _ratio(q):
    return f"{q.numerator}/{q.denominator}"


def _axis(one, refs, cancel):
    meta, timeline, sel = one["media"],one["timeline"],one["selection"]
    _require(one["status"]=="ok" and one["frame_exact"] is True, "NO_EXACT_ANALYSIS")
    _require(STAMP.fullmatch(one["sha256"]) and one["sha256"]==meta["source_id"],"SOURCE_MISMATCH")
    _require(type(meta["stream_index"]) is int and meta["stream_index"]>=0, "INVALID_STREAM")
    _require(all(type(meta[k]) is int and meta[k]>0 for k in ("width","height","size_bytes")), "BAD_MEDIA")
    _require(meta["width"]*meta["height"]<=8192*4320, "GEOMETRY_LIMIT")
    _require(meta["size_bytes"]<=512*1024**2, "BYTE_LIMIT")
    lo,hi=sel["start_frame"],sel["end_frame"]
    n=timeline["frames"]
    _require(all(type(v) is int for v in (lo,hi,n)) and 0<=lo<hi<=n<=72000, "FRAME_LIMIT")
    _require(hi-lo==len(refs) and 0<len(one["shots"])<=240, "INCOMPLETE_INDEX_OR_SHOT_LIMIT")
    _require(meta["time_base"]==timeline["time_base"] and timeline.get("container_origin_known") is True,
             "UNVERIFIED_CLOCK")
    tb=Fraction(meta["time_base"])
    origin=_tick(timeline["origin_us"])
    _require(tb>0 and _tick(meta["container_start_us"])==origin, "TIME_BASE_MISMATCH")
    _require(all(_num(sel[k]) for k in ("start_ms","end_ms","duration_ms")), "INVALID_SELECTION")
    first_ms,last_ms=Fraction(str(sel["start_ms"])),Fraction(str(sel["end_ms"]))
    epsilon=Fraction(1,10**6)
    _require(0<=first_ms<last_ms and abs(last_ms-first_ms-Fraction(str(sel["duration_ms"])))<=2*epsilon,
             "INVALID_SELECTION")
    _require(_num(meta["duration_ms"]) and 0<meta["duration_ms"]<=600000, "DURATION_LIMIT")
    ms={}
    duplicates=[]
    prev=None
    for i,r in enumerate(refs,lo):
        if (i-lo)%128==0:
            _poll(cancel)
        _require(type(r["source_frame"]) is int and type(r["clip_frame"]) is int
                 and r["source_frame"]==i and r["clip_frame"]==i-lo, "WRONG_ORDINAL")
        _require(r["time_base"]==meta["time_base"] and r["timestamp_source"]=="pts" and r["pts"] is not None,
                 "UNPROVEN_PTS")
        q=_tick(r["pts"])
        _require(q==_tick(r["effective_pts"]) and (prev is None or prev<=q),"PTS_ORDER")
        if q==prev:
            duplicates.append(i)
        prev=q
        ms[i]=q*tb*1000-Fraction(origin,1000)
        _require(first_ms-epsilon<=ms[i]<=last_ms+epsilon, "OUTSIDE_SELECTION")
        _require(abs(ms[i]-Fraction(str(r["source_ms"])))<=epsilon and
                 abs(ms[i]-first_ms-Fraction(str(r["clip_ms"])))<=2*epsilon,"DISPLAY_CLOCK_MISMATCH")
    if lo==0:
        _require(_tick(timeline["first_pts"])==_tick(refs[0]["pts"]), "FIRST_PTS_MISMATCH")
    right_tick=_tick(timeline["end_tick"])
    right_ms=right_tick*tb*1000-Fraction(origin,1000)
    _require(abs(right_ms-Fraction(str(timeline["end_ms"])))<=epsilon and last_ms<=right_ms+epsilon,
             "END_TICK_MISMATCH")
    complete=lo==0 and hi==n and sel["start_ms"] in (0,timeline["first_ms"]) and sel["end_ms"]==timeline["end_ms"]
    boundaries=[lo,*one["cuts"],hi]
    _require(len(boundaries)==len(one["shots"])+1 and all(type(i) is int for i in boundaries), "BAD_CUTS")
    for a,b,shot in zip(boundaries[:-1],boundaries[1:],one["shots"],strict=True):
        _require(a==shot["start_frame"]<shot["end_frame"]==b, "SHOT_PARTITION")
    if "boundaries" in one:
        _require([x["frame"] for x in one["boundaries"]]==one["cuts"] and
                 all(_tick(x["pts"])==_tick(refs[x["frame"]-lo]["pts"]) for x in one["boundaries"]),"BOUNDARY_CLOCK")
    return lo,hi,ms,complete,duplicates


def _preview(one,ms,lo,hi,complete):
    # Use the already measured 01 anchors. This never certifies FFmpeg showinfo.
    sel=one["selection"]
    origin=0 if complete else round(Fraction(str(sel["start_ms"])))
    stop=round(Fraction(str(sel["end_ms"])))
    duration=stop-origin
    _require(0<duration<=600000, "DURATION_LIMIT")
    rows=[]
    for shot in one["shots"]:
        a,b=shot["start_frame"],shot["end_frame"]
        anchors=[shot[k] for k in ("first","middle","last")]
        _require(anchors[0]==a and anchors[2]==b-1 and a<=anchors[1]<b, "INVALID_01_ANCHORS")
        extras=sorted(set(shot.get("samples",[]))-set(anchors))
        frames=[[i,round(ms[i])-origin] for i in anchors+extras]
        rows.append(dict(startMs=round(ms[a])-origin if a>lo or complete else 0,
                         endMs=(round(ms[b])-origin if b<hi else duration),frames=frames))
    # Aggregate FPS is descriptive only. No frame identity comes from this field.
    _require(stop>ms[lo], "NO_TIMED_SPAN")
    return dict(durationMs=duration,fps=round(float(1000*(hi-lo)/(stop-ms[lo])),3),shots=rows),origin


def _validate_evidence(one,analysis,binding,complete,dups):
    p,e=analysis["plan"],analysis["evidence"]
    _require(e["schema_version"]=="a02.plan.4.2" and e["plan_digest"]==_digest(p),"PLAN_DIGEST")
    _require(e["producer"] in (A41,e["implementation_sha256"]) and STAMP.fullmatch(e["implementation_sha256"]) and
             all(e["source_versions"][k]==one["versions"][k] for k in ("engine","algorithm","schema","implementation")),
             "PRODUCER_MISMATCH")
    _require(e["source_id"]==one["sha256"] and e["stream_index"]==one["media"]["stream_index"]
             and e["time_base"]==one["timeline"]["time_base"] and e["selection"]==one["selection"]
             and e["display_size_wh"]==[one["media"]["width"],one["media"]["height"]]
             and e["cut_frames"]==one["cuts"] and e["duplicate_pair_tails"]==dups, "SOURCE_MISMATCH")
    rec=e["receipt"]
    keys=["index_digest","result_digest","pixel_digest","index_sha256","full_pts_digest","clock_digest","reconciliation_digest"]
    if dups:
        keys.append("order_digest")
    _require(all(STAMP.fullmatch(rec[k]) for k in keys), "MISSING_RECEIPT")
    _require(all(rec[k]==binding[k] for k in ("index_digest","result_digest")), "STALE_MEASUREMENT")
    _require(analysis.get("expected",rec)==rec, "STALE_RECEIPT")
    profile=analysis.get("producer") or {}
    delegated=profile.get("A") if isinstance(profile,dict) else None
    if delegated is not None:
        _require(delegated.get("available") is True and profile.get("engine")==FROZEN
                 and STAMP.fullmatch(delegated["manifest_sha256"]), "UNVERIFIED_PRODUCER")
        table={k.split("/")[-1]:h for k,h in delegated["runtime"].items()
               if k.startswith("plan02/") and k.count("/")==1 and k.endswith(".py")}
        _require(table and _digest(table)==e["implementation_sha256"],"A42_CODE_CHANGED")
        if delegated.get("version") is not None:
            _require(delegated["version"]==e["version"],"A42_VERSION_CHANGED")
    binding.update(implementation=e["implementation_sha256"],transition_producer=e["producer"],
                   caller_validated=bool(delegated and analysis.get("expected")),
                   manifest_sha256=delegated["manifest_sha256"] if delegated else None)
    _require(e["scope"]==("whole_source" if complete else "selection_original_decoder")
             and e["host_eligible"]==(complete and not e["requires_review"])
             and bool(e["review_reasons"])==e["requires_review"],"FALSE_ELIGIBILITY")
    _require(len(e["shots"])==len(one["shots"]), "SHOT_COUNT_MISMATCH")
    shift=0 if complete else round(Fraction(str(one["selection"]["start_ms"])))
    _require(type(e["presentation_offset_ms"]) is int and e["presentation_offset_ms"]==shift,"WRONG_OFFSET")
    if analysis.get("reconciled") is not None:
        z=analysis["reconciled"]
        _require(_digest(z)==rec["reconciliation_digest"] and _digest(z["report"])==e["transition_digest"]
                 and z["report"]["implementation_sha256"]==e["producer"]
                 and z["report"]["pixel_digest"]==rec["pixel_digest"],"CHANGED_RECONCILIATION")
    binding.update(receipt=deepcopy(rec),evidence_digest=_digest(e),producer_digest=_digest(analysis.get("producer")))
    return deepcopy(p),shift


def _choose(roles,limit):
    # Keep the Go frames order intact; the reduced view is a separate attachment list.
    if limit==1:
        return [roles[1]]
    picks=[roles[0],roles[2]]
    if limit>=3:
        picks.append(roles[1])
        extras=roles[3:]
        count=min(len(extras),limit-3)
        for j in range(count):
            picks.append(extras[(2*j+1)*len(extras)//(2*count)])
    unique={}
    for k in picks:
        unique.setdefault(k["timeMs"],k)
    return [unique[t] for t in sorted(unique)]


def _emit(one,refs,plan,evidence,ms,lo,hi,shift,limit,cancel):
    _require(set(plan)=={"durationMs","fps","shots"} and type(plan["durationMs"]) is int
             and 0<plan["durationMs"]<=600000 and _num(plan["fps"]) and plan["fps"]>0, "BAD_PLAN")
    _require(len(plan["shots"])==len(one["shots"]),"SHOT_COUNT_MISMATCH")
    frames=[];shots=[];requested=set();attachments=[];cursor=None
    for j,(entry,shot) in enumerate(zip(plan["shots"],one["shots"],strict=True)):
        _poll(cancel)
        a,b=shot["start_frame"],shot["end_frame"]
        start,stop=entry["startMs"],entry["endMs"]
        _require(set(entry)=={"startMs","endMs","frames"} and type(start) is type(stop) is int
                 and 0<=start<stop<=plan["durationMs"] and (cursor is None or cursor==start),"UNREPRESENTABLE_SHOT_MS")
        cursor=stop
        if j:
            _require(abs(start+shift-ms[a])<=Fraction(1001,1000), "CUT_TIME_MISMATCH")
        else:
            _require(start==0 if evidence else start in (0,round(ms[lo])), "FIRST_SHOT_START")
        _require(3<=len(entry["frames"])<=b-a+2,"MISSING_OR_EXCESSIVE_ANCHORS")
        if evidence:
            proof=evidence["shots"][j]
            _require(proof["source_range"]==[a,b] and proof["shot_id"]==shot["shot_id"] and
                     len(proof["samples"])==len(entry["frames"]),"SAMPLE_SCOPE")
        roles=[];seen=set()
        for k,pair in enumerate(entry["frames"]):
            if k%128==0:
                _poll(cancel)
            _require(isinstance(pair,list) and len(pair)==2 and all(type(n) is int for n in pair),"BAD_PAIR")
            i,t=pair
            _require(a<=i<b and start<=t<stop,"FRAME_OUTSIDE_SHOT")
            _require(abs(t+shift-ms[i])<=Fraction(1001,1000),"FRAME_TIME_MISMATCH")
            if k<3 and k:
                _require(i>=entry["frames"][k-1][0],"ANCHOR_ORDER")
            if k>=3:
                _require(i not in seen and (k==3 or i>entry["frames"][k-1][0]),"DUPLICATE_EXTRA")
            seen.add(i)
            ref=refs[i-lo]
            if evidence:
                item=proof["samples"][k]
                _require(item["source_frame"]==i and _tick(item["pts"])==_tick(ref["pts"]) and
                         item["source_ms"]==t+shift and item["clip_ms"]==t,"SAMPLE_PROOF_MISMATCH")
            requested.add(i)
            roles.append(dict(role=("first","middle","last")[k] if k<3 else "sample",
                              index=j+1,source_frame=i,clip_frame=i-lo,pts=_wire(_tick(ref["pts"])),
                              effective_pts=_wire(_tick(ref["effective_pts"])),time_base=ref["time_base"],
                              source_ms_exact=_ratio(ms[i]),timeMs=t))
        frames.append(roles)
        attachments.append(_choose(roles,limit))
        links=[dict(resourceId=None,timeMs=f["timeMs"]) for f in roles]
        target=dict(index=j+1,startMs=start,endMs=stop,first=links[0],middle=links[1],last=links[2])
        if len(links)>3:
            target["samples"]=links[3:]
        shots.append(target)
    _require(cursor==plan["durationMs"],"INCOMPLETE_TIMELINE")
    return shots,dict(decoder_indices=sorted(requested),roles=frames,limit_per_shot=limit,attachments=attachments)


def _draft():
    # A schema-only shell, never a selected SKU, creditable quote or approved product.
    fields=("productName category brand description claims materials colors specifications packaging "
            "dimensions audience scene pricePosition lockedDetails platform region imageType language "
            "agentModel imageModel ratio resolution style stylePrompt fidelity instruction")
    return {**dict.fromkeys(fields.split(),""), "count":0, "noText":False, "modelEnabled":False,
            "skillIds":[], "references":[], "skus":[]}


def export(one, refs, analysis=None, *, limit=3, cancel=None,resample=None):
    """Project one side only. None IDs are explicit offline holes; never submit these DTOs."""
    _poll(cancel)
    try:
        _require(type(limit) is int and 1<=limit<=128, "INVALID_ATTACHMENT_LIMIT")
        _require(isinstance(one,dict) and isinstance(analysis,(dict,type(None))),"INVALID_INPUT")
        options=analysis or {}
        versions=one["versions"]
        _require((versions["engine"],versions["algorithm"],versions["implementation"],versions["schema"])==
                 ("0.1.3","01.15",FROZEN,"1.0"), "UNSUPPORTED_BASELINE")
        rows=[]
        for i,row in enumerate(refs):
            if i%128==0:
                _poll(cancel)
            _require(i<72000,"FRAME_LIMIT")
            rows.append(row)
        lo,hi,ms,full,dups=_axis(one,rows,cancel)
        _require(options.get("source_id",one["sha256"])==one["sha256"],"SOURCE_MISMATCH")
        binding=dict(source_id=one["sha256"],stream_index=one["media"]["stream_index"],
                     time_base=one["media"]["time_base"],source_versions=deepcopy(versions),
                     display_size_wh=[one["media"]["width"],one["media"]["height"]],
                     source_range=[lo,hi],selection=deepcopy(one["selection"]),
                     result_digest=_digest(one),index_digest=_digest(rows))
        e=options.get("evidence")
        _require((e is None)==(options.get("plan") is None),"UNPAIRED_EVIDENCE")
        if options.get("schema_version")=="wsyh.main.vision.42":
            _require(options["proof_digest"]==_digest({k:v for k,v in options.items() if k!="proof_digest"})
                     and options["producer_digest"]==_digest(options["producer"]),"STALE_VISUAL_RECEIPT")
            _require(options["selection"]==one["selection"] and
                     all(options["binding"][k]==binding[k] for k in ("index_digest","result_digest")),
                     "STALE_VISUAL_MEASUREMENT")
            _require(options["host_status"] in ("measured","not_requested","unavailable"),
                     "HOST_ANALYSIS_FAILED")
            _require((options["host_status"]=="measured")==bool(e),"HOST_REPORT_INCOMPLETE")
            if e is not None:
                _require(all(e["receipt"][k]==options["binding"][k] for k in ("index_digest","result_digest","pixel_digest"))
                         and e["receipt"]["reconciliation_digest"]==options["02"]["receipt"],
                         "WRONG_VISUAL_PARENT")
            binding.update(vision_digest=options["proof_digest"],side=options["side"],
                           host_status=options["host_status"],host_code=options.get("host_code"))
        elif options.get("host_status")=="error":
            raise _Invalid("HOST_ANALYSIS_FAILED")
        if e is not None:
            plan,shift=_validate_evidence(one,options,binding,full,dups)
            status="review"
            code=("SELECTION_ONLY" if not full else "A42_REVIEW" if e["requires_review"] else
                  "CALLER_PROOF_REQUIRED" if not binding["caller_validated"] else "RESOURCE_BINDING_REQUIRED")
        else:
            plan,shift=_preview(one,ms,lo,hi,full)
            status,code="preview","A42_CLOCK_REQUIRED"
        sample51=None
        if resample is not None:
            from sampling51 import rebuild
            _require(e and binding.get("caller_validated"),"CALLER_PROOF_REQUIRED")
            _emit(one,rows,plan,e,ms,lo,hi,shift,limit,cancel)
            plan,sample51=rebuild(one,rows,plan,e,resample,cancel)
            binding.update(sampling_receipt=_digest(sample51),a42_plan_digest=e["plan_digest"])
        binding.update(scope="whole_source" if full else "selection_original_decoder",
                       presentation_offset_ms=shift,plan_digest=_digest(plan),duplicate_pair_tails=dups)
        shots,frames=_emit(one,rows,plan,sample51 or e,ms,lo,hi,shift,limit,cancel)
        meta=one["media"]
        streams=meta.get("audio_streams")
        _require(isinstance(streams,list),"UNKNOWN_AUDIO_METADATA")
        has_audio=bool(streams)
        media=dict(resourceId=None,width=meta["width"],height=meta["height"],
                   durationMs=plan["durationMs"],fps=plan["fps"],hasAudio=has_audio,silences=[],shots=shots)
        quality=dict(media=media,draft=_draft(),imageCount=0,audioSupported=False)
        reasons=["RESOURCE_BINDING_REQUIRED","PRODUCT_DRAFT_REQUIRED","PRODUCT_IMAGES_REQUIRED"]
        if code not in reasons:
            reasons.append(code)
        if has_audio:
            reasons.append("HOST_SILENCE_UNMEASURED")
        preview_count=min(len(shots),12)
        preview_positions=[(2*k*(len(shots)-1)+max(1,preview_count-1))//(2*max(1,preview_count-1))
                           for k in range(preview_count)]
        commerce=dict(timeline_ms=[shots[0]["startMs"],*[s["endMs"] for s in shots]],
                      locations=[dict(index=shots[i]["index"],ms=[shots[i][k]["timeMs"]
                            for k in ("first","middle","last")]) for i in preview_positions],
                      original_voiceover_allowed=False)
        _poll(cancel)
        return dict(sampling51=sample51,schema_version=SCHEMA,status=status,code=code,submission_eligible=False,
                    ecommerce_reference=commerce,
                    binding=binding,plan=plan,remakeFrames=frames,RemakeMediaAnalysis=media,VideoQualityInput=quality,
                    blockers=reasons,source_plan_eligible=bool(e and e["host_eligible"] and binding["caller_validated"]),
                    silence_status="unknown" if has_audio else "not_applicable",
                    independent_audio_supported=False,identity_confirmed=False)
    except _Invalid as err:
        code=str(err)
    except (KeyError,IndexError,TypeError,ValueError,ZeroDivisionError,OverflowError,AttributeError) as issue:
        if resample is not None:raise
        code="INVALID_INPUT"
    return dict(schema_version=SCHEMA,status="error",code=code,submission_eligible=False,plan=None,
                remakeFrames=None,RemakeMediaAnalysis=None,VideoQualityInput=None)


def direct_video_fallback(route, reason):
    """Whether the existing reference-timeline call could omit *that* evidence only."""
    return route=="ecommerce_reference" and reason in ("media_unavailable",429,42901,502,503,504)
