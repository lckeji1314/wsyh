"""Additional pixel evidence on stable flanks, with no cut-list mutation."""
import math
import numpy as np
import cv2

from . import rea_math as rea
from engine.detection.motion_guard import assess_motion


def continuous_background(w,a,z,tracked):
    """Require measurable steps and a fit across the endpoints or both halves.

    An overall transform may exceed 01's supported scale. Two independent
    fits meeting at a real display sample test continuity without stretching
    the admissible scale range or extrapolating through a missing frame.
    """
    if z-a<4 or tracked!=z-a:
        return None
    def support(i,j):
        m=assess_motion(w.frames[i].bgr,w.frames[j].bgr)
        if not m["reliable"] or m["continuity"]<.75 or m["aligned_residual"]>.12:
            return None
        return round(m["continuity"],5)
    full=support(a,z)
    if full is not None:
        return {"whole":full}
    mid=min(range(a+1,z),key=lambda k:abs(2*w.delta(a,k)-w.delta(a,z)))
    left,right=support(a,mid),support(mid,z)
    if left is not None and right is not None:
        return {"first":left,"last":right,"pivot":w.first+mid}
    return None


def connected_pan(gray,a,z,direction):
    """A moving seam must be supported by geometry and by discontinuous texture.

    An exact viewport shift is also consistent with a continuous pan. Reject a
    push only with repeated registration and strong cross-contact continuity.
    """
    x,y=gray[a],gray[z]
    vertical=direction in ("up","down")
    if direction in ("right","down"):
        x,y=y,x
    if vertical:
        x,y=x.T,y.T
    strip=np.concatenate((x[:,-2:],y[:,:2]),axis=1).astype(np.float32)
    if min(strip[:,1].std(),strip[:,2].std())<8:
        return None
    grad=np.diff(strip,axis=1)
    error=np.abs(grad[:,1]-.5*(grad[:,0]+grad[:,2]))
    smooth=float(np.mean(error<=4))
    corr=float(np.corrcoef(strip[:,1],strip[:,2])[0,1])
    if smooth<.6 or corr<.68:
        return None
    h,w=gray[a].shape
    mx,my=w//5,h//5
    displacement=np.zeros(2)
    length=0.
    for u,v in zip(gray[a:z],gray[a+1:z+1]):
        roi=u[my:-my,mx:-mx]
        if roi.std()<8:
            return None
        _,fit,_,pos=cv2.minMaxLoc(cv2.matchTemplate(v,roi,cv2.TM_CCOEFF_NORMED))
        if fit < .94:
            return None
        shift=np.subtract(pos,(mx,my))
        length+=float(np.linalg.norm(shift))
        displacement+=shift
    expected={"left":(-w,0),"right":(w,0),"down":(0,h),"up":(0,-h)}[direction]
    if np.linalg.norm(displacement-expected)>2 or length>1.06*max(abs(k) for k in expected):
        return None
    return {"seam_smooth_fraction":round(smooth,4),"seam_correlation":round(corr,4)}


