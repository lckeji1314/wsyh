"""Optional WSYH picture reader. Public API consumes pixels or RC2 authorised specs."""
from pathlib import Path
from hashlib import sha256
import json,sys
import numpy as np
from engine.common.errors import check_cancel
from engine.common.serialization import digest,file_digest
from f09_product.appearance import pixel_id
from f10_layout.pages import analyze_pages
from f10_layout.regions import check,quad
from ._models import Missing
from .edit import change,render,validate

VERSION="10.4.2"
HERE=Path(__file__).resolve().parent
ASSET_ID="2e720e20d04cd8eb87a4c537b85c7cac7156debc4d1a2534f125eb42a7db0b77"


def _contract():
    raw=(HERE/"assets.json").read_bytes()
    check(sha256(raw).hexdigest()==ASSET_ID,"ASSET_POLICY_DRIFT")
    return json.loads(raw)


def _code():
    return {p.name:file_digest(p) for p in sorted(HERE.glob("*.py"))}


def inventory(assets=None):
    """An asset root is trusted host configuration, never taken from page data."""
    status=dict(schema_version="f10.inventory.v42",policy=ASSET_ID,verified=[],issues=[])
    if assets is None:
        return dict(status,status="disabled",reason="no_asset_root")
    root=Path(assets).absolute()
    if root.resolve()!=root:
        return dict(status,status="unavailable",reason="redirected_asset_root")
    for rel,pin in _contract()["sha256"].items():
        p=root/rel
        try:
            if not p.is_file():
                problem="missing"
            elif p.resolve()!=p or p.stat().st_nlink!=1 or p.stat().st_size>24_000_000:
                problem="unapproved_file"
            elif file_digest(p)!=pin:
                problem="digest_mismatch"
            else:
                status["verified"].append(rel)
                continue
        except OSError:
            problem="unreadable"
        status["issues"].append(dict(file=rel,reason=problem))
    return dict(status,status="unavailable",reason="asset_check_failed") if status["issues"] else dict(
        status,status="verified",reason=None)


def _pixels(im):
    h,w=im.shape[:2]
    return sha256(f"{w}x{h}:bgr8:".encode()+im.tobytes()).hexdigest()


def _unavailable(reason):
    return dict(schema_version="f10.read.v42",status="unavailable",reason=reason,characters=None,
                pages=[],external_text_used=False)


def _read(rows,assets,timeout,cancel):
    if assets is None:
        return inventory(),_unavailable("no_asset_root")
    if sys.platform!="win32":
        return inventory(assets),_unavailable("unverified_runtime_platform")
    from ._slot import media
    from ._ocr import recognize_pages
    try:
        with media(timeout=timeout,cancel=cancel or (lambda:False)):
            inv=inventory(assets)
            if inv["status"]!="verified":
                return inv,_unavailable(inv["reason"])
            data=recognize_pages(rows,root=Path(assets),cancel=cancel)
            check(inventory(assets)==inv,"ASSET_CHANGED_DURING_CALL")
            return inv,data
    except TimeoutError:
        return dict(status="deferred",policy=ASSET_ID),_unavailable("media_slot_timeout")
    except (OSError,ImportError,Missing) as err:
        return dict(status="unavailable",policy=ASSET_ID),_unavailable(type(err).__name__)


