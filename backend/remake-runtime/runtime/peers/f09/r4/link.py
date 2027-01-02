# R4.1 portable adaptation. Preserve the original frame packet binding. No fixture readers, writers or demo generators.
from pathlib import Path
from copy import deepcopy
import numpy as np
from engine.common.serialization import digest,file_digest
from f09_bridge.exchange import masks,inside
from f09_product.contracts import adapt
from f09_product.appearance import pixel_id
from .composite import bind_inputs,need
from .product import inspect_product

def frame_packet(result,refs,pixels,receipt,snapshot,views,source_frame,*,roi_xywh=None,
                 empty_background=None,support_mask=None,transitions=None,with_receipt=False):
    """Rehash the bounded batch before binding a frame. Keep large media streaming on mainline."""
    from wsyh_e08.contracts import from_records
    v=from_records(result,refs)
    need(receipt==bind_inputs(result,refs,pixels) and v.native_index_digest==receipt["index_digest"]
         and v.result_digest==receipt["result_digest"],"SOURCE_DRIFT")
    need(type(source_frame) is int and v.start<=source_frame<v.end and v.reliable(source_frame),
         "UNMEASURED_TIME")
    need(transitions is not None,"A_REPORT_REQUIRED")
    fr,_=masks(result,transitions)
    need(all(transitions[k]==value for k,value in receipt.items()),"A_FRAME_MISMATCH")
    need(not inside(source_frame,fr),"EXCLUDED_FRAME")
    j=source_frame-v.start
    chosen,meta,basis=adapt(snapshot)
    need(snapshot["adoption"]["sourceId"]==v.source_id and
         snapshot["adoption"]["streamIndex"]==v.stream_index,"ADOPTION_MISMATCH")
    pins={r["resourceId"]:r.get("pixelSha256") for r in snapshot["references"]
          if r["role"] in ("sku","alternate") and "resourceId" in r}
    registered={}
    for item in meta:
        rid=item["resource_id"]
        if item["role"] not in ("sku","alternate") or rid not in views or not pins.get(rid):
            continue
        frozen=np.array(views[rid],copy=True)
        need(pixel_id(frozen)==pins[rid],"REFERENCE_PIXEL_MISMATCH")
        registered[rid]=frozen
    groups={role:{x["resource_id"]:registered[x["resource_id"]] for x in meta
             if x["role"]==role and x["resource_id"] in registered} for role in ("sku","alternate")}
    target_digest=digest([basis,chosen,{k:pixel_id(val) for k,val in registered.items()}])
    im=pixels[j][1]
    result09=inspect_product(im,groups["sku"],alternatives=groups["alternate"],roi_xywh=roi_xywh,
                             empty_background=empty_background,support_mask=support_mask)
    packet=dict(schema_version="e08.f09.frame.4",source_id=v.source_id,stream_index=v.stream_index,
                time_base=v.raw_time_base,result_digest=v.result_digest,index_digest=v.native_index_digest,
                pixel_digest=receipt["pixel_digest"],selection=deepcopy(result["selection"]),
                source_frame=source_frame,pts=refs[j]["pts"],target_version=chosen["target_version"],
                frame_digest=pixel_id(im),target_digest=target_digest,binding=chosen,
                display_size_wh=list(v.display_size),source_versions=result["versions"],
                transition_digest=digest(transitions) if transitions else None,
                empty_reference=pixel_id(empty_background) if empty_background is not None else None,
                support_mask_digest=digest(support_mask.tolist()) if support_mask is not None else None,
                producer=digest({n:file_digest(Path(__file__).with_name(n)) for n in ("product.py","link.py")}),
                human_confirmation=None,fee_authorized=False,finding=result09)
    packet["digest"]=digest(packet)
    if with_receipt:
        # This record is co-issued by the producer at the only location
        # holding the original measured pixels and enrolled references.
        proof09=dict(schema_version="e08.product_binding.4",report_digest=digest(result09),
                 producer=packet["producer"],target_digest=target_digest,
                 target_version=chosen["target_version"],source_id=v.source_id,
                 source_frame=source_frame,pts=refs[j]["pts"],frame_digest=pixel_id(im),
                 pixel_digest=receipt["pixel_digest"])
        return packet,proof09
    return packet
