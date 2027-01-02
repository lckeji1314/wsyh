"""Single-owner, display-order camera stream. No decoder, no persistent state.

Each push measures only the incoming core. Context is validated but never
counted twice. Positions may be refined up to the next accepted control point.
Only finish() creates a publishable track.
"""
from __future__ import annotations

from collections import deque
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
import json
import math
import re

import cv2
import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import digest, file_digest, wire_tick
from engine.common.versions import implementation_id
SCHEMA = "draft-03.1"
from .contract import Inputs, Ranges, frame_number, integer, require
from .geometry import gray
from .path_review import AnchorReview, finalize

from .trajectory import annotate_jitter, summarize
from .vibration import profiles
from .quality import fit, summarize_quality
from .support import candidates

VERSION = "camera03-cpu-0.4.2"
PIN = "c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8"
DIGESTS = ("result_digest","index_digest","pixel_digest")
MAX_WINDOW = 384
# Never modify a row once it can have left the streaming buffer.
LOOKBACK = 96


def implementation():
    here = Path(__file__).resolve().parent
    return digest({p.relative_to(here).as_posix():file_digest(p) for p in here.rglob("*.py")})


class Hasher:
    def __init__(self):
        self.refs = sha256(b"[")
        self.pixels = sha256()
        self.count = 0

    def add(self,ref,number,im):
        if self.count:
            self.refs.update(b",")
        self.refs.update(json.dumps(ref,sort_keys=True,separators=(",",":"),ensure_ascii=False,
                                    allow_nan=False).encode())
        self.pixels.update(f"{number}:{im.shape}:{im.dtype}:".encode())
        self.pixels.update(memoryview(im) if im.flags.c_contiguous else im.tobytes())
        self.count += 1

    def finish(self,result_digest):
        clock = self.refs.copy()
        clock.update(b"]")
        return dict(index_digest=clock.hexdigest(),pixel_digest=self.pixels.hexdigest(),
                    result_digest=result_digest)


def iter_windows(refs, pixels, *, core_size=96, overlap=16):
    """Wrap a single-use stream. Keep only a bounded context, copying reused buffers."""
    require(type(core_size) is int and core_size>0 and type(overlap) is int and overlap>=0
            and core_size+2*overlap<=MAX_WINDOW,"Invalid window size")
    stream=iter(zip(refs,pixels,strict=True))
    buf=deque()
    left=0
    done=False
    while True:
        while not done and len(buf)<left+core_size+overlap:
            item=next(stream,None)
            if item is None:
                done=True
                break
            r,(k,im)=item
            require(isinstance(im,np.ndarray) and im.dtype==np.uint8 and im.ndim==3
                    and im.shape[2]==3 and max(im.shape[:2])<=768,"Expected bounded analysis BGR")
            owned=im.copy()
            owned.flags.writeable=False
            buf.append((dict(r),(k,owned)))
        count=min(core_size,len(buf)-left)
        if count<=0:
            return
        first=frame_number(buf[left][1][0])
        yield {"core":[first,first+count],"refs":tuple(x[0] for x in buf),
               "pixels":tuple(x[1] for x in buf)}
        left+=count
        while left>overlap:
            buf.popleft()
            left-=1


def _contract(result,transitions):
    cfg=Inputs(result,transitions)
    require(implementation_id()==PIN and result["versions"]["schema"]=="1.0" and
            re.fullmatch("[a-f0-9]{64}",cfg.source),"Source or baseline mismatch")
    require(type(result["cuts"]) is list and all(type(i) is int for i in result["cuts"]),
            "Invalid cuts")
    if "hard_cuts" in result:
        hard=result["hard_cuts"]
        require(all(frame_number(k) in cfg.cuts for k in hard)
                and sorted(set(hard))==hard,"Invalid hard cuts")
    if "boundaries" in result:
        require([e["frame"] for e in result["boundaries"]]==result["cuts"] and
                [e["frame"] for e in result["boundaries"] if e["type"]=="hard"]==result["hard_cuts"],
                "01 event mismatch")
    if transitions is not None:
        require(cfg.mask_identity=="bound" and set(cfg.expected_digests)==set(DIGESTS),
                "Unbound A report")
        require(transitions.get("input_evidence",{}).get("status") in
                ("verified_input_receipt","observed_unbound"),"Missing A input evidence")
        require(transitions.get("break_frames")==result["cuts"],"Different source cuts")
    return cfg


