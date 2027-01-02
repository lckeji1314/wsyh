"""Pixel measurements, without semantic labels or a font database."""
import math
import cv2
import numpy as np
from vendor10 import rea,photo
from engine.common.errors import EngineError


def check(ok, code):
    if not ok:
        raise EngineError(code,f"F10 layout input or evidence is invalid ({code})",stage="layout")


def rgb(color):
    return "#%02x%02x%02x" % tuple(int(round(float(v))) for v in color[::-1])


def area(b):
    return (b[2]-b[0])*(b[3]-b[1])


def intersection(a,b):
    return max(0,min(a[2],b[2])-max(a[0],b[0]))*max(0,min(a[3],b[3])-max(a[1],b[1]))


def iou(a,b):
    overlap=intersection(a,b)
    return overlap/(area(a)+area(b)-overlap)


def quad_box(q,w,h):
    check(type(q) is list and len(q)==4 and all(isinstance(p,list) and len(p)==2 and
          all(type(x) in (int,float) and math.isfinite(x) and 0<=x<=limit
              for x,limit in zip(p,(w,h))) for p in q),"INVALID_QUAD")
    v=np.asarray(q,np.float32)
    check(cv2.isContourConvex(v) and cv2.contourArea(v)>=2,"INVALID_QUAD")
    return [*map(math.floor,v.min(0)),*map(math.ceil,v.max(0))]


def quad(box):
    x,y,u,v=box
    return [[x,y],[u,y],[u,v],[x,v]]


def glyphs(im, polarity):
    # Dark and bright strokes against a slowly varying field. Connected
    # components are proposals only; a long line of icons can look like text.
    gray=cv2.cvtColor(im,cv2.COLOR_BGR2GRAY)
    blurred=cv2.GaussianBlur(gray,(0,0),2.6)
    contrasting=(cv2.absdiff(gray,blurred)>21)
    kernel=np.ones((9,9),np.uint8)
    if polarity is None:
        strokes=cv2.max(cv2.morphologyEx(gray,cv2.MORPH_BLACKHAT,kernel),
                        cv2.morphologyEx(gray,cv2.MORPH_TOPHAT,kernel))
    else:
        strokes=cv2.morphologyEx(gray,polarity,kernel)
    _,_,stats,_=cv2.connectedComponentsWithStats(((strokes>36)&contrasting).astype(np.uint8))
    keep=[]
    for x,y,w,h,count in stats[1:].tolist():
        if 5<=h<=max(10,min(180,im.shape[0]*.32)) and 2<=w<=h*1.4 and count>=.12*w*h:
            keep.append([x,y,x+w,y+h])
    return keep


def _join(im,candidates,fixed,*,wide=False):
    check(len(candidates)<=4000,"TOO_MANY_GLYPHS")
    if not candidates:
        return []
    # Compare two ways to join fragments on the very same stroke boxes.
    scale=float(np.median([v-y for x,y,u,v in candidates]))
    ratio=1. if fixed else min(1.5,max(.25,(9 if wide else 12)/max(scale,1)))
    h,w=im.shape[:2]
    small=np.zeros((math.ceil(h*ratio),math.ceil(w*ratio)),np.uint8)
    for x,y,u,v in candidates:
        small[int(y*ratio):math.ceil(v*ratio),int(x*ratio):math.ceil(u*ratio)]=1
    regions=rea._boxes_from_mask(small,.00002)
    check(len(regions)<=1600,"TOO_MANY_REGIONS")
    lines=[]
    for x,y,bw,bh in regions:
        parts=[p for p in candidates if x<=ratio*(p[0]+p[2])/2<x+bw
               and y<=ratio*(p[1]+p[3])/2<y+bh]
        if len(parts)<3:
            continue
        if wide:
            heights=np.array([p[3]-p[1] for p in parts])
            if (len(parts)<4 or heights.min()<.75*heights.max() or
                    np.ptp([p[3] for p in parts])>.25*heights.max()):
                continue
        l,t,r,b=min(p[0] for p in parts),min(p[1] for p in parts),max(p[2] for p in parts),max(p[3] for p in parts)
        typical=float(np.median([p[3]-p[1] for p in parts]))
        if r-l>=1.3*(b-t) and b-t<=1.85*typical:
            lines.append([l,t,r,b])
    return sorted(lines,key=lambda box:(box[1],box[0]))


def line_boxes(im,mode="adaptive"):
    if mode in ("fixed","combined"):
        return _join(im,glyphs(im,None),mode=="fixed")
    check(mode=="adaptive","UNKNOWN_TEXT_METHOD")
    # Bright inter-letter gaps can join dark neighbouring glyphs if polarity
    # is discarded before connected-component extraction.
    rows=[]
    for op in (cv2.MORPH_BLACKHAT,cv2.MORPH_TOPHAT):
        shapes=glyphs(im,op)
        normal=_join(im,shapes,False)
        rows.extend(normal)
        unused=[s for s in shapes if not any(intersection(s,row) for row in normal)]
        if len(unused)>=4:
            rows.extend(_join(im,unused,False,wide=True))
    keep=[]
    for box in sorted(rows,key=area,reverse=True):
        if not any(intersection(box,r)>.65*min(area(box),area(r)) for r in keep):
            keep.append(box)
    return sorted(keep,key=lambda b:(b[1],b[0]))


