"""Consumer-side adapters. Never modify or extend the supplied upstream reports."""
from hashlib import sha256
import re
import numpy as np
from engine.common.serialization import digest, wire_tick
from .contracts import require, integer, matrix, PairMask

PIN = "c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8"
PLUS = np.array([[1.,0.,.5],[0.,1.,.5],[0.,0.,1.]])
MINUS = np.linalg.inv(PLUS)


def edges(m):
    """Convert integer-centred pixel coordinates to continuous ROI edges."""
    return PLUS @ np.asarray(m,dtype=float) @ MINUS


def bound_pixels(frames, expected):
    h = sha256()
    for k,im in frames:
        require(isinstance(im,np.ndarray) and im.dtype==np.uint8,"Invalid raster")
        h.update(f"{k}:{im.shape}:{im.dtype}:".encode("ascii"))
        h.update(im.tobytes())
        yield k,im
    require(h.hexdigest()==expected,"Different pixels or frame order")


def input_receipt(result,refs,frames):
    h=sha256()
    count=0
    for k,im in frames:
        require(count<len(refs) and k==refs[count]["source_frame"] and im.dtype==np.uint8,
                "Pixel sequence differs from index")
        h.update(f"{k}:{im.shape}:{im.dtype}:".encode("ascii"))
        h.update(im.tobytes())
        count+=1
    require(0<count==len(refs),"Incomplete input")
    return dict(result_digest=digest(result),index_digest=digest(refs),pixel_digest=h.hexdigest())


def bind(result, refs, frames, a, b, code):
    """Only call where the inputs passed to A and B are known first-hand."""
    meta=result["media"]
    versions=result["versions"]
    sel=result["selection"]
    start,stop=sel["start_frame"],sel["end_frame"]
    require(result.get("status")=="ok" and result.get("frame_exact") is True and
            versions["engine"]=="0.1.3" and versions["algorithm"]=="01.15" and
            versions["implementation"]==PIN and versions["schema"]=="1.0","Wrong 01 version")
    require(result["sha256"]==meta["source_id"] and re.fullmatch("[0-9a-f]{64}",result["sha256"])
            and meta["time_base"]==result["timeline"]["time_base"],"Invalid 01 source")
    require(integer(start) and integer(stop) and stop>start and len(refs)==stop-start,
            "Bad selected range")
    cuts=result["cuts"]
    require(all(integer(k) and start<k<stop for k in cuts) and cuts==sorted(set(cuts))
            and cuts==[r["frame"] for r in result["boundaries"]],"Invalid original cuts")
    receipt=input_receipt(result,refs,frames)
    require(all(r["source_frame"]==start+j for j,r in enumerate(refs)),"Noncontiguous index")
    missing=[]
    for label,packet in (("02",a),("03",b)):
        for field,want in receipt.items():
            if field in packet:
                require(packet[field]==want,"Mismatched "+label+" "+field)
            else:
                missing.append(label+"."+field)
    require(code and all(re.fullmatch("[a-f0-9]{64}",v) for v in code.values()),
            "Caller must bind upstream source digests")
    proof=dict(schema_version="c04-binding-1",source_id=meta["source_id"],
               stream_index=meta["stream_index"],time_base=meta["time_base"],
               display_size=[meta["width"],meta["height"]],source_versions=dict(versions),
               selection=dict(sel),cuts=list(cuts),**receipt,caller_bound_only=missing,
               transitions_digest=digest(a),camera_digest=digest(b),producer_files=dict(code))
    return dict(proof,binding_digest=digest(proof))


def valid_inverse(c,inv):
    left,right=matrix(c),matrix(inv)
    if left is None or right is None:
        return False
    m=left @ right
    return abs(m[2,2])>1e-12 and np.allclose(m/m[2,2],np.eye(3),rtol=1e-6,atol=1e-7)


def ranges(pairs,lo,hi):
    require(type(pairs) is list, "Missing exclusions")
    for pair in pairs:
        require(type(pair) is list and len(pair)==2 and all(integer(k) for k in pair)
                and lo<=pair[0]<pair[1]<=hi,"Invalid exclusion interval")
        yield tuple(pair)


