"""R4.1 continuous trajectory with one reviewed camera path and bounded pixel windows."""
from copy import deepcopy
from hashlib import sha256
from itertools import islice
import re

import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import digest
from motion04.analyze import analyze
from motion04 import VERSION
from motion04.contracts import PairMask, integer, require
from motion04.exchange import adapt, bound_pixels, PIN
from .stream import _native

MAX_WINDOW=384


def fingerprint(obj):
    """Canonical digest without materializing an entire record or camera step index.

    steps may also be a repeatable, read-only sequence backed by disk. Other
    fields follow the canonical serializer, with string keys only.
    """
    h=sha256()
    def feed(x, sequence=False):
        if isinstance(x,dict):
            h.update(b"{")
            for i,key in enumerate(sorted(x)):
                if i:
                    h.update(b",")
                h.update(_native(key)+b":")
                feed(x[key],key=="steps")
            h.update(b"}")
        elif sequence or isinstance(x,(list,tuple)):
            h.update(b"[")
            for j,v in enumerate(x):
                if j:
                    h.update(b",")
                h.update(_native(v))
            h.update(b"]")
        else:
            h.update(_native(x))
    feed(obj)
    return h.hexdigest()


def bind_stream(result,expected,transitions,camera,producer_files):
    """Bind a caller-held 01 receipt to co-measured A and B, before consumption."""
    meta=result["media"]
    versions=result["versions"]
    sel=result["selection"]
    require(result["status"]=="ok" and result["frame_exact"] is True and result["sha256"]==meta["source_id"]
            and re.fullmatch("[a-f0-9]{64}",meta["source_id"]) and meta["time_base"]==result["timeline"]["time_base"]
            and versions["implementation"]==PIN and versions["algorithm"]=="01.15" and
            versions["engine"]=="0.1.3" and versions["schema"]=="1.0","Wrong 01 identity")
    keys=("result_digest","index_digest","pixel_digest")
    require(all(re.fullmatch("[a-f0-9]{64}",expected[k]) for k in keys)
            and expected["result_digest"]==fingerprint(result) and producer_files
            and all(re.fullmatch("[a-f0-9]{64}",h) for h in producer_files.values()),"Unbound source")
    cuts=result["cuts"]
    require(cuts==sorted(set(cuts))==[r["frame"] for r in result["boundaries"]]
            and all(integer(k) and sel["start_frame"]<k<sel["end_frame"] for k in cuts)
            and set(cuts)<=set(transitions["break_frames"]),"Missing original cut")
    missing=[]
    for label,packet in (("02",transitions),("03",camera)):
        for k in keys:
            if k not in packet:
                missing.append(label+"."+k)
            else:
                require(packet[k]==expected[k],"Mismatched "+label+" "+k)
    proof=dict(schema_version="c04-binding-1",source_id=meta["source_id"],stream_index=meta["stream_index"],
               time_base=meta["time_base"],display_size=[meta["width"],meta["height"]],
               source_versions=dict(versions),selection=dict(sel),cuts=list(cuts),
               **{k:expected[k] for k in keys},caller_bound_only=missing,
               transitions_digest=fingerprint(transitions),camera_digest=fingerprint(camera),
               producer_files=dict(producer_files))
    return dict(proof,binding_digest=digest(proof))


