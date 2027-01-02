# WSYH R4.2 private adaptation from r41/ocr41.py 9b3e7db4213b5d65bb0fe0a2a34d91cc13e8d407b5b1b64d9574117d8c6900ad
"""Offline, bounded CPU text detection and CTC reading. No labels or templates."""
from pathlib import Path
from types import MappingProxyType
import weakref
import math
import numpy as np
import cv2
from engine.common.errors import check_cancel
from engine.common.serialization import file_digest
from f09_product.appearance import pixel_id
from f10_layout.regions import check, iou
from ._models import HERE, KEYS, PINS, Missing, load

VERSION="f10.db_ctc.41.3"
MAX_BOXES=96
_validated=weakref.WeakKeyDictionary()


def _predict(net, data):
    batch=np.ascontiguousarray(data.transpose(2,0,1)[None],dtype=np.float32)
    return net.run(None,{net.get_inputs()[0].name:batch})[0][0]


def _detect(im,scale):
    h,w=im.shape[:2]
    k=min(scale,960/max(w,h))
    sw,sh=[max(32,round(v*k/32)*32) for v in (w,h)]
    return cv2.resize(im,(sw,sh),interpolation=cv2.INTER_LINEAR).astype(np.float32)/127.5-1


def _proposals(net,im,scale):
    heat=_predict(net,_detect(im,scale))[0]
    h,w=im.shape[:2]
    sy,sx=h/heat.shape[0],w/heat.shape[1]
    contours,_=cv2.findContours((heat>.30).astype(np.uint8),cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_SIMPLE)
    if len(contours)>2048:
        raise Missing("proposal_budget")
    for contour in contours:
        x,y,bw,bh=cv2.boundingRect(contour)
        if min(bw,bh)<3:
            continue
        hit=np.zeros((bh,bw),np.uint8)
        cv2.drawContours(hit,[contour],0,1,-1,offset=(-x,-y))
        score=float(cv2.mean(heat[y:y+bh,x:x+bw],mask=hit)[0])
        if score<.5:
            continue
        pad=1.6*cv2.contourArea(contour)/max(cv2.arcLength(contour,True),1)
        box=[max(0,math.floor((x-pad)*sx)),max(0,math.floor((y-pad)*sy)),
             min(w,math.ceil((x+bw+pad)*sx)),min(h,math.ceil((y+bh+pad)*sy))]
        yield box,score


def _windows(n):
    start=0
    while start+960<n:
        yield start
        start+=800
    yield max(0,n-960)


def _refine(im,box):
    x,y,u,v=box
    crop=im[y:v,x:u]
    # A tight ink box is reliable only with a nearly flat outer ring.
    ring=np.vstack([crop[0],crop[-1],crop[:,0],crop[:,-1]]).astype(np.int16)
    bg=np.median(ring,axis=0)
    if np.quantile(np.max(np.abs(ring-bg),axis=1),.85)>27:
        return box
    mask=np.max(np.abs(crop.astype(np.int16)-bg),axis=2)>43
    yy,xx=np.nonzero(mask)
    if len(xx)<8:
        return box
    out=[int(x+xx.min()),int(y+yy.min()),int(x+xx.max()+1),int(y+yy.max()+1)]
    if min(out[2]-out[0],out[3]-out[1])<4 or iou(out,box)<.23:
        return box
    return out


def _strips(crop):
    # For stacked upright characters, split on background gutters before CTC.
    gray=cv2.cvtColor(crop,cv2.COLOR_BGR2GRAY).astype(np.int16)
    bg=np.median(np.r_[gray[:,0],gray[:,-1]])
    rows=np.any(np.abs(gray-bg)>50,axis=1)
    indices=np.flatnonzero(rows)
    if not len(indices):
        return
    chunks=np.split(indices,np.flatnonzero(np.diff(indices)>max(2,gray.shape[1]*.09))+1)
    if 2<=len(chunks)<=32 and min(map(len,chunks))>=gray.shape[1]*.33:
        side=gray.shape[1]
        tiles=[cv2.resize(crop[s[0]:s[-1]+1],(side,side)) for s in chunks]
        yield np.hstack(tiles)


