"""Strict adapter for the existing 01 numeric clock. No media access."""
from dataclasses import dataclass
from fractions import Fraction
from itertools import islice
from hashlib import sha256
import math
import re
from pathlib import Path
from functools import lru_cache

import cv2
import numpy as np
from engine.common.serialization import digest, wire_tick

PIN = "c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8"
SCHEMA = "draft-02.1"
ALGO = "02.0.4.1-lab"
UPSTREAM = "fc2879f92e7392311aa312bbba2fe5c1a7c30362"
MAX_WINDOW = 192


@lru_cache(maxsize=1)
def implementation():
    here=Path(__file__).resolve().parent
    return digest({p.name:sha256(p.read_bytes()).hexdigest() for p in sorted(here.glob("*.py"))})


def require(ok, code):
    if not ok:
        raise ValueError(code)


def tick(value):
    if isinstance(value, str):
        require(re.fullmatch(r"-?[0-9]{1,40}", value), "INVALID_TICK")
        return int(value)
    require(type(value) is int and abs(value) < 10**40, "INVALID_TICK")
    return value


@dataclass(frozen=True)
class Sample:
    pts: int | None
    effective: int
    source: str
    source_ms: float
    clip_ms: float
    bgr: np.ndarray
    gray: np.ndarray


class Window:
    """Bounded vertical slice. Index in memory is local, all interchange frames global."""

    def __init__(self, result, refs, pixels, binding=None):
        v = result["versions"]
        require(result["status"] == "ok" and result["frame_exact"] is True, "INVALID_01_RESULT")
        require((v["engine"], v["algorithm"], v["implementation"]) ==
                ("0.1.3", "01.15", PIN), "UNVERIFIED_01_VERSION")
        require(v.get("schema","1.0")=="1.0","SOURCE_SCHEMA")
        self.versions = {k:v[k] for k in ("engine","algorithm","implementation","schema") if k in v}
        self.source_id = result["sha256"]
        require(re.fullmatch("[a-f0-9]{64}", self.source_id), "SOURCE_ID")
        media = result["media"]
        require(media.get("source_id",self.source_id)==self.source_id,"MEDIA_SOURCE")
        self.incomplete=[name for name in ("source_id","time_base") if name not in media]
        if "schema" not in v:
            self.incomplete.append("versions.schema")
        if "frame_index" not in result:
            self.incomplete.append("frame_index")
        else:
            require(result["frame_index"]=="frame_index.jsonl","FRAME_INDEX")
        if "schema" in v or binding is not None:
            require(not self.incomplete,"INCOMPLETE_01_SOURCE")
        width,height=media["width"],media["height"]
        require(all(type(x) is int and x>0 for x in (width,height)),"DISPLAY_SIZE")
        self.display=[width,height]
        self.stream = result["media"]["stream_index"]
        require(type(self.stream) is int and self.stream >= 0, "STREAM")
        t = result["timeline"]
        self.tb = t["time_base"]
        require(media.get("time_base",self.tb)==self.tb, "MEDIA_TIME_BASE")
        require(re.fullmatch("[1-9][0-9]{0,19}/[1-9][0-9]{0,19}", self.tb), "TIME_BASE")
        self.unit = Fraction(self.tb)
        self.origin_us = tick(t["origin_us"])
        self.first, self.stop = (result["selection"][key] for key in ("start_frame","end_frame"))
        self.selection=dict(result["selection"])
        clip_origin = result["selection"]["start_ms"]
        require(type(clip_origin) in (float,int) and math.isfinite(clip_origin),"CLIP_ORIGIN")
        require(type(self.first) is int and type(self.stop) is int and
                0 <= self.first < self.stop <= t["frames"], "INVALID_RANGE")
        n = self.stop-self.first
        require(n <= MAX_WINDOW, "WINDOW_LIMIT")
        self.frames = []
        raster=sha256()
        indices=[]
        self.result_digest=digest(result)
        self.duplicate = set()
        shape = None
        for j, (r, pair) in enumerate(islice(zip(refs, pixels, strict=True), n+1)):
            k, image = pair
            require(j < n and type(k) is int and type(r["source_frame"]) is int and
                    k == r["source_frame"] == self.first+j and type(r["clip_frame"]) is int
                    and r["clip_frame"] == j, "FRAME_ALIGNMENT")
            require(r.get("source_id",self.source_id)==self.source_id and
                    r.get("stream_index",self.stream)==self.stream,"REF_SOURCE")
            indices.append(dict(r))
            require(r["time_base"] == self.tb, "TIME_BASE_MISMATCH")
            pts = None if r["pts"] is None else tick(r["pts"])
            eff = tick(r["effective_pts"])
            src = r["timestamp_source"]
            require((src == "pts" and pts == eff) or
                    (pts is None and src == "best_effort" and eff == tick(r["best_effort"])) or
                    (pts is None and src == "previous_duration" and r["best_effort"] is None),
                    "TIMESTAMP_SOURCE")
            if j:
                prior = self.frames[-1].effective
                require(eff >= prior, "NON_MONOTONIC_CLOCK")
                if eff == prior:
                    self.duplicate.update((j-1,j))
            require(isinstance(image,np.ndarray) and image.dtype == np.uint8 and image.ndim == 3
                    and image.shape[2] == 3 and min(image.shape[:2]) >= 24
                    and max(image.shape[:2]) <= 384, "EXPECTED_DISPLAY_BGR")
            shape = shape or image.shape
            require(image.shape == shape, "GEOMETRY_CHANGED")
            raster.update(f"{k}:{image.shape}:{image.dtype}:".encode())
            raster.update(image.tobytes())
            h,w = shape[:2]
            ratio = min(1., 128/max(h,w))
            size = (max(1,round(w*ratio)), max(1,round(h*ratio)))
            require(min(size) >= 16, "EXTREME_ASPECT")
            bgr = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
            gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
            source_ms = round(float(eff*self.unit*1000 - Fraction(self.origin_us,1000)),6)
            require(r["source_ms"] == source_ms and type(r["clip_ms"]) in (int,float)
                    and math.isfinite(r["clip_ms"]) and r["clip_ms"]>=0, "CLOCK_MISMATCH")
            # 01 rounds three display fields independently to six decimal places.
            # These values are checked, never used to infer presentation indices.
            allowance = 2e-6 + sum(math.ulp(x) for x in (source_ms,clip_origin,r["clip_ms"]))
            require(abs((source_ms-clip_origin)-r["clip_ms"])<=allowance,"CLIP_CLOCK_MISMATCH")
            self.frames.append(Sample(pts,eff,src,source_ms,r["clip_ms"],bgr,gray))
        require(len(self.frames) == n, "TRUNCATED_WINDOW")
        self.shape = shape
        require(abs(shape[1]*height-shape[0]*width)<=max(width,height),"DISPLAY_ASPECT_MISMATCH")
        require(shape[1]<=width and shape[0]<=height,"DISPLAY_SIZE")
        if list(shape[1::-1])!=self.display:
            long_edge=result.get("settings",{}).get("long_edge")
            require(type(long_edge) is int and long_edge>0,"UNBOUND_ANALYSIS_SIZE")
            from engine.media._decode import _shape
            require(_shape(media,long_edge)==shape[1::-1],"ANALYSIS_SIZE")
        last=self.selection["end_ms"]
        require(type(last) in (float,int) and math.isfinite(last) and
                self.frames[-1].source_ms<=last<=t["end_ms"] and
                self.frames[0].source_ms>=clip_origin,"SELECTION_TIME")
        duration=self.selection["duration_ms"]
        require(type(duration) in (int,float) and math.isfinite(duration) and duration>=0
                and abs(last-clip_origin-duration)<=2e-6+sum(math.ulp(x) for x in (last,clip_origin,duration)),
                "SELECTION_DURATION")
        self.index_digest=digest(indices)
        self.pixel_digest=raster.hexdigest()
        self.binding_status="observed_unbound"
        if binding is not None:
            require(binding=={"result_digest":self.result_digest,"index_digest":self.index_digest,
                              "pixel_digest":self.pixel_digest},"BINDING_MISMATCH")
            self.binding_status="verified_input_receipt"
        self.gray = [r.gray for r in self.frames]
        self.seeds = {}
        for item in result["boundaries"]:
            b = item["frame"]
            require(type(b) is int and self.first < b < self.stop and
                    item["type"] in ("hard","gradual","unknown") and b not in self.seeds, "BOUNDARY")
            point = self.frames[b-self.first]
            if "pts" in item:
                require((None if item["pts"] is None else tick(item["pts"])) == point.pts, "BOUNDARY_PTS")
            self.seeds[b] = item
        require(result["cuts"] == sorted(self.seeds) == list(self.seeds), "CUTS_CHANGED")
        require(result["hard_cuts"] == [b for b,d in self.seeds.items() if d["type"]=="hard"],
                "HARD_CUTS_CHANGED")
        edges = [self.first, *self.seeds, self.stop]
        require([(r["start_frame"],r["end_frame"]) for r in result["shots"]] ==
                list(zip(edges,edges[1:])), "SHOT_SPANS")
        self.edges = edges
        self.shots = [s["shot_id"] for s in result["shots"]]
        require(all(isinstance(s,str) and s for s in self.shots) and
                len(set(self.shots))==len(self.shots),"SHOT_ID")
        require(self.result_digest==digest(result),"CHANGING_RESULT")

    def delta(self, a, b):
        return (self.frames[b].effective-self.frames[a].effective)*self.unit

    def timing(self, i):
        s = self.frames[i]
        return {"source_frame":i+self.first, "pts":wire_tick(s.pts),
                "effective_pts":wire_tick(s.effective), "timestamp_source":s.source,
                "duplicate_pts":i in self.duplicate, "source_ms":s.source_ms, "clip_ms":s.clip_ms}

    def rate_hint(self):
        # Parameter for the unmodified Rea control only. Never used for locating frames.
        gaps = [self.delta(i-1,i) for i in range(1,len(self.frames)) if self.delta(i-1,i)>0]
        return float(1/sorted(gaps)[len(gaps)//2]) if gaps else None
