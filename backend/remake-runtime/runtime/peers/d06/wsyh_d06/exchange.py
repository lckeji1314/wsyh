"""D06 consumers. No imports from mutable sibling branches at runtime."""
from hashlib import sha256
from math import hypot, isfinite, sqrt
import re

import numpy as np

from engine.common.serialization import digest
from .clock import check, integer, optional
from .visual import Pixels

PIN = "c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8"


def _hash_pixels(h, i, image):
    h.update(f"{i}:{image.shape}:{image.dtype}:".encode())
    h.update(image.tobytes())


def receipt_for_call(result, index, pairs, transitions, camera, motion, producers,
                     *, c_binding=None, request=None):
    """Call only at the producer boundary with the actual immutable input batch."""
    check(producers and all(re.fullmatch("[a-f0-9]{64}",h) for h in producers.values()),
          "upstream code identity required")
    raster, c_pixels = sha256(), sha256()
    for row,(i,pic) in zip(index,pairs,strict=True):
        check(i == row["source_frame"] and pic.dtype == np.uint8 and pic.ndim==3
              and pic.shape[2]==3 and not pic.flags.writeable, "unbound input raster")
        _hash_pixels(raster,i,pic)
        c_pixels.update(str((i,pic.shape)).encode("ascii"))
        c_pixels.update(pic.tobytes())
    if motion is not None:
        # C's first bridge hashed (ordinal, shape). Later reports use the
        # shared ordinal:shape:dtype prefix. Require the declared format.
        legacy="pixel_digest" not in motion and "caller_bound_only" not in (c_binding or {})
        check(c_binding and request and c_binding["pixel_digest"]==
              (c_pixels.hexdigest() if legacy else raster.hexdigest())
              and c_binding["binding_digest"]==digest({k:v for k,v in c_binding.items()
                                                       if k!="binding_digest"})
              and c_binding["index_digest"]==digest(index)
              and c_binding["camera_digest"]==digest(camera)
              and c_binding["transitions_digest"]==digest(transitions)
              and c_binding["result_digest"]==digest(result)
              and motion["binding_digest"]==c_binding["binding_digest"]
              and motion["input_digest"]==digest([request,transitions,camera]),
              "C input receipt mismatch")
    doc = dict(schema_version="d06.binding.1",source_id=result["sha256"],
               stream_index=result["media"]["stream_index"],time_base=result["timeline"]["time_base"],
               selection=result["selection"], result_digest=digest(result),index_digest=digest(index),
               pixel_digest=raster.hexdigest(),transitions_digest=digest(transitions),
               camera_digest=digest(camera),motion_digest=digest(motion),producer_files=producers,
               motion_binding=c_binding["binding_digest"] if c_binding else None)
    return {**doc,"receipt_digest":digest(doc)}


def _check_rows(packet_rows, clip):
    check(len(packet_rows)==len(clip.stamps),"incomplete upstream observations")
    for row,s in zip(packet_rows,clip.stamps,strict=True):
        check(integer(row["source_frame"])==s.source_frame and optional(row["pts"])==s.pts
              and integer(row["effective_pts"])==s.effective_pts
              and row["timestamp_source"]==s.timestamp_source, "upstream clock mismatch")