class Reader:
    __slots__=("nets","chars","checked","__weakref__")

    def __init__(self,root=HERE):
        nets,chars,self.checked=load(Path(root))
        self.nets=MappingProxyType(nets)
        self.chars=tuple(chars)
        _validated[self]=(self.nets,self.chars,self.checked)

    def decode(self,crop):
        h,w=crop.shape[:2]
        width=math.ceil(48*w/h)
        if width>1536:
            return "",0.,0.
        data=np.zeros((48,max(width,320),3),np.float32)
        data[:,:width]=cv2.resize(crop,(width,48)).astype(np.float32)/127.5-1
        prob=_predict(self.nets["rec"],data)
        if prob.ndim!=2 or prob.shape[1]!=len(self.chars):
            raise Missing("vocabulary_size")
        ids=prob.argmax(axis=1)
        idx=np.flatnonzero((ids>0)&(ids!=np.r_[-1,ids[:-1]]))
        if not len(idx):
            return "",0.,0.
        conf=prob[idx,ids[idx]]
        text="".join(self.chars[i] for i in ids[idx])
        return text,float(conf.mean()),float(conf.min())

    def audit_cells(self,im,box,text,low):
        """Look for a silent CTC deletion or a weak glyph in regular, separated Han text."""
        x,y,u,v=box
        h=v-y
        if not (2<=len(text)<=24 and all("\u3400"<=ch<="\u9fff" for ch in text)):
            return None
        if low>=.80 and (u-x)<=1.33*h*len(text):
            return None
        padded=im[max(0,y-2):v+2,x:u]
        bg=np.median(np.vstack((padded[0],padded[-1])),axis=0)
        ink=np.max(np.abs(im[y:v,x:u].astype(np.int16)-bg),axis=2)>65
        cols=np.flatnonzero(ink.any(axis=0))
        if not len(cols):
            return None
        groups=np.split(cols,np.flatnonzero(np.diff(cols)>max(2,round(.15*h)))+1)
        if not len(text)<=len(groups)<=len(text)+2:
            return None
        widths=[q[-1]-q[0]+1 for q in groups]
        if min(widths)<.55*h or max(widths)>1.4*h:
            return None
        votes=[]
        for q in groups:
            l,r=int(x+q[0]),int(x+q[-1]+1)
            word,_,conf=self.decode(im[max(0,y-3):v+3,max(0,l-2):r+2])
            votes.append(dict(box_xyxy=[l,y,r,v],candidate=word,confidence=conf))
        tentative=[q["candidate"] if len(q["candidate"])==1 and q["confidence"]>=.75
                   else "\ufffd" for q in votes]
        if len(text)==len(groups):
            for idx,(vote,ch) in enumerate(zip(votes,text)):
                tentative[idx]=ch if tentative[idx]==ch else "\ufffd"
        elif "".join(tentative).replace("\ufffd","")!=text:
            # A mismatch is a review request, never a licence to insert new words.
            return dict(cells=votes,diagnostic_text=None)
        if "\ufffd" not in tentative:
            return None
        return dict(cells=votes,diagnostic_text="".join(tentative))

    def read(self,im,box,advanced):
        x,y,u,v=box
        pad=round(min(v-y,u-x)*.14) if advanced else 0
        crop=im[max(0,y-pad):v+pad,max(0,x-pad):u+pad]
        vertical=(v-y)>1.8*(u-x)
        inputs=[("horizontal",crop)]
        if vertical and advanced:
            inputs=[("stacked",tile) for tile in _strips(crop)]
            inputs.extend([("clockwise",cv2.rotate(crop,cv2.ROTATE_90_COUNTERCLOCKWISE)),
                           ("counterclockwise",cv2.rotate(crop,cv2.ROTATE_90_CLOCKWISE))])
        votes=[(*self.decode(data),kind) for kind,data in inputs]
        text,mean,low,kind=max(votes,key=lambda row:row[1]+.10*row[2])
        ok=bool(text.strip()) and mean>=.78 and low>=.44
        audit=self.audit_cells(im,box,text,low) if advanced and ok and not vertical else None
        row=dict(box_xyxy=box,orientation=kind,confidence=mean,min_confidence=low,
                 status="measured" if ok else "unknown",text=text if ok else None,
                 diagnostic_text=text if ok else None,reason=None if ok else "uncertain_ctc")
        if audit:
            row.update(audit,text=None,uncorrected_ctc=text,reason="shape_ctc_disagreement",
                       status="partial" if audit["diagnostic_text"] else "unknown")
        return row

    def page(self,im,advanced,cancel):
        h,w=im.shape[:2]
        items=[]
        for y in (_windows(h) if advanced else [0]):
            for x in (_windows(w) if advanced else [0]):
                check_cancel(cancel,"f10_detector")
                part=im[y:y+960,x:x+960] if advanced else im
                for (l,t,u,v),score in _proposals(self.nets["det"],part,2 if advanced else 1):
                    box=[x+l,y+t,x+u,y+v]
                    if advanced:
                        box=_refine(im,box)
                    items.append((box,score))
                    if len(items)>MAX_BOXES*4:
                        raise Missing("region_budget")
        kept=[]
        for box,score in sorted(items,key=lambda row:-row[1]):
            if any(iou(box,b)>.45 for b,_ in kept):
                continue
            kept.append((box,score))
        if len(kept)>MAX_BOXES:
            raise Missing("region_budget")
        regions=[]
        for box,score in sorted(kept,key=lambda row:(row[0][1],row[0][0])):
            check_cancel(cancel,"f10_recognition")
            regions.append(dict(self.read(im,box,advanced),box_score=score))
        return regions


