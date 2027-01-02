"""R4.3 opt-in F handoff. Import in the package's supervised worker only."""
from pathlib import Path
from contextlib import contextmanager
from hashlib import sha256
import json,os,re
import guard,product42,products,products.v4
from engine.common.serialization import digest
from engine.common.errors import check_cancel
from f09_product.appearance import pixel_id

SCHEMA="f51.offline.1"
POLICY="2e720e20d04cd8eb87a4c537b85c7cac7156debc4d1a2534f125eb42a7db0b77"
ROLES=("sku","alternate","empty")


def require(ok,why):
    if not ok:raise ValueError(why)


def resolve_ocr(*,host_config=None):
    """Only the operator selects a profile. The path is never read from an image request."""
    profile=host_config if host_config is not None else os.environ.get("WSYH_F51_OCR_CONFIG")
    if not profile:return None,"no_asset_root"
    path=Path(profile)
    try:
        if not path.is_absolute() or path!=path.resolve() or not path.is_file() or path.stat().st_size>4096:
            return None,"invalid_host_profile"
        doc=json.loads(path.read_bytes())
        if (type(doc) is not dict or set(doc)!={"schema_version","enabled","root","policy_sha256"}
            or doc["schema_version"]!=SCHEMA or doc["policy_sha256"]!=POLICY):
            return None,"untrusted_host_profile"
        if doc["enabled"] is not True:return None,"disabled_by_host"
        if type(doc["root"]) is not str or not doc["root"].strip():return None,"missing_asset_path"
        # Relative to the operator's profile, independent of application CWD.
        candidate=Path(os.path.abspath(path.parent/doc["root"]))
        if candidate.resolve()!=candidate or not candidate.is_dir():return None,"unavailable_asset_path"
        return candidate,"configured"
    except (OSError,UnicodeError,ValueError,RuntimeError):
        return None,"unreadable_host_profile"


@contextmanager
def api(key):
    """Use the existing verified import context. Never import the engineering branch by path."""
    before=product42.runtime()
    require(before["available"] and before["state"]=="ready","F42_NOT_READY")
    prior=products.v4.roster({key})
    with product42._imports({key},prior) as mods:
        yield mods[key]
    require(before==product42.runtime() and prior==products.v4.roster({key}),"RUNTIME_DRIFT")


def read_pages(spec,out,*,host_config=None,cancel=None):
    """A complete or degraded offline read. No model, dictionary or font is embedded."""
    check_cancel(cancel,"f51_pages")
    path,why=resolve_ocr(host_config=host_config)
    args=dict(assets=path,cancel=cancel,timeout=10)
    report=product42.supplement({"10":spec},out,**args)["10"]
    require(report["status"]!="error" and report.get("api")=="exchange_v42","F42_READ_FAILED")
    target=Path(out)/report["file"]
    require(target.name=="10.json" and guard.sha(target)==report["sha256"],"OCR_RECEIPT_DRIFT")
    doc=guard.load(target)
    with api("10") as text:
        text.validate(doc,expected_digest=doc["digest"])
        require(text.ASSET_ID==POLICY,"OCR_POLICY_DRIFT")
        if path is not None and doc["inventory"].get("status") not in ("deferred","unavailable"):
            require(text.inventory(path)==doc["inventory"],"OCR_ASSET_DRIFT")
    require([r["sha256"] for r in spec["pages"]]==report["sources"],"WRONG_PAGE")
    rejected=doc["ocr"]["status"]=="unavailable"
    if rejected:
        require(not doc["bindings"] and doc["raw_layout"]==doc["layout"],"INCOMPLETE_DOWNGRADE")
    else:
        require(path is not None and doc["inventory"]["status"]=="verified"
                and doc["ocr"]["provider"]=="CPUExecutionProvider"
                and doc["ocr"]["embedded_keys_verified"],"UNVERIFIED_PROVIDER")
    counts=dict(layout_boxes=sum(len(p["candidate_text_boxes_xyxy"]) for p in doc["raw_layout"]["pages"]),
                model_boxes=sum(len(p["regions"]) for p in doc["ocr"]["pages"]),
                recognized=sum(z["status"]=="measured" for p in doc["ocr"]["pages"] for z in p["regions"]),
                editable=len(doc["bindings"]))
    return dict(schema_version="f51.pages.1",host=why,policy=POLICY,counts=counts,raw=report,
                reason=(doc["ocr"].get("reason") if why=="configured" else why) if rejected else report["code"],
                rejected_files=doc["inventory"].get("issues",[]),revision=doc["digest"],approved=False),doc


