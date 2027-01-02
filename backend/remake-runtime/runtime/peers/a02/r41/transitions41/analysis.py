"""Local, small-window classification and separate, non-authoritative discovery."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from fractions import Fraction

import cv2
import numpy as np

from engine.detection.photometric import same_structure, progress
from engine.detection.illumination import consistent_gain
from engine.detection.features import describe, difference
from engine.detection.motion_guard import assess_motion
from . import rea_math as rea
from .contracts import ALGO, SCHEMA, UPSTREAM, Window, require, implementation
from .masks import masks, union
from .continuity import flashes, dark_motion, isolated_peak, truncated_plates
from .continuity import weak_flank_step, contact_span
from .validate import validate
from .effects import (connected_pan, cover_path, movement, defocus_exchange,
                      continuous_background, content_crossing)

DIRECTIONAL = {"wipe", "slide", "spin", "zoom", "whip", "occlusion"}
DISCOVERABLE = {"wipe","slide","dissolve","fade_in","fade_out","flash_white","flash_black"}


def distance(a,b):
    return float(np.mean(cv2.absdiff(a,b)))


@dataclass(frozen=True)
class Run:
    left: int   # stable old image
    right: int  # first stable new image
    stable: bool


def activities(win):
    """Find changed steps. Flat short pulses may have static interiors."""
    g = win.gray
    # Average the sensor noise before taking the absolute difference. Keep
    # the full spatial signal for alignment, geometry and border analysis.
    h,w = g[0].shape
    coarse = [cv2.resize(r.bgr,(w//4,h//4),interpolation=cv2.INTER_AREA) for r in win.frames]
    diffs = [0.] + [distance(a,b) for a,b in zip(coarse,coarse[1:])]
    floor = max(1., 2.5*float(np.quantile(diffs[1:] or [0], .2)))
    def advancing_strip(i):
        # A narrow wipe may change less than one averaged intensity level
        # while an entire row or column advances. Require a coherent strip;
        # do not lower the global threshold for noise or small objects.
        if not .20<=diffs[i]<1. or floor>1.:
            return False
        changed=cv2.absdiff(win.frames[i-1].bgr,win.frames[i].bgr).mean(axis=2)>15
        return bool(changed.mean()<=.09 and
                    max(changed.mean(axis=0).max(),changed.mean(axis=1).max())>.68)
    steps = [i for i,d in enumerate(diffs) if d >= floor or advancing_strip(i)]
    intervals = []
    for i in steps:
        if intervals:
            left,previous = intervals[-1]
            gap = i-previous
            bridge = (gap>1 and win.delta(previous,i)<=Fraction(1,5)
                      and all(extreme(x) for x in g[previous:i]))
            # Defocus and recovery can share an unchanged, soft central frame.
            if 1<gap<=3 and previous-left>=3 and win.delta(previous,i)<=Fraction(1,8):
                peak=rea._detail(g[left])
                if peak>4 and all(rea._detail(x)<.33*peak for x in g[previous:i]):
                    bridge=True
            if gap == 1 or bridge:
                intervals[-1] = left,i
                continue
        intervals.append((i-1,i))
    runs = []
    for a,z in intervals:
        # Need two actual samples on each flank. Never assume unseen padding.
        steady = (a>=2 and z+2<len(g) and win.delta(a-2,a)>0 and win.delta(z,z+2)>0
                  and max(diffs[a-1:a+1]+diffs[z+1:z+3]) < floor)
        runs.append(Run(a,z,steady))
    return runs, diffs, floor


def extreme(y):
    if float(y.std()) < 9:
        if float(y.mean()) < 24:
            return "black"
        if float(y.mean()) > 231:
            return "white"
    return None


def continuous(win, b):
    """Use the existing vision guard, plus verified, local translation support."""
    if b<2 or b+1>=len(win.frames):
        return False
    matches = []
    for k in range(b-1,b+2):
        p,q = win.frames[k-1],win.frames[k]
        if distance(p.bgr,q.bgr)<.6:
            return False
        m = assess_motion(p.bgr,q.bgr)
        if m["reliable"] and m["continuity"] >= .55 and m["aligned_residual"] < .13:
            matches.append(True)
            continue
        h,w = p.gray.shape
        x,y = max(2,w//6),max(2,h//6)
        core = p.gray[y:-y,x:-x]
        corr = cv2.matchTemplate(q.gray,core,cv2.TM_CCOEFF_NORMED)
        # Normalized luminance correlation ignores both an offset and a
        # change of palette. Verify the actual matched region in colour.
        _,score,_,(tx,ty)=cv2.minMaxLoc(corr)
        if float(core.std())<=10 or score<=.95:
            return False
        a=p.bgr[y:h-y,x:w-x]
        bgr=q.bgr[ty:ty+core.shape[0],tx:tx+core.shape[1]]
        residual=cv2.absdiff(a,bgr)
        broad_change=float(np.mean(residual.mean(axis=2)>25))
        matches.append((distance(a,bgr)<15 and broad_change<.25) or
                       consistent_gain(a,bgr))
    return all(matches)


def sustained_translation(gray,a,z):
    """An unbroken pan can resemble two translating cards. A full slide
    replaces one viewport. Verify all overlap pixels before rejecting a
    sweep whose displacement is incompatible with that geometry.
    """
    if z-a<4:
        return None
    h,w=gray[a].shape
    mx,my=max(2,w//5),max(2,h//5)
    path=[]
    for u,v in zip(gray[a:z],gray[a+1:z+1]):
        roi=u[my:-my,mx:-mx]
        if float(roi.std()) < 9:
            return None
        _,score,_,xy=cv2.minMaxLoc(cv2.matchTemplate(v,roi,cv2.TM_CCOEFF_NORMED))
        dx,dy=xy[0]-mx,xy[1]-my
        if score<.94 or (not dx and not dy):
            return None
        old=u[max(0,-dy):h-max(0,dy),max(0,-dx):w-max(0,dx)]
        new=v[max(0,dy):h-max(0,-dy),max(0,dx):w-max(0,-dx)]
        if distance(old,new)>max(2.,.12*distance(u,v)):
            return None
        path.append((dx,dy))
    x,y=np.sum(path,axis=0)
    if np.hypot(x,y) < .96*sum(np.hypot(*pair) for pair in path):
        return None
    if abs(abs(x)-w)<=max(2.,.04*w) or abs(abs(y)-h)<=max(2.,.04*h):
        return None
    return [int(x),int(y)]


def join_contrast(a,b,direction):
    """For a push, compare the contact between two source edges to interior edges."""
    if direction in ("right","down"):
        a,b = b,a
    if direction in ("up","down"):
        a,b = a.transpose(1,0,2),b.transpose(1,0,2)
    seam = distance(a[:,-1],b[:,0])
    normal = .5*(distance(a[:,1:],a[:,:-1])+distance(b[:,1:],b[:,:-1]))
    return seam/max(normal,1.)


def fit(win,a,z):
    """Report the model evidence on the actual presentation samples."""
    g = win.gray
    A,B = g[a].astype(np.float32),g[z].astype(np.float32)
    mids = [t.astype(np.float32) for t in g[a+1:z]]
    residual, rising = rea._blend_fit(A,B,mids)
    phases = progress(g,a,z,a,z)
    takeover = a+int(np.argmax(phases >= .5))
    return takeover, {"blend_residual":round(residual,6),"rising":bool(rising),
                      "monotone":bool(np.all(np.diff(phases)>-.09))}


def event(win, b, kind, interval=None, *, why=(), evidence=None, direction=None,
          support=None, strength=None, provisional=False):
    """Two anchors are indices of actual displayed frames, not time estimates."""
    known = b+win.first in win.seeds
    uncertain = list(why)
    if interval is None:
        start,end = b,b
    else:
        start,end = interval
    if not start <= b <= end:
        raise ValueError("INVALID_TRANSITION_CENTER")
    raw = [win.timing(i) for i in (start,b,end)]
    if any(i in win.duplicate for i in range(start,end+1)):
        uncertain.append("duplicate_pts")
    if any(win.frames[i].source != "pts" for i in range(start,end+1)):
        uncertain.append("estimated_pts")
    if uncertain and support is not None:
        support = min(support,.55)
    a,c,z = [s["source_frame"] for s in raw]
    frames,pairs = masks(win.first,win.stop,a,z,c if known or kind=="hard" else None)
    if kind=="unknown" and interval is None:
        frames = []
        pairs = masks(win.first,win.stop,c,c,c)[1] if known else []
    if kind=="none" and (evidence or {}).get("rejection")!="same_scene_flash":
        frames,pairs = masks(win.first,win.stop,c,c,c if known else None)
    ms = float(win.delta(start,end)*1000)
    applicable = kind not in {"none","unknown"}
    return {"boundary_frames":[] if provisional else [c],
            "type":kind, "start_frame":a, "center_frame":c, "end_frame_exclusive":z,
            "start_pts":raw[0]["pts"], "center_pts":raw[1]["pts"], "end_pts_exclusive":raw[2]["pts"],
            "anchors":dict(zip(("start","center","end_exclusive"),raw)),
            "source_start_ms":raw[0]["source_ms"], "source_end_ms":raw[2]["source_ms"],
            "clip_start_ms":raw[0]["clip_ms"], "clip_end_ms":raw[2]["clip_ms"],
            "duration_ms":round(ms,6) if kind!="unknown" else None,
            "extent_known":kind!="unknown",
            "direction":direction or ("unknown" if kind in DIRECTIONAL or kind=="unknown" else "not_applicable"),
            "strength":round(strength,6) if applicable and strength is not None else None,
            "confidence":support if applicable else None,
            "confidence_kind":"uncalibrated" if applicable else ("unknown" if kind=="unknown" else "not_applicable"),
            "uncertainty_reasons":list(dict.fromkeys(uncertain)),
            "evidence_status":("insufficient" if kind=="unknown" else
                               "rejected" if kind=="none" else "measured"),
            "evidence":evidence or {}, "exclude_frames":frames,"exclude_pair_end_frames":pairs}


def describe_run(win,run,b,kind,*,discovery=False,refine=True):
    a,z = run.left,run.right
    g = win.gray
    before,after = win.frames[a],win.frames[z]
    span = win.delta(a,z)
    strength = distance(before.bgr,after.bgr)/255
    proof = {"old_anchor":a+win.first, "new_anchor":z+win.first,
             "stable_flanks":run.stable, "endpoint_mad":round(strength*255,5)}
    def answer(label,reason=None, *, direction=None, support=.8, center=None):
        k = b if center is None else center
        out = event(win,k,label,(a+1,z),why=([reason] if reason else []),evidence=proof,
                    direction=direction,support=support,strength=strength,provisional=discovery)
        if not discovery:
            out["boundary_frames"]=[b+win.first]
        return out

    if z-a<2:
        if discovery:
            return None
        return event(win,b,"hard",support=.76,strength=strength,evidence=proof)
    if span<=0 or any(win.delta(i-1,i)==0 for i in range(a+1,z+1)):
        return answer("unknown","non_advancing_transition_clock",support=None)
    if span > 2 or not run.stable:
        return answer("unknown","unbounded_or_unstable_flanks",support=None)
    colors = {extreme(m) for m in g[a+1:z]}
    short_flat = len(colors)==1 and None not in colors and win.delta(a+1,z)<=Fraction(1,5)
    left,right = extreme(g[a]),extreme(g[z])
    if (strength*255 < 6 or consistent_gain(before.bgr,after.bgr)
            or (not (left or right) and same_structure(g[a],g[z]))):
        proof["rejection"]="same_scene_flash" if short_flat else "same_scene_or_exposure"
        return answer("none")
    if short_flat and not left and not right:
        return answer("flash_"+next(iter(colors)),center=(a+1+z)//2)
    if z-a < 3:
        return answer("unknown","insufficient_intermediate_frames",support=None)
    k,stats = fit(win,a,z)
    proof.update(stats)
    k = min(z-1,max(a+1,k))
    if (left or right) and not (left and right):
        if stats["rising"] and stats["monotone"] and stats["blend_residual"] < .18:
            proof["via"] = left or right
            return answer("fade_in" if left else "fade_out",support=.85,center=k)
        return answer("unknown","flat_endpoint_without_blend",support=None)
    if left or right:
        return answer("unknown","two_flat_endpoints",support=None)
    occlusion=cover_path(win,a,z)
    if occlusion:
        k=occlusion.pop("center")
        proof["cover"]=occlusion
        return answer("occlusion",direction=occlusion["direction"],support=.72,center=k)
    travel = sustained_translation(g,a,z)
    if travel is not None:
        proof.update(rejection="unbroken_translation",analysis_displacement_xy=travel)
        return answer("none")
    # Rea uses FPS here solely for elapsed-time tests. Convert this local
    # interval to equivalent spacing, leave its pixels and timestamps intact.
    fps = float((z-a)/span)
    d = rea.classify(g,a,z,fps,"gradual")
    probe = d["type"]
    proof["rea_type"]=probe
    if probe=="dissolve" and stats["rising"] and stats["monotone"] and stats["blend_residual"]<=.25:
        return answer("dissolve",support=.86,center=k)
    if probe in ("wipe","slide"):
        proof["geometry_mode"] = d.get("mode",probe)
        if refine and probe=="wipe":
            x,y=contact_span(win,a,z,d.get("direction"))
            if (a,z)!=(x,y) and (discovery or x<b<=y):
                # Refit all anchors and direction, never just edit timestamps.
                refined=describe_run(win,Run(x,y,run.stable),b,kind,
                                     discovery=discovery,refine=False)
                if refined and (refined["type"],refined["direction"])==("wipe",d["direction"]):
                    refined["evidence"]["edge_contact_refit_from"]=[a+1+win.first,z+win.first]
                    return refined
        if probe=="slide":
            if d.get("mode")=="push":
                contrast = join_contrast(before.bgr,after.bgr,d["direction"])
                proof["contact_contrast_ratio"]=round(contrast,4)
                if contrast<2 and continuous(win,k):
                    pan=connected_pan(g,a,z,d["direction"])
                    if pan:
                        proof.update(rejection="continuous_viewport_pan",**pan)
                        return answer("none")
                    return answer("unknown","continuous_pan_or_push",support=None)
            # For translating content, source distance is not a coverage measure.
            k = min(range(a+1,z),key=lambda i:(abs(2*win.delta(a,i)-span),i))
            proof["center_rule"]="time_midpoint"
        return answer(probe,direction=d.get("direction"),support=.78,center=k)
    if probe in ("spin","whip","blur","zoom","shake"):
        category,direction,measurement,why=movement(g,a,z)
        proof["motion"]=measurement
        continuity=continuous_background(win,a,z,measurement["tracked_pairs"])
        if continuity is not None:
            proof.update(rejection="registered_continuous_path",background_support=continuity)
            return answer("none")
        center,center_evidence=content_crossing(win,a,z)
        proof.update(center_evidence)
        return answer(category,why or center_evidence.get("center_uncertainty"),
                      support=.68 if why is None else None,
                      direction=direction,center=center)
    return answer("unknown","no_supported_single_model",support=None)


def analyze(result, refs, pixels, *, candidates=(), discover=False, binding=None):
    """Read once. Candidate hints are independent of the signed 01 shot list."""
    w = Window(result,refs,pixels,binding)
    runs,diff,floor = activities(w)
    hints = dict(w.seeds)
    for candidate in candidates:
        k = candidate["frame"]
        require(type(k) is int and w.first<k<w.stop and k not in hints and
                candidate["type"] in ("unknown","hard","gradual"),"INVALID_CANDIDATE")
        hints[k]=candidate
    decisions, rejected, proposed = [],[],[]
    artifacts=list(flashes(w,extreme))
    for s,z,proof in artifacts:
        d=event(w,s,"none",(s,z),evidence=proof,provisional=True)
        d["origin"]="photometric_artifact"
        rejected.append(d)
    for frame,hint in sorted(hints.items()):
        b = frame-w.first
        left = w.edges[bisect_left(w.edges,frame)-1]-w.first
        right = w.edges[bisect_right(w.edges,frame)]-1-w.first
        kind = hint["type"]
        run = next((r for r in runs if r.left < b <= r.right),None)
        adjacent = any(k in w.seeds for k in (frame-1,frame+1))
        pulse=next((x for x in artifacts if x[0]<=b<=x[1]),None)
        flank=(not pulse and not adjacent and frame in w.seeds and kind=="hard"
               and run is not None and run.left>=left and run.right<=right
               and weak_flank_step(w,run,b,diff,extreme))
        if pulse:
            s,z,proof=pulse
            out=event(w,b,"none",(s,z),evidence=proof)
        elif frame in w.seeds and kind=="hard" and adjacent and diff[b]>=1.:
            out = event(w,b,"hard",support=.7,strength=diff[b]/255,
                        evidence={"protected":"adjacent_boundaries"})
        elif (run and not flank and run.stable and run.left>=left and run.right<=right
              and run.right-run.left>=2):
            # Adjacent dissolving frames also correlate well. Compare settled
            # flanks and test competing explanations before a local motion veto.
            out = describe_run(w,run,b,kind)
        elif continuous(w,b) or dark_motion(w,b):
            out = event(w,b,"none",evidence={"rejection":"continuous_motion"})
        elif diff[b] < floor:
            out = (event(w,b,"none",evidence={"rejection":"stationary"}) if max(diff)<1
                   else event(w,b,"unknown",why=["no_stable_span"]))
        elif run and (run.right-run.left==1 or
                      (kind=="hard" and isolated_peak(w,b,diff))):
            first,second=w.frames[b-1],w.frames[b]
            change=difference(describe(first.source_ms,first.bgr),describe(second.source_ms,second.bgr))
            if change.overlay and kind!="hard":
                out=event(w,b,"none",evidence={"rejection":"limited_overlay"})
            elif consistent_gain(first.bgr,second.bgr):
                out=event(w,b,"none",evidence={"rejection":"exposure_step"})
            elif kind=="hard" or (run.stable and change.area>=.55 and change.energy>=.30):
                out = event(w,b,"hard",support=.78,strength=diff[b]/255,
                            evidence={"isolated_step":True,"coverage":change.area})
                if flank:
                    out["evidence"]["weak_flank_review"]=[run.left+w.first,run.right+w.first]
            else:
                out=event(w,b,"unknown",why=["weak_isolated_step"])
        else:
            out = event(w,b,"unknown",why=["insufficient_context"])
        if frame in w.seeds:
            i = bisect_left(w.edges,frame)-1
            out["shot_ids"]=w.shots[i:i+2]
            out["origin"]="01"
        else:
            out["origin"]="external_candidate"
        (rejected if out["type"]=="none" else decisions).append(out)
    for r in runs:
        a,z = r.left,r.right
        if any(a < end and start <= z for start,end,_ in artifacts):
            continue
        if not r.stable or z-a<2 or any(a < b-w.first <= z for b in w.seeds):
            continue
        occupied=any(a < b-w.first <= z for b in hints)
        # Independent of discovery or proposal labels: only a confirmed
        # photometric pulse can invalidate motion measurements without a cut.
        pulse=(w.delta(a+1,z)<=Fraction(1,5) and all(extreme(x) for x in w.gray[a+1:z]))
        if not pulse and (not discover or occupied):
            continue
        d = describe_run(w,r,(a+z)//2,"gradual",discovery=True)
        if d and d["evidence"].get("rejection")=="same_scene_flash":
            d["origin"]="photometric_artifact"
            rejected.append(d)
        elif discover and not occupied and d:
            # Motion alone is not a transition. Demand two separate scenes
            # and an observable discontinuity or an independently fitted cover.
            kind=d["type"]
            extra=kind in {"zoom","spin","blur","whip","shake","occlusion"}
            if extra:
                motion=assess_motion(w.frames[a].bgr,w.frames[z].bgr)
                if motion["reliable"] and motion["continuity"]>.55:
                    continue
                d["evidence"]["discovery_gate"]="distinct_endpoints_and_peak_or_surface"
                if kind!="occlusion" and max(diff[a+1:z+1])<.35*distance(
                        w.frames[a].bgr,w.frames[z].bgr):
                    ratios=defocus_exchange(w,a,z,d["center_frame"]-w.first) if kind=="blur" else None
                    if ratios is None:
                        continue
                    d["evidence"].update(discovery_gate="defocus_template_exchange",
                                         own_to_opposite_residual=ratios)
            if kind in DISCOVERABLE or extra:
                d["origin"]="discovery"
                proposed.append(d)
    # Even rejected registered seeds remain discontinuities in the original timeline.
    # Discovery and candidate-only events have no effect on mandatory range masks.
    frames,pairs = [],[[b,b+1] for b in w.seeds]
    for out in decisions+rejected:
        if ((out["origin"]=="01" and out["type"]!="none")
                or (out["origin"] in ("01","photometric_artifact")
                    and out["evidence"].get("rejection")=="same_scene_flash")):
            frames.extend(out["exclude_frames"])
            pairs.extend(out["exclude_pair_end_frames"])
    risks=truncated_plates(w,extreme)
    for risk in risks:
        i=risk["source_frame"]
        f,p=masks(w.first,w.stop,i,i+1)
        frames.extend(f)
        pairs.extend(p)
    for j in w.duplicate:
        if j and w.delta(j-1,j)==0:
            pairs.append([w.first+j,w.first+j+1])
    return validate({"schema_version":SCHEMA,"source_id":w.source_id,"stream_index":w.stream,
            "source_range":[w.first,w.stop],"time_base":w.tb,"algorithm_version":ALGO,
            "display_size_wh":w.display, "analysis_size_wh":list(w.shape[1::-1]),
            "selection":w.selection,"implementation_sha256":implementation(),
            "index_digest":w.index_digest,"result_digest":w.result_digest,"pixel_digest":w.pixel_digest,
            "input_evidence":{"status":w.binding_status,"missing":w.incomplete},
            "source_versions":w.versions,"rea_revision":UPSTREAM,
            "coordinates":{"space":"display_pixels","x":"right","y":"down","rotation":"clockwise",
                           "roi_xywh":[0,0,*w.display]},
            "edge_risks":risks,
            "time_anomalies":[w.timing(i) for i,f in enumerate(w.frames)
                              if f.source!="pts" or i in w.duplicate],
            "transitions":decisions,"rejected_candidates":rejected,"discovery_candidates":proposed,
            "break_frames":list(w.seeds),"exclude_frames":union(frames),
            "exclude_pair_end_frames":union(pairs)})