def check_reports(r, index, clip, a, b, c, proof):
    m=r["media"]
    size=[m["width"],m["height"]] if "width" in m and "height" in m else None
    ctx={"display_size_wh":size,"status":"index_only","receipt_digest":None,
         "pixel_digest":None, "producer_versions":{}}
    draft=a is not None and a["schema_version"]=="draft-02.1"
    if not draft and b is None and c is None and proof is None:
        return ctx
    if draft and proof is None and b is None and c is None:
        check(a.get("result_digest")==digest(r) and a.get("index_digest")==digest(index)
              and re.fullmatch("[0-9a-f]{64}",a.get("pixel_digest",""))
              and re.fullmatch("[0-9a-f]{64}",a.get("implementation_sha256","")),
              "external A must carry native digests or a same-call receipt")
        fields=dict(schema_version="d06.binding.1",source_id=a["source_id"],stream_index=a["stream_index"],
                    time_base=a["time_base"],selection=a["selection"],result_digest=a["result_digest"],
                    index_digest=a["index_digest"],pixel_digest=a["pixel_digest"],transitions_digest=digest(a),
                    camera_digest=digest(None),motion_digest=digest(None),
                    producer_files={"A":a["implementation_sha256"]},origin="native_report")
        proof={**fields,"receipt_digest":digest(fields)}
        ctx["origin"]="native_report"
    check(draft and isinstance(proof,dict) and proof.get("schema_version")=="d06.binding.1",
          "a source-bound draft requires a call receipt")
    check(size and min(size)>0 and r["versions"]["implementation"]==PIN,
          "missing display geometry or unsupported 01")
    clip.matches(proof)
    check(proof["receipt_digest"]==digest({k:v for k,v in proof.items() if k!="receipt_digest"})
          and proof["producer_files"] and all(re.fullmatch("[0-9a-f]{64}",x)
              for x in proof["producer_files"].values())
          and proof["result_digest"]==digest(r) and proof["index_digest"]==digest(index)
          and proof["selection"]==r["selection"] and proof["transitions_digest"]==digest(a)
          and proof["camera_digest"]==digest(b) and proof["motion_digest"]==digest(c),
          "changed binding, source index or upstream report")
    for name, packet in (("A",a),("B",b),("C",c)):
        if packet is None:
            continue
        clip.matches(packet)
        check(packet.get("algorithm_version"), "missing producer version")
        ctx["producer_versions"][name]=packet["algorithm_version"]
        for field in ("index_digest","result_digest","pixel_digest","selection"):
            if field in packet:
                check(packet[field]==proof[field], "upstream "+field+" mismatch")
        if name in ("A","B"):
            check(all(packet["source_versions"][k]==r["versions"][k]
                      for k in ("engine","algorithm","implementation")), "01 version drift")
    check(a["coordinates"]["roi_xywh"] == [0,0,*size]
          and a.get("display_size_wh",size)==size, "unexpected A ROI")
    ctx.update(status="bound", receipt_digest=proof["receipt_digest"],
               pixel_digest=proof["pixel_digest"],producer_digest=digest(proof["producer_files"]),
               analysis_size_wh=a.get("analysis_size_wh",a["coordinates"]["roi_xywh"][2:]))
    if b is not None:
        check(b["schema_version"]=="draft-03.1" and b["display_size_wh"]==size
              and b["matrix_convention"]=="column_previous_to_current_anchor_to_current"
              and b["coordinate_system"]=="display_xy_right_down_cw"
              and b["transition_digest"]==digest(a) and integer(b["origin_us"])==clip.origin
              and b["analysis_size_wh"]==ctx["analysis_size_wh"],"B axes, geometry, or source mismatch")
        check(b.get("source_range",a["source_range"])==a["source_range"],"B window mismatch")
        _check_rows(b["steps"],clip)
    if c is not None:
        check(b and c["schema_version"]=="1.0" and c["display_size"]==size
              and c["coordinate_space"]=="display_xywh" and c["axes"]=="x_right_y_down_clockwise_positive"
              and c["selection"]==r["selection"] and c["analysis_size"]==ctx["analysis_size_wh"]
              and c["evidence_status"]=="bound" and c["binding_digest"]==proof["motion_binding"]
              and bool(proof["motion_binding"]),"C binding or geometry mismatch")
        _check_rows(c["frames"],clip)
    if "origin" not in ctx:
        ctx["origin"]="same_call"
    return ctx


def consume_pixels(items,clip,context):
    h=sha256()
    for stamp,item in zip(clip.stamps,items,strict=True):
        if not isinstance(item,Pixels):
            i,pic=item
            item=Pixels(i,stamp.pts,pic)
        if context["pixel_digest"]:
            picture=item.bgr
            check(isinstance(picture,np.ndarray) and list(picture.shape[1::-1])==
                  context["analysis_size_wh"], "inconsistent analysis raster")
            _hash_pixels(h,item.source_frame,picture)
        yield item
    if context["pixel_digest"]:
        check(h.hexdigest()==context["pixel_digest"],"pixel content or order differs from upstream")
    context["status"]="bound_pixels" if context["pixel_digest"] else "caller_pixels"


def _matrix(value):
    try:
        m=np.asarray(value,dtype=float)
        if (m.shape==(3,3) and np.isfinite(m).all() and abs(m[2,2])>1e-12
                and np.linalg.cond(m)<1e10):
            return m/m[2,2]
    except (ValueError,TypeError,np.linalg.LinAlgError):
        pass
    return None


