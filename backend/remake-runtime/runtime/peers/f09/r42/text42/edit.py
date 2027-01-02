"""Reviewable text changes on known uniform backgrounds. No hidden-image synthesis."""
from copy import deepcopy
from hashlib import sha256
import sys
import cv2
import numpy as np
from engine.common.errors import EngineError
from engine.common.serialization import digest
from f10_layout.pages import sources
from f10_layout.regions import check


def validate(document,*,expected_digest=None):
    from . import _code,VERSION,ASSET_ID
    check(document["schema_version"]=="f10.editable.v42" and document["version"]==VERSION and
          document["digest"]==digest({k:v for k,v in document.items() if k!="digest"}) and
          document["source_digest"]==digest(_code()) and document["layout"]["versions"]==sources() and
          document["inventory"]["policy"]==ASSET_ID,"DETACHED_VERSION")
    check(expected_digest is None or document["digest"]==expected_digest,"STALE_EDIT")
    from collections import Counter
    observed=document["ocr"]["pages"]
    pages=document["layout"]["pages"]
    check(len(pages)==len(document["raw_layout"]["pages"]),"PAGE_COUNT_CHANGED")
    if document["ocr"]["status"]=="unavailable":
        check(not observed and not document["bindings"],"UNAVAILABLE_WITH_READINGS")
    else:
        check(len(observed)==len(pages) and document["inventory"]["status"]=="verified","INCOMPLETE_OCR")
    readings={}
    expected=Counter()
    for idx,page in enumerate(observed):
        stored=pages[idx]
        raw=document["raw_layout"]["pages"][idx]
        check(page["page_index"]==idx and page["page_id"]==stored["page_id"]==raw["page_id"]
              and stored["source_id"]==raw["source_id"] and stored["pixel_digest"]==raw["pixel_digest"]
              and page["display_size_wh"]==[stored["display_width"],stored["display_height"]]
              and page["page_id"] not in readings,"PAGE_DRIFT")
        readings[page["page_id"]]=page
        for region in page["regions"]:
            if region["status"]=="measured":
                check(isinstance(region["text"],str) and region["text"] and
                      region["text"]==region["diagnostic_text"],"INVALID_READING")
                expected[page["page_id"],digest(region)]+=1
    check(all(n==1 for n in expected.values()),"DUPLICATE_READING")
    keys={}
    for q in document["bindings"]:
        read=readings.get(q["page_id"])
        check(read is not None and read["source_id"]==q["read_source_id"],"READ_SOURCE_MISMATCH")
        slot=(q["page_id"],q["read_region_digest"])
        check(expected[slot]==1,"READ_REGION_DRIFT")
        expected[slot]-=1
        matches=[r for r in read["regions"] if r["box_xyxy"]==q["box_xyxy"]]
        check(len(matches)==1 and digest(matches[0])==slot[1] and matches[0]["status"]=="measured"
              and matches[0]["text"]==q["text"] and matches[0]["orientation"]==q["orientation"],
              "UNVERIFIED_GLYPHS")
        page=pages[read["page_index"]]
        layers=[l for l in page["layers"] if l["id"]==q["layer_id"]]
        check(len(layers)==1 and layers[0].get("origin")=="external_box","DETACHED_LAYER")
        layer=layers[0]
        key=q["page_id"],q["layer_id"]
        check(key not in keys and page["source_id"]==q["source_id"] and page["pixel_digest"]==q["pixel_digest"]
              and all(layer[k]==q[k] for k in ("box_xyxy","source_crop_sha256","text")),"INVALID_LAYER")
        keys[key]=q
    check(not any(expected.values()),"MISSING_BINDING")
    seen=set()
    for entry in document["edits"]:
        key=entry["page_id"],entry["layer_id"]
        check(key not in seen and key in keys and digest(keys[key])==entry["binding_digest"],"STALE_LAYER")
        seen.add(key)
        check(type(entry["text"]) is str and 1<=len(entry["text"])<=80 and
              entry["text"].isprintable() and "\ufffd" not in entry["text"],"INVALID_REPLACEMENT")
    return keys


def change(document,page_id,layer_id,text,*,expected_digest):
    check(document["digest"]==expected_digest,"STALE_EDIT")
    keys=validate(document)
    check((page_id,layer_id) in keys,"UNRECOGNIZED_LAYER")
    record=keys[page_id,layer_id]
    updated=deepcopy(document)
    updated["edits"]=[e for e in updated["edits"] if (e["page_id"],e["layer_id"])!=(page_id,layer_id)]
    if text!=record["text"]:
        updated["edits"].append(dict(page_id=page_id,layer_id=layer_id,text=text,
                               binding_digest=digest(record),approval="pending_review"))
    updated.pop("digest")
    updated["digest"]=digest(updated)
    validate(updated)
    return updated


def _separated_cells(patch,bg,word):
    """Accept only unambiguous whitespace-separated columns, without assuming a font."""
    active=np.max(np.abs(patch.astype(np.float32)-bg),axis=2)>22
    occupied=np.flatnonzero(active.any(axis=0))
    if not occupied.size:return None
    columns=np.split(occupied,np.flatnonzero(np.diff(occupied)>1)+1)
    if len(columns)!=len(word) or any(b[0]-a[-1]<4 for a,b in zip(columns,columns[1:])):
        return None
    return [(int(q[0]),int(q[-1]+1)) for q in columns]