def text_region(im,q,provided=None):
    h,w=im.shape[:2]
    box=quad_box(q,w,h)
    x,y,u,v=box
    # Crop around the element so the upstream colour estimator doesn't
    # allocate a full page mask for each word. Preserve original geometry.
    x0,y0=max(0,x-6),max(0,y-6)
    window=im[y0:v+6,x0:u+6]
    check((v-y)*(u-x)<=1_500_000,"TEXT_REGION_TOO_LARGE")
    word=None
    score=None
    if provided is not None:
        word=provided.get("text")
        score=provided.get("score")
        check(word is None or (isinstance(word,str) and 0<len(word)<=4096),"INVALID_TEXT")
        check(score is None or type(score) in (float,int) and 0<=score<=1,"INVALID_SCORE")
    # Convert half-open outer edges to pixel centres for fillPoly.
    pts=np.asarray(q,np.float64)
    local=np.floor(pts-(pts>pts.mean(axis=0))*1e-4).astype(np.int32)-[x0,y0]
    cv2.setRNGSeed(17)
    measured=photo.build_text_layout({"rec_polys":[local.tolist()],"rec_texts":[word or ""]},
                                     window.shape[1],window.shape[0],window)["regions"][0]
    style=measured.get("style") or {}
    color=style.get("text_color_hex") if "background_cluster_bgr" in style else None
    return dict(kind="text",box_xyxy=box,quad_xy=q,text=word,
                recognition_status="external_text" if word is not None else "unrecognized",
                origin="external_box" if provided is not None else "pixel_candidate",
                external_score=score,foreground_hex=color,
                line_height_px=v-y,font_family=None,
                font_weight_hint=style.get("font_weight_hint","unknown"),
                angle_deg_clockwise=round(math.degrees(math.atan2(q[1][1]-q[0][1],q[1][0]-q[0][0])),3),
                editable_fields=["box_xyxy","text","foreground_hex"],
                opacity=None,order_status="inferred")


def structure(im,external=None):
    h,w=im.shape[:2]
    boxes=line_boxes(im)
    if external is not None:
        check(isinstance(external,list) and len(external)<=256,"INVALID_EXTERNAL_BOXES")
        check(all(isinstance(z,dict) and set(z)<={"quad_xy","text","score"} and "quad_xy" in z
                  for z in external),"INVALID_EXTERNAL_BOXES")
    texts=[text_region(im,z["quad_xy"],z) for z in (external or [])]
    texts.extend(text_region(im,quad(box)) for box in boxes
                 if not any(iou(box,r["box_xyxy"])>=.8 for r in texts))
    check(len(texts)<=256,"TOO_MANY_TEXT_ROWS")
    texts.sort(key=lambda r:(r["box_xyxy"][1],r["box_xyxy"][0]))
    bg=rea.ground(im)
    scale=min(1.,640/max(h,w))
    size=(max(1,round(w*scale)),max(1,round(h*scale)))
    proxy=cv2.resize(im,size,interpolation=cv2.INTER_AREA)
    normalized=[[x/w,y/h,(u-x)/w,(v-y)/h] for x,y,u,v in (r["box_xyxy"] for r in texts)]
    layout=rea.layout(rea.layer_mask(proxy,normalized))
    # A fine-detail mask alone drops the interior of large, flat colour areas.
    # Compare each pixel to the measured border colour at original resolution.
    mask=np.zeros((h,w),np.uint8)
    for y in range(0,h,256):
        mask[y:y+256]=(np.max(np.abs(im[y:y+256].astype(np.int16)-bg.astype(np.int16)),axis=2)>24)
    for r in texts:
        x,y,u,v=r["box_xyxy"]
        mask[y:v,x:u]=0
    objects=[]
    _,labels,stats,_=cv2.connectedComponentsWithStats(mask)
    for j in np.flatnonzero(stats[:,4]>=max(24,w*h*.0005)):
        if j==0:
            continue
        x,y,ww,hh,n=map(int,stats[j])
        if min(ww,hh)<4:
            continue
        check(len(objects)<256,"TOO_MANY_OBJECTS")
        pixels=im[y:y+hh,x:x+ww]
        region=labels[y:y+hh,x:x+ww]==j
        sample=pixels[region][::max(1,n//4000)]
        objects.append(dict(kind="region",box_xyxy=[x,y,x+ww,y+hh],foreground_hex=rgb(np.median(sample,axis=0)),
                       fill_ratio=round(n/(ww*hh),5),visible_pixels=n,
                       editable_fields=["box_xyxy"],origin="border_contrast",order_status="unknown"))
    objects.sort(key=lambda r:(-area(r["box_xyxy"]),r["box_xyxy"]))
    return {"background_hex":rgb(bg),"detail_grid":layout.round(5).tolist() if layout.any() else None,
            "regions":objects,"text":texts,"detected_text_boxes":boxes}
