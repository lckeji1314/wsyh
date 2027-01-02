# R4.1 portable adaptation. Preserve page measurement on supplied arrays. Omit branch input directories.
"""Read-only page analysis, ordered editable measurements, no render/export path."""
import hashlib
from pathlib import Path

import cv2
import numpy as np

from engine.common.errors import check_cancel, EngineError
from engine.common.serialization import digest, file_digest
from f09_product.bundle import read_line
from . import SCHEMA, VERSION
from .regions import structure, check, area, intersection


def sources():
    here=Path(__file__).resolve().parent
    versions={}
    for family in ("photo","rea"):
        manifest=read_line((here.parent/"licenses"/(family+".json")).read_text(encoding="utf8"))
        for file,h in manifest["outputs"].items():
            check(file_digest(here.parent/file)==h,"VENDOR_CHANGED")
        versions[family]=manifest["commit"]
    return dict(algorithm=VERSION,implementation=digest({f.name:file_digest(f) for f in sorted(here.glob("*.py"))}),
                upstream=versions,numpy=np.__version__,opencv=cv2.__version__)


def analyze_page(name,im,external=None,*,source_sha256=None):
    check(isinstance(name,str) and name.strip() and len(name)<=100,"INVALID_PAGE_ID")
    check(isinstance(im,np.ndarray) and im.dtype==np.uint8 and im.ndim==3 and im.shape[2]==3,
          "BGR8_REQUIRED")
    h,w=im.shape[:2]
    check(min(h,w)>=24 and w*h<=2_500_000 and max(h,w)<=8000,"PAGE_SIZE_LIMIT")
    content_id=hashlib.sha256(f"{w}x{h}:bgr8:".encode()+im.tobytes()).hexdigest()
    result=structure(im,external)
    layers=[dict(kind="background",id="L0",parent_id=None,box_xyxy=[0,0,w,h],
                 foreground_hex=result["background_hex"],origin="border_estimate",
                 order_status="inferred",editable_fields=["foreground_hex"])]
    for layer in result["regions"]+result["text"]:
        x,y,u,v=layer["box_xyxy"]
        # No hallucinated hidden pixels. Re-link the visible source crop if available.
        layer["source_crop_sha256"]=hashlib.sha256(im[y:v,x:u].tobytes()).hexdigest()
        layer["id"]=f"L{len(layers)}"
        layer["parent_id"]="L0"
        containers=[r for r in layers if r["kind"]=="region" and
                    intersection(r["box_xyxy"],layer["box_xyxy"])==area(layer["box_xyxy"])]
        if len(containers)==1:
            layer["parent_id"]=containers[0]["id"]
            layer["order_status"]="inferred"
        elif len(containers)>1:
            layer["order_status"]="unknown"
        layer["normalized1000_xyxy"]=[round(1000*z/m,4) for z,m in zip((x,y,u,v),(w,h,w,h))]
        layers.append(layer)
    ambiguous=[]
    for j,layer in enumerate(layers[1:],1):
        for prev in layers[1:j]:
            if layer["parent_id"]!=prev["id"] and intersection(layer["box_xyxy"],prev["box_xyxy"]):
                ambiguous.append([prev["id"],layer["id"]])
    return dict(page_id=name,display_width=w,display_height=h,
                source_id=source_sha256 if source_sha256 is not None else content_id,
                source_kind="png_bytes" if source_sha256 is not None else "bgr_pixels",
                pixel_digest=content_id,external_digest=None if external is None else digest(external),
                detail_grid_16x9=result["detail_grid"],layers=layers,
                candidate_text_boxes_xyxy=result["detected_text_boxes"],
                ambiguous_order_pairs=ambiguous,
                reading_order=[r["id"] for r in result["text"]],
                reading_order_basis="top_left_geometry",
                canvas_plan_status="requires_grouping" if len(layers)>8 else "not_submitted",
                evidence_status="partial" if len(layers)>1 else "insufficient")


def analyze_pages(rows,cancel=None):
    pages=[]
    seen=set()
    elements={}
    for item in rows:
        check_cancel(cancel,"page_analysis")
        check(len(pages)<32,"PAGE_COUNT_LIMIT")
        page=analyze_page(**item)
        name=page["page_id"]
        check(name not in seen,"DUPLICATE_PAGE_ID")
        seen.add(name)
        page["page_index"]=len(pages)
        pages.append(page)
        for layer in page["layers"][1:]:
            # Exact equal content and placement only. Similarity is not identity.
            token=digest([page["display_width"],page["display_height"],layer["kind"],
                          layer["box_xyxy"],layer["source_crop_sha256"]])
            elements.setdefault(token,[]).append({"page_id":name,"layer_id":layer["id"]})
    check(bool(pages),"EMPTY_LAYOUT")
    check_cancel(cancel,"page_finish")
    return dict(schema_version=SCHEMA,status="measured",coordinate_space="display_pixels",
                box_format="xyxy_half_open",axes="x_right_y_down_clockwise_positive",
                versions=sources(),pages=pages,ocr_status="unrecognized",model_calls=0,
                repeated_elements=[v for v in elements.values() if len({r["page_id"] for r in v})>1])
