"""Stateful, single-source ownership of 01 display slots; no pixel decoding."""
from copy import deepcopy
from hashlib import sha256
import json
import re

import numpy as np
from engine.common.errors import check_cancel
from engine.common.serialization import digest
from motion04 import VERSION
from motion04.analyze import analyze
from motion04.contracts import matrix, require, integer
from motion04.exchange import PIN, bind, ranges


def _native(row):
    return json.dumps(row,sort_keys=True,ensure_ascii=False,allow_nan=False,
                      separators=(",",":")).encode()


def _signature(packet):
    return [packet.get(k) for k in ("schema_version","algorithm_version","implementation_sha256")]


def _merged(events):
    # Merge contiguous movement events only. Point and reidentification events
    # have distinct meanings even when their frame numbers happen to abut.
    active={}
    output=[]
    for event in sorted(events,key=lambda v:v["start_frame"]):
        key=(tuple(event["track_ids"]),event["type"],event.get("space"))
        previous=active.get(key)
        if (event["type"] in ("move","hold","contact_candidate") and previous
                and previous["end_frame_exclusive"]==event["start_frame"]):
            previous["end_frame_exclusive"]=event["end_frame_exclusive"]
        else:
            active[key]=deepcopy(event)
            output.append(active[key])
    return output


def verify_chunks(summary,chunks):
    """Validate ordered provisional chunks against the trusted finish() receipt.

    State is diagnostic, not a restart file. A caller must retain the final
    receipt separately. No chain of checksums establishes producer identity.
    """
    proof=summary["continuity"]
    require(digest(proof)==summary["binding_digest"] and
            proof["expected"]["result_digest"]==summary["result_digest"],"Changed continuity receipt")
    previous=None
    cursor=summary["start_frame"]
    count=0
    for chunk in chunks:
        r=chunk["receipt"]
        first,stop=r["core"]
        require(r["previous"]==previous and first==cursor and first<stop and
                r["parent"]==summary["result_digest"] and r["version"]==summary["algorithm_version"]
                and r.get("state_digest")==digest(chunk["state"])
                and r["frames_digest"]==digest(chunk["frames"]) and r["events_digest"]==digest(chunk["events"])
                and [row["source_frame"] for row in chunk["frames"]]==list(range(first,stop)),
                "Changed or missing core data")
        previous=digest(r)
        cursor=stop
        count+=1
    require(previous==proof["chain_digest"] and cursor==summary["end_frame_exclusive"]
            and count==proof["counts"]["windows"],"Incomplete or changed chunk chain")
    return True