def _extract(rows,base,assets,timeout,cancel):
    check(0<timeout<=60 and len(base["pages"])==len(rows),"LIMIT_OR_PAGE_COUNT")
    before=_code()
    for page,row in zip(base["pages"],rows,strict=True):
        check(page["page_id"]==row["name"] and page["pixel_digest"]==_pixels(row["im"]),"DETACHED_PAGE")
    inv,data=_read(rows,assets,timeout,cancel)
    bindings=[]
    if data["status"]!="unavailable":
        check(len(data["pages"])==len(rows),"INCOMPLETE_READ")
        derived=[]
        for page,row,result in zip(base["pages"],rows,data["pages"],strict=True):
            check(result["source_id"]==pixel_id(row["im"]) and result["page_id"]==page["page_id"],
                  "OCR_PAGE_MISMATCH")
            selected=[dict(quad_xy=quad(q["box_xyxy"]),text=q["text"],score=q["confidence"])
                      for q in result["regions"] if q["status"]=="measured" and q["text"]]
            derived.append(dict(row,external=selected,source_sha256=page["source_id"]
                         if page["source_kind"]=="png_bytes" else None))
        layout=analyze_pages(derived,cancel)
        for page,observed in zip(layout["pages"],data["pages"],strict=True):
            layers=[z for z in page["layers"] if z.get("origin")=="external_box"]
            complete=[z for z in observed["regions"] if z["status"]=="measured" and z["text"]]
            check(len(layers)==len(complete),"MISSING_LAYER")
            for layer in layers:
                match=[z for z in complete if z["box_xyxy"]==layer["box_xyxy"] and z["text"]==layer["text"]]
                check(len(match)==1,"AMBIGUOUS_LAYER")
                bindings.append(dict(page_id=page["page_id"],layer_id=layer["id"],
                    read_source_id=observed["source_id"],read_region_digest=digest(match[0]),
                    source_id=page["source_id"],pixel_digest=page["pixel_digest"],text=layer["text"],
                    box_xyxy=layer["box_xyxy"],source_crop_sha256=layer["source_crop_sha256"],
                    orientation=match[0]["orientation"],origin="offline_pixels",status="candidate"))
    else:
        layout=base
    for page,orig,row in zip(layout["pages"],base["pages"],rows,strict=True):
        check(page["source_id"]==orig["source_id"] and
              page["pixel_digest"]==orig["pixel_digest"]==_pixels(row["im"]),"PIXELS_CHANGED")
    check_cancel(cancel,"f10_publish")
    check(_code()==before,"SOURCE_CHANGED")
    report=dict(schema_version="f10.editable.v42",version=VERSION,layout=layout,raw_layout=base,
                ocr=data,inventory=inv,bindings=bindings,edits=[],source_digest=digest(before),
                external_text_used=False,original="keep_by_id",human_approved=False)
    report["digest"]=digest(report)
    validate(report)
    return report


def extract(rows,*,assets=None,timeout=15,cancel=None):
    """Up to 16 pages, pixels only. Retain the original at the caller."""
    items=[]
    total=0
    for item in rows:
        check_cancel(cancel,"f10_pages")
        check(len(items)<16 and type(item) is dict and set(item)=={"name","im"} and
              isinstance(item["im"],np.ndarray),"PIXELS_ONLY")
        total+=item["im"].size
        check(total<=36_000_000,"TOTAL_PAGE_BUDGET")
        items.append(dict(item))
    return _extract(items,analyze_pages(items,cancel),assets,timeout,cancel)


def from_rc2(spec,*,assets=None,timeout=15,cancel=None):
    """Read the same authorised PNG spec through actual RC2 layout and PNG consumers."""
    import products
    check(file_digest(Path(products.__file__))=="28450667ffddef5de8af7ce7ad4bb2bfba3677197a0552a4507db22491b8eee5",
          "UNREVIEWED_RC2")
    check(type(spec) is dict and set(spec)=={"pages"} and type(spec["pages"]) is list and
          0<len(spec["pages"])<=16,"INVALID_PAGE_SPEC")
    rows=[]
    total=0
    for p in spec["pages"]:
        check_cancel(cancel,"f10_page")
        check(type(p) is dict and set(p)=={"page_id","sha256","authorized","path"},"PAGE_FIELDS")
        im=products.png(p)
        total+=im.size
        check(total<=36_000_000,"TOTAL_PAGE_BUDGET")
        rows.append(dict(name=p["page_id"],im=im))
    raw=products.layout(spec)
    result=_extract(rows,raw,assets,timeout,cancel)
    check(file_digest(Path(products.__file__))=="28450667ffddef5de8af7ce7ad4bb2bfba3677197a0552a4507db22491b8eee5",
          "RC2_CHANGED")
    return result
