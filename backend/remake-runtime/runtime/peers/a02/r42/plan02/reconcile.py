"""Re-measure caller windows and an independent, parent-anchored view.

No external observations are trusted. Both sets of observations come from
one bound traversal of the source. Caller windows own outputs, never votes.
"""
from bisect import bisect_left,bisect_right
from engine.common.serialization import digest
from transitions41.contracts import MAX_WINDOW,require
from .plan import PIN,A41,implementation,VERSION
from engine.common.versions import implementation_id
from transitions41.contracts import implementation as upstream
from .windows import _stream

MASKS=("exclude_frames","exclude_pair_end_frames")
LANES=("transitions","rejected_candidates","discovery_candidates")


def _snapshot(report):
    marks=[]
    for lane in LANES:
        for e in report[lane]:
            m={k:e[k] for k in ("type","origin","direction","boundary_frames","start_frame",
                                 "center_frame","end_frame_exclusive","uncertainty_reasons")}
            m["stable"]=e["evidence"].get("stable_flanks",False)
            marks.append(m)
    return {**{k:report[k] for k in (*MASKS,"break_frames","index_digest","result_digest",
                                     "pixel_digest","source_range","edge_risks")},
            "events":marks,"local_report_digest":digest(report)}


def _plan(lo,hi,windows,core_size,overlap):
    if windows is None:
        require(type(core_size) is int and type(overlap) is int and min(core_size,overlap)>=4
                and core_size+2*overlap<=MAX_WINDOW,"WINDOW_PLAN")
        windows=({"core":[x,min(x+core_size,hi)],
                  "context":[max(lo,x-overlap),min(hi,x+core_size+overlap)]}
                 for x in range(lo,hi,core_size))
    cursor=lo
    for w in windows:
        require(isinstance(w,dict) and set(w)=={"core","context"},"PLAN_FIELDS")
        a,b=w["core"]
        x,y=w["context"]
        require(all(type(k) is int for k in (a,b,x,y)) and lo<=x<=a==cursor<b<=y<=hi
                and y-x<=MAX_WINDOW and (x<a or x==lo),"INVALID_WINDOW_COVERAGE")
        yield [a,b],(x,y)
        cursor=b
    require(cursor==hi,"MISSING_CORE")


def _clip(ranges,a,b):
    # Endpoints in the sorted disjoint mask arrays are strictly increasing.
    i=bisect_right(ranges,a,key=lambda item:item[1])
    j=bisect_left(ranges,b,key=lambda item:item[0])
    return [[max(a,l),min(b,r)] for l,r in ranges[i:j] if max(a,l)<min(b,r)]


def _positions(ranges):
    return {k for l,r in ranges for k in range(l,r)}


def project_masks(report,start,end):
    """Project masks only. A new local selection must not impersonate the parent.

    Context pair tail 'start' is outside the view. For disjoint core ownership
    use the returned core_masks in reconcile (includes the first incoming pair).
    """
    lo,hi=report["source_range"]
    require(type(start) is int and type(end) is int and lo<=start<end<=hi,"PROJECT_RANGE")
    cuts=report["break_frames"]
    return dict(exclude_frames=_clip(report["exclude_frames"],start,end),
                exclude_pair_end_frames=_clip(report["exclude_pair_end_frames"],start+1,end),
                break_frames=cuts[bisect_right(cuts,start):bisect_left(cuts,end)],
                left_edge_cut=bisect_right(cuts,start)!=bisect_left(cuts,start))


def _intersections(views):
    """All common observed slots, including first and last shared frames."""
    rows=[]
    active=[]
    for x,y in sorted(views):
        active=[(s,t) for s,t in active if t>x]
        for s,t in active:
            end=min(y,t)
            for key in MASKS:
                start=x+int(key==MASKS[1])
                left=_positions(_clip(views[s,t][key],start,end))
                right=_positions(_clip(views[x,y][key],start,end))
                if left!=right:
                    rows.append(dict(contexts=[[s,t],[x,y]],key=key,frames=sorted(left^right)))
        active.append((x,y))
    return rows


def _events(report):
    return {e["boundary_frames"][0]:e for name in LANES for e in report[name] if e["origin"]=="01"}


def _assess(report,views,projections,hard):
    registered=_events(report)
    missing=[k for k in hard if registered[k]["type"]!="hard"]
    uncertain=[k for k,e in registered.items() if e["type"] in ("unknown","none")]
    unresolved=[]
    changed=[]
    for (x,y),obs in sorted(views.items()):
        resolved=projections[x,y]
        issues=[]
        for item in obs["events"]:
            if item["origin"]!="01":
                continue
            k,=item["boundary_frames"]
            parent=registered[k]
            if any(item[f]!=parent[f] for f in ("type","direction","start_frame","end_frame_exclusive")):
                # A short local view cannot disprove a measured, streaming
                # endpoint projection. Conversely a stable competing span
                # cannot simply be erased on a mere point prediction.
                timed=(parent["evidence"].get("method")=="streamed_endpoint_projection"
                       and item["type"]==parent["type"] and item["direction"]==parent["direction"]
                       and parent["start_frame"]<=item["start_frame"]
                       and item["end_frame_exclusive"]<=parent["end_frame_exclusive"]
                       and (parent["start_frame"]<=x or parent["end_frame_exclusive"]>=y))
                if (parent["type"] in ("unknown","none")
                        or (not timed and item["stable"] and item["type"] not in ("unknown","none"))):
                    issues.append(dict(frame=k,reason="unsupported_or_competing_span"))
                changed.append(dict(context=[x,y],boundary=k,local=item["type"],parent=parent["type"]))
        for key in MASKS:
            raw=_positions(obs[key])
            final=_positions(resolved[key])
            # Removing measured support needs independent evidence. Interior
            # flashes cannot be silently overwritten by a missing detection.
            for k in sorted(raw-final):
                weak=any(e["origin"]=="01" and e["type"]=="unknown" and
                         e["start_frame"]<=k<e["end_frame_exclusive"]+int(key==MASKS[1])
                         and registered[e["boundary_frames"][0]]["type"]=="hard"
                         and registered[e["boundary_frames"][0]]["evidence"].get("isolated_step")
                         for e in obs["events"])
                if not weak:
                    edge=k in (x,x+1,y-1)
                    issues.append(dict(frame=k,key=key,reason=(
                        "uncertain_edge_removal" if edge else "unconfirmed_removal")))
        if issues:
            unresolved.append(dict(context=[x,y],issues=issues))
    return missing,uncertain,unresolved,changed