def validated_reader(reader,root=HERE):
    if reader is None:
        reader=Reader(root)
    check(type(reader) is Reader and reader in _validated and
          all(prev is now for prev,now in zip(_validated[reader],(reader.nets,reader.chars,reader.checked))),
          "UNVERIFIED_READER")
    return reader


def recognize_pages(rows,*,reader=None,root=HERE,method="adaptive",cancel=None):
    check(method in ("single","adaptive"),"OCR_METHOD")
    info=dict(schema_version="f10.read.v41",algorithm_version=VERSION,method=method,
              coordinate_space="display_pixels_xyxy_half_open",source_digest=file_digest(Path(__file__)),
              runtime_digest=file_digest(HERE/"_models.py"),model_sha256=dict(PINS),dictionary_sha256=KEYS,
              external_text_used=False,provider="CPUExecutionProvider",runtime="onnxruntime-1.28.0")
    pages=[]
    seen=set()
    try:
        check_cancel(cancel,"f10_load")
        engine=validated_reader(reader,root)
        for row in rows:
            check_cancel(cancel,"f10_page")
            check(isinstance(row,dict) and set(row)=={"name","im"} and isinstance(row["name"],str)
                  and row["name"] and row["name"] not in seen and len(pages)<16,"PIXELS_ONLY")
            seen.add(row["name"])
            im=row["im"]
            check(isinstance(im,np.ndarray) and im.dtype==np.uint8 and im.ndim==3 and im.shape[2]==3 and
                  min(im.shape[:2])>=8 and max(im.shape[:2])<=8192 and im.size<=7500000,"BGR_LIMIT")
            regions=engine.page(im,method=="adaptive",cancel)
            status="unknown" if not regions or not any(q["text"] for q in regions) else (
                "partial" if any(not q["text"] for q in regions) else "measured")
            pages.append(dict(page_id=row["name"],page_index=len(pages),source_id=pixel_id(im),
                              display_size_wh=list(im.shape[1::-1]),regions=regions,status=status))
        check(bool(pages),"EMPTY_OCR")
    except (OSError,ImportError,Missing) as exc:
        reason=str(exc) if isinstance(exc,Missing) else type(exc).__name__
        return dict(info,status="unavailable",pages=[],reason=reason,characters=None)
    state="measured" if all(p["status"]=="measured" for p in pages) else (
        "unknown" if all(p["status"]=="unknown" for p in pages) else "partial")
    return dict(info,status=state,pages=pages,embedded_keys_verified=engine.checked)