class _Input:
    def __init__(self,clock,selection,request):
        self.clock=clock
        self.selection=selection
        self.cursor=selection.frames.start
        self.latest={}
        self.index=sha256(b"[")
        self.pixels=sha256()
        self.shape=tuple(reversed(request.get("analysis_size",request["display_size"])))+(3,)

    def accept(self,window,cancel):
        start,stop=window["core"]
        require(integer(start) and integer(stop) and start==self.cursor<stop<=self.selection.frames.end
                and stop-start<=MAX_WINDOW,"Missing, duplicate or reordered core")
        refs=[]
        pairs=[]
        core_hash=sha256()
        previous=None
        for count,(ref,(k,pic)) in enumerate(zip(window["refs"],window["pixels"],strict=True)):
            check_cancel(cancel,"motion04")
            require(count<MAX_WINDOW and integer(k) and k in self.selection.frames and
                    (previous is None or k==previous+1) and isinstance(pic,np.ndarray) and
                    pic.dtype==np.uint8 and pic.shape==self.shape and not pic.flags.writeable,
                    "Invalid input window or writable pixels")
            previous=k
            encoded=_native(ref)
            require(encoded==_native(self.clock.ref(k,self.selection)),"Stale clock or wrong index")
            prefix=f"{k}:{pic.shape}:{pic.dtype}:".encode()
            # Copy only the current raw byte view when strided input requires it.
            buf=memoryview(np.ascontiguousarray(pic)).cast("B")
            h=sha256(prefix)
            h.update(buf)
            token=h.digest()
            require(k not in self.latest or self.latest[k]==token,"Conflicting context")
            self.latest[k]=token
            if start<=k<stop:
                require(k==self.cursor,"Discontinuous core")
                if k>self.selection.frames.start:
                    self.index.update(b",")
                self.index.update(encoded)
                for target in (self.pixels,core_hash):
                    target.update(prefix)
                    target.update(buf)
                refs.append(dict(ref))
                pairs.append((k,pic))
                self.cursor+=1
        require(self.cursor==stop,"Incomplete core")
        self.latest={k:v for k,v in self.latest.items() if k>=stop-MAX_WINDOW}
        return refs,pairs,core_hash.hexdigest()

    def finish(self,binding):
        self.index.update(b"]")
        require(self.cursor==self.selection.frames.end and self.index.hexdigest()==binding["index_digest"]
                and self.pixels.hexdigest()==binding["pixel_digest"],"Wrong original index or pixels")


def iter_motion(result,clock,selection,request,windows,*,transitions,camera,binding,cancel=None):
    """Use finalized A/B reports plus immutable B windows, each core exactly once.

    Intermediate chunks are provisional: spool locally and accept only after
    iteration completes successfully and the last segment is marked final.
    Input clock, cuts and the upstream camera report are owned by the caller.
    """
    check_cancel(cancel,"motion04")
    require(binding==bind_stream(result,binding,transitions,camera,binding["producer_files"]),
            "Changed stream binding")
    parent=selection.to_dict()
    require(result["selection"]==parent and str(clock.tb)==request["time_base"],"Wrong parent selection")
    req=deepcopy(request)
    source_pin=digest([req,binding])
    tr,cam=adapt(req,clock,selection,transitions,camera,binding,stream=True)
    steps=cam.pop("frames")
    carry=dict(global_steps=True,selection=selection,cuts=set(tr["break_frames"]),source_pin=source_pin,
               mask=PairMask([],tr["pair_tails"]),excluded=PairMask([],tr["excluded_frames"]))
    src=_Input(clock,selection,req)
    prior=None
    feed=iter(windows)
    for ordinal,window in enumerate(feed):
        check_cancel(cancel,"motion04")
        refs,pairs,subpixels=src.accept(window,cancel)
        lo,hi=window["core"]
        current=list(islice(steps,hi-lo))
        require(len(current)==hi-lo,"Short B step sequence")
        core=clock.select(start_frame=lo,end_frame=hi)
        carry.update(owned_start=lo,owned_end=hi)
        local=dict(cam,frames=current)
        # Read-only views can still alias a mutable producer buffer. Verify the
        # exact bytes again as each slot actually enters the tracker.
        motion=analyze(bound_pixels(pairs,subpixels),clock,core,req,transitions=tr,camera=local,cancel=cancel,
                       binding=binding,_carry=carry)
        # Returned centers are mutable JSON lists. Keep only the last
        # observation per template, detached from all caller-owned payloads.
        for track in carry["objects"]:
            track.previous=deepcopy(track.previous)
        motion["motion_limits"]=deepcopy(motion["motion_limits"])
        last=hi==selection.frames.end
        if last:
            sentinel=object()
            require(next(feed,sentinel) is sentinel and next(steps,sentinel) is sentinel,"Trailing window or B step")
            src.finish(binding)
            require(digest([request,binding])==source_pin and
                    binding==bind_stream(result,binding,transitions,camera,binding["producer_files"]),
                    "Changed input during stream")
        check_cancel(cancel,"motion04")
        segment=dict(schema_version="c04.segment.1",ordinal=ordinal,core=[lo,hi],
                     events_digest=digest(motion["events"]),frames_digest=digest(motion["frames"]),
                     parent_selection=dict(parent),parent_index_digest=binding["index_digest"],
                     parent_pixel_digest=binding["pixel_digest"],parent_result_digest=binding["result_digest"],
                     parent_binding_digest=binding["binding_digest"],request_digest=digest(req),
                     producer_digest=digest(binding["producer_files"]),previous_digest=prior,final=last,
                     receipt_status="complete" if last else "pending_global_check")
        motion.update(segment=segment,index_digest=digest(refs),pixel_digest=subpixels,
                      input_digest=digest([source_pin,lo,hi,digest(refs),subpixels,prior,VERSION]),
                      binding_digest=digest([segment,subpixels,digest(refs)]),
                      selection=core.to_dict(),targets=deepcopy(req["targets"]),
                      source_versions=dict(binding["source_versions"]),
                      caller_bound_only=list(binding["caller_bound_only"]),display_size=list(req["display_size"]),
                      analysis_size=list(req.get("analysis_size",req["display_size"])))
        prior=digest(motion)
        yield motion
        if last:
            return
    require(False,"Missing final window")


