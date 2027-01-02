"""Module 01 records and draft-02.1 exclusion semantics."""
from __future__ import annotations

from bisect import bisect_right
from fractions import Fraction
import json
import math
from pathlib import Path
import re

from engine.common.serialization import wire_tick,digest
from engine.common.versions import implementation_id


def require(ok, message):
    if not ok:
        raise ValueError(message)


def integer(value):
    if type(value) is int:
        return value
    require(type(value) is str and re.fullmatch(r"-?[0-9]+", value), "Expected integer tick")
    return int(value)


def frame_number(x):
    require(type(x) is int and x >= 0, "Invalid display frame")
    return x


def read_rows(path):
    with Path(path).open(encoding="utf-8-sig") as stream:
        for line in stream:
            yield json.loads(line)


class Ranges:
    """Sorted union of integer half-open ranges. No allocation per excluded frame."""

    def __init__(self, spans):
        self.spans = []
        for a, b in sorted((a,b) for a,b in spans):
            require(a <= b, "Backwards span")
            if a == b:
                continue
            if self.spans and a <= self.spans[-1][1]:
                self.spans[-1][1] = max(b, self.spans[-1][1])
            else:
                self.spans.append([a,b])
        self.starts = [p[0] for p in self.spans]

    def overlaps(self, a, b):
        i = bisect_right(self.starts,b-1)-1
        return a < b and i >= 0 and self.spans[i][1] > a

    def covers(self,a,b):
        i = bisect_right(self.starts,a)-1
        return a>=b or (i>=0 and self.spans[i][1]>=b)


def strict_masks(intervals,lo,stop):
    require(isinstance(intervals,list),"Invalid top-level exclusions")
    for pair in intervals:
        require(isinstance(pair,list) and len(pair)==2 and
                lo <= frame_number(pair[0]) < frame_number(pair[1]) <= stop,
                "Invalid exclusion bounds")
    return Ranges(intervals)


def ranges(value):
    if value is None or value == []:
        return []
    if isinstance(value, dict):
        value = [value["start_frame"], value["end_frame_exclusive"]]
    require(isinstance(value,list), "Expected half-open interval(s)")
    if len(value) == 2 and all(type(v) is int for v in value):
        a, b = map(frame_number,value)
        require(a <= b, "Reversed exclusion")
        return [(a,b)]
    require(all(isinstance(v,(list,dict)) for v in value), "Ambiguous exclusion")
    return [span for block in value for span in ranges(block)]