class WindowTracker:
    """One instance per original selection; collect=False emits provisional core chunks.

    Push windows in display order. Overlap is verification/context, never a
    second observation. Only finish() certifies global pixel and clock hashes.
    """
    def __init__(self,result,clock,selection,request,*,expected,transitions=None,
                 collect=True,cancel=None):
        meta=result["media"]
        self.first=self.cursor=selection.frames.start
        self.stop=selection.frames.end
        self.selection,self.clock=selection,clock
        self.source=deepcopy(result)
        self.request=deepcopy(request)
        self.expected=deepcopy(expected)
        self.collect=collect
        self.cancel=cancel
        self.parent=deepcopy(transitions)
        self.terminal=False
        self._recent={}
        self._state={}
        self._index=sha256(b"[")
        self._raster=sha256()
        self._counts={"windows":0,"received_frames":0,"owned_frames":0,"duplicate_frames":0}
        self._output=[]
        self._events=[]
        self._receipts=[]
        self._revision=None
        self._anchor=None
        self._summary=None
        self._state_pin=digest([result,request,expected,transitions])
        self._chain=None
        require(result.get("status")=="ok" and result.get("frame_exact") is True
                and result["versions"]["implementation"]==PIN
                and result["selection"]==selection.to_dict() and result["sha256"]==meta["source_id"]
                and meta["source_id"]==request["source_id"] and meta["stream_index"]==request["stream_index"]
                and meta["time_base"]==str(clock.tb)==request["time_base"]
                and [meta["width"],meta["height"]]==request["display_size"],"Wrong parent 01 source")
        require(all(isinstance(expected.get(k),str) and re.fullmatch("[0-9a-f]{64}",expected[k])
                    for k in ("index_digest","result_digest","pixel_digest"))
                and digest(result)==expected["result_digest"],"Missing or stale source receipt")
        require(result["cuts"]==sorted(set(result["cuts"]))==[e["frame"] for e in result["boundaries"]]
                and all(integer(b) and self.first<b<self.stop for b in result["cuts"]),
                "Inconsistent primary cut list")
        if transitions is not None:
            require(transitions["schema_version"]=="draft-02.1" and
                    transitions["source_range"]==[self.first,self.stop] and
                    all(transitions[k]==meta[k] for k in ("source_id","stream_index","time_base"))
                    and transitions.get("selection")==result["selection"]
                    and all(transitions["source_versions"].get(k)==result["versions"][k]
                            for k in ("engine","algorithm","implementation"))
                    and all(transitions[k]==expected[k] for k in ("index_digest","result_digest","pixel_digest")),
                    "Global transition report has no matching co-issued receipt")
        self._cuts=set(result["cuts"])|set((self.parent or {}).get("break_frames",[]))
        self._frames=list(ranges((self.parent or {}).get("exclude_frames",[]),self.first,self.stop))
        self._tails=list(ranges((self.parent or {}).get("exclude_pair_end_frames",[]),self.first,self.stop))
        self._tails.extend((s,e+1) for s,e in self._frames)
        self._tails.extend((b,b+1) for b in self._cuts)
        self._reset={e for _,e in self._frames}|self._cuts

    def _rebase(self,k,local,why,row,blocked):
        # Coordinates already use ROI edges. At a seam, only compose the
        # measured H(prev→now) into the verified, persistent anchor. Do not
        # treat the new window's anchor as the old scene's origin.
        old=self._anchor
        self._anchor=None
        if (blocked and k in self._reset and row and row.get("reliable") is True
                and not any(s<=k<e for s,e in self._frames)):
            # A verified exit frame defines a new coordinate origin, not
            # a measured displacement across the excluded interval.
            self._anchor=(k,np.eye(3),np.eye(3))
            return self._anchor,None
        if (local is None and why=="invalid_anchor_or_transition" and old is not None
                and row and row.get("reliable") and row.get("background_transform") is not None and not blocked):
            # Local 03 did not see a complete transition. Only the independently
            # verified one-step H after the reset may be carried forward.
            step=matrix(row["background_transform"])
            if step is not None:
                candidate=matrix(step@old[1])
                if candidate is not None:
                    self._anchor=(old[0],candidate,np.linalg.inv(candidate))
                    return self._anchor,None
        if local is None:
            return None,why
        if blocked:
            if local[0]!=k:
                return None,"unverified_reset"
            self._anchor=local
        elif old is not None and row.get("background_transform") is not None:
            combined=matrix(np.asarray(row["background_transform"])@old[1])
            if combined is None:
                return None,"ill_conditioned_anchor"
            self._anchor=(old[0],combined,np.linalg.inv(combined))
        elif local[0]==k or local[0]==k-1 or k==self.first:
            self._anchor=local
        else:
            return None,"missing_anchor_overlap"
        return self._anchor,None

    def push(self,window):
        """A failed push poisons the stream so a partial result cannot be certified."""
        require(not self.terminal,"Closed or failed stream")
        try:
            return self._push(window)
        except BaseException:
            self.terminal=True
            raise

    def _push(self,w):
        check_cancel(self.cancel,"motion04")
        a,b,r=w["transitions"],w["camera"],w["result"]
        start,end=w["core"]
        require(integer(start) and integer(end) and self.cursor==start<end<=self.stop,
                "Core is missing, duplicated or out of order")
        sel=w["selection"]
        lo,hi=sel.frames.start,sel.frames.end
        require(self.first<=lo<=start<end<=hi<=self.stop and hi-lo<=192 and
                (start==self.first or lo<start),"Invalid overlap, core or window size")
        require(r["selection"]==sel.to_dict() and r["versions"]==self.source["versions"]
                and r["sha256"]==self.source["sha256"] and r["media"]==self.source["media"]
                and r["timeline"]==self.source["timeline"]
                and r["cuts"]==[k for k in self.source["cuts"] if lo<k<hi],
                "Window is not a projection of the parent source")
        clock=w.get("clock",self.clock)
        from itertools import islice
        refs=list(islice(w["refs"],193))
        pairs=list(islice(w["pixels"],193))
        require(len(refs)==len(pairs)==hi-lo and
                all(k==lo+j and not im.flags.writeable and refs[j]==clock.ref(k,sel)
                    for j,(k,im) in enumerate(pairs)),"Malformed or mutable input window")
        parent_refs=[self.clock.ref(k,self.selection) for k in range(lo,hi)]
        for local,parent in zip(refs,parent_refs,strict=True):
            require(digest({**local,"clip_frame":parent["clip_frame"],"clip_ms":parent["clip_ms"]})
                    ==digest(parent),"Window timestamp mismatch")
        if digest(r)!=self.expected["result_digest"]:
            link=r.get("window_parent",{})
            require(link.get("parent_result_digest")==self.expected["result_digest"] and
                    link.get("parent_index_slice_digest")==digest(parent_refs)
                    and link.get("selection")==self.source["selection"],"Unbound local selection")
        proof=w["binding"]
        require(bind(r,refs,pairs,a,b,proof["producer_files"])==proof,"Changed producer input")
        revision=(_signature(a),_signature(b),digest(proof["producer_files"]))
        if self.parent is not None:
            require(a["algorithm_version"]==self.parent["algorithm_version"] and
                    a["implementation_sha256"]==self.parent["implementation_sha256"],
                    "Global and window mask revisions differ")
        require(all(isinstance(k,str) and k for group in revision[:2] for k in group)
                and self._revision in (None,revision),"Changed or unverified producer")
        self._revision=revision
        # Retain only a bounded ring of identities. Even unused right context
        # must agree if another window later claims it.
        duplicates=0
        for j,(k,im) in enumerate(pairs):
            prefix=f"{k}:{im.shape}:{im.dtype}:".encode()
            body=im.tobytes()
            h=sha256(prefix+body).hexdigest()
            if k in self._recent:
                require(self._recent[k]==h,"Changed overlap pixels")
                duplicates+=1
            self._recent[k]=h
            if start<=k<end:
                self._raster.update(prefix)
                self._raster.update(body)
                if k!=self.first:
                    self._index.update(b",")
                self._index.update(_native(parent_refs[j]))
        self._recent={k:v for k,v in self._recent.items() if k>=end-192}
        self._state.update(selection=self.selection,owned_start=start,owned_end=end,
            cuts=self._cuts,rebase=self._rebase,
            masks={"frames":self._frames,"tails":self._tails,"parent":self.parent,"local":a})
        local=analyze(iter(pairs),clock,sel,self.request,transitions=a,camera=b,
                      binding=proof,cancel=self.cancel,_carry=self._state)
        core_rows=local["frames"]
        require(len(core_rows)==end-start,"Incomplete core")
        for i,row in enumerate(core_rows,start):
            require(row["source_frame"]==i,"Changed ownership")
            row.update(parent_refs[i-lo])
        receipt=dict(core=[start,end],context=[lo,hi],parent=self.expected["result_digest"],
                     version=VERSION,local_binding=proof["binding_digest"],previous=self._chain,
                     frames_digest=digest(core_rows),events_digest=digest(local["events"]))
        self._counts["windows"]+=1
        self._counts["received_frames"]+=hi-lo
        self._counts["owned_frames"]+=end-start
        self._counts["duplicate_frames"]+=duplicates
        self.cursor=end
        self._summary={k:v for k,v in local.items() if k not in ("frames","events")}
        if self.collect:
            self._output.extend(core_rows)
            self._events.extend(local["events"])
            self._receipts.append(receipt)
        state=[dict(track_id=t.identity,
                    last_position=t.last_position if not t.ended and t.missing_since is None and not t.interruption
                                  and not t.identity_ambiguous else None,
                    identity_ambiguous=t.identity_ambiguous,
                    status=("ended" if t.ended else "suspended" if t.interruption else
                            "lost" if t.missing_since is not None else "ambiguous" if t.identity_ambiguous
                            else "active" if t.seen else "unseen"))
               for t in self._state["objects"]]
        receipt["state_digest"]=digest(state)
        self._chain=digest(receipt)
        return dict(schema_version="c04.core.1",status="pending_global_check",
                    receipt=deepcopy(receipt),frames=deepcopy(core_rows),
                    events=deepcopy(local["events"]),state=state)

    def finish(self):
        require(not self.terminal,"Stream closed")
        self.terminal=True
        check_cancel(self.cancel,"motion04")
        require(self.cursor==self.stop and self._counts["owned_frames"]==self.stop-self.first,
                "Incomplete stream")
        self._index.update(b"]")
        require(self._index.hexdigest()==self.expected["index_digest"] and
                self._raster.hexdigest()==self.expected["pixel_digest"],"Unverified global pixels or clock")
        require(self._state_pin==digest([self.source,self.request,self.expected,self.parent])
                and digest(self.source)==self.expected["result_digest"] and
                self.selection.to_dict()==self.source["selection"],"Changed source")
        proof=dict(schema_version="c04.continuity.1",chain_digest=self._chain,expected=self.expected,
                   mask_digest=digest(self.parent),request_digest=digest(self.request),
                   versions=self._revision,counts=self._counts)
        summary=dict(self._summary,**{k:self.expected[k] for k in
                    ("result_digest","pixel_digest","index_digest")})
        summary.update(selection=self.selection.to_dict(),start_frame=self.first,
                       end_frame_exclusive=self.stop,continuity=proof,binding_digest=digest(proof),
                       input_digest=digest([self.request,self.expected,self._chain]),
                       evidence_status="bound",windowed=True)
        if self.collect:
            summary.update(frames=self._output,events=_merged(self._events),window_receipts=self._receipts)
        else:
            summary.update(schema_version="c04.stream.receipt.1",status="complete")
        return summary