def reconcile(result,refs,pixels,*,binding,windows=None,core_size=96,overlap=48,
              candidates=(),discover=False,cancel=None):
    """Return {report, audit, observations, projections} or fail closed on bad input.

    Windows are geometry ONLY. No old report or output mask can affect inference.
    The parent measurement uses one full small view or fixed 96/48 contexts and
    streamed long-mix evidence. Original display indices and selection are retained.
    """
    require(implementation_id()==PIN and upstream()==A41,"WRONG_UPSTREAM")
    require(isinstance(binding,dict) and set(binding)=={"result_digest","index_digest","pixel_digest"},
            "BINDING_REQUIRED")
    lo,hi=(result["selection"][k] for k in ("start_frame","end_frame"))
    require(type(lo) is int and type(hi) is int and 0<=lo<hi<=result["timeline"]["frames"],"RANGE")
    plan=list(_plan(lo,hi,windows,core_size,overlap))
    views=dict.fromkeys(v for _,v in plan)
    requested=set(views)
    hints=tuple(candidates)
    report=_stream(result,refs,pixels,binding=binding,candidates=hints,
                   discover=discover,cancel=cancel,witnesses=views)
    require(all(views.values()) and report["break_frames"]==result["cuts"],"MISSING_OBSERVATION")
    global_masks={v:project_masks(report,*v) for v in views}
    raw=_intersections(views)
    after=_intersections(global_masks)
    require(not after,"PROJECTED_MASK_CONFLICT")
    misses,unknown,disputed,changed=_assess(report,views,global_masks,result["hard_cuts"])
    state=report["windowing"]
    intrinsic={tuple(r["context"]) for r in state["windows"]}
    for key,value in views.items():
        value.update(requested=key in requested,support=key in intrinsic)
    owners=[]
    projections=[]
    cuts=report["break_frames"]
    keys=sorted(cuts+[c["frame"] for c in hints])
    starts=[c[0] for c,v in plan]
    for (a,b),(x,y) in plan:
        cm=project_masks(report,a,b)
        cm["exclude_pair_end_frames"]=_clip(report[MASKS[1]],a,b)
        cm["break_frames"]=cuts[bisect_left(cuts,a):bisect_left(cuts,b)]
        owners.append(dict(core=[a,b],context=[x,y],registered_frames=cm["break_frames"],
                           owned=bisect_left(keys,b)-bisect_left(keys,a)))
        projections.append(dict(core=[a,b],context=[x,y],core_masks=cm,
                                context_masks=global_masks[x,y],observation=views[x,y]["local_report_digest"]))
    require([k for row in owners for k in row["registered_frames"]]==cuts,"CUT_ACCOUNTING")
    # Preserve the support geometry separately from delivery ownership.
    state["support"]={k:state[k] for k in ("core_size","overlap","windows","merged_mix")}
    if hi-lo<=MAX_WINDOW:
        state["support"].update(core_size=hi-lo,overlap=0)
    merged=[]
    for item in state["merged_mix"]:
        a,b=item["range"]
        owners_in_span=[bisect_right(starts,k)-1 for k in (a,b-1)]
        anchor=keys[bisect_left(keys,a):bisect_left(keys,b)]
        index=bisect_left(cuts,a)
        if index<len(cuts) and cuts[index]<b:
            k=cuts[index]
        elif anchor:
            k=anchor[0]
        else:
            k=next(e["center_frame"] for e in report["discovery_candidates"] if e["start_frame"]==a)
        merged.append(dict(range=[a,b],owner_core=bisect_right(starts,k)-1,spanning_cores=owners_in_span))
    state.update(windows=owners,core_size=core_size if windows is None else None,
                 overlap=overlap if windows is None else None,merged_mix=merged)
    reasons=[]
    if misses:
        reasons.append("HARD_CUT_CLASSIFICATION_CONFLICT")
    if unknown:
        reasons.append("INSUFFICIENT_EXTENT")
    if state["unresolved"]:
        reasons.append("UNRESOLVED_INTERVAL")
    if disputed:
        reasons.append("MASK_EVIDENCE_CONFLICT")
    if report["edge_risks"]:
        reasons.append("TRUNCATED_EDGE")
    audit=dict(status="partial" if reasons else "measured",reasons=reasons,frames_read=hi-lo,
               missing_slots=0,duplicate_slots=0,confirmed_breaks=cuts,unmatched_hard=misses,
               insufficient_extent=unknown,raw_mask_conflicts=raw,changed_classifications=changed,
               projection_conflicts=after,unresolved_conflicts=disputed,
               eligible_for_joint_motion=not reasons,
               pending_discoveries=len(report["discovery_candidates"]),
               source_binding=dict(binding),implementation_sha256=report["implementation_sha256"],
               report_digest=digest(report),projection_digest=digest(projections))
    evidence=[views[key] for key in sorted(views)]
    audit["observation_digest"]=digest(evidence)
    return dict(schema_version="a02.reconcile.4.2",report=report,audit=audit,
                observations=evidence,projections=projections)