def cover_path(window,a,z):
    """Find a third surface advancing across old content and revealing the new.

    At each pixel measure membership in neither endpoint. Integrate along
    rows/columns and require a leading and trailing front in the same direction.
    This does not assume a flat or black occluder.
    """
    if z-a<6:
        return None
    pixels=[r.bgr for r in window.frames[a:z+1]]
    p,q=pixels[0],pixels[-1]
    independent=[]
    for sample in pixels[1:-1]:
        u=cv2.absdiff(p,sample).mean(axis=2)
        v=cv2.absdiff(q,sample).mean(axis=2)
        independent.append((np.minimum(u,v)>13).astype(np.float32))
    coverage=np.array([d.mean() for d in independent])
    peak=int(np.argmax(coverage))
    if coverage[peak]<.72 or peak<2 or peak+2>=len(coverage):
        return None
    if min(coverage[peak]-coverage[0],coverage[peak]-coverage[-1]) < .42:
        return None
    best=None
    for axis,positive,negative in ((0,"right","left"),(1,"down","up")):
        profiles=np.stack([m.mean(axis=axis) for m in independent])
        n=profiles.shape[1]
        active=profiles>.55
        positions=(np.arange(n)+.5)/n
        centers=active@positions / np.maximum(1,active.sum(axis=1))
        partial=np.flatnonzero((coverage>.10)&(coverage<.85))
        rise=partial[partial<peak]
        fall=partial[partial>peak]
        if min(len(rise),len(fall))<2:
            continue
        bias=float(centers[fall].mean()-centers[rise].mean())
        if abs(bias)<.25:
            continue
        # Leading edge enters one side, occluder leaves at the opposite side.
        front=profiles if bias>0 else profiles[:,::-1]
        side=max(1,n//12)
        before=(front[rise,:side]-front[rise,-side:]).mean()
        after=(front[fall,-side:]-front[fall,:side]).mean()
        if min(before,after)<.50:
            continue
        filled=active.sum(axis=1)/n
        if np.min(np.diff(filled[:peak+1]))<-.08 or np.max(np.diff(filled[peak:]))>.08:
            continue
        score=float(min(before,after))
        if best is None or score>best[0]:
            best=(score,positive if bias>0 else negative)
    if not best:
        return None
    return {"center":a+1+peak,"direction":best[1],"surface_share":round(float(coverage[peak]),4),
            "front_support":round(best[0],4)}


def content_crossing(window,a,z):
    """Approximate a hidden edit by the weakest persistence of local textures.

    Search translations in the next frame instead of assuming a stationary
    background. A featureless patch cannot vote for a confident crossing.
    """
    rows=[]
    for i in range(a+1,z):
        old,new=window.gray[i-1:i+1]
        h,w=old.shape
        sx,sy=w//9,h//9
        votes=[]
        for x in (w//4,w//2,3*w//4):
            for y in (h//4,h//2,3*h//4):
                tile=old[y-sy:y+sy,x-sx:x+sx]
                if tile.std()<3:
                    continue
                value=float(cv2.matchTemplate(new,tile,cv2.TM_CCOEFF_NORMED).max())
                if math.isfinite(value):
                    votes.append(value)
        if len(votes)>=4:
            rows.append((float(np.median(votes)),i))
    if len(rows)>=3:
        score,k=min(rows)
        separation=float(np.median([v for v,_ in rows]))-score
        if separation>.025:
            return k,{"center_rule":"lost_texture_support","center_support_gap":round(separation,5)}
    middle=min(range(a+1,z),key=lambda i:abs(2*window.delta(a+1,i)-window.delta(a+1,z)))
    return middle,{"center_rule":"time_midpoint","center_uncertainty":"insufficient_texture_contrast"}


def defocus_exchange(window,a,z,peak):
    """Distinct old and new content must explain opposite sides of a soft valley."""
    if peak-a<3 or z-peak<2:
        return None
    g=window.gray
    base=min(rea._detail(g[a]),rea._detail(g[z]))
    if base<5 or max(rea._detail(g[peak-1]),rea._detail(g[peak]))>.45*base:
        return None
    banks=[[cv2.GaussianBlur(g[t],(0,0),s) for s in (1,2,3,4,6,8,12)] for t in (a,z)]
    ratios=[]
    for frame,side in [(peak-2,0),(peak-1,0),(peak,1),(peak+1,1)]:
        costs=[min(rea._mad(g[frame],template) for template in bank) for bank in banks]
        if costs[1-side]<5 or costs[side]>.35*costs[1-side]:
            return None
        ratios.append(round(costs[side]/costs[1-side],5))
    return ratios


def movement(gray,a,z):
    """Use the reviewed Rea estimates and independently measure signed scale."""
    f=rea._motion(gray,a,z)
    changes=[rea._similarity(gray[i-1],gray[i]) for i in range(a+1,z+1)]
    reliable=[v for v in changes if v is not None and all(math.isfinite(x) for x in v)]
    scale=sum(v[0] for v in reliable)
    rotation=sum(v[1] for v in reliable)
    total_scale=sum(abs(v[0]) for v in reliable)
    total_turn=sum(abs(v[1]) for v in reliable)
    detail={"tracked_pairs":len(reliable),"pairs":z-a,"net_log_scale":round(scale,5) if reliable else None,
            "clockwise_degrees":round(rotation,3) if reliable else None,
            "path_norm":round(f["path"],4) if reliable else None,
            "detail_xy":[round(f["rx"],4),round(f["ry"],4)]}
    enough=len(reliable)>=max(3,(z-a)//2)
    zoom=enough and total_scale>=.40 and abs(scale)>.7*total_scale
    rotation_move=enough and total_turn>=22 and abs(rotation)>.7*total_turn
    if zoom and rotation_move:
        return "unknown","unknown",detail,"combined_scale_rotation"
    if rotation_move:
        return "spin","clockwise" if rotation>0 else "counterclockwise",detail,None
    if zoom:
        return "zoom","in" if scale>0 else "out",detail,None
    if enough and f["net"]>=.26 and f["path"]<1.5*f["net"] and min(f["rx"],f["ry"])<.70:
        return "whip",f["heading"],detail,None
    if enough and f["path"]>.38 and f["path"]>3*f["net"]:
        return "shake","not_applicable",detail,None
    if max(f["rx"],f["ry"])<.50 and f["soft_both"]:
        return "blur","not_applicable",detail,None
    return "unknown","unknown",detail,"motion_or_blur_unverified"
