"""Editable single-patch timeline, not an executable script or a video editor."""
import hashlib
import math
import numpy as np
import cv2
from engine.common.serialization import digest
from f09_product.contracts import require,identifier,integer,tick
from vendor11.openmotion import bezier_progress
from . import SCHEMA,VERSION

AXES=("x","y","width","height")
KEYS=("source_id","stream_index","time_base","display_size","start_frame","end_frame_exclusive",
      "selection","source_version","index_digest","binding_digest","pixel_digest","result_digest",
      "source_versions","evidence_status")


def layer_id(page,layer_id,track_id):
    hits=[r for r in page["layers"] if r["id"]==layer_id]
    require(len(hits)==1 and identifier(track_id) and identifier(page["page_id"])
            and hits[0].get("source_crop_sha256"),"LAYER_ID")
    r=hits[0]
    return dict(source_id=page["source_id"],page_id=page["page_id"],layer_id=layer_id,
                crop_sha256=r["source_crop_sha256"],track_id=track_id,
                box_xyxy=r["box_xyxy"],pixel_digest=page["pixel_digest"])


def crop(page,image,identity):
    require(identity==layer_id(page,identity["layer_id"],identity["track_id"]),"WRONG_PAGE_OR_LAYER")
    h,w=image.shape[:2]
    require(image.shape==(h,w,3) and image.dtype==np.uint8 and
            (w,h)==(page["display_width"],page["display_height"]),"LAYER_IMAGE")
    require(hashlib.sha256(f"{w}x{h}:bgr8:".encode()+image.tobytes()).hexdigest()==identity["pixel_digest"],
            "CHANGED_PAGE")
    x,y,r,b=identity["box_xyxy"]
    require(all(integer(v) for v in (x,y,r,b)) and x<r<=w and y<b<=h,"CROP_RANGE")
    patch=image[y:b,x:r]
    require(hashlib.sha256(patch.tobytes()).hexdigest()==identity["crop_sha256"],"CHANGED_CROP")
    return patch.copy()


def compile_channel(channel,motion,track,axis,space):
    from easing05.fit import samples
    require(channel["schema_version"]=="1.0" and channel["input_digest"]==digest(motion)
            and channel["track_id"]==track and channel["property"]==axis
            and channel["space"]==space and channel["input_algorithm"]==motion["algorithm_version"]
            and all(channel[k]==motion[k] for k in KEYS),"WRONG_CURVE")
    raw=channel["raw"]
    require(digest(raw)==digest(list(samples(motion,track,axis,space))),"CHANGED_OBSERVATION")
    start=motion["start_frame"]
    occupied=set()
    compiled=[]
    for seg in channel["segments"]:
        a,b=seg["start_frame"],seg["end_frame_exclusive"]
        keys=seg["keyframes"]
        require(integer(a) and integer(b) and start<=a<b<=start+len(raw) and
                (not compiled or compiled[-1]["end_frame_exclusive"]<=a),"SEGMENT_ORDER")
        require(keys and keys[0]["source_frame"]==a and keys[-1]["source_frame"] in (b-1,b)
                and keys[-1]["source_frame"]<start+len(raw),"KEYFRAME_RANGE")
        for key in keys:
            row=raw[key["source_frame"]-start]
            require(all(key[k]==row[k] for k in ("source_frame","pts","value")),"KEYFRAME_BINDING")
        for i in range(a,keys[-1]["source_frame"]+1):
            r=raw[i-start]
            require(not r["unavailable_reason"] and (i==a or not r["break_before"])
                    and seg["anchor_frame"]==r["anchor_frame"],"CROSS_GAP")
        occupied.update(range(a,b))
        encoded=[dict(k) for k in keys]
        if seg["kind"]=="raw":
            encoded=[{k:row[k] for k in ("source_frame","pts","value")} for row in raw[a-start:b-start]]
        compiled.append(dict(start_frame=a,end_frame_exclusive=b,kind=seg["kind"],
            anchor_frame=seg["anchor_frame"],params=dict(seg["params"]),keyframes=encoded,
            fit_status=seg["fit_status"],reason=seg.get("reason")))
    require(occupied=={r["source_frame"] for r in raw if not r["unavailable_reason"]},"COVERAGE_CHANGED")
    return {"segments":compiled,"curve_digest":digest(channel),"algorithm_version":channel["algorithm_version"]}