def iter_events(motions,*,expected_digest=None):
    """Emit events once in completion order. Pin the final motion digest for disk replay."""
    opened={}
    previous=None
    identity=None
    final=False
    cursor=None
    for ordinal,m in enumerate(motions):
        seg=m["segment"]
        lo,hi=seg["core"]
        parent=seg["parent_selection"]
        current=digest([m["source_id"],m["stream_index"],m["time_base"],m["display_size"],
                        m["source_versions"],m["algorithm_version"],m["targets"],parent,
                        seg["parent_result_digest"],seg["parent_pixel_digest"],seg["parent_index_digest"],
                        seg["parent_binding_digest"],seg["producer_digest"],seg["request_digest"]])
        if identity is None:
            identity=current
        require(current==identity and seg["schema_version"]=="c04.segment.1"
                and seg["receipt_status"]==("complete" if seg["final"] else "pending_global_check")
                and m["result_digest"]==seg["parent_result_digest"] and
                [m["start_frame"],m["end_frame_exclusive"]]==seg["core"] and
                m["binding_digest"]==digest([seg,m["pixel_digest"],m["index_digest"]]) and
                seg["events_digest"]==digest(m["events"]) and seg["frames_digest"]==digest(m["frames"]),
                "Changed source or event receipt")
        require(not final and seg["ordinal"]==ordinal and seg["previous_digest"]==previous
                and lo==(parent["start_frame"] if cursor is None else cursor) and lo<hi<=parent["end_frame"]
                and seg["final"]==(hi==parent["end_frame"]),"Invalid event chain")
        previous=digest(m)
        cursor=hi
        final=seg["final"]
        if final and expected_digest is not None:
            require(previous==expected_digest,"Wrong final motion digest")
        active={}
        for e in m["events"]:
            kind=e["type"]
            owner=e["end_frame_exclusive"] if kind=="occlusion_candidate" else e["start_frame"]
            require(lo<=owner<hi and e["end_frame_exclusive"]<=hi and
                    parent["start_frame"]<=e["start_frame"]<e["end_frame_exclusive"],"Wrong event owner")
            k=(kind,tuple(e["track_ids"]),e.get("space"))
            item=deepcopy(e)
            if kind in ("hold","move","contact_candidate"):
                if e["start_frame"]==lo and k in opened:
                    item["start_frame"]=opened.pop(k)["start_frame"]
                if item["end_frame_exclusive"]==hi:
                    active[k]=item
                    continue
            yield item
        yield from opened.values()
        opened=active
    require(final,"Truncated event stream")
    yield from opened.values()
