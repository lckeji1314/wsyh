"""Module 04, in-memory small clip interface. It owns neither decoder nor jobs."""
from math import hypot, floor, ceil, isfinite
import cv2
import numpy as np
from engine import __version__ as engine_version
from engine.common.errors import check_cancel
from engine.common.serialization import digest
from . import VERSION
from .contracts import integer, require, xywh, PairMask, camera_at, project
from .tracking import Target, reassociate, iou
from .overlap import recover_partial,check_crossing
from .recovery import suspend, reacquire, visibility
from .layer import layer_config, opacity
from .review import reseed_plan, separate_geometry, retire
from .support import FrameEvidence
from .linkage import refine, resolve_pair, relink, remember, annotate

KINDS = {"product","person","hand","prop","graphic","unknown"}


def targets(rows, selection, size):
    seen = set()
    seeds = []
    for row in rows:
        require(isinstance(row,dict), "Invalid target")
        key = row.get("track_id")
        require(isinstance(key,str) and key.strip() and "@" not in key and key not in seen,
                "Duplicate, reserved or empty track_id")
        seen.add(key)
        frame = row.get("source_frame")
        require(integer(frame) and frame in selection.frames, "Seed outside clip")
        kind, method = row.get("kind","unknown"), row.get("method","template")
        require(kind in KINDS and method in ("template","graphic"), "Unknown target type or tracker")
        require("roi_xyxy" not in row, "Only roi_xywh accepted")
        box = xywh(row.get("roi_xywh"),size)
        require(not any(t.seed==frame and t.kind==kind and iou(t.roi,box)>=.75 for t in seeds),
                "Indistinguishable overlapping seeds")
        target = Target(key,kind,frame,box,method)
        seeds.append(target)
        yield target


def analysis_roi(box, display, pixels):
    left,top,w,h = box
    sx,sy = pixels[0]/display[0],pixels[1]/display[1]
    x,y = floor(left*sx),floor(top*sy)
    right = min(pixels[0],ceil((left+w)*sx))
    bottom = min(pixels[1],ceil((top+h)*sy))
    return xywh([x,y,right-x,bottom-y],pixels)


def display_box(box, size, pixels):
    if box is None or tuple(size)==tuple(pixels):
        return box
    return [v*size[j%2]/pixels[j%2] for j,v in enumerate(box)]


def velocity(current, previous, dt):
    if dt is None or previous is None or current is None:
        return None
    return [(v-u)/float(dt) for u,v in zip(previous,current)]


def contact(box, peer):
    x,y,w,h = box
    u,v,s,t = peer
    gap = hypot(max(0,x-u-s,u-x-w),max(0,y-v-t,v-y-h))
    return gap <= .08*min(w,h,s,t)


def observe(t, observation, i, cam, why, now, emit):
    box, reason, score, evidence = observation
    obs = dict(track_id=t.identity, kind=t.kind, screen_xywh=box, confidence=score,
               evidence=evidence, state=reason, stabilized=None, screen_velocity_px_s=None,
               stabilized_velocity_px_s=None, screen_center_xy=None,
               compensation_status="unknown", velocity_status="unknown")
    if box is None:
        if t.seen and t.missing_since is None:
            t.missing_since = i
            emit("disappear_candidate" if t.method=="graphic" else "tracking_lost",t)
        t.previous = None
        return obs
    t.update_position(box,now)
    if t.missing_since is not None:
        if t.method=="graphic":
            # A screen slot is not an identity. Start a separate appearance.
            t.occurrence += 1
            t.identity = t.identity.split("@")[0]+"@"+str(t.occurrence)
            obs["track_id"] = t.identity
            emit("appear",t)
        else:
            emit("occlusion_candidate",t,start=t.missing_since,end=i)
            emit("reappearance_candidate",t)
        t.missing_since = None
    elif not t.seen and t.method=="graphic":
        emit("appear",t)
    t.seen = True
    t.last_seen = now
    x,y,w,h = box
    center = obs["screen_center_xy"] = [x+w/2,y+h/2]
    quad=evidence.get("quad_xy_analysis")
    if quad is not None:
        quad=(np.asarray(quad)*np.asarray(t.display_scale)).tolist()
        obs["screen_corners_xy"]=quad
    anchor = fixed = None
    if t.method=="graphic":
        obs["compensation_status"] = "not_applicable"
    elif cam is None:
        obs["compensation_reason"] = why
    else:
        mapped = project(cam[2],box,quad)
        if mapped is not None:
            anchor = cam[0]
            fixed = mapped["center_xy"]
            obs.update(stabilized=dict(anchor_frame=anchor,**mapped),compensation_status="measured")
        else:
            obs["compensation_reason"] = "projection_at_infinity"
    if t.previous is not None:
        prev_time,prev_center,prev_anchor,prev_fixed = t.previous
        if now is not None and prev_time is not None and now>prev_time:
            dt = now-prev_time
            obs["screen_velocity_px_s"] = velocity(center,prev_center,dt)
            obs["velocity_status"] = "measured"
            if anchor is not None and anchor==prev_anchor:
                obs["stabilized_velocity_px_s"] = velocity(fixed,prev_fixed,dt)
    t.previous = now,center,anchor,fixed
    return obs