def compile_clip(motion,curves,asset,space,*,patch_opacity=None,camera=None):
    require(space in ("screen","stabilized") and sorted(curves)==sorted(AXES),"AXES_REQUIRED")
    require(motion.get("evidence_status") in ("bound","synthetic_numeric") and
            all(motion.get(k) for k in ("index_digest","binding_digest","result_digest","pixel_digest")),
            "MISSING_RECEIPT")
    require(patch_opacity is None or type(patch_opacity) in (int,float) and 0<=patch_opacity<=1,
            "OPACITY_RANGE")
    require((camera is not None)==(space=="stabilized"),"CAMERA_REQUIRED_ONLY_FOR_STABILIZED")
    track=asset["track_id"]
    channels={axis:compile_channel(doc,motion,track,axis,space) for axis,doc in curves.items()}
    clock=[]
    for row in motion["frames"]:
        clock.append({k:row[k] for k in ("source_frame","pts","effective_pts","timestamp_source","time_base")})
    keys=("source_frame","clip_frame","pts","best_effort","effective_pts","duration_ticks",
          "time_base","source_ms","clip_ms","key_frame","timestamp_source")
    refs=[{k:r[k] for k in keys} for r in motion["frames"]]
    require(clock and motion["index_digest"]==digest(refs) and
            all(r["clip_frame"]==j and r["source_frame"]==motion["start_frame"]+j
                and r["time_base"]==motion["time_base"] for j,r in enumerate(refs)),
            "INVALID_CLOCK")
    gaps=[]
    for j,ref in enumerate(clock):
        reasons=sorted({doc["raw"][j]["unavailable_reason"] for doc in curves.values()
                        if doc["raw"][j]["unavailable_reason"]})
        if reasons:
            gaps.append(dict(source_frame=ref["source_frame"],reasons=reasons))
    program=dict(schema_version=SCHEMA,algorithm_version=VERSION,**{k:motion[k] for k in KEYS},
                input_algorithm=motion["algorithm_version"],input_digest=digest(motion),
                camera_digest=digest(camera) if camera is not None else None,
                channels=channels,layer=asset,space=space,clock=clock,gaps=gaps,
                patch_opacity=patch_opacity,opacity_origin="declared" if patch_opacity is not None else "unknown",
                coordinate_space="display_pixels_xywh",axis_convention="x_right_y_down_clockwise_positive")
    program["provenance_digest"]=timeline_digest(program)
    return program


def timeline_digest(program):
    # Permit edits to values and ease parameters only. The unedited C05
    # receipts, ownership intervals, pivots and anchor changes stay bound.
    timeline={}
    for axis,c in program["channels"].items():
        segments=[]
        for s in c["segments"]:
            samples=[(p["source_frame"],p["pts"]) for p in s["keyframes"]]
            segments.append([s["start_frame"],s["end_frame_exclusive"],s["anchor_frame"],
                             s["kind"],s["fit_status"],s["reason"],samples])
        timeline[axis]=[c["algorithm_version"],c["curve_digest"],segments]
    return digest([program["layer"],program["clock"],program["gaps"],program["space"],
                   program["camera_digest"],program["opacity_origin"],program["patch_opacity"],
                   {k:program[k] for k in KEYS},program["input_digest"],timeline])


def evaluate_channel(program,axis):
    from easing05.models import evaluate
    times=program["clock"]
    offset=program["start_frame"]
    result=[None]*len(times)
    for seg in program["channels"][axis]["segments"]:
        a,b=seg["start_frame"]-offset,seg["end_frame_exclusive"]-offset
        require(0<=a<b<=len(times) and all(r is None for r in result[a:b]),"OVERLAP")
        keys=seg["keyframes"]
        require(keys and keys[0]["source_frame"]==a+offset and
                keys[-1]["source_frame"] in (b-1+offset,b+offset),"KEYFRAME_RANGE")
        for key in keys:
            i=key["source_frame"]-offset
            require(a<=i<len(times) and key["pts"]==times[i]["pts"]
                    and type(key["pts"])==type(times[i]["pts"]),"EDITED_PTS")
        if seg["kind"]=="raw":
            require(len(keys)==b-a and all(k["pts"]==times[a+j]["pts"] and
                    k["source_frame"]==a+j+offset for j,k in enumerate(keys)),"BAD_RAW")
            seq=[k["value"] for k in keys]
        elif seg["kind"]=="hold":
            seq=[keys[0]["value"]]*(b-a)
        else:
            t0,t1=tick(keys[0]["pts"]),tick(keys[-1]["pts"])
            require(t0 is not None and t1 is not None and t1>t0,"BAD_DURATION")
            u=np.array([(tick(r["pts"])-t0)/(t1-t0) for r in times[a:b]])
            require(np.all((0<=u)&(u<=1)),"KEYFRAME_CLOCK")
            if seg["kind"]=="cubic_bezier":
                y=bezier_progress(u,**{k:seg["params"][k] for k in ("x1","y1","x2","y2")})
            else:
                y=evaluate(seg["kind"],seg["params"],u)
            seq=(keys[0]["value"]+(keys[-1]["value"]-keys[0]["value"])*y).tolist()
        require(all(type(v) in (int,float) and math.isfinite(v) for v in seq),"BAD_VALUE")
        result[a:b]=[dict(value=v,kind=seg["kind"],anchor=seg.get("anchor_frame")) for v in seq]
    return result


