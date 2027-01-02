"""Convert 01 and reconciled A evidence to the three-field internal host plan."""
from bisect import bisect_left
from fractions import Fraction
import hashlib
from pathlib import Path
import math
import re
from statistics import median

from engine.common.errors import check_cancel
from engine.common.serialization import digest,wire_tick
from engine.common.versions import implementation_id
from transitions41.contracts import implementation as upstream,require,tick
from transitions41.validate import validate

PIN="c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8"
A41="149ea4e3b8bbda906047231a48e0cd266cc35831164997886a1ca7c06e32850c"
VERSION="02.0.4.2-lab"
STEP=5000


def implementation():
    here=Path(__file__).resolve().parent
    return digest({p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(here.glob("*.py"))})


def _limits(one,clock):
    meta=one["media"]
    frames=one["timeline"]["frames"]
    require(type(frames) is int and 0<frames<=72000,"FRAME_LIMIT")
    require(0<len(one["shots"])<=240,"SHOT_LIMIT")
    require(type(clock["duration_ms"]) is int and 0<clock["duration_ms"]<=600000,"DURATION_LIMIT")
    require(type(meta["size_bytes"]) is int and 0<meta["size_bytes"]<=512*1024**2,"BYTE_LIMIT")
    require(all(type(meta[k]) is int and meta[k]>0 for k in ("width","height"))
            and meta["width"]*meta["height"]<=8192*4320,"GEOMETRY_LIMIT")
    require(len(clock["rows"])==frames,"INCOMPLETE_DECODER")


def _verify(one,refs,z,clock,full_pts,expected):
    v=one["versions"]
    require((v["engine"],v["algorithm"],v["implementation"],v["schema"])==
            ("0.1.3","01.15",PIN,"1.0") and implementation_id()==PIN and upstream()==A41,
            "VERSION_MISMATCH")
    require(one["status"]=="ok" and one["frame_exact"] is True and one["frame_index"]=="frame_index.jsonl",
            "INVALID_RESULT")
    require(z["schema_version"] in ("a02.reconcile.4.1","a02.reconcile.4.2"),"EXPECTED_RECONCILIATION")
    a,u=z["report"],z["audit"]
    current=z["schema_version"]=="a02.reconcile.4.2"
    producer=implementation() if current else A41
    require((not current or a.get("base_implementation_sha256")==A41) and
            a["algorithm_version"]==(VERSION if current else "02.0.4.1-lab") and a["implementation_sha256"]==
            u["implementation_sha256"]==producer and all(a["source_versions"][k]==v[k]
            for k in ("engine","implementation","algorithm","schema")),"OLD_PRODUCER")
    require(a["input_evidence"]==dict(status="verified_input_receipt",missing=[]),"UNBOUND")
    proof={k:a[k] for k in ("index_digest","result_digest","pixel_digest")}
    require(digest(one)==proof["result_digest"] and digest(refs)==proof["index_digest"] and
            u["source_binding"]==proof,"STALE_INPUT")
    want=dict(**proof,reconciliation_digest=digest(z),clock_digest=digest(clock),
              full_pts_digest=digest(full_pts),index_sha256=clock["index_sha256"])
    if "order_proof" in clock:
        want["order_digest"]=digest(clock["order_proof"])
    require(expected==want,"BAD_RECEIPT")
    require(re.fullmatch("[a-f0-9]{64}",clock["index_sha256"]),"BINARY_INDEX")
    require(u["report_digest"]==digest(a) and u["projection_digest"]==digest(z["projections"])
            and u["observation_digest"]==digest(z["observations"]),"MANIFEST_DRIFT")
    require(u["status"] in ("measured","partial") and not u["missing_slots"] and not u["duplicate_slots"]
            and not u["projection_conflicts"] and bool(u["reasons"])==(u["status"]=="partial")
            and u["eligible_for_joint_motion"]==(u["status"]=="measured"),"INCOMPLETE_ANALYSIS")
    sel=one["selection"]
    lo,hi=sel["start_frame"],sel["end_frame"]
    require(type(lo) is int and type(hi) is int and 0<=lo<hi<=len(full_pts) and
            hi-lo==len(refs)==u["frames_read"]==a["windowing"]["frames_read"] and
            [lo,hi]==a["source_range"] and a["selection"]==sel,"RANGE")
    require(one["cuts"]==u["confirmed_breaks"]==a["break_frames"]==[e["frame"] for e in one["boundaries"]]
            and one["hard_cuts"]==[e["frame"] for e in one["boundaries"] if e["type"]=="hard"],"CUT_DRIFT")
    bounds=[lo,*one["cuts"],hi]
    require([(s["start_frame"],s["end_frame"]) for s in one["shots"]]==list(zip(bounds,bounds[1:])) and
            all(type(i) is int and i<j for i,j in zip(bounds,bounds[1:])),"SHOT_DRIFT")
    cursor=lo
    for item in z["projections"]:
        left,right=item["core"]
        require(cursor==left<right<=hi,"CORE_GAP")
        cursor=right
    require(cursor==hi and z["observations"],"INCOMPLETE_CORE")
    media=one["media"]
    require(one["sha256"]==media["source_id"]==a["source_id"]==clock["source_id"] and
            media["stream_index"]==a["stream_index"]==clock["stream_index"] and
            media["time_base"]==one["timeline"]["time_base"]==a["time_base"]==clock["time_base"] and
            a["display_size_wh"]==[media["width"],media["height"]] and
            clock["size_bytes"]==media["size_bytes"],"SOURCE_MISMATCH")
    require(clock["schema_version"]=="a02.host_clock.1" and clock["first_video"] is True
            and type(clock["vsync"]) is int and clock["vsync"]==0
            and clock["filter"]=="scale=16:10:flags=area,format=rgb24,showinfo=checksum=0"
            and all(clock[n+"_build"]==v[n]["build_id"] for n in ("ffmpeg","ffprobe")),"HOST_CONTRACT")
    validate(a)
    return lo,hi


