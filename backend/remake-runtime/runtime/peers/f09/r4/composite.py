"""Bound multi-layer F11 display-space composition, no executable scene code."""
from copy import deepcopy
import math

import cv2
import numpy as np

from engine.common.serialization import digest
from engine.common.errors import EngineError
from f09_product.contracts import integer,identifier,tick
from f09_product.appearance import pixel_id
from f09_bridge.exchange import masks,inside,blocked
from f11_motion.program import (compile_clip,compile_channel,evaluate_channel,
                                timeline_digest,crop,AXES)

SCHEMA="f11.composite.v4"
VERSION="11.4.0"
FIELDS=(*AXES,"rotation_deg","opacity")


def need(ok,code):
    if not ok:
        raise EngineError(code,"Invalid or unbound composition: "+code,stage="f11")


def stamp(doc):
    return digest({k:v for k,v in doc.items() if k!="program_digest"})


def bind_inputs(result,refs,pixels):
    """Canonical hashes acquired at the source. Called once, with the real BGR sequence."""
    import hashlib
    h=hashlib.sha256()
    a=result["selection"]["start_frame"]
    b=result["selection"]["end_frame"]
    w,r=result["media"]["width"],result["media"]["height"]
    need(b-a==len(refs)>0 and len(pixels)==len(refs),"INPUT_LENGTH")
    for j,(i,im) in enumerate(pixels):
        need(integer(i) and i==a+j==refs[j]["source_frame"] and
             im.dtype==np.uint8 and im.shape==(r,w,3),"DISPLAY_PIXELS")
        h.update(f"{i}:{im.shape}:{im.dtype}:".encode())
        h.update(im.tobytes())
    return dict(result_digest=digest(result),index_digest=digest(refs),pixel_digest=h.hexdigest())


def binding(result,refs,receipt,motion,transitions):
    from run import PIN
    m=result["media"]
    sel=result["selection"]
    need(result.get("status")=="ok" and result.get("frame_exact") is True and
         result["versions"]["implementation"]==PIN and result["versions"]["engine"]=="0.1.3"
         and result["versions"]["algorithm"]=="01.15","BASELINE")
    need(motion["source_id"]==result["sha256"]==m["source_id"] and
         motion["stream_index"]==m["stream_index"] and motion["selection"]==sel and
         motion["display_size"]==[m["width"],m["height"]] and
         motion["time_base"]==m["time_base"]==result["timeline"]["time_base"]
         and motion["source_versions"]==result["versions"],"INPUT_BINDING")
    need(receipt["result_digest"]==digest(result) and receipt["index_digest"]==digest(refs)
         and set(receipt)=={"index_digest","result_digest","pixel_digest"}
         and all(motion[k]==v and transitions[k]==v for k,v in receipt.items()),"INPUT_DIGEST")
    a,b=sel["start_frame"],sel["end_frame"]
    need(a==motion["start_frame"] and b==motion["end_frame_exclusive"] and
         b-a==len(refs)==len(motion["frames"]) and b-a<=2048,"CLOCK_COUNT")
    fr,tails=masks(result,transitions)
    for j,(ref,obs) in enumerate(zip(refs,motion["frames"],strict=True)):
        i=a+j
        need(ref["source_frame"]==i and ref["clip_frame"]==j and
             all(k in obs and type(v)==type(obs[k]) and obs[k]==v for k,v in ref.items()),"FRAME_BINDING")
        if inside(i,fr):
            need(obs["frame_excluded"] is True,"TRANSITION_NOT_MASKED")
        if i>a and blocked(i-1,i,tails):
            need(obs["pair_status"]=="excluded","CUT_CROSSING")
    return fr,tails