class Inputs:
    def __init__(self, result, transitions):
        m = result["media"]
        self.source = m["source_id"]
        self.stream = frame_number(m["stream_index"])
        self.base = m["time_base"]
        require(result["status"] == "ok" and result["frame_exact"] is True
                and type(self.source) is str and self.source and result["sha256"] == self.source,
                "Invalid module 01 identity or frame alignment")
        versions=result["versions"]
        require(versions["engine"]=="0.1.3" and versions["algorithm"]=="01.15"
                and versions["implementation"]==implementation_id()
                and versions.get("schema","1.0")=="1.0","Expected module 01 baseline 0.1.3/01.15")
        require(re.fullmatch("[1-9][0-9]*/[1-9][0-9]*",self.base), "Invalid time base")
        self.unit = Fraction(self.base)
        self.origin_us = integer(result["timeline"]["origin_us"])
        require(Fraction(result["timeline"]["time_base"]) == self.unit, "Wrong timeline")
        self.size = (frame_number(m["width"]), frame_number(m["height"]))
        require(min(self.size) > 0,"Empty picture")
        sel = result["selection"]
        self.start, self.end = frame_number(sel["start_frame"]), frame_number(sel["end_frame"])
        require(self.end<=frame_number(result["timeline"]["frames"]),"Selection exceeds timeline")
        self.shots = result["shots"]
        pos = self.start
        cuts = set()
        ids = set()
        for shot in self.shots:
            a, b = frame_number(shot["start_frame"]), frame_number(shot["end_frame"])
            require(pos == a < b and shot["shot_id"] not in ids, "Invalid shot coverage or identifier")
            ids.add(shot["shot_id"])
            if pos != self.start:
                cuts.add(pos)
            pos = b
        require(pos == self.end > self.start and result["cuts"] == sorted(cuts), "Shot/cut mismatch")
        self.cuts=frozenset(cuts)
        frames = []
        tails = [(b,b+1) for b in cuts]
        self.mask_identity = "absent"
        self.mask_policy = "cuts_only"
        self.mask_warnings = []
        self.expected_digests={}
        self.analysis_size=None
        self.anchor_ticks = {}
        if transitions is not None:
            require(transitions["schema_version"] == "draft-02.1", "Unexpected transition schema")
            keys = {"source_id":self.source,"stream_index":self.stream,"time_base":self.base}
            for key,v in keys.items():
                if key in transitions:
                    require(type(transitions[key]) is type(v) and transitions[key] == v,
                            "Mismatched transition " + key)
            require(isinstance(transitions["transitions"],list), "Missing transition events")
            source_range = transitions.get("source_range")
            if "source_range" in transitions:
                require(isinstance(source_range,list) and len(source_range)==2 and
                        list(map(frame_number,source_range))==[self.start,self.end],
                        "Mismatched transition source_range")
            prior=transitions.get("source_versions")
            if "source_versions" in transitions:
                require(isinstance(prior,dict) and all(
                    field in versions and versions[field]==value for field,value in prior.items()),
                    "Mismatched transition source_versions")
            if "exclude_frames" in transitions or "exclude_pair_end_frames" in transitions:
                require("exclude_frames" in transitions and "exclude_pair_end_frames" in transitions,
                        "Incomplete top-level masks")
                require(keys.keys()<=transitions.keys() and source_range is not None
                        and isinstance(prior,dict) and {"engine","algorithm","implementation"}<=prior.keys(),
                        "Missing transition identity")
                self.frames=strict_masks(transitions["exclude_frames"],self.start,self.end)
                top=strict_masks(transitions["exclude_pair_end_frames"],self.start+1,self.end)
                for a,b in self.frames.spans:
                    require(top.covers(max(a,self.start+1),min(b+1,self.end)),
                            "Exposed transition frame")
                # Only A's top-level exclusions and 01's cuts are authoritative.
                # Neither a discovery nor an external hint is a committed cut.
                self.tails=Ranges(top.spans+tails)
                self.mask_policy="top_level_and_01"
                if "selection" in transitions:
                    require(digest(transitions["selection"])==digest(sel),"Mismatched transition selection")
                if "display_size_wh" in transitions:
                    require(transitions["display_size_wh"]==list(self.size),"Wrong transition display size")
                if "analysis_size_wh" in transitions:
                    self.analysis_size=transitions["analysis_size_wh"]
                    require(isinstance(self.analysis_size,list) and len(self.analysis_size)==2 and
                            all(type(x) is int and x>0 for x in self.analysis_size),
                            "Wrong transition analysis size")
                for field in ("index_digest","pixel_digest","result_digest"):
                    if field in transitions:
                        val=transitions[field]
                        require(isinstance(val,str) and re.fullmatch("[0-9a-f]{64}",val),
                                "Invalid "+field)
                        self.expected_digests[field]=val
                if "result_digest" in self.expected_digests:
                    require(digest(result)==self.expected_digests["result_digest"],"Different 01 result")
                if len(self.expected_digests)!=3:
                    self.mask_warnings.append("missing_input_digest")
                if ("implementation_sha256" not in transitions or
                    "selection" not in transitions or self.analysis_size is None or
                    "display_size_wh" not in transitions or "schema" not in prior):
                    self.mask_warnings.append("incomplete_transition_metadata")
                if "implementation_sha256" in transitions:
                    signature=transitions["implementation_sha256"]
                    require(isinstance(signature,str) and re.fullmatch("[a-f0-9]{64}",signature),
                            "Invalid transition implementation")
                evidence=transitions.get("input_evidence")
                if evidence is not None:
                    require(isinstance(evidence,dict) and evidence.get("status") in
                            ("observed_unbound","verified_input_receipt"),"Unsupported input evidence")
                    if evidence.get("missing"):
                        self.mask_warnings.append("incomplete_01_metadata")
                if any(not top.covers(c,c+1) for c in cuts):
                    self.mask_warnings.append("restored_01_cut")
                if "break_frames" in transitions:
                    require(isinstance(transitions["break_frames"],list) and
                            list(map(frame_number,transitions["break_frames"]))==sorted(cuts),
                            "Inconsistent 01 break_frames")
                if not isinstance(transitions.get("algorithm_version"),str) or not transitions["algorithm_version"]:
                    self.mask_warnings.append("missing_transition_algorithm")
                coordinates = transitions.get("coordinates")
                if coordinates is not None:
                    require(all(coordinates.get(k)==v for k,v in
                        (("space","display_pixels"),("x","right"),("y","down"),("rotation","clockwise"))),
                        "Incompatible transition axes")
                    roi=coordinates.get("roi_xywh")
                    if roi is not None:
                        require(isinstance(roi,list) and len(roi)==4 and
                                all(type(v) is int and v>=0 for v in roi)
                                and 0<roi[2]<=self.size[0]-roi[0] and 0<roi[3]<=self.size[1]-roi[1],
                                "Invalid transition ROI")
                for lane in ("transitions","discovery_candidates","rejected_candidates"):
                    for event in transitions.get(lane,[]):
                        for stamp in event.get("anchors",{}).values():
                            self._register(stamp)
                for stamp in transitions.get("time_anomalies",[]):
                    self._register(stamp)
                self.mask_identity="unverified" if self.mask_warnings else "bound"
                return
            require(not any(k in transitions for k in
                    ("source_range","source_versions","algorithm_version","rejected_candidates",
                     "discovery_candidates","break_frames")),"Missing top-level masks")
            self.mask_identity = "legacy_unverified"
            self.mask_policy = "legacy_events_and_01"
            self.mask_warnings.append("legacy_cannot_represent_all_exclusions")
            for event in transitions["transitions"]:
                if event.get("origin") not in (None,"01"):
                    continue
                boundaries = event["boundary_frames"]
                require(isinstance(boundaries,list), "Expected list of boundary frames")
                tails.extend((frame_number(b),b+1) for b in boundaries)
                s,e = event["start_frame"],event["end_frame_exclusive"]
                hard = event.get("type",event.get("kind")) in ("cut","hard","hard_cut")
                if hard or (s is None and e is None):
                    require(boundaries, "Missing hard boundary")
                    if s is not None or e is not None:
                        require(frame_number(s) <= frame_number(e), "Invalid cut span")
                else:
                    require(frame_number(s) <= frame_number(e), "Invalid gradual span")
                    if s < e:
                        frames.append((s,e))
                    else:
                        require(boundaries, "Empty transition")
                frames.extend(ranges(event.get("exclude_frames")))
                tails.extend(ranges(event.get("exclude_pair_end_frames")))
        self.frames = Ranges(frames)
        self.tails = Ranges(tails + [(s,e+1) for s,e in self.frames.spans])

    def verify_inputs(self,observed):
        for key,expected in self.expected_digests.items():
            require(observed[key]==expected,"Different "+key)
        if self.mask_identity=="bound":
            return "matching_input_digests"
        return self.mask_identity

    def _register(self,stamp):
        k=frame_number(stamp["source_frame"])
        require(self.start<=k<self.end,"Transition anchor out of range")
        info=(None if stamp["pts"] is None else integer(stamp["pts"]),
              integer(stamp["effective_pts"]),stamp["timestamp_source"])
        require(self.anchor_ticks.setdefault(k,info)==info,"Conflicting transition anchors")

    def blocked(self, left, right):
        require(self.start <= left < right < self.end, "Invalid pair")
        return self.tails.overlaps(left+1, right+1)

    def stamp(self, row, expected):
        require(frame_number(row["source_frame"]) == expected
                and frame_number(row["clip_frame"]) == expected-self.start
                and row["time_base"] == self.base, "Frame order, crop or time base mismatch")
        actual = integer(row["pts"]) if row["pts"] is not None else None
        tick = integer(row["effective_pts"])
        kind = row["timestamp_source"]
        if expected in self.anchor_ticks:
            require(self.anchor_ticks[expected]==(actual,tick,kind),"Transition anchor clock mismatch")
        if actual is not None:
            require(kind == "pts" and tick == actual, "Inconsistent PTS")
        elif kind == "best_effort":
            require(tick == integer(row["best_effort"]), "Inconsistent best effort tick")
        else:
            require(kind == "previous_duration" and row.get("best_effort") is None,
                    "Missing clock provenance")
        clip_ms = row["clip_ms"]
        require(type(clip_ms) in (int,float) and math.isfinite(clip_ms),"Invalid clip time")
        return dict(source_frame=expected, clip_frame=row["clip_frame"], pts=wire_tick(actual),
                    effective_pts=wire_tick(tick), timestamp_source=kind,
                    source_ms=float((tick*self.unit*1000000-self.origin_us)/1000),
                    clip_ms=clip_ms), tick