def _clock(one,refs,clock,full_pts,lo,hi,cancel):
    timeline=one["timeline"]
    require(timeline.get("container_origin_known") is True and len(full_pts)==timeline["frames"],"MISSING_CLOCK")
    tb=Fraction(timeline["time_base"])
    origin=tick(timeline["origin_us"])
    require(tb>0 and one["media"].get("container_start_us")==origin,"ORIGIN")
    offset=Fraction(origin,1000000)/tb
    require(offset.denominator==1,"NON_INTEGRAL_ORIGIN")
    times=[]
    last=None
    duplicates=[]
    for i,(raw,row) in enumerate(zip(full_pts,clock["rows"],strict=True)):
        if i%128==0:
            check_cancel(cancel,"plan")
        require(raw is not None,"MISSING_PTS")
        q=tick(raw)
        n,pts,display=row
        require(type(n) is int and n==i and tick(pts)==q-offset and
                (last is None or q>=last),"DECODER_ORDER")
        if q==last:
            duplicates.append(i)
        last=q
        require(isinstance(display,str) and len(display)<48 and
                re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,3})?",display),
                "SHOWINFO_TIME")
        seconds=float(display)
        require(math.isfinite(seconds) and abs(seconds-float(tick(pts)*tb))<=.000501,
                "DISPLAY_TIME_MISMATCH")
        now=max(0,round(seconds*1000))
        require(not times or now>=times[-1],"TIMELINE_REVERSED")
        times.append(now)
        if lo<=i<hi:
            r=refs[i-lo]
            require(type(r["source_frame"]) is int and r["source_frame"]==n and r["clip_frame"]==i-lo and
                    r["timestamp_source"]=="pts" and r["pts"] is not None and
                    tick(r["pts"])==tick(r["effective_pts"])==q and r["time_base"]==timeline["time_base"],
                    "UNPROVEN_DECODER_FRAME")
    duration=clock["duration_ms"]
    if times[-1]>=duration:
        positive=[b-a for a,b in zip(times,times[1:]) if b>a]
        duration=times[-1]+(max(1,round(median(positive))) if positive else 1)
    require(0<duration<=600000 and duration>times[0],"DURATION_LIMIT")
    return times,duration,duplicates


