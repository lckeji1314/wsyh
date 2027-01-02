"""Read-only projection to E41's local clip clock. Preserve parent slots separately."""
from copy import deepcopy
from collections import Counter
from engine.common.serialization import digest
from engine.common.errors import check_cancel
from motion04.contracts import require
from .side import request_for


def _view(packet,clock,selection,side):
    """Return a derived view. Never change an 01 report or the original packet."""
    from easing05.multichannel import replay_channels
    from layers05 import replay_layers
    m=packet["motion"]
    seg=m["segment"]
    lo,hi=seg["core"]
    require(seg["frames_digest"]==digest(m["frames"]) and seg["events_digest"]==digest(m["events"])
            and seg["parent_selection"]==selection.to_dict() and seg["core"]==[m["start_frame"],m["end_frame_exclusive"]]
            and m["binding_digest"]==digest([seg,m["pixel_digest"],m["index_digest"]]),
            "Unverified core")
    require(packet["replay"]==replay_layers(packet["layers"],motion=m),"Invalid replay")
    part=clock.select(start_frame=lo,end_frame=hi)
    refs=[clock.ref(i,part) for i in range(lo,hi)]
    original=[clock.ref(i,selection) for i in range(lo,hi)]
    require(digest(original)==m["index_digest"] and part.to_dict()==m["selection"],"Wrong source clock")
    mapping=dict(schema_version="c04.e_view.42",core=[lo,hi],source_side=side,source_id=m["source_id"],
                 stream_index=m["stream_index"],time_base=m["time_base"],packet_digest=packet["proof_digest"],
                 source_motion_digest=digest(m),original_segment=deepcopy(seg),original_index_digest=m["index_digest"],
                 local_index_digest=digest(refs),clip_slots=[[r["source_frame"],r["clip_frame"],r["clip_ms"]]
                                                          for r in original])
    view=deepcopy(m)
    view.update(segment=dict(schema_version="c04.e_local.42",parent_selection=part.to_dict(),
                             previous_digest=seg["previous_digest"]),projection=mapping,
                targets=[deepcopy(t) for t in m["targets"] if lo<=t["source_frame"]<hi],
                binding_digest=digest(mapping),index_digest=digest(refs),input_digest=digest([m["input_digest"],mapping]))
    for row,ref in zip(view["frames"],refs,strict=True):
        require(all(row[k]==v for k,v in ref.items() if k not in ("clip_ms","clip_frame")),
                "Clock changed beyond local origin")
        row.update(clip_frame=ref["clip_frame"],clip_ms=ref["clip_ms"])
    # Only the bundle's transport pointers change. Check every raw measurement
    # and every replay row against the packet before returning the E view.
    curves={}
    scope={k:view[k] for k in ("binding_digest","index_digest")}
    scope["input_digest"]=digest(view)
    for layer in packet["layers"]["layers"]:
        if layer["space"]!="screen":
            continue
        key=layer["track_id"]
        initial=layer["bundle"]
        bundle=deepcopy(initial)
        bundle.update(scope)
        for channel in bundle["channels"].values():
            channel.update(scope)
        bundle["channel_digests"]={k:digest(ch) for k,ch in bundle["channels"].items()}
        rows=replay_channels(bundle,motion=view)
        require(rows==replay_channels(initial,motion=m),"Changed replay during projection")
        require(key not in curves or curves[key]["bundle"]==bundle,"Conflicting instance")
        curves[key]=dict(bundle=bundle,replay=rows)
    return view,curves


def iter_evidence(reopen,*,terminal,clock,selection,side,selection_receipt,selection_digest,binding,
                  instance_evidence,cancel=None):
    """Verify a repeatable packet store then yield E's actual per-core observations.

    Each yielded observation is provisional until clean exhaustion. The terminal
    digest must have been retained independently of the saved packets.
    """
    from layers05 import verify_layer_segments
    from layers05.segments import _proof
    req=request_for(side,selection_receipt,selection_digest=selection_digest,binding=binding)
    require(verify_layer_segments(reopen(),terminal,cancel=cancel),"Unverified chain")
    prior=None
    previous_motion=None
    next_frame=selection.frames.start
    done=False
    for ordinal,packet in enumerate(reopen()):
        check_cancel(cancel,"motion42_evidence")
        m=packet["motion"]
        seg=m["segment"]
        require(not done and seg["ordinal"]==ordinal and seg["previous_digest"]==previous_motion
                and packet["proof_digest"]==digest(_proof(packet,prior))==digest(packet["proof"])
                and seg["core"][0]==next_frame and seg["parent_binding_digest"]==binding["binding_digest"]
                and seg["request_digest"]==digest(req) and m["targets"]==req["targets"]
                and seg["parent_index_digest"]==binding["index_digest"]
                and seg["parent_pixel_digest"]==binding["pixel_digest"]
                and seg["parent_result_digest"]==binding["result_digest"],"Wrong side or changed packet")
        next_frame=seg["core"][1]
        previous_motion=digest(m)
        prior=packet["proof_digest"]
        done=seg["final"]
        if done:
            require(prior==terminal and next_frame==selection.frames.end,"Invalid terminal core")
        view,curves=_view(packet,clock,selection,side)
        evidence=instance_evidence(view,curves,motion_digest=digest(view),curves_digest=digest(curves))
        by_level=Counter(o["identity_level"] for r in m["frames"] for o in r["observations"])
        yield dict(schema_version="c04.e_evidence.42",core=list(seg["core"]),projection=view["projection"],
                   identity_levels=dict(by_level),instances=packet["instances"],coverage=packet["coverage"],
                   geometry_slots=sum(len(r.get("geometry_candidates",())) for r in m["frames"]),
                   e_evidence=evidence)
    require(done and prior==terminal,"Missing E terminal")