def positions(program):
    tracks={k:evaluate_channel(program,k) for k in AXES}
    omitted={g["source_frame"] for g in program["gaps"]}
    out=[]
    for i,r in enumerate(program["clock"]):
        points={key:track[i] for key,track in tracks.items()}
        if None in points.values() or r["source_frame"] in omitted:
            out.append(None)
            continue
        anchors={v["anchor"] for v in points.values()}
        require(len(anchors)==1 and (program["space"]=="screen" or None not in anchors),"ANCHOR_CONFLICT")
        state={k:point["value"] for k,point in points.items()}
        require(min(state["width"],state["height"])>0,"NONPOSITIVE_SIZE")
        out.append(dict(**state,anchor_frame=anchors.pop(),
                        fallback=any(v["kind"]=="raw" for v in points.values())))
    return out


class Offscreen:
    """Sample a single opaque or explicitly alpha-controlled rectangular crop at a reference PTS."""
    def __init__(self,program,page,image,camera=None):
        alpha=program.get("patch_opacity")
        require(alpha is None or (program["opacity_origin"]=="declared" and
                type(alpha) in (int,float) and 0<=alpha<=1),"OPACITY_RANGE")
        require(program.get("schema_version")==SCHEMA and program["provenance_digest"]==
                timeline_digest(program),"TIMELINE_BINDING")
        from copy import deepcopy
        self.program=deepcopy(program)
        self.patch=crop(page,image,program["layer"])
        self.points=positions(program)
        self.camera={}
        if program["space"]=="stabilized":
            require(camera is not None and program.get("camera_digest")==digest(camera)
                    and camera["matrix_convention"]=="column_previous_to_current_anchor_to_current"
                    and all(camera[k]==program[k] for k in
                    ("source_id","stream_index","time_base","index_digest","result_digest","pixel_digest")),
                    "UNBOUND_CAMERA")
            self.camera={s["source_frame"]:deepcopy(s) for s in camera["steps"]}
            require(len(self.camera)==len(program["clock"])==len(camera["steps"]),"CAMERA_LENGTH")
        self.width,self.height=program["display_size"]
        require(all(integer(x) and x>0 for x in (self.width,self.height)) and
                self.width*self.height<=2_500_000,"PILOT_LIMIT")

    def at(self,source_frame,pts,background=None):
        doc=self.program
        require(integer(source_frame) and doc["start_frame"]<=source_frame<doc["end_frame_exclusive"],"FRAME")
        j=source_frame-doc["start_frame"]
        ref=doc["clock"][j]
        require(ref["source_frame"]==source_frame and ref["pts"]==pts and type(ref["pts"])==type(pts),
                "WRONG_PTS")
        state=self.points[j]
        if state is None or doc["patch_opacity"] is None:
            return None
        return self._draw(state,source_frame,pts,background)

    def _draw(self,state,source_frame,pts,background):
        doc=self.program
        h,w=self.patch.shape[:2]
        sx,sy=state["width"]/w,state["height"]/h
        # ROI edges are continuous; OpenCV uses integer pixel centres.
        m=np.array([[sx,0,state["x"]-.5-sx*(w-1)/2],
                    [0,sy,state["y"]-.5-sy*(h-1)/2],[0,0,1.]])
        if doc["space"]=="stabilized":
            step=self.camera[source_frame]
            require(step["pts"]==pts,"CAMERA_CLOCK")
            if (step["status"]=="unknown" or step["anchor_frame"]!=state["anchor_frame"]
                    or step["cumulative_transform"] is None):
                return None
            cm=np.asarray(step["cumulative_transform"],float)
            require(cm.shape==(3,3) and np.isfinite(cm).all(),"INVALID_TRANSFORM")
            m=cm@m
        def warp(data):
            return cv2.warpPerspective(data,m,(self.width,self.height),flags=cv2.INTER_NEAREST)
        fg=warp(self.patch)
        alpha=warp(np.full((h,w),255,np.uint8))
        if not alpha.any():
            return None
        if background is None:
            return np.dstack((fg,np.rint(alpha*doc["patch_opacity"]).astype(np.uint8)))
        require(background.shape==fg.shape and background.dtype==np.uint8,"BACKGROUND_SIZE")
        a=alpha[:,:,None].astype(np.float32)*(doc["patch_opacity"]/255)
        return np.rint(background*(1-a)+fg*a).astype(np.uint8)