def _camera(step, previous, size, duration, last_break):
    if step["status"]!="measured":
        return None,step.get("reason") or "no_camera_measurement"
    if step.get("clock_status")!="measured":
        return None,"unreliable_camera_clock"
    a=step.get("anchor_frame")
    if (step.get("inverse_available") is not True or type(a) is not int or
            not last_break <= a <= previous["source_frame"] or
            step["from_frame"]!=previous["source_frame"] or step["from_pts"]!=previous["pts"]):
        return None,"unreliable_camera_anchor"
    m, inv, cumulative, back = (_matrix(step.get(key)) for key in
        ("background_transform","inverse_background_transform","cumulative_transform",
         "inverse_cumulative_transform"))
    if any(x is None for x in (m,inv,cumulative,back)):
        return None,"invalid_matrix"
    for fwd,reverse in ((m,inv),(cumulative,back)):
        product=_matrix(fwd@reverse)
        if product is None or not np.allclose(product,np.eye(3),atol=1e-6):
            return None,"inconsistent_inverse"
    prior=np.eye(3) if a==previous["source_frame"] else _matrix(previous.get("cumulative_transform"))
    if prior is None or (a!=previous["source_frame"] and previous["anchor_frame"]!=a):
        return None,"unverified_anchor"
    expect=_matrix(m@prior)
    if expect is None or not np.allclose(expect,cumulative,atol=1e-5):
        return None,"broken_transform_chain"
    w,h=size
    grid=np.array([[0,w-1,w-1,0,(w-1)/2],[0,0,h-1,h-1,(h-1)/2],[1]*5])
    mapped=m@grid
    if np.min(mapped[2])<=1e-9:
        return None,"unstable_projection"
    shift=mapped[:2]/mapped[2]-grid[:2]
    return float(np.sqrt(np.mean(np.sum(shift**2,axis=0))))/duration,None


def _summary(items,eligible,available):
    valid=[v for v in items if v["value"] is not None]
    state=("unknown" if not available else "not_applicable" if not eligible
           else "measured" if len(valid)==eligible else "partial" if valid else "unknown")
    seconds=sum(r["delta_ticks"] for r in valid)
    rms=sqrt(sum(r["value"]**2*r["delta_ticks"] for r in valid)/seconds) if seconds else None
    return dict(status=state,unit="display_px_per_second",rms=rms,value=rms,valid_count=len(valid),
                eligible_count=eligible,series=items if available else None,confidence=None)


def motion_curves(clip,masks,camera,motion):
    cam,sub=[],[]
    eligible=0
    last_break=clip.span.start
    for pos in range(1,len(clip.stamps)):
        prev,now=clip.stamps[pos-1:pos+1]
        k=now.source_frame
        delta=now.effective_pts-prev.effective_pts
        blocked=k in masks or delta<=0 or prev.pts is None or now.pts is None
        if blocked:
            last_break=k
        else:
            eligible+=1
        if camera is None:
            continue
        base=dict(source_frame=k,pts=now.pts,delta_ticks=delta,from_frame=k-1)
        speed,why=(None,"excluded_or_uncertain_clock") if blocked else _camera(
            camera["steps"][pos],camera["steps"][pos-1],camera["display_size_wh"],float(delta*clip.tb),last_break)
        cam.append(dict(**base, value=speed,reason=why,status="not_applicable" if blocked else
                        "measured" if speed is not None else "unknown"))
        if motion is None:
            continue
        row=motion["frames"][pos]
        tracks=[]
        if speed is not None and row["pair_status"]=="eligible":
            seen={o["track_id"]:o for o in motion["frames"][pos-1]["observations"]}
            for obs in row["observations"]:
                old=seen.get(obs["track_id"])
                v=obs["stabilized_velocity_px_s"]
                if not old or v is None or obs["compensation_status"]!="measured":
                    continue
                if (obs.get("velocity_status")!="measured"
                        or old["compensation_status"] not in ("measured","anchor")
                        or any(o.get("region_status") in ("partial_estimate","unknown") for o in (obs,old))):
                    continue
                a,b=old["stabilized"],obs["stabilized"]
                if not a or not b or a["anchor_frame"]!=b["anchor_frame"] or b["anchor_frame"]!=camera["steps"][pos]["anchor_frame"]:
                    continue
                check(len(v)==2 and all(isfinite(x) for x in v),"invalid subject velocity")
                elapsed=float(delta*clip.tb)
                expected=(np.asarray(b["center_xy"])-np.asarray(a["center_xy"]))/elapsed
                check(np.allclose(expected,v,rtol=1e-5,atol=1e-4),"inconsistent subject velocity")
                point=np.asarray([*obs["screen_center_xy"],1.0])
                point[:2]-=.5
                inv=np.asarray(camera["steps"][pos]["inverse_cumulative_transform"])
                projected=inv@point
                check(abs(projected[2])>1e-9 and np.allclose(
                    projected[:2]/projected[2]+.5,b["center_xy"],atol=1e-4),
                    "C projection contradicts B inverse")
                tracks.append({"track_id":obs["track_id"],"speed":hypot(*v)})
        value=sqrt(sum(t["speed"]**2 for t in tracks)/len(tracks)) if tracks else None
        sub.append(dict(**base,value=value,tracks=tracks,status="not_applicable" if blocked else
                        "measured" if tracks else "unknown",
                        reason=None if tracks else why or "no_continuous_compensated_observation"))
    return _summary(cam,eligible,camera is not None),_summary(sub,eligible,motion is not None)