def _coverage(one,clock,full,lo,hi,dup,proof):
    """Check both neighbours against the supplied crop, including 01 display rounding."""
    sel=one["selection"]
    unit=Fraction(clock["time_base"])*1000
    origin=Fraction(tick(one["timeline"]["origin_us"]),1000)
    def at(i):
        return tick(full[i])*unit-origin
    left,right=(Fraction(str(sel[k])) for k in ("start_ms","end_ms"))
    eps=Fraction(1,1000000)
    require(0<=left<right and left<=at(lo)+eps and at(hi-1)<=right+eps
            and abs(right-left-Fraction(str(sel["duration_ms"])))<=2*eps,"SELECTION_AXIS")
    if lo:
        require(at(lo-1)<left or (at(lo-1)==at(lo) and abs(left-at(lo))<=eps),"LEFT_NEIGHBOR")
    if hi<len(full):
        require(right<=at(hi)+eps,"RIGHT_NEIGHBOR")
    else:
        require(right<=Fraction(str(one["timeline"]["end_ms"]))+eps,"RIGHT_ENDPOINT")
    if dup:
        order=clock.get("order_proof")
        require(isinstance(order,dict) and order["schema_version"]=="a02.split_order.1","ORDER_PROOF_REQUIRED")
        require(order["clock_digest"]==digest({k:v for k,v in clock.items() if k!="order_proof"})
                and order["source_id"]==one["sha256"] and order["stream_index"]==clock["stream_index"]
                and order["time_base"]==clock["time_base"] and order["selection"]==sel
                and order["duplicate_tails"]==dup and order["full_count"]==len(full)
                and order["binding"]==proof and order["thumb_digest"]==clock["thumb_digest"]
                and order["ordinal_digest"]==digest([[k,k,q,clock["time_base"]] for k,q,_ in clock["rows"]]),
                "UNPROVEN_DUPLICATE_ORDER")


def _samples(ms,begin,stop,end,blocked):
    usable=[i for i in range(begin,stop) if i not in blocked]
    require(usable,"NO_CLEAN_SAMPLE")
    def closest(target):
        at=bisect_left(usable,target,key=ms.__getitem__)
        if not at:
            return usable[0]
        if at==len(usable):
            return usable[-1]
        l,r=usable[at-1:at+1]
        return l if target-ms[l]<=ms[r]-target else r
    middle=closest(Fraction(ms[begin]+end,2))
    anchors=[usable[0],middle,usable[-1]]
    selected=set(anchors)
    for target in range(ms[begin]+STEP,end-1500,STEP):
        if abs(target-ms[middle])>1000:
            selected.add(closest(target))
    extras=selected.difference(anchors)
    budget=(end-ms[begin]-1)//STEP
    if len(extras)<budget:
        cadence=Fraction(ms[stop-1]-ms[begin],max(1,stop-begin-1))
        order=sorted(selected)
        gaps=sorted(((ms[j]-ms[i],i,j) for i,j in zip(order,order[1:])),reverse=True)
        for length,i,j in gaps:
            if length<=STEP+cadence or len(extras)>=budget:
                break
            k=closest(Fraction(ms[i]+ms[j],2))
            if ms[i]+1000<ms[k]<ms[j]-1000:
                extras.add(k)
    return anchors+sorted(extras)


def review_intervals(z):
    """A review is local and never a licence to remove a registered break."""
    a,u=z["report"],z["audit"]
    lo,hi=a["source_range"]
    ranges=set()
    def add(start,end,reason):
        s=max(lo,start)
        e=min(hi,end)
        if s<e:
            ranges.add((s,e,reason))
    for e in a["transitions"]+a["rejected_candidates"]:
        if e["origin"]=="external_candidate" and e["type"]!="none":
            add(e["start_frame"],max(e["start_frame"]+1,e["end_frame_exclusive"]),"external_candidate")
        if e["origin"]=="01":
            i,=e["boundary_frames"]
            if i in u["insufficient_extent"] or i in u["unmatched_hard"]:
                add(min(i-1,e["start_frame"]),max(i+1,e["end_frame_exclusive"]),"boundary_evidence")
    for e in a["discovery_candidates"]:
        add(e["start_frame"],max(e["start_frame"]+1,e["end_frame_exclusive"]),"proposal")
    for row in a["windowing"]["unresolved"]:
        add(row["start_frame"],row["observed_until"]+1,row["reason"])
    for issue in a["edge_risks"]:
        add(issue["source_frame"],issue["source_frame"]+1,issue["reason"])
    for row in u["unresolved_conflicts"]:
        for e in row["issues"]:
            add(e["frame"]-1,e["frame"]+1,e["reason"])
    merged=[]
    for s,e,why in sorted(ranges,key=lambda r:(r[2],r[0])):
        if merged and merged[-1]["reason"]==why and merged[-1]["end_frame_exclusive"]>=s:
            merged[-1]["end_frame_exclusive"]=max(e,merged[-1]["end_frame_exclusive"])
        else:
            merged.append(dict(start_frame=s,end_frame_exclusive=e,reason=why))
    return sorted(merged,key=lambda x:x["start_frame"])