def compile_scene(result,refs,receipt,motion,transitions,entries,*,background=None):
    """entries: ordered dictionaries with slot, asset, bundle, z, opacity and rotation_deg.

    An omitted alpha/rotation is unknown unless C05 supplies an observation.
    All transforms are in corrected display coordinates, with centre pivots.
    """
    from easing05.multichannel import replay_channels
    fr,tails=binding(result,refs,receipt,motion,transitions)
    need(1<=len(entries)<=8,"LAYER_COUNT")
    w,h=motion["display_size"]
    need(integer(w) and integer(h) and 0<w*h<=640*480,"PILOT_LIMIT")
    if background is not None:
        need(background.dtype==np.uint8 and background.shape==(h,w,3),"BACKGROUND_SIZE")
    layers=[]
    slots=set()
    orders=set()
    for e in entries:
        slot,z=e["slot"],e["z"]
        need(identifier(slot) and slot not in slots and integer(z) and z not in orders,"DUPLICATE_LAYER")
        slots.add(slot)
        orders.add(z)
        asset=e["asset"]
        bundle=e["bundle"]
        need(bundle["track_id"]==asset["track_id"] and bundle["space"]=="screen"
             and bundle["input_digest"]==digest(motion),"TRACK_BINDING")
        need(e.get("pivot_uv",[.5,.5])==[.5,.5],"UNSUPPORTED_PIVOT")
        try:
            verified=replay_channels(bundle,motion=motion)
        except (ValueError,KeyError,TypeError) as exc:
            raise EngineError("C05_MISMATCH",str(exc),stage="f11") from exc
        curves=bundle["channels"]
        clip=compile_clip(motion,{k:curves[k] for k in AXES},asset,"screen")
        for axis in ("rotation_deg","opacity"):
            clip["channels"][axis]=compile_channel(curves[axis],motion,asset["track_id"],axis,"screen")
        clip["provenance_digest"]=timeline_digest(clip)
        for axis in FIELDS:
            decoded=evaluate_channel(clip,axis)
            for j,pt in enumerate(decoded):
                expected=verified[j]["values"][axis]
                need((pt is None and expected is None) or
                     (pt is not None and expected is not None and abs(pt["value"]-expected)<1.e-5),
                     "C05_REPLAY_DIFFERENCE")
        declarations={}
        for axis in ("rotation_deg","opacity"):
            val=e.get(axis)
            if val is not None:
                need(type(val) in (int,float) and math.isfinite(val) and
                     (axis!="opacity" or 0<=val<=1),"BAD_DECLARATION")
                need(not clip["channels"][axis]["segments"],"CONFLICTING_CHANNEL")
                declarations[axis]=val
        layers.append(dict(slot=slot,z=z,clip=clip,declared=declarations,curve_digest=digest(bundle)))
    scene=dict(schema_version=SCHEMA,algorithm_version=VERSION,source_id=motion["source_id"],
               stream_index=motion["stream_index"],time_base=motion["time_base"],selection=motion["selection"],
               source_versions=motion["source_versions"],input_digest=digest(motion),receipt=receipt,
               evidence_status=motion["evidence_status"],display_size_wh=[w,h],space="screen",
               exclude_frames=fr,exclude_pair_end_frames=tails,transition_digest=digest(transitions),
               background_sha256=None if background is None else pixel_id(background),
               layers=sorted(layers,key=lambda layer:layer["z"]),edits=[])
    scene["program_digest"]=stamp(scene)
    return deepcopy(scene)


def edit(scene,slot,axis,frame,value):
    need(stamp(scene)==scene["program_digest"],"STALE_PROJECT")
    need(axis in FIELDS and integer(frame) and type(value) in (int,float) and math.isfinite(value)
         and abs(value)<=1e5 and (axis not in ("width","height") or value>0)
         and (axis!="opacity" or 0<=value<=1),"BAD_EDIT")
    new=deepcopy(scene)
    hits=[l for l in new["layers"] if l["slot"]==slot]
    need(len(hits)==1,"UNKNOWN_SLOT")
    segments=hits[0]["clip"]["channels"][axis]["segments"]
    active={frame}
    for seg in segments:
        if seg["kind"]=="hold" and any(k["source_frame"]==frame for k in seg["keyframes"]):
            active.update(k["source_frame"] for k in seg["keyframes"])
    count=0
    for seg in segments:
        for key in seg["keyframes"]:
            if key["source_frame"] in active:
                key["value"]=value
                count+=1
    need(count>0,"NOT_AN_EXISTING_KEY")
    new["edits"].append(dict(parent=scene["program_digest"],slot=slot,axis=axis,
                             source_frame=frame,value=value))
    new["program_digest"]=stamp(new)
    return new


def over(dst,src):
    """Porter-Duff source over in premultiplied BGR+A floats."""
    return src+dst*(1-src[:,:,3:4])


def straight(render):
    alpha=render[:,:,3:4]
    color=np.divide(render[:,:,:3],alpha,out=np.zeros_like(render[:,:,:3]),where=alpha>0)
    return np.clip(np.rint(np.dstack((color,255*alpha))),0,255).astype(np.uint8)


def warped(patch,size,x,y,width,height,angle,opacity):
    need(0<=opacity<=1 and width>0 and height>0 and
         all(math.isfinite(v) and abs(v)<=100000 for v in (x,y,width,height,angle)),"VALUE_RANGE")
    sy,sx=height/patch.shape[0],width/patch.shape[1]
    theta=math.radians(angle)
    c,s=math.cos(theta),math.sin(theta)
    linear=np.array([[sx*c,-sy*s],[sx*s,sy*c]])
    center=(np.array(patch.shape[1::-1])-1)*.5
    translation=np.array([x-.5,y-.5])-linear@center
    matrix=np.column_stack((linear,translation))
    alpha=np.full(patch.shape[:2],opacity,np.float32)
    raster=np.dstack((patch.astype(np.float32)*opacity,alpha))
    return cv2.warpAffine(raster,matrix,tuple(size),flags=cv2.INTER_NEAREST,borderMode=cv2.BORDER_CONSTANT)


