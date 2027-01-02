"""Bind automatic proposals or explicit selections to ONE source side and one invocation."""
from copy import deepcopy
from engine.common.serialization import digest
from motion04.contracts import integer,require,xywh
from motion04.exchange import PIN
from .segments import fingerprint, iter_motion


def capture(side,result,binding,*,automatic=None,confirmed=None,supplied=None,analysis_size=None):
    """Called where targets41.propose ran or a user selected boxes on this side.

    Store digest(return_value) independently. A digest proves content equality,
    not authorship. A consumer must not issue a new receipt from imported boxes.
    """
    require(side in ("reference","rendered") and sum(x is not None for x in
            (automatic,confirmed,supplied))==1,
            "Specify one source side and one selection source")
    require(binding["binding_digest"]==digest({k:v for k,v in binding.items() if k!="binding_digest"})
            and binding["result_digest"]==fingerprint(result) and
            binding["source_versions"]==result["versions"] and result["versions"]["implementation"]==PIN
            and binding["selection"]==result["selection"] and
            result["media"]["source_id"]==result["sha256"]==binding["source_id"]
            and result["media"]["stream_index"]==binding["stream_index"]
            and result["timeline"]["time_base"]==binding["time_base"],"Wrong original source or stream")
    header={k:deepcopy(binding[k]) for k in ("source_id","time_base","stream_index","selection",
             "index_digest","pixel_digest","result_digest","display_size")}
    if automatic is not None:
        p=automatic
        require(p["schema_version"]=="wsyh.r41.visual_candidates.1" and
                p.get("algorithm_version")=="targets41.motion.1" and
                p["coordinate_space"]=="display_xywh" and all(p[k]==h for k,h in header.items()),
                "Foreign or stale visual proposal")
        verified=[s["target"] for s in p["shots"] if s["status"]=="candidate"]
        require(verified==p["targets"] and len(p["shots"])==len(result["shots"]),
                "Review boxes are not automatic targets")
        for shot,obs in zip(result["shots"],p["shots"],strict=True):
            require(all(obs[k]==shot[k] for k in ("shot_id","start_frame","end_frame"))
                    and obs["identity"]=="unconfirmed" and
                    (obs["target"] is None or obs["target"]["source_frame"]==shot["start_frame"]),
                    "Changed shot or target")
        require(analysis_size is None or list(analysis_size)==p["analysis_size"],"Analysis size mismatch")
        size=p["analysis_size"]
        boxes=verified
        version=p["algorithm_version"]
        kind="auto_candidate"
    else:
        size=analysis_size or header["display_size"]
        decision=confirmed if confirmed is not None else supplied
        require(isinstance(decision,dict) and decision.get("side")==side and
                decision.get("binding_digest")==binding["binding_digest"] and
                all(decision.get(k)==h for k,h in header.items()),"Explicit boxes belong to a different input")
        boxes=decision["targets"]
        version="explicit_roi.1"
        if confirmed is not None:
            require(decision.get("status")=="human_confirmed" and
                    isinstance(decision.get("reviewer_reference"),str) and decision["reviewer_reference"].strip()
                    and decision.get("scope")=="roi_only" and decision.get("targets_digest")==digest(boxes),
                    "Require caller's original, side-specific ROI decision")
            kind="confirmed_roi"
        else:
            require(decision.get("status")=="supplied","No confirmation may be inferred from supplied coordinates")
            kind="provided"
    require(isinstance(boxes,list) and len(boxes)<=32,"Selection exceeds 04 bounds")
    targets=[]
    seen=set()
    for row in boxes:
        key=row["track_id"]
        frame=row["source_frame"]
        require(isinstance(key,str) and key.strip() and "@" not in key and key not in seen and
                integer(frame) and header["selection"]["start_frame"]<=frame<header["selection"]["end_frame"]
                and row.get("method","template")=="template","Expected independent template ROI")
        seen.add(key)
        targets.append(dict(track_id=key,source_frame=frame,roi_xywh=list(xywh(row["roi_xywh"],header["display_size"])),
                            kind=row.get("kind","unknown"),method="template",seed_basis=kind))
    return dict(**header,schema_version="c04.selection.42",side=side,origin=kind,version=version,
                binding_digest=binding["binding_digest"],analysis_size=list(size),targets=targets,
                origin_digest=digest(automatic if automatic is not None else decision),
                status=({"provided":"supplied","auto_candidate":"candidate","confirmed_roi":"human_confirmed"}
                        [kind] if targets else "unknown"),
                reason=None if targets else "manual_roi_required")


def request_for(side,selection_receipt,*,selection_digest,binding):
    ticket=selection_receipt
    require(ticket["schema_version"]=="c04.selection.42" and digest(ticket)==selection_digest
            and ticket["side"]==side and ticket["binding_digest"]==binding["binding_digest"]
            and all(ticket[k]==binding[k] for k in ("source_id","stream_index","selection",
                "time_base","pixel_digest","index_digest","result_digest","display_size")),
            "Changed side, input, version or seed selection")
    require(ticket["targets"] and ticket["status"] in ("candidate","supplied","human_confirmed"),
            "Manual selection required")
    return dict(source_id=ticket["source_id"],source_version=PIN,stream_index=ticket["stream_index"],
                display_size=list(ticket["display_size"]),analysis_size=list(ticket["analysis_size"]),
                time_base=ticket["time_base"],targets=deepcopy(ticket["targets"]),
                selection_digest=selection_digest,source_side=side)


def iter_side(side,result,clock,selection,windows,*,transitions,camera,binding,
              selection_receipt,selection_digest,layers=None,cancel=None):
    """Use only this side's targets. Completion requires exhausting the generator."""
    from layers05 import iter_layers
    request=request_for(side,selection_receipt,selection_digest=selection_digest,binding=binding)
    chunks=iter_motion(result,clock,selection,request,windows,transitions=transitions,camera=camera,
                       binding=binding,cancel=cancel)
    yield from iter_layers(chunks,layers=layers,cancel=cancel)