def _axis(one,lo,hi,ms,duration,selection_only):
    sel=one["selection"]
    full=(lo==0 and hi==len(ms) and sel["start_ms"] in (0,one["timeline"]["first_ms"])
          and sel["end_ms"]==one["timeline"]["end_ms"])
    require(full or selection_only is True,"SELECTION_REQUIRES_EXPLICIT_SCOPE")
    shift=0 if full else round(sel["start_ms"])
    limit=duration if full else round(sel["end_ms"])
    require(0<=shift<=ms[lo]<=ms[hi-1]<limit<=duration,"CROP_INTERVAL")
    return full,shift,limit


def convert(one,refs,reconciled,*,clock,full_pts,expected,selection_only=False,cancel=None):
    """No decoder or I/O. The caller owns and independently verifies all input receipts."""
    check_cancel(cancel,"plan")
    _limits(one,clock)
    lo,hi=_verify(one,refs,reconciled,clock,full_pts,expected)
    ms,duration,dup=_clock(one,refs,clock,full_pts,lo,hi,cancel)
    _coverage(one,clock,full_pts,lo,hi,dup,reconciled["audit"]["source_binding"])
    sel=one["selection"]
    full,shift,limit=_axis(one,lo,hi,ms,duration,selection_only)
    report=reconciled["report"]
    # Only a temporary flash is an unusable display sample for the host.
    # Ordinary transitions remain visual evidence, but still block motion.
    blocked=set()
    for e in report["rejected_candidates"]:
        if e["origin"] in ("01","photometric_artifact") and e["evidence"].get("rejection")=="same_scene_flash":
            blocked.update(range(e["start_frame"],e["end_frame_exclusive"]))
    blocked.update(q["source_frame"] for q in report["edge_risks"])
    shots=[]
    timing=[]
    invalid=[]
    for s in one["shots"]:
        check_cancel(cancel,"plan")
        left,right=s["start_frame"],s["end_frame"]
        start=ms[left] if left>lo else shift
        end=ms[right] if right<hi else limit
        require(start<=ms[left]<=ms[right-1]<end,"UNREPRESENTABLE_SHOT_MS")
        if all(i in blocked for i in range(left,right)):
            # Preserve host structural compatibility without certifying dirty frames.
            picks=[left]*3
            invalid.append(dict(start_frame=left,end_frame_exclusive=right,reason="no_clean_sample"))
        else:
            picks=_samples(ms,left,right,end,blocked)
        shots.append(dict(startMs=start-shift,endMs=end-shift,frames=[[i,ms[i]-shift] for i in picks]))
        timing.append(dict(shot_id=s["shot_id"],source_range=[left,right],
                           samples=[dict(source_frame=i,pts=wire_tick(tick(full_pts[i])),
                                         source_ms=ms[i],clip_ms=ms[i]-shift) for i in picks]))
    plan=dict(durationMs=limit-shift,fps=round((hi-lo)*1000/(limit-ms[lo]),3),shots=shots)
    u=reconciled["audit"]
    review=list(u["reasons"])
    if invalid:
        review.append("NO_CLEAN_SAMPLE")
    if report["discovery_candidates"]:
        review.append("UNCONFIRMED_BOUNDARY")
    if any(e["origin"]=="external_candidate" for e in report["transitions"]):
        review.append("EXTERNAL_CANDIDATE")
    evidence=dict(schema_version="a02.plan.4.2",version=VERSION,implementation_sha256=implementation(),
        source_id=one["sha256"],stream_index=clock["stream_index"],time_base=clock["time_base"],
        source_versions=report["source_versions"],selection=dict(sel),display_size_wh=report["display_size_wh"],
        analysis_size_wh=report["analysis_size_wh"],coordinates=report["coordinates"],
        producer=report["implementation_sha256"],receipt=dict(expected),shots=timing,
        plan_digest=digest(plan),scope="whole_source" if full else "selection_original_decoder",
        presentation_offset_ms=shift,duplicate_pair_tails=[k for k in dup if lo<k<hi],
        transition_status=u["status"],transition_digest=digest(report),cut_frames=list(one["cuts"]),
        review_reasons=review,review_intervals=review_intervals(reconciled)+invalid,
        requires_review=bool(review),host_eligible=full and not review)
    check_cancel(cancel,"plan")
    return dict(plan=plan,evidence=evidence)
