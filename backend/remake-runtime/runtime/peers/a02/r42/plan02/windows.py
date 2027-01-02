"""Bounded, one-pass adapter over the original display stream. No decoder here."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import deque
from fractions import Fraction
from hashlib import sha256
import json

import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import digest
from transitions41.contracts import require,tick,MAX_WINDOW
from transitions41.analysis import analyze
from transitions41.masks import union,masks
from .front import FrontMix,MAX_SIGNATURES
from transitions41.validate import validate
from .plan import implementation,VERSION


def _plan(lo,hi,core_size,overlap):
    """Order by right context edge to reuse a single forward rolling buffer.

    Small explicit contexts get a second seam-centered view. This view is
    never an owner. Edge support is bounded by 48 frames in each direction.
    """
    jobs=[]
    for left in range(lo,hi,core_size):
        right=min(hi,left+core_size)
        x,y=max(lo,left-overlap),min(hi,right+overlap)
        jobs.append((y,x,left,right,False))
        if left>lo and overlap<24:
            radius=min(16,max(2,core_size//2))
            jobs.append((min(hi,left+48),max(lo,left-48),
                         max(lo,left-radius),min(hi,left+radius),True))
    return sorted(jobs)


def _abstain(event,reason):
    """Keep the original point, with an explicit unresolved extent."""
    if event["type"]!="none":
        return
    event.update(type="unknown",extent_known=False,confidence=None,strength=None,
                 confidence_kind="unknown",direction="unknown",evidence_status="insufficient",
                 uncertainty_reasons=[reason],duration_ms=None)
    event["evidence"]={"prior_rejection":event["evidence"].get("rejection"),
                       "range_status":reason}


def _sync_clock(e,anomalies):
    """An endpoint in the outer halo may have a same-tick neighbour outside."""
    for point in e["anchors"].values():
        issue=anomalies.get(point["source_frame"])
        if issue and issue["duplicate_pts"]:
            point["duplicate_pts"]=True
            if "duplicate_pts" not in e["uncertainty_reasons"]:
                e["uncertainty_reasons"].append("duplicate_pts")
            if e["confidence"] is not None:
                e["confidence"]=min(e["confidence"],.55)


def _inventory(result,candidates):
    lo,hi=(result["selection"][k] for k in ("start_frame","end_frame"))
    require(type(lo) is int and type(hi) is int and 0<=lo<hi<=result["timeline"]["frames"],
            "INVALID_RANGE")
    cuts=result["cuts"]
    require(all(type(k) is int and lo<k<hi for k in cuts) and cuts==sorted(set(cuts))
            and cuts==[e["frame"] for e in result["boundaries"]]
            and result["hard_cuts"]==[e["frame"] for e in result["boundaries"] if e["type"]=="hard"],
            "CUTS_CHANGED")
    edges=[lo,*cuts,hi]
    ids=[s["shot_id"] for s in result["shots"]]
    require(all(type(v) is str and v for v in ids) and len(ids)==len(set(ids)) and
            [(s["start_frame"],s["end_frame"]) for s in result["shots"]]==list(zip(edges,edges[1:])),
            "SHOT_SPANS")
    extras={}
    for item in candidates:
        k=item["frame"]
        require(type(k) is int and lo<k<hi and k not in extras and item["type"] in ("unknown","hard","gradual"),
                "INVALID_CANDIDATE")
        pos=bisect_left(cuts,k)
        require(pos==len(cuts) or cuts[pos]!=k,"DUPLICATE_CANDIDATE")
        extras[k]=dict(item)
    return lo,hi,cuts,ids,extras


def _clip(result,buf,cuts,ids):
    """Build ephemeral 01 subset. All PTS and shot identifiers remain global."""
    x,y=buf[0][0]["source_frame"],buf[-1][0]["source_frame"]+1
    left,right=bisect_right(cuts,x),bisect_left(cuts,y)
    events=result["boundaries"][left:right]
    edges=[x,*cuts[left:right],y]
    shots=[dict(shot_id=ids[left+i],start_frame=a,end_frame=b)
           for i,(a,b) in enumerate(zip(edges,edges[1:]))]
    # Retain the parent selection's origin and end time in the private proxy.
    # Only the frame limits are narrowed. Events always carry the original
    # clip_ms, including an origin between two display samples.
    sel=dict(result["selection"],start_frame=x,end_frame=y)
    doc={k:result[k] for k in ("status","frame_exact","sha256","versions","media","timeline")}
    for k in ("settings","frame_index"):
        if k in result:
            doc[k]=result[k]
    doc.update(selection=sel,boundaries=events,cuts=cuts[left:right],shots=shots,
               hard_cuts=[e["frame"] for e in events if e["type"]=="hard"])
    return doc


def _restore(e,lo,hi,cuts,ids):
    """Recompute masks on the original domain, not on the context window."""
    a,b,z=(e[k] for k in ("start_frame","center_frame","end_frame_exclusive"))
    anchored=e["origin"]=="01"
    if anchored:
        k=e["boundary_frames"][0]
        idx=bisect_left(cuts,k)
        require(idx<len(cuts) and cuts[idx]==k,"UNREGISTERED_CUT")
        e["shot_ids"]=ids[idx:idx+2]
    if e["type"]=="none" and e["evidence"].get("rejection")!="same_scene_flash":
        a=z=b
    f,p=masks(lo,hi,a,z,b if anchored or e["type"]=="hard" else None)
    e.update(exclude_frames=f,exclude_pair_end_frames=p)
    return e


def _compose(report,seen,proposed,flashes,risks,anomalies,lo,hi,cuts,ids):
    decisions=[]
    rejected=[]
    frames=[]
    pairs=[[b,b+1] for b in cuts]
    for _,e in sorted(seen.items()):
        _sync_clock(e,anomalies)
        _restore(e,lo,hi,cuts,ids)
        (rejected if e["type"]=="none" else decisions).append(e)
        if e["origin"]=="01":
            frames.extend(e["exclude_frames"])
            pairs.extend(e["exclude_pair_end_frames"])
    for _,e in sorted(flashes.items()):
        _sync_clock(e,anomalies)
        _restore(e,lo,hi,cuts,ids)
        rejected.append(e)
        frames.extend(e["exclude_frames"])
        pairs.extend(e["exclude_pair_end_frames"])
    for k in risks:
        f,p=masks(lo,hi,k,k+1)
        frames+=f
        pairs+=p
    for k,row in anomalies.items():
        if k-1 in anomalies and row["duplicate_pts"] and row["effective_pts"]==anomalies[k-1]["effective_pts"]:
            pairs.append([k,k+1])
    # Competing observations of one ramp use one location, never a union
    # that can absorb a second short transition.
    additions=[]
    for item in sorted(proposed,key=lambda e:(e["start_frame"],e["end_frame_exclusive"])):
        _sync_clock(item,anomalies)
        if additions and item["start_frame"] < additions[-1]["end_frame_exclusive"]:
            if item["evidence"].get("method")=="streamed_endpoint_projection":
                additions[-1]=item
            continue
        additions.append(_restore(item,lo,hi,cuts,ids))
    report.update(transitions=decisions,rejected_candidates=rejected,
                  discovery_candidates=additions,exclude_frames=union(frames),
                  exclude_pair_end_frames=union(pairs),break_frames=list(cuts),
                  edge_risks=[risks[k] for k in sorted(risks)],
                  time_anomalies=[anomalies[k] for k in sorted(anomalies)])
    return validate(report)


def analyze_windowed(result,refs,pixels,*,binding=None,core_size=96,overlap=48,
                     candidates=(),discover=False,cancel=None):
    return _stream(result,refs,pixels,binding=binding,core_size=core_size,overlap=overlap,
                   candidates=candidates,discover=discover,cancel=cancel)


def _stream(result,refs,pixels,*,binding=None,core_size=96,overlap=48,
            candidates=(),discover=False,cancel=None,witnesses=None):
    """Consume original refs and BGR once, with up to overlap frames on each side.

    An 01 seed belongs to the core containing its *input* frame. A discovery
    belongs to its measured center. A photometric gap belongs to its first
    contaminated frame. The last partial core retains its full left context.
    """
    require(type(core_size) is int and type(overlap) is int and
            core_size>=4 and overlap>=4 and core_size+2*overlap<=MAX_WINDOW,"WINDOW_PLAN")
    lo,hi,cuts,ids,extra=_inventory(result,candidates)
    signature=digest(result)
    if binding is not None:
        require(not any(k not in result["media"] for k in ("source_id","time_base"))
                and result["versions"].get("schema")=="1.0" and result.get("frame_index")=="frame_index.jsonl",
                "INCOMPLETE_01_SOURCE")
        require(binding.get("result_digest")==signature,"BINDING_MISMATCH")
    unit=Fraction(result["timeline"]["time_base"])
    clock=sha256(b"[")
    raster=sha256()
    slow=FrontMix(str(unit),lo,hi)
    shape=prior=None
    stream=iter(zip(refs,pixels,strict=True))
    ring=deque(maxlen=MAX_WINDOW)
    next_frame=lo
    extra_order=sorted(extra)
    seen,risks,anomalies,flashes={},{},{},{}
    proposed=[]
    observations=[]
    extra_views=[]
    recovered={}
    report=None
    jobs=_plan(lo,hi,core_size,overlap)
    if witnesses is not None:
        # Causal support is anchored to the parent selection, not to the
        # caller's partitions. An entire small selection fits in one view.
        if hi-lo<=MAX_WINDOW:
            jobs=[(hi,lo,lo,hi,False)]
        intrinsic={(x,y) for y,x,*_ in jobs}
        jobs+= [(y,x,x,y,None) for x,y in witnesses if (x,y) not in intrinsic]
        # Retain every support observation, including non-owning canonical
        # contexts not present in the caller's delivery partition.
        for key in intrinsic:
            witnesses.setdefault(key,None)
        jobs.sort(key=lambda row:(row[0],row[1]))
    for y,x,left,right,compensate in jobs:
        check_cancel(cancel,"transitions")
        while next_frame<y:
            if (next_frame-lo)%32==0:
                check_cancel(cancel,"transitions")
            try:
                ref,pair=next(stream)
            except StopIteration as exc:
                raise ValueError("TRUNCATED_WINDOW") from exc
            i,image=pair
            require(type(i) is int and type(ref["source_frame"]) is int and
                    i==ref["source_frame"]==next_frame and type(ref["clip_frame"]) is int and
                    ref["clip_frame"]==i-lo,"FRAME_ALIGNMENT")
            require(isinstance(image,np.ndarray) and image.ndim==3 and image.shape[2]==3 and
                    image.dtype==np.uint8 and min(image.shape[:2])>=24 and max(image.shape[:2])<=384,
                    "EXPECTED_DISPLAY_BGR")
            shape=shape or image.shape
            require(shape==image.shape,"GEOMETRY_CHANGED")
            t=tick(ref["effective_pts"])
            require(prior is None or t>=prior,"NON_MONOTONIC_CLOCK")
            prior=t
            if i!=lo:
                clock.update(b",")
            clock.update(json.dumps(ref,sort_keys=True,ensure_ascii=False,allow_nan=False,
                                    separators=(",",":")).encode())
            raster.update(f"{i}:{image.shape}:{image.dtype}:".encode())
            raster.update(image.tobytes())
            # The upstream generator may reuse its backing array.
            ring.append((dict(ref),image.copy()))
            slow.push(ref,image)
            next_frame+=1
        buf=list(ring)[-(y-x):]
        require(len(buf)==y-x<=MAX_WINDOW and buf[0][0]["source_frame"]==x,"UNBOUNDED_CONTEXT")
        doc=_clip(result,buf,cuts,ids)
        local=[extra[k] for k in extra_order[bisect_right(extra_order,x):bisect_left(extra_order,y)]]
        partial=analyze(doc,(dict(r,clip_frame=j) for j,(r,_) in enumerate(buf)),
                        ((r["source_frame"],im) for r,im in buf),
                        candidates=local,discover=discover)
        del buf
        if witnesses is not None:
            from .reconcile import _snapshot
            witnesses[x,y]=_snapshot(partial)
            if compensate is None:
                continue
        if report is None:
            report={k:partial[k] for k in ("schema_version","source_id","stream_index","time_base",
                    "algorithm_version","display_size_wh","analysis_size_wh","implementation_sha256",
                    "source_versions","rea_revision","coordinates","input_evidence")}
        owned=0
        for e in partial["transitions"]+partial["rejected_candidates"]:
            if e["origin"]=="photometric_artifact":
                key=e["start_frame"]
                if left<=key<right and (not compensate or key not in flashes):
                    flashes[key]=e
                continue
            key,=e["boundary_frames"]
            if compensate or not left<=key<right:
                # Context may complete the support but does not own the
                # boundary. Require two genuine flanks, not a cropped guess.
                if (e["type"] not in ("none","unknown","hard") and e["evidence"].get("stable_flanks")
                        and (not compensate or left<=key<right)):
                    quality=min(e["start_frame"]-x,y-e["end_frame_exclusive"])
                    if witnesses is not None and key in recovered:
                        prev=recovered[key][1]
                        fields=("type","direction","start_frame","end_frame_exclusive")
                        if prev is None or any(prev[t]!=e[t] for t in fields):
                            recovered[key]=(0,None)
                        continue
                    if key not in recovered or quality>recovered[key][0]:
                        recovered[key]=quality,e
                continue
            if left<=key<right:
                require(key not in seen,"DUPLICATE_OWNER")
                seen[key]=e
                owned+=1
        for e in partial["discovery_candidates"]:
            if left<=e["center_frame"]<right or (not compensate and e["evidence"].get("stable_flanks")):
                proposed.append(e)
        if compensate:
            extra_views.append([x,y])
            continue
        for issue in partial["edge_risks"]:
            i=issue["source_frame"]
            if i in (lo,hi-1) and left<=i<right:
                risks[i]=issue
        for item in partial["time_anomalies"]:
            k=item["source_frame"]
            if left<=k<right:
                anomalies[k]=item
        observations.append({"core":[left,right],"context":[x,y],"owned":owned,
                             "registered_frames":[k for k in doc["cuts"] if left<=k<right]})
    require(next(stream,None) is None,"EXCESS_INPUT")
    clock.update(b"]")
    slow.finish()
    require(signature==digest(result),"CHANGING_RESULT")
    proof={"index_digest":clock.hexdigest(),"pixel_digest":raster.hexdigest(),"result_digest":signature}
    if binding is not None:
        require(proof==binding,"BINDING_MISMATCH")
        report["input_evidence"]["status"]="verified_input_receipt"
    require(set(seen)==set(cuts)|set(extra),"LOST_SEED")
    for k,(_,e) in recovered.items():
        if e is None:
            slow.issues.append({"reason":"contradictory_contexts","start_frame":k,"observed_until":k})
            continue
        if seen[k]["type"] in ("unknown","none"):
            e["evidence"]["seam_recovery"]=True
            seen[k]=e
    merged=[]
    protected=set(result["hard_cuts"])
    projected=[]
    for fit in slow.found:
        check_cancel(cancel,"transitions")
        a,z=fit["start_frame"],fit["end_frame_exclusive"]
        # Only original non-hard seeds may gain a wider measured range.
        # Never span an independent second cut or silently promote a hint.
        hits=cuts[bisect_left(cuts,a-1):bisect_right(cuts,z)]
        hints=extra_order[bisect_left(extra_order,a-1):bisect_right(extra_order,z)]
        if len(hits)>1 or any(k in protected for k in hits):
            slow.issues.append({"reason":"conflicting_anchors","start_frame":a,"observed_until":z})
            continue
        if not hits and len(hints)>1:
            continue
        present=hits or hints
        if present:
            k=present[0]
            if not a<=k<z:
                continue
            old=seen[k]
            if old["type"] not in ("unknown","none",fit["type"]):
                continue
            if fit["type"]=="wipe" and old["type"]=="wipe":
                # A competing stable direction must not be overwritten.
                if any(old[t]!=fit[t] for t in ("start_frame","end_frame_exclusive","direction")):
                    slow.issues.append(dict(reason="competing_wipe",start_frame=a,observed_until=z))
                continue
            fit.update(origin=old["origin"],boundary_frames=[k])
            seen[k]=fit
        elif discover:
            fit["origin"]="discovery"
            projected.append(fit)
        else:
            continue
        owner=present[0] if present else fit["center_frame"]
        merged.append({"range":[a,z],"owner_core":(owner-lo)//core_size,
                       "spanning_cores":[(a-lo)//core_size,(z-1-lo)//core_size]})
    if projected:
        # The streamed spans are already chronological and disjoint.
        keep=[]
        cursor=0
        for p in sorted(proposed,key=lambda e:e["start_frame"]):
            while cursor<len(projected) and projected[cursor]["end_frame_exclusive"]<=p["start_frame"]:
                cursor+=1
            if cursor==len(projected) or p["end_frame_exclusive"]<=projected[cursor]["start_frame"]:
                keep.append(p)
        proposed=keep+projected
    for issue in slow.issues:
        a,z=issue["start_frame"],issue["observed_until"]
        for k in cuts[bisect_left(cuts,a):bisect_right(cuts,z)]:
            _abstain(seen[k],issue["reason"])
    check_cancel(cancel,"transitions")
    report["base_implementation_sha256"]=report["implementation_sha256"]
    report.update(implementation_sha256=implementation(),algorithm_version=VERSION)
    report.update(**proof,source_range=[lo,hi],selection=dict(result["selection"]),
                  windowing={"core_size":core_size,"overlap":overlap,"windows":observations,
                             "frames_read":next_frame-lo,"limit":MAX_WINDOW,
                             "signature_limit":MAX_SIGNATURES,"peak_active_signatures":slow.max_kept,
                             "merged_mix":merged,"seam_contexts":extra_views,"unresolved":slow.issues})
    return _compose(report,seen,proposed,flashes,risks,anomalies,lo,hi,cuts,ids)