class Player:
    def __init__(self,scene,assets,background=None):
        need(scene["schema_version"]==SCHEMA and stamp(scene)==scene["program_digest"],"STALE_PROJECT")
        self.size=tuple(scene["display_size_wh"])
        w,h=self.size
        need(integer(w) and integer(h) and 0<w*h<=640*480 and 1<=len(scene["layers"])<=8,"PILOT_LIMIT")
        self.start=scene["selection"]["start_frame"]
        self.stop=scene["selection"]["end_frame"]
        need(0<self.stop-self.start<=2048,"CLOCK_COUNT")
        self.blank=np.zeros((h,w,4),np.float32)
        if background is not None:
            need(background.shape==(h,w,3) and pixel_id(background)==scene["background_sha256"],
                 "BACKGROUND_BINDING")
            self.blank[:,:,:3]=background
            self.blank[:,:,3]=1
        self.has_background=background is not None
        self.layers=[]
        self.slots=set()
        self.clock=None
        self.excluded=deepcopy(scene["exclude_frames"])
        prev_z=-1
        for layer in scene["layers"]:
            slot=layer["slot"]
            clip=layer["clip"]
            need(slot not in self.slots and slot in assets and prev_z<layer["z"],"LAYER_ORDER")
            prev_z=layer["z"]
            self.slots.add(slot)
            page,image=assets[slot]
            need(clip["provenance_digest"]==timeline_digest(clip) and clip["space"]=="screen"
                 and clip["input_digest"]==scene["input_digest"]
                 and all(clip[k]==scene[k] for k in ("source_id","stream_index","time_base","selection"))
                 and all(clip[k]==v for k,v in scene["receipt"].items()),"LAYER_BINDING")
            patch=crop(page,image,clip["layer"])
            if self.clock is None:
                self.clock=deepcopy(clip["clock"])
            need(self.clock==clip["clock"] and len(self.clock)==self.stop-self.start,"CLOCK_BINDING")
            for lane in clip["channels"].values():
                for seg in lane["segments"]:
                    left=seg["start_frame"]-self.start
                    last=seg["keyframes"][-1]["source_frame"]-self.start
                    need(0<=left<=last<len(self.clock),"SEGMENT_RANGE")
                    for j in range(left,last+1):
                        ref=self.clock[j]
                        need(ref["timestamp_source"]=="pts" and ref["pts"] is not None and
                             tick(ref["pts"])==tick(ref["effective_pts"]) and
                             (j==left or tick(self.clock[j-1]["effective_pts"])<tick(ref["pts"])),
                             "UNRELIABLE_SEGMENT_CLOCK")
            series={k:evaluate_channel(clip,k) for k in FIELDS}
            need(set(layer["declared"])<={"opacity","rotation_deg"} and
                 all(not clip["channels"][k]["segments"] for k in layer["declared"]),"AMBIGUOUS_OVERRIDE")
            self.layers.append((slot,patch.copy(),series,dict(layer["declared"])))

    def at(self,frame,pts):
        need(integer(frame) and self.start<=frame<self.stop,"OUT_OF_SELECTION")
        j=frame-self.start
        ref=self.clock[j]
        need(ref["source_frame"]==frame and ref["pts"]==pts and type(pts)==type(ref["pts"]),"WRONG_PTS")
        need(pts is not None and ref["timestamp_source"]=="pts","UNMEASURED_PTS")
        repeated=any(self.clock[k]["effective_pts"]==ref["effective_pts"]
                     for k in (j-1,j+1) if 0<=k<len(self.clock))
        canvas=self.blank.copy()
        observations=[]
        patches={}
        missing=[]
        for slot,patch,series,declared in self.layers:
            state={key:lane[j]["value"] if lane[j] is not None else declared.get(key)
                   for key,lane in series.items()}
            absent=[k for k,v in state.items() if v is None]
            if inside(frame,self.excluded) or absent:
                missing.append(slot)
                observations.append(dict(slot=slot,status="unknown",missing=absent))
                continue
            image=warped(patch,self.size,state["x"],state["y"],state["width"],state["height"],
                         state["rotation_deg"],state["opacity"])
            patches[slot]=image
            samples={k:(lane[j]["kind"] if lane[j] else "declared") for k,lane in series.items()}
            observations.append(dict(slot=slot,status="replayed",values=state,basis=samples))
            canvas=over(canvas,image)
        return {"ref":dict(ref),"layers":observations,"missing":missing,
                "timing_status":"duplicate_frame_only" if repeated else "measured",
                "status":"unknown" if not patches else "partial" if missing else "measured",
                "background_known":self.has_background,"patches":patches,
                "bgra":straight(canvas) if patches and not missing else None}


def render_at(scene,assets,*,source_frame,pts,background=None):
    return Player(scene,assets,background).at(source_frame,pts)