def analyze(frames, clock, selection, request, *, transitions, camera, cancel=None, binding=None,
            _carry=None):
    """frames yields (global display number, read-only BGR). See docs/CONTRACT.md."""
    require(engine_version=="0.1.3", "Expected installed module 01 baseline")
    require(all(isinstance(p,dict) for p in (request,transitions,camera)), "Expected input packets")
    draft = "schema_version" in transitions or "schema_version" in camera or binding is not None
    streamed=_carry is not None and _carry.get("global_steps") is True
    try:
        original_digest=_carry["source_pin"] if streamed else digest([request,transitions,camera])
    except (TypeError,ValueError) as exc:
        require(False,"Invalid input encoding: "+str(exc))
    # Internally projected cores have already passed the parent adapter.
    # A regular public invocation still validates a complete input receipt.
    if draft and not streamed:
        from .exchange import adapt, bound_pixels
        try:
            transitions,camera=adapt(request,clock,selection,transitions,camera,binding)
        except (KeyError,ValueError,TypeError,IndexError) as e:
            require(False,"Invalid upstream contract: "+str(e))
        frames=bound_pixels(frames,binding["pixel_digest"])
    size = request.get("display_size")
    require(isinstance(size,(tuple,list)) and len(size)==2 and all(integer(v) and v for v in size),
            "Expected positive display width and height")
    pixels = request.get("analysis_size",size)
    require(isinstance(pixels,(list,tuple)) and len(pixels)==2 and
            all(integer(v) and 0<v<=size[j] for j,v in enumerate(pixels))
            and abs(pixels[0]*size[1]-pixels[1]*size[0])<=max(size), "Bad analysis size")
    source, stream = request.get("source_id"),request.get("stream_index")
    require(isinstance(source,str) and source and integer(stream), "Missing source identity")
    for packet in (request,transitions,camera):
        require(isinstance(packet.get("source_version"),str) and packet["source_version"],
                "Missing source version")
        require(packet.get("source_id")==source and integer(packet.get("stream_index"))
                and packet["stream_index"]==stream and packet.get("time_base")==str(clock.tb)
                and packet.get("display_size")==size, "Source, time base or geometry mismatch")
    require(isinstance(transitions.get("events"),list) and isinstance(camera.get("frames"),list)
            and isinstance(request.get("targets"),list), "Missing input array")
    if streamed:
        protected=_carry["cuts"]
    elif _carry is not None:
        from .recovery import flash_tails
        extra = _carry["masks"]
        transitions["pair_tails"].extend(extra["tails"])
        transitions["excluded_frames"].extend(extra["frames"])
        protected=set(transitions["break_frames"])|_carry["cuts"]
        for source_packet in (extra.get("local"),extra.get("parent")):
            if source_packet:
                transitions["flash_ranges"].update(flash_tails(
                    source_packet,protected,transitions["excluded_frames"],transitions["pair_tails"]))
        # Windows must never weaken a previously registered veto or original cut.
        transitions["flash_ranges"]={k:end for k,end in transitions["flash_ranges"].items()
            if not any(k<=cut<=end for cut in protected)}
    mask = _carry["mask"] if streamed else PairMask(transitions["events"],transitions.get("pair_tails",()))
    excluded = _carry["excluded"] if streamed else PairMask([],transitions.get("excluded_frames",()))
    flashes=transitions.get("flash_ranges",{}) if draft else {}
    transforms = {}
    for r in camera["frames"]:
        require(isinstance(r,dict), "Bad camera observation")
        k = r.get("source_frame")
        require(integer(k) and k not in transforms, "Duplicate or invalid camera row")
        transforms[k] = r
    owned=selection.frames.start
    if _carry is not None:
        require(draft, "Window input must be source-bound")
        owned=_carry["owned_start"]
        require(owned in selection.frames,"Invalid window ownership")
    objects = list(targets(request["targets"],selection if _carry is None else _carry["selection"],size))
    replacements=reseed_plan(request["targets"])
    origins={r["track_id"]:r.get("seed_basis","provided") for r in request["targets"]}
    if any(basis!="provided" for basis in origins.values()):
        require(draft and request.get("source_side") in ("reference","rendered") and
                isinstance(request.get("selection_digest"),str) and len(request["selection_digest"])==64
                and set(origins.values())<= {"provided","confirmed_roi","auto_candidate"},
                "Explicit or automatic ROI needs side provenance")
    layers={r["track_id"]:layer_config(r) for r in request["targets"]}
    require(0<len(objects)<=32, "Supply one to 32 targets")
    limits = request.get("motion_limits")
    if limits is not None:
        require(isinstance(limits,dict) and set(limits)=={"speed_px_s","acceleration_px_s2"}
                and all(type(v) in (int,float) and 0<v<=1e8 and isfinite(v) for v in limits.values()),
                "Expected positive motion limits in display pixels")
    for t in objects:
        t.roi = analysis_roi(t.roi,size,pixels)
        t.display_scale = (size[0]/pixels[0],size[1]/pixels[1])
        if limits and t.method=="template":
            t.motion_limits = (limits["speed_px_s"],limits["acceleration_px_s2"],
                               size[0]/pixels[0],size[1]/pixels[1])
    history,events,prior = [],[],None
    span = selection.frames
    expected = span.start
    last_tick = clock.tick(span.start-1) if span.start else None
    contacts = {}
    phases = {}
    if _carry and "objects" in _carry:
        objects,layers=_carry["objects"],_carry["layers"]
        last_tick=clock.tick(owned-1)
        if streamed:
            prior=_carry["prior"]
    for i,image in frames:
        check_cancel(cancel,"motion04")
        require(integer(i) and i==expected and i in span, "Frame stream out of order")
        expected += 1
        require(isinstance(image,np.ndarray) and image.dtype==np.uint8 and
                image.shape==(pixels[1],pixels[0],3), "Expected display-space BGR24")
        if _carry is not None and i>=_carry["owned_end"]:
            continue
        if i<owned:
            row=transforms.get(i)
            prior,_=camera_at(row,i,mask,prior)
            continue
        ref = clock.ref(i,_carry["selection"] if streamed else selection)
        current_tick = clock.tick(i)
        ref["repeated_time"] = last_tick is not None and current_tick==last_tick
        last_tick = current_tick
        now = clock.us(i)/1000000 if ref["timestamp_source"]=="pts" else None
        blocked = mask.blocked(i)
        if i in replacements:
            for t in objects:
                if t.identity in replacements[i]:
                    retire(t)
        if blocked and i not in flashes:
            for t in objects:
                if t.seed<i and not (t.interruption and i<=t.interruption["until"]):
                    t.geometry_retired=True
        if _carry is not None and i in protected:
            blocked=True
            for t in objects:
                if t.seed<i:
                    retire(t)
        if blocked:
            contacts.clear()
            phases.clear()
            prior = None
            for t in objects:
                suspend(t,i,flashes,now)
        row = transforms.get(i)
        if row is not None:
            require("pts" in row and type(row["pts"]) is type(ref["pts"]) and row["pts"]==ref["pts"],
                    "Camera clock mismatch")
        cam,why = camera_at(row,i,mask,prior)
        status=(row or {}).get("evidence_status","measured" if cam else "unknown")
        prior = cam
        if _carry is not None and not streamed:
            cam,why=_carry["rebase"](i,cam,why,row,blocked)
            if cam is not None:
                status="anchor" if cam[0]==i else "measured"
            if excluded.blocked(i):
                status="excluded"
        if not cam and status in ("measured","anchor"):
            status="unknown"
        ref.update(camera_status=status,frame_excluded=excluded.blocked(i))
        if not cam:
            ref["camera_reason"]=(row or {}).get("reason") or why
        ref.update(pair_status="excluded" if blocked else
                   "not_applicable" if i==(_carry["selection"].frames.start if streamed else span.start)
                   else "eligible",observations=[])

        def emit(kind,t,*,other=None,start=i,end=i+1):
            ids = [t.identity] + ([other.identity] if other else [])
            events.append(dict(type=kind,track_ids=ids,start_frame=start,end_frame_exclusive=end,
                               confidence=None,semantic_status="unknown"))

        frame_evidence=FrameEvidence(image)
        proposals = []
        for t in objects:
            if t.seed==i and ref["frame_excluded"]:
                t.ended=True
            if t.seed<=i and not t.ended and not ref["frame_excluded"]:
                check_cancel(cancel,"motion04")
                if t.interruption is not None:
                    box,reason,score,evidence=reacquire(t,image,i,now,objects)
                else:
                    box,reason,score,evidence = t.locate(image,i,now,_cache=frame_evidence)
                proposals.append((t,(box,reason,score,evidence)))
        visible = []
        if len(proposals)==1:
            only,obs=proposals[0]
            proposals[0]=(only,refine(only,image,obs))
        unique=reassociate(proposals,image,i,now,_cache=frame_evidence)
        verified=check_crossing(recover_partial(unique,image,now,_cache=frame_evidence))
        for t,(box,reason,score,evidence) in resolve_pair(verified,image,now):
            was_missing=t.missing_since is not None
            if reason=="association_expired":
                t.expired=True
            if not relink(t,box,reason,evidence,image,now):
                box,reason,score=None,"appearance_conflict",None
            returning=t.interruption is not None
            if returning:
                if box is None:
                    t.ended=True
                else:
                    emit("reidentification_candidate",t)
                t.interruption=None
            obs = display_box(box,size,pixels),reason,score,evidence
            sample = observe(t,obs,i,cam,why,now,emit)
            if box is None and t.method=="template":
                # Long unclassified white/black plates can be genuine inserts.
                t.blank_gap |= bool(np.min(image)>=245 or np.max(image)<=10)
            elif box is not None:
                t.blank_gap=False
            sample["identity_status"]=("unknown" if box is None else "reassociated_candidate"
                                        if returning else "provided" if reason=="seed" else "tracked")
            sample["visibility"]=visibility(t,image,box,reason)
            if evidence.get("association")=="peer_residual":
                sample["identity_status"]="partial_candidate"
                sample["visibility"]=dict(status="estimated",method="unclaimed_reference_pixels",
                    estimate=evidence["support_pixels"]/evidence["total_pixels"],
                    support_pixels=evidence["support_pixels"],total_pixels=evidence["total_pixels"],
                    visible_regions_xywh=evidence["visible_regions_xywh"])
            sample["visible_fraction"]=None
            layer=layers[t.identity.split("@")[0]]
            if layer and reason=="reference_background":
                x,y,w,h=t.roi
                if np.max(np.abs(image[y:y+h,x:x+w,::-1].astype(float)-layer["background_rgb"]))>2:
                    layers[t.identity]=None
                    sample["evidence"]["opacity_rejection"]="reference_background_mismatch"
            alpha,details=opacity(layer,image,box)
            sample.update(opacity=alpha,opacity_status="estimated" if alpha is not None else "unknown")
            if details:
                sample["evidence"]["opacity_estimate"]=details
            if sample["stabilized"] is not None and status=="anchor":
                sample["compensation_status"]="anchor"
            if sample["state"]=="partial_support":
                sample["region_status"]="partial_estimate"
            elif sample["screen_xywh"] is None:
                sample["region_status"]="unknown"
            else:
                sample["region_status"]="seed" if sample["state"]=="seed" else "observed"
            if t.missing_since is not None or box is None:
                sample["association_status"]="unresolved"
            elif returning:
                sample["association_status"]="flash_recovery_candidate"
            elif reason=="partial_support":
                sample["association_status"]="partial_template_candidate"
            elif evidence.get("association") or reason=="temporal_match":
                sample["association_status"]="motion_assisted_candidate"
            else:
                sample["association_status"]="provided" if reason=="seed" else "appearance_match"
            if t.identity_ambiguous and box is not None:
                sample.update(identity_status="ambiguous_candidate",confidence=None,
                              association_status="indistinguishable_after_overlap")
                # Geometry remains auditable as an unassigned hypothesis only.
                # Do not give the product consumer an identity-specific region.
                sample["unassigned_support"]=sample["visibility"]
                sample["visibility"]=dict(status="unknown",method=None,estimate=None,
                                          reason="indistinguishable_identity")
                evidence.pop("visible_regions_xywh",None)
                if sample["state"]=="observed":
                    sample["state"]="ambiguous_projection"
                # An identity-specific velocity or contact cannot be attributed
                # uniquely to either of two indistinguishable reappearances.
                sample.update(screen_velocity_px_s=None,stabilized_velocity_px_s=None,
                              velocity_status="unknown")
            annotate(t,sample,origins[t.identity.split("@")[0]],returning,was_missing,now,blocked)
            remember(t,image,box,reason)
            ref["observations"].append(sample)
            if sample["screen_xywh"] is not None and not t.identity_ambiguous:
                visible.append((t,sample["screen_xywh"]))
            for space in ("screen","stabilized"):
                speed = sample[space+"_velocity_px_s"]
                key = (t.identity,space)
                if speed is None:
                    phases.pop(key,None)
                    continue
                kind = "hold" if hypot(*speed)<1.0 else "move"
                prev = phases.get(key)
                if prev and prev["type"]==kind and prev["end_frame_exclusive"]==i:
                    prev["end_frame_exclusive"] = i+1
                else:
                    emit(kind,t)
                    phases[key] = events[-1]
                    phases[key].update(space=space, basis="pair_tail")
        # Coalesce consecutive 2D proximity samples. No claim of physical contact.
        active = {}
        for hand,a in visible:
            for obj,b in visible:
                if hand.kind!="hand" or obj.kind not in ("product","prop") or not contact(a,b):
                    continue
                pair = hand.identity,obj.identity
                if pair in contacts:
                    contacts[pair]["end_frame_exclusive"] = i+1
                else:
                    emit("contact_candidate",hand,other=obj)
                active[pair] = contacts[pair] if pair in contacts else events[-1]
        contacts = active
        separate_geometry(ref,objects,image,now,_cache=frame_evidence)
        history.append(ref)
    require(expected==span.end,"Truncated stream")
    check_cancel(cancel,"motion04")
    if _carry is not None:
        _carry.update(objects=objects,layers=layers,prior=prior)
    return dict(schema_version="1.0", algorithm_version=VERSION, engine_version=engine_version,
                source_id=source,stream_index=stream,time_base=str(clock.tb),display_size=list(size),
                start_frame=span.start,end_frame_exclusive=span.end,coordinate_space="display_xywh",
                analysis_size=list(pixels),axes="x_right_y_down_clockwise_positive",
                motion_limits=limits,
                source_version=request["source_version"], input_digest=original_digest,
                binding_digest=binding["binding_digest"] if draft else None,
                index_digest=binding["index_digest"] if draft else None,
                pixel_digest=binding["pixel_digest"] if draft else None,
                result_digest=binding["result_digest"] if draft else None,
                source_versions=binding["source_versions"] if draft else None,
                caller_bound_only=binding["caller_bound_only"] if draft else [],
                selection=selection.to_dict(), evidence_status="bound" if draft else "manual",
                upstream_versions={"transitions":transitions["source_version"],"camera":camera["source_version"]},
                libraries={"numpy":np.__version__,"opencv":cv2.__version__},
                confidence_basis="appearance_correlation_uncalibrated",
                targets=request["targets"], frames=history, events=sorted(events,key=lambda e:e["start_frame"]))