def _checked_identity(doc,source):
    require(isinstance(doc,dict) and all(isinstance(doc.get(k),str) and
            re.fullmatch("[0-9a-f]{64}",doc[k]) for k in DIGESTS),"Complete input receipt required")
    require(doc["result_digest"]==source,"Stale 01 result")
    return {k:doc[k] for k in DIGESTS}


class CameraStream:
    """Use one instance per immutable full selection, not per window."""
    def __init__(self,result,*,transitions=None,expected=None,cancel=None,drift_review=True,proposals=None):
        self.result=result
        self.a=transitions
        self.cfg=_contract(self.result,self.a)
        self.source_hash=digest(self.result)
        if expected is None and self.a is not None:
            expected=self.a
        self.expected=_checked_identity(expected,self.source_hash)
        self.proposals,self.proposal_size,self.proposal_digest=candidates(
            proposals,expected,self.cfg,result['selection'])
        if "transition_digest" in expected:
            require(expected["transition_digest"]==digest(self.a),"Different A report")
        if self.a is not None:
            require(self.expected==self.cfg.expected_digests,"Conflicting A / caller input receipts")
        self.cancel=cancel
        check_cancel(cancel,"camera03_stream")
        cv2.setNumThreads(1)
        cv2.ocl.setUseOpenCL(False)
        self.code=implementation()
        require(expected is self.a or expected.get("implementation_sha256",self.code)==self.code,
                "Unexpected camera implementation")
        self.a_digest=digest(self.a)
        self.drift_review=drift_review
        self.track=[]
        self.origin=self.cfg.start
        self.windows=[]
        self.stamps={}
        self.hasher=Hasher()
        self.next=self.cfg.start
        self.prev=self.tick=self.shape=self.raw=self.anchor=None
        self.shot=0
        self.closed=False
        self.local_mode=None
        self.a_version=None
        self.guard=AnchorReview(self.cfg)
        self.checks=[]
        self.review_anchor=None
        self.knot=None
        self.correction=np.eye(3)
        self.knot_raw=None
        self.base_correction=np.eye(3)
        self.local_reference=None
        self.events={e["frame"]:e for e in self.result.get("boundaries",[])}

    def push(self,window):
        require(not self.closed,"Stream closed or aborted")
        try:
            return self._push(window)
        except BaseException:
            self.closed=True
            self.guard.reset()
            self.prev=None
            raise

    def _push(self,w):
        check_cancel(self.cancel,"camera03_window")
        cfg=self.cfg
        start,stop=map(frame_number,w["core"])
        require(start==self.next and start<stop<=cfg.end and stop-start<=MAX_WINDOW,"Noncontiguous core")
        for key,v in (("source_id",cfg.source),("stream_index",cfg.stream),("time_base",cfg.base),
                      ("parent_result_digest",self.source_hash)):
            require(key not in w or (type(w[key]) is type(v) and w[key]==v),"Window identity mismatch")
        local=w.get("result")
        a=w.get("transitions")
        require((local is None)==(a is None),"Supply the local result and local A together")
        use_local=local is not None
        if self.local_mode is None:
            self.local_mode=use_local
        require(self.local_mode==use_local,"Mixed mask modes")
        if use_local:
            require(self.a is None,"Choose either the full or local A reports")
            section=_contract(local,a)
            lo,hi=section.start,section.end
            require(cfg.start<=lo<=start<stop<=hi<=cfg.end and
                    (start==cfg.start or lo<start),"Window lacks context at core start")
            require(section.source==cfg.source and section.stream==cfg.stream and section.base==cfg.base
                    and section.size==cfg.size and section.origin_us==cfg.origin_us
                    and local["media"]==self.result["media"]
                    and local["versions"]==self.result["versions"] and local["timeline"]==self.result["timeline"]
                    and local["cuts"]==[i for i in self.result["cuts"] if lo<i<hi],
                    "Local result is from another timeline")
            current=(a["algorithm_version"],a["implementation_sha256"])
            require(self.a_version in (None,current),"Changed A producer")
            self.a_version=current
            parent=local.get("window_parent")
            require(parent is not None or digest(local)==self.source_hash,
                    "Unbound projected selection")
            if parent is not None:
                require(parent["parent_result_digest"]==self.source_hash and
                        parent["selection"]==self.result["selection"] and
                        parent["left_edge_cut"] is (lo in cfg.cuts),"Wrong parent result")
            scope=Hasher()
            view=Hasher()
        else:
            require("parent_refs" not in w,"Parent rows require a local A projection")
            section=cfg
        first=None
        count=0
        pending=[]
        items=zip(w["refs"],w["pixels"],strict=True)
        if "parent_refs" in w:
            entries=zip(items,w["parent_refs"],strict=True)
        else:
            entries=((item,item[0]) for item in items)
        for (r,(number,image)),original in entries:
            check_cancel(self.cancel,"camera03_window")
            i=frame_number(number)
            if first is None:
                first=i
            require(count<MAX_WINDOW and cfg.start<=i<cfg.end and i==first+count,
                    "Unordered or oversized context")
            count+=1
            require(isinstance(image,np.ndarray) and image.ndim==3 and image.dtype==np.uint8
                    and image.shape[2]==3 and min(image.shape[:2])>=32 and max(image.shape[:2])<=768,
                    "Expected 32..768 BGR analysis image")
            require(not image.flags.writeable,"Use immutable display frames or iter_windows")
            if self.shape is None:
                self.shape=image.shape
            require(image.shape==self.shape and abs(cfg.size[0]*image.shape[0]-cfg.size[1]*image.shape[1])
                    <=max(cfg.size),"Inconsistent display geometry")
            require(section.analysis_size is None or list(image.shape[1::-1])==section.analysis_size,
                    "Different A analysis dimensions")
            ref,tick=cfg.stamp(original,i)
            # Identity comes from ticks. Independently reject stale display
            # fields instead of recomputing an ordinal from a rounded time.
            source_ms=ref["source_ms"]
            require(type(original.get("source_ms")) in (float,int) and
                    original["source_ms"]==round(source_ms,6),"Wrong source clock")
            clip_origin=self.result["selection"]["start_ms"]
            tolerance=2e-6+sum(math.ulp(v) for v in (source_ms,clip_origin,original["clip_ms"]))
            require(abs(source_ms-clip_origin-original["clip_ms"])<=tolerance,"Wrong crop clock")
            if use_local:
                require(i==lo+count-1,"Local frame range mismatch")
                section.stamp(r,i)
                origin=local["selection"]["start_ms"]
                require(abs(source_ms-origin-r["clip_ms"])<=tolerance+math.ulp(origin),
                        "Wrong projected clip clock")
                require({k:v for k,v in r.items() if k not in ("clip_frame","clip_ms")}==
                        {k:v for k,v in original.items() if k not in ("clip_frame","clip_ms")},
                        "Rebased clocks differ")
                view.add(r,i,image)
                scope.add(original,i,image)
            mark=(digest(original),sha256(memoryview(image) if image.flags.c_contiguous
                                        else image.tobytes()).digest())
            require(self.stamps.setdefault(i,mark)==mark,"Overlap differs in pixels or time")
            if start<=i<stop:
                ref["projection_stamp"]=digest([{k:v for k,v in original.items()
                    if k not in ("clip_frame","clip_ms")},list(image.shape),mark[1].hex()])
                self.hasher.add(original,i,image)
                require(i==self.next,"Missing core sample")
                if use_local:
                    pending.append((ref,tick,gray(image)))
                else:
                    self._accept(ref,tick,gray(image))
                self.next+=1
        require(first is not None and first<=start and self.next==stop,"Incomplete core")
        if use_local:
            require(first+count==hi,"Incomplete local window")
            section.verify_inputs(view.finish(digest(local)))
            if parent is not None:
                require(scope.finish(self.source_hash)["index_digest"]==parent["parent_index_slice_digest"],
                        "Parent index slice mismatch")
            # Owners supply only their own mask. Preserve contamination through
            # the first outgoing pair even when the next window omits the frame.
            dirty=[(max(start,u),min(stop,v)) for u,v in section.frames.spans if u<stop and v>start]
            blocked=[(max(start,u),min(stop,v)) for u,v in section.tails.spans if u<stop and v>start]
            cfg.frames=Ranges(cfg.frames.spans+dirty)
            cfg.tails=Ranges(cfg.tails.spans+blocked+[(s,min(cfg.end,e+1)) for s,e in dirty])
            for ref,tick,pic in pending:
                self._accept(ref,tick,pic)
        self.stamps={k:v for k,v in self.stamps.items() if k>=stop-MAX_WINDOW}
        receipt=dict(core=[start,stop],context=[first,first+count],
                     context_only=count-(stop-start),owned_pairs=stop-start-int(start==cfg.start),
                     incoming_anchor=self.track[start-self.origin]["anchor_frame"],
                     last_frame=stop-1,last_pts=self.track[-1]["pts"],
                     outgoing_anchor=self.track[-1]["anchor_frame"],
                     transition_digest=digest(a) if use_local else None)
        if use_local:
            receipt.update(local_result_digest=digest(local),local_index_digest=a["index_digest"],
                          local_pixel_digest=a["pixel_digest"],producer=self.a_version)
        self.windows.append(receipt)
        return deepcopy(dict(receipt,provisional=True))

    def _accept(self,ref,tick,pic):
        i=ref["source_frame"]
        cfg=self.cfg
        old=self.track[-1] if self.track else None
        require(self.tick is None or tick>=self.tick,"Backwards presentation time")
        if i in self.events and "pts" in self.events[i]:
            require(self.events[i]["pts"]==ref["pts"],"Wrong 01 boundary PTS")
        if i==cfg.shots[self.shot]["end_frame"]:
            self.shot+=1
        dt=float((tick-self.tick)*cfg.unit*1000) if old else None
        clock=("not_applicable" if not old else "duplicate" if tick==self.tick else
               "estimated" if ref["timestamp_source"]!="pts" or old["timestamp_source"]!="pts" else "measured")
        row=dict(**ref,shot_id=cfg.shots[self.shot]["shot_id"],delta_ms=dt,clock_status=clock,
                 from_frame=i-1 if old else None,from_pts=old["pts"] if old else None,
                 confirmed_cut=i in cfg.cuts,inverse_available=False,status="not_applicable",
                 directions=[],evidence={},reason=None,anchor_frame=None,confidence=None)
        for field in ("background_transform","inverse_background_transform","cumulative_transform",
                      "inverse_cumulative_transform","shift_xy_px","scale","rotation_deg","path_xy_px",
                      "path_scale","path_rotation_deg","velocity_xy_px_s","log_scale_rate_s",
                      "rotation_rate_deg_s","acceleration_xy_px_s2"):
            row[field]=None
        excluded=cfg.frames.overlaps(i,i+1)
        m=None
        if not old or cfg.blocked(i-1,i):
            row["reason"]="excluded_frame" if excluded else ("initial_frame" if not old else
                           "boundary_or_excluded_pair")
        else:
            region=self.proposals.get(i-1)
            m,reason,proof=fit(self.prev,pic,cfg.size,None if region is None else region[1])
            row.update(status="measured" if m is not None else "unknown",reason=reason,evidence=proof)
        if m is None:
            self._reset()
            if row["status"]=="unknown":
                row.update(anchor_status="unobservable",directions=["unknown"])
            elif excluded:
                row["anchor_status"]="excluded"
            else:
                row.update(anchor_status="restart" if old else "initial",anchor_frame=i,
                           cumulative_transform=np.eye(3).tolist(),inverse_cumulative_transform=np.eye(3).tolist())
        else:
            if self.anchor is None:
                self.anchor=i-1
                self.raw=np.eye(3)
            self.raw=m@self.raw
            require(np.isfinite(self.raw).all() and np.linalg.cond(self.raw)<1e10,"Unstable accumulated matrix")
            row.update(anchor_frame=self.anchor,anchor_status="tracked",
                       anchor_basis=("post_loss" if old["status"]=="unknown" else "post_cut"
                                     if old["confirmed_cut"] else old.get("anchor_basis",old["anchor_status"])),
                       raw_background_transform=m.tolist(),raw_cumulative_transform=self.raw.tolist(),
                       confidence=proof["confidence"])
        self.track.append(row)
        if i in self.proposals:
            require(self.proposals[i][0]==ref['pts'] and self.proposal_size==pic.shape[::-1],
                    'Wrong candidate clock or raster')
        if self.drift_review and m is not None:
            self._review(pic,tick,row)
        self.prev,self.tick=pic,tick

    def _reset(self):
        self.raw=self.anchor=self.review_anchor=self.knot=None
        self.correction=np.eye(3)
        self.knot_raw=None
        self.guard.reset()

    def _transport(self,current):
        if self.knot_raw is None or np.array_equal(self.correction,np.eye(3)):
            return self.correction
        travel=current@np.linalg.inv(self.knot_raw)
        return travel@self.correction@np.linalg.inv(travel)

    def _review(self,pic,tick,row):
        # Retire the *review* epoch on an unreliable clock without changing
        # geometric ownership or retroactively distributing across that edge.
        if row["clock_status"]!="measured":
            self.correction=self._transport(self.raw)
            self.knot_raw=self.raw
            self.review_anchor=None
            self.guard.reset()
            return
        i=row["source_frame"]
        if self.review_anchor is None:
            self.review_anchor=i-1
            self.knot=i-1
            self.base_correction=self.correction
            self.local_reference=np.eye(3)
        self.local_reference=np.asarray(row["raw_background_transform"])@self.local_reference
        seen=len(self.guard.checks)
        self.guard.add(self.review_anchor,self.prev,pic,row,self.tick,tick,self.local_reference)
        if len(self.guard.checks)==seen:
            return
        check=self.guard.checks[-1]
        check["geometric_anchor_frame"]=self.anchor
        self.checks.append(check)
        if not check.get("knot"):
            return
        # Left correction in review coordinates acts on the locally re-based
        # trajectory. Restore the preceding global correction by conjugation.
        relative=np.asarray(check["correction"])
        target=relative@self.local_reference@self.base_correction@np.linalg.inv(self.local_reference)
        if self.review_anchor==self.anchor:
            target=relative
        start=max(self.knot,i-LOOKBACK)
        check["correction_start_frame"]=start
        left=self.correction
        if start>self.knot:
            left=self._transport(np.asarray(self.track[start-self.origin]["raw_cumulative_transform"]))
        first=int(self.track[start-self.origin]["effective_pts"])
        require(tick>first and not self.cfg.blocked(start,i),"Invalid correction span")
        if check["applied"] or not np.array_equal(target,left):
            for k in range(start+1,i+1):
                part=self.track[k-self.origin]
                require(part["clock_status"]=="measured" and part["anchor_frame"]==self.anchor,
                        "Correction crossing a barrier")
                u=(int(part["effective_pts"])-first)/(tick-first)
                part["_correction"]=left+u*(target-left)
                part["confidence"]=min(part["confidence"],check["evidence"]["confidence"])
        self.knot,self.correction=i,target
        self.knot_raw=self.raw

    def _seal(self):
        require(not self.closed,"Stream closed or aborted")
        self.closed=True
        self.prev=None
        self.guard.reset()
        cfg=self.cfg
        check_cancel(self.cancel,"camera03_finish")
        require(self.next==cfg.end and len(self.track)==cfg.end-self.origin,"Incomplete selection")
        require(digest(self.result)==self.source_hash,"01 result changed")
        observed=self.hasher.finish(self.source_hash)
        require(observed==self.expected,"Selected index/pixel digest mismatch")
        require(implementation()==self.code,"Camera producer changed")
        if self.a is not None:
            cfg.verify_inputs(observed)
            require(digest(self.a)==self.a_digest,"A report changed")
        return observed

    def _format(self, rows, state=None, last_clock=None):
        state=finalize(rows,self.cfg.size,self.cancel,state)
        for r in rows:
            if r["clock_status"]!="measured":
                r.update(velocity_xy_px_s=None,acceleration_xy_px_s2=None,rotation_rate_deg_s=None,
                         log_scale_rate_s=None)
                if r["status"]=="measured":
                    r["directions"]=["unknown"]
            if last_clock!="measured":
                r["acceleration_xy_px_s2"]=None
            last_clock=r["clock_status"]
            # ROI is the area searched, not a promise that every pixel is background.
            r["support_roi_analysis_xywh"]=r["evidence"].get("analysis_roi_xywh")
            r["overlap_polygon_display_xy"]=None
            if r["status"]=="measured":
                w,h=self.cfg.size
                box=np.float32([[0,0],[w-1,0],[w-1,h-1],[0,h-1]])
                warped=cv2.transform(box[:,None,:],np.asarray(r["background_transform"])[:2])
                area,points=cv2.intersectConvexConvex(box,warped)
                if points is not None and area>0:
                    r["overlap_polygon_display_xy"]=points.reshape(-1,2).tolist()
        return state,last_clock

    def _header(self,observed):
        cfg=self.cfg
        source=self.a or {}
        return dict(schema_version=SCHEMA,algorithm_version=VERSION,implementation_sha256=self.code,
            source_id=cfg.source,stream_index=cfg.stream,time_base=cfg.base,origin_us=wire_tick(cfg.origin_us),
            source_range=[cfg.start,cfg.end],selection=self.result["selection"],source_versions=self.result["versions"],
            **observed,input_binding="matching_input_digests",display_size_wh=list(cfg.size),
            analysis_size_wh=list(self.shape[1::-1]),coordinate_system="display_xy_right_down_cw",
            matrix_convention="column_previous_to_current_anchor_to_current",
            confidence_type="uncalibrated_support",direction_reference="background",velocity_reference="anchor_center",
            proposal_digest=self.proposal_digest,
            transition_identity=cfg.mask_identity if not self.local_mode else "bound_windows",
            transition_schema=source.get("schema_version","draft-02.1" if self.local_mode else None),
            transition_digest=self.a_digest if not self.local_mode else None,
            window_mask_digest=digest(self.windows) if self.local_mode else None,
            transition_algorithm_version=self.a_version[0] if self.local_mode else source.get("algorithm_version"),
            transition_implementation_sha256=self.a_version[1] if self.local_mode else source.get("implementation_sha256"),
            mask_policy=cfg.mask_policy if not self.local_mode else "owned_window_masks_and_01",
            mask_warnings=cfg.mask_warnings,excluded_frames=cfg.frames.spans,excluded_pair_end_frames=cfg.tails.spans,
            numerical_versions={"numpy":np.__version__,"opencv":cv2.__version__},
            upstream_manifest_sha256=file_digest(Path(__file__).resolve().parents[1]/"licenses/manifest.json"))

    def finish(self):
        observed=self._seal()
        cfg=self.cfg
        rows=self.track
        self._format(rows)
        annotate_jitter(rows)
        return dict(**self._header(observed),
            steps=rows,segment_domain="pair_end_frame",segments=summarize(rows,cfg.size),
            vibration=profiles(rows,cfg.size,self.cancel),drift_review=self.drift_review,drift_checks=self.checks,
            windows=self.windows,quality=summarize_quality(rows,self.windows),
            counts={s:sum(x["status"]==s for x in rows) for s in ("measured","unknown","not_applicable")})


def observe_windows(result,windows,*,transitions=None,expected=None,cancel=None,drift_review=True):
    """A full draft-02.1 or an immutable parent receipt is required."""
    job=CameraStream(result,transitions=transitions,expected=expected,cancel=cancel,drift_review=drift_review)
    for window in windows:
        job.push(window)
    return job.finish()


def observe_windowed(result,refs,pixels,transitions=None,*,core_size=96,overlap=16,
                     expected=None,cancel=None,drift_review=True):
    return observe_windows(result,iter_windows(refs,pixels,core_size=core_size,overlap=overlap),
            transitions=transitions,expected=expected,cancel=cancel,drift_review=drift_review)