def _draw(im,record,text,family):
    if record["orientation"]!="horizontal":
        return "orientation_requires_review"
    x,y,u,v=record["box_xyxy"]
    if sha256(im[y:v,x:u].tobytes()).hexdigest()!=record["source_crop_sha256"]:
        return "overlap_or_crop_mismatch"
    if min(x,y,im.shape[1]-u,im.shape[0]-v)<2:
        return "no_clean_margin"
    border=np.vstack([im[y-2:y,x-2:u+2].reshape(-1,3),im[v:v+2,x-2:u+2].reshape(-1,3),
                      im[y:v,x-2:x].reshape(-1,3),im[y:v,u:u+2].reshape(-1,3)])
    bg=np.median(border,axis=0)
    if np.max(np.abs(border-bg))>12:
        return "background_unverified"
    patch=im[y:v,x:u]
    flat=patch.reshape(-1,3).astype(np.float32)
    distances=np.linalg.norm(flat-bg,axis=1)
    fg=np.median(flat[distances>=np.percentile(distances,94)],axis=0)
    color=fg-bg
    if np.linalg.norm(color)<65:
        return "insufficient_contrast"
    alpha=np.clip((flat-bg)@color/(color@color),0,1)
    if np.max(np.abs(flat-bg-alpha[:,None]*color))>22:
        return "mixed_pixels"
    from ._font import raster
    h=v-y
    glyphs=raster(family,max(12,min(64,round(1.08*h))),"".join(dict.fromkeys(text)))
    bits=[]
    for character in text:
        tile=glyphs[character]
        if bits:bits.append(np.zeros((tile.shape[0],max(2,round(.18*h))),np.uint8))
        bits.append(tile)
    ink=np.concatenate(bits,axis=1)
    yy,xx=np.nonzero(ink>20)
    if not len(xx):return "missing_ink"
    ink=ink[yy.min():yy.max()+1,xx.min():xx.max()+1]
    if not .55<((u-x)*ink.shape[0]/(h*ink.shape[1]))<1.7:
        return "layout_overflow"
    mask=cv2.resize(ink,(u-x,h),interpolation=cv2.INTER_AREA).astype(np.float32)/255
    replacement=np.rint(bg+mask[:,:,None]*color).clip(0,255).astype(np.uint8)
    previous=record["text"]
    old=_separated_cells(patch,bg,previous)
    new=_separated_cells(replacement,bg,text)
    if old and new and len(old)==len(new):
        # Keep byte-exact neighbouring symbols. Reject split/merged or displaced cells.
        cells=patch.copy()
        # A run may start with a narrow ideograph. Fit the changed span to
        # the adjacent verified gutters, not the original character widths.
        changed=np.flatnonzero([a!=b for a,b in zip(previous,text)])
        for span in np.split(changed,np.flatnonzero(np.diff(changed)>1)+1):
            if len(span)==0:continue
            i,j=int(span[0]),int(span[-1])
            l,r=old[i][0],old[j][1]
            a,b=new[i][0],new[j][1]
            lo=(old[i-1][1]+l)//2 if i else 0
            hi=(old[j+1][0]+r)//2 if j+1<len(old) else u-x
            if b-a>1.20*(hi-lo) or abs((a+b)-(l+r))>hi-lo:
                return "uncertain_alignment"
            width=min(b-a,hi-lo)
            start=max(lo,min(hi-width,round((l+r-width)/2)))
            cells[:,lo:hi]=bg
            cells[:,start:start+width]=cv2.resize(replacement[:,a:b],(width,h),interpolation=cv2.INTER_AREA)
        replacement=cells
    patch[:]=replacement
    return None


def render(document,page_id,bgr,*,family=None,expected_digest=None):
    """Returns (fresh BGR, evidence). Atomic per page. Caller explicitly selects an approved font."""
    from . import _pixels
    keys=validate(document,expected_digest=expected_digest)
    page=next((p for p in document["layout"]["pages"] if p["page_id"]==page_id),None)
    check(page is not None and isinstance(bgr,np.ndarray) and bgr.dtype==np.uint8 and
          bgr.shape==(page["display_height"],page["display_width"],3) and
          _pixels(bgr)==page["pixel_digest"],"WRONG_SOURCE")
    edits=[e for e in document["edits"] if e["page_id"]==page_id]
    info=dict(page_id=page_id,source_id=page["source_id"],input_digest=_pixels(bgr),
              project_digest=document["digest"],font=None)
    def keep(reason=None):
        return bgr.copy(),dict(info,status="unchanged" if reason is None else "unavailable",
                               reason=reason,output_digest=_pixels(bgr),changed_pixels=0)
    if not edits:return keep()
    if not family or sys.platform!="win32":return keep("font_not_provided")
    out=bgr.copy()
    try:
        from ._font import inspect_font
        info["font"]=inspect_font(family)
        for edit in edits:
            reason=_draw(out,keys[page_id,edit["layer_id"]],edit["text"],family)
            if reason:return keep(reason)
    except (EngineError,OSError,AttributeError) as err:
        return keep(getattr(err,"code","font_unavailable"))
    return out,dict(info,status="preview",output_digest=_pixels(out),
                    changed_pixels=int(np.count_nonzero(np.any(out!=bgr,axis=2))))