def adapt(request,clock,selection,a,b,proof,*,stream=False):
    require(type(proof) is dict and proof.get("schema_version")=="c04-binding-1" and
            proof.get("binding_digest")==digest({k:v for k,v in proof.items() if k!="binding_digest"}),
            "Missing or changed binding receipt")
    fingerprint=digest
    if stream:
        from continuity04.segments import fingerprint
    require(fingerprint(a)==proof["transitions_digest"] and fingerprint(b)==proof["camera_digest"]
            and b["transition_digest"]==proof["transitions_digest"],"Changed reports or mismatched B input")
    require(a["schema_version"]=="draft-02.1" and b["schema_version"]=="draft-03.1" and
            b["matrix_convention"]=="column_previous_to_current_anchor_to_current" and
            b["coordinate_system"]=="display_xy_right_down_cw" and b["transition_identity"]=="bound",
            "Unsupported draft or coordinate convention")
    for field in ("implementation_sha256","algorithm_version"):
        if "transition_"+field in b:
            require(b["transition_"+field]==a.get(field),"B used a different A revision")
    lo,hi=selection.frames.start,selection.frames.end
    refs=(clock.ref(i,selection) for i in range(lo,hi))
    if not stream:
        refs=list(refs)
        require(proof["index_digest"]==digest(refs),"Clock differs from 01")
    require(proof["selection"]==selection.to_dict()
            and a["source_range"]==[lo,hi] and b["origin_us"]==wire_tick(clock.file_origin),
            "Clock or selection differs from 01")
    common={k:proof[k] for k in ("source_id","stream_index","time_base","display_size")}
    for p in (request,a,b):
        require(integer(p.get("stream_index")) and all(p.get(k)==common[k] for k in
                ("source_id","stream_index","time_base")),"Different source or clock")
    require(request["display_size"]==common["display_size"]==b["display_size_wh"]
            and request.get("analysis_size",request["display_size"])==b["analysis_size_wh"],
            "Different screen or analysis dimensions")
    for p in (a,b):
        for field in ("result_digest","index_digest","pixel_digest","selection"):
            if field in p:
                require(p[field]==proof[field],"Changed "+field)
        for field,expected in (("source_range",[lo,hi]),("display_size_wh",common["display_size"]),
                               ("analysis_size_wh",b["analysis_size_wh"])):
            if field in p:
                require(p[field]==expected,"Mismatched "+field)
        require(all(p["source_versions"].get(k)==proof["source_versions"][k]
                    for k in ("engine","algorithm","implementation")),"Different 01 implementation")
    require(proof["source_versions"]["implementation"]==PIN,"Unexpected 01 pin")
    frames=list(ranges(a["exclude_frames"],lo,hi))
    tails=list(ranges(a["exclude_pair_end_frames"],lo,hi))
    tails += [(s,min(e+1,hi)) for s,e in frames]
    # B may conservatively veto extra pairs. Union can add exclusions, never remove A/01.
    frames += list(ranges(b["excluded_frames"],lo,hi))
    tails += [(s,min(e+1,hi)) for s,e in frames]
    tails += list(ranges(b["excluded_pair_end_frames"],lo,hi+1))
    boundaries=set(proof["cuts"]) | set(a.get("break_frames",[]))
    require(all(integer(k) and lo<=k<hi for k in boundaries),"Boundary outside selection")
    tails += [(k,k+1) for k in boundaries]
    mask=PairMask([],tails)
    excluded=PairMask([],frames)
    require(len(b["steps"])==hi-lo,"Missing camera steps")
    from .recovery import flash_tails
    tr=dict(**common,source_version=a["algorithm_version"],events=[],pair_tails=tails,
            excluded_frames=frames,break_frames=sorted(boundaries),
            flash_ranges=flash_tails(a,boundaries,frames,tails))
    rows=_steps(b,refs,mask,excluded,lo)
    cam=dict(**common,source_version=b["algorithm_version"],frames=rows if stream else list(rows))
    return tr,cam


def _steps(b,refs,mask,excluded,lo):
    previous=None
    for ref,r in zip(refs,b["steps"],strict=True):
        k=ref["source_frame"]
        require(all(type(r[key])==type(ref[key]) and r[key]==ref[key] for key in
                   ("source_frame","clip_frame","pts","effective_pts","timestamp_source")),
                "Step does not identify the expected frame")
        status=r["status"]
        require(status in ("not_applicable","unknown","measured"),"Unknown camera status")
        anchor=r.get("anchor_frame")
        c=r.get("cumulative_transform")
        h=r.get("background_transform")
        row=dict(source_frame=k,pts=ref["pts"],reliable=False,anchor_frame=anchor,
                 evidence_status="unknown",reason=r.get("reason"))
        if excluded.blocked(k):
            row.update(evidence_status="excluded",reason="excluded_frame")
        elif status=="not_applicable":
            if anchor==k and matrix(c) is not None and np.allclose(c,np.eye(3)):
                row.update(evidence_status="anchor",reliable=True,cumulative_transform=np.eye(3).tolist())
            else:
                row["evidence_status"]="not_applicable"
        elif mask.blocked(k):
            row.update(evidence_status="excluded",reason="excluded_pair")
        elif status=="measured":
            ok=(r.get("inverse_available") is True and integer(anchor) and lo<=anchor<k
                and not mask.crosses(anchor,k) and r.get("from_frame")==k-1
                and k>lo and r.get("from_pts")==previous
                and valid_inverse(c,r.get("inverse_cumulative_transform"))
                and valid_inverse(h,r.get("inverse_background_transform")))
            if ok:
                row.update(reliable=True,evidence_status="measured",
                           cumulative_transform=edges(c).tolist(),background_transform=edges(h).tolist())
            else:
                row["reason"]="unverified_inverse_or_anchor"
        previous=ref["pts"]
        yield row