def acquire_scopes(source,receipt,snapshot,review,frame):
    """At authorised asset acquisition only. Host provides the independently held snapshot.
    Do not call at replay to refresh a stale scope. No grants or resource ids are created.
    """
    result=source.raw
    require(type(frame) is int and source.video.reliable(frame) and
            result["selection"]["start_frame"]<=frame<result["selection"]["end_frame"] and
            digest(result)==receipt["result_digest"] and source.video.native_index_digest==receipt["index_digest"],
            "DETACHED_ACQUISITION")
    with api("09") as sku:
        scope=sku.commerce_scope(snapshot,review)
    require(snapshot["adoption"]["sourceId"]==result["sha256"] and
            snapshot["adoption"]["streamIndex"]==result["media"]["stream_index"],"SOURCE_MISMATCH")
    # R4.3 product42.bound_product checks this role-specific host contract itself.
    return {role:digest(dict(role=role,scope=scope,source=result["sha256"],
                 stream=result["media"]["stream_index"],selection=result["selection"],
                 frame=frame,camera=digest(source.packets["02"]))) for role in ROLES}


def observe(source,refs,pixels,receipt,snapshot,views,frame,*,review,expected_snapshot,expected_review,
            acquired_scopes=None,measurement=None,measurement_digest=None,cancel=None):
    """Analyse one real frame. Main and selected SKU images are mandatory for identity.
    Optional measurement is a trusted display-space mask/ROI, never tracker confidence.
    """
    check_cancel(cancel,"f51_product")
    opts={}
    if measurement is not None:
        import numpy as np
        raw=source.raw
        idx=frame-raw["selection"]["start_frame"]
        require(type(frame) is int and 0<=idx<len(pixels) and pixels[idx][0]==frame,"BAD_FRAME")
        im=pixels[idx][1]
        mask=measurement.get("observed")
        roi=measurement.get("roi_xywh")
        if mask is not None:
            require(isinstance(mask,np.ndarray) and mask.dtype==np.uint8 and mask.shape==im.shape[:2]
                    and not (mask>1).any(),"BINARY_DISPLAY_SUPPORT_REQUIRED")
            opts["support_mask"]=mask.copy()
        if roi is not None:opts["roi_xywh"]=list(roi)
        proof=dict(source_id=raw["sha256"],stream_index=raw["media"]["stream_index"],frame=frame,
                   pts=refs[idx]["pts"],time_base=refs[idx]["time_base"],selection=raw["selection"],
                   frame_digest=pixel_id(im),display_size_wh=list(im.shape[1::-1]),roi_xywh=roi,
                   index_digest=receipt["index_digest"],measurement_version=measurement.get("version"),
                   mask_sha256=sha256(mask.tobytes()).hexdigest() if mask is not None else None)
        require(set(measurement)<={"observed","roi_xywh","version"} and bool(opts)
                and bool(proof["measurement_version"]) and digest(proof)==measurement_digest,"UNBOUND_SUPPORT")
    else:
        require(measurement_digest is None,"MISSING_SUPPORT")
    answer=product42.bound_product(source,refs,pixels,receipt,snapshot,views,frame,
        review=review,expected_snapshot=expected_snapshot,expected_review=expected_review,
        asset_scopes=acquired_scopes or {},**opts)
    check_cancel(cancel,"f51_product_done")
    return dict(schema_version="f51.observation.1",raw=answer,
                observation_digest=measurement_digest,needs_review=True,approved=False)


def compare_field(doc,*,expected_digest,reference,observation,boxes):
    """Compare a caller-selected field on a matched pair of authorised item images.
    Accept only unique complete readings in the specified half-open display rectangles.
    """
    require(reference!=observation and len(boxes)==2,"MISSING_FIELD_PAIR")
    with api("10") as text:
        text.validate(doc,expected_digest=expected_digest)
    entries=[]
    for image_id,box in zip((reference,observation),boxes,strict=True):
        pages=[p for p in doc["layout"]["pages"] if p["source_id"]==image_id]
        require(len(pages)==1 and len(box)==4 and all(type(x) is int for x in box),"FIELD_SOURCE")
        page=pages[0]
        x,y,u,v=box
        require(0<=x<u<=page["display_width"] and 0<=y<v<=page["display_height"],"FIELD_BOUNDS")
        def inside(b):
            return x<=b[0]<b[2]<=u and y<=b[1]<b[3]<=v
        matches=[b for b in doc["bindings"] if b["source_id"]==image_id and b["page_id"]==page["page_id"]
                 and inside(b["box_xyxy"]) and b["orientation"]=="horizontal"]
        regions=[r for p in doc["ocr"]["pages"] if p["page_id"]==page["page_id"]
                 for r in p["regions"] if r["box_xyxy"][0]<u and r["box_xyxy"][2]>x
                 and r["box_xyxy"][1]<v and r["box_xyxy"][3]>y]
        hit=matches[0] if len(matches)==len(regions)==1 and regions[0]["status"]=="measured" else None
        entries.append(dict(source_id=image_id,box_xyxy=list(box),binding=hit))
    a,b=[p["binding"] for p in entries]
    state="unknown" if a is None or b is None else ("same_reading" if a["text"]==b["text"] else "text_difference")
    return dict(schema_version="f51.field.1",status=state,fields=entries,document_digest=expected_digest,
                identity_approved=False,manual_review=True,included_in_score=False)
