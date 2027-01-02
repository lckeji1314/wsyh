"""Sparse local translation consensus on native analysis pixels.

A match across the whole frame can be dominated by a moving object. This
estimator votes with separately normalized patches from all four quadrants.
It neither infers physical camera motion nor estimates object identity.
"""
from __future__ import annotations

from collections import Counter, deque
import cv2
import numpy as np


def consensus(a,b):
    """Find a rigid, small translation supported by texture in multiple regions."""
    h,w = a.shape[:2]
    radius = min(12,max(3,round(min(h,w)*.045)))
    nx,ny = (8,6) if w>=h else (6,8)
    total = nx*ny
    if min(h,w)<48:
        return None
    gray = [cv2.cvtColor(p,cv2.COLOR_BGR2GRAY) for p in (a,b)]
    # No warp or whole-image normalization. Ignore border fill outside
    # the search radius and give each geographic region the same vote.
    tw=min(28,(w-2*radius)//nx)
    th=min(28,(h-2*radius)//ny)
    if min(tw,th)<5:
        return None
    offsets=[]
    for j in range(ny):
        y=radius+((h-2*radius)*(2*j+1)//ny-th)//2
        for i in range(nx):
            x=radius+((w-2*radius)*(2*i+1)//nx-tw)//2
            tile=gray[0][y:y+th,x:x+tw]
            if cv2.meanStdDev(tile)[1][0,0]<4.0:
                continue
            search=gray[1][y-radius:y+th+radius,x-radius:x+tw+radius]
            corr=cv2.matchTemplate(search,tile,cv2.TM_CCOEFF_NORMED)
            _,peak,_,(xx,yy)=cv2.minMaxLoc(corr)
            if peak<.74:
                continue
            dx,dy=xx-radius,yy-radius
            if abs(dx)==radius or abs(dy)==radius:
                continue
            one=a[y:y+th,x:x+tw]
            two=b[y+dy:y+dy+th,x+dx:x+dx+tw]
            residual=sum(cv2.mean(cv2.absdiff(one,two))[:3])/3.
            if residual>18:
                continue
            improvement=peak-float(corr[radius,radius])
            block=(i>=nx//2)+2*(j>=ny//2)
            offsets.append((dx,dy,block,peak,residual,improvement))
    if len(offsets)<total*.35:
        return None
    (dx,dy),_=Counter((p[0],p[1]) for p in offsets).most_common(1)[0]
    # A nearest-neighbour expansion can distribute a subpixel translation
    # over two neighboring integer shifts. Zero cannot vote for a move.
    agree=[p for p in offsets if (p[0]==dx and p[1]==dy) or
           (abs(p[0]-dx)+abs(p[1]-dy)==1 and (dx or dy) and dx*p[0]+dy*p[1]>0)]
    support=Counter(p[2] for p in agree)
    agreement=len(agree)/total
    coverage=sum(support[g]>=3 for g in range(4))
    gain=sum(p[5]>=.12 for p in agree)/total
    quality=float(np.median([p[3] for p in agree]))
    error=float(np.median([p[4] for p in agree]))
    return dict(offset=[dx,dy],eligible=len(offsets),tiles=total,agreement=round(agreement,5),
                quadrant_support=[support[i] for i in range(4)],coverage=coverage,
                gain_support=round(gain,5),correlation=round(quality,5),residual=round(error,4))


def follows(proof):
    return bool(proof and (proof.get('contour_confirmed') or
                (any(proof["offset"]) and proof["agreement"]>=.5
                and proof["coverage"]==4 and proof["gain_support"]>=.32
                and proof["correlation"]>=.81 and proof["residual"]<=15.)))


def ordinary(event):
    labels=set(event.get('reasons',()))
    return (event["type"]=='hard' and 'abrupt_change' in labels
            and labels <= {'abrupt_change','spatial_rearrangement','distributed_replacement'})


def eligible(event):
    if not ordinary(event):
        return False
    ev=event['evidence']
    return (ev.get('histogram_delta',1)<.14 and abs(ev.get('luma_shift',255))<13
            and ev.get('edge_loss',1)<.61)


def flash(pre, middle, post):
    """Verify a one-frame excursion toward white/black and structural recovery.

    The middle must be a near-affine exposure of a flank, not simply a light
    frame or a different picture bracketed by two similar backgrounds.
    """
    if min(pre.shape[:2])<48:
        return None
    samples=[cv2.resize(frame,(64,40),interpolation=cv2.INTER_AREA).astype('float32')
             for frame in (pre,middle,post)]
    a,b,c=samples
    if abs(float(np.mean(a)-np.mean(c)))>14:
        return None
    excursion=float(np.mean(b)-.5*(np.mean(a)+np.mean(c)))
    if abs(excursion)<52:
        return None
    target=255 if excursion>0 else 0
    # The image remains distinguishable from a blank card only if
    # sufficient structure can be recovered.
    best=None
    for side in (a,c):
        delta=side-target
        denom=float(np.mean(delta*delta))
        if denom<36**2:
            continue
        scale=float(np.mean((b-target)*delta))/denom
        if not .06<=scale<=.6 or float(np.std(side))<10:
            continue
        residual=float(np.mean(np.abs((b-target)-scale*delta)))
        if residual<3.6 and (best is None or residual<best[0]):
            best=residual,scale
    if best is None:
        return None
    proof=consensus(pre,post)
    if not proof or proof['coverage']!=4 or proof['agreement']<.50 or proof['correlation']<.85:
        restored=on_grid(pre,post,0,0)
        if restored['same']<.80 or restored['least']<.65 or best[0]>1.8:
            if not proof or proof['correlation']<.97 or proof['residual']>5:return None
            mono=aligned_luma(pre,post,*proof['offset'])
            if mono['same']<.82 or mono['least']<.72:return None
            if not .1<=best[1]<=.5 or best[0]>2.8:return None
            restored=dict(luma=mono,offset=proof['offset'],error=best[0])
        proof=restored
    return dict(recovery=proof,excursion=round(excursion,3),error=round(best[0],4),gain=round(best[1],4))



def aligned_luma(a,b,dx,dy):
    # Subsampled chroma around edges can disagree even with near-identical
    # luma. Check the same bounded shift without resampling the luma plane.
    h,w=a.shape[:2]
    x,y=max(0,-dx),max(0,-dy)
    r,t=min(w,w-dx),min(h,h-dy)
    left,right=(cv2.cvtColor(v,cv2.COLOR_BGR2GRAY)for v in (a,b))
    target=left[y:t,x:r]
    near=cv2.inRange(cv2.absdiff(target,right[y+dy:t+dy,x+dx:r+dx]),0,8)
    fixed=cv2.bitwise_and(near,cv2.threshold(cv2.absdiff(target,right[y:t,x:r]),
                          15,255,cv2.THRESH_BINARY)[1])
    low=lambda m:round(float(cv2.resize(m,(2,2),interpolation=cv2.INTER_AREA).min())/255,5)
    return dict(same=round(cv2.mean(near)[0]/255,5),least=low(near),
                restored=round(cv2.mean(fixed)[0]/255,5),restored_min=low(fixed))


def fine_change(left,right):
    # Use a higher spatial frequency band for abrupt weak changes. Compare
    # both ways so that a soft focus transition cannot look like new detail.
    a,b=left[4],right[4]
    if min(a.shape)<54:return None
    amount=_regions(cv2.absdiff(a,b))
    if np.count_nonzero(amount>=7)<43:return None
    for x in (a,b):
        energy=cv2.absdiff(x,cv2.GaussianBlur(x,(5,5),1.25))
        if np.count_nonzero(_regions(energy)>=2)<32:return None
    if not _independent(a,b) or not _independent(b,a):return None
    return dict(fine_residual=float(np.median(amount)),measured_shape=list(a.shape))


def on_grid(a,b,dx,dy):
    """Check a sparse shift against independent color and quadrant evidence."""
    h,w=a.shape[:2]
    x,y=max(0,-dx),max(0,-dy)
    r,t=min(w,w-dx),min(h,h-dy)
    left=a[y:t,x:r]
    right=b[y+dy:t+dy,x+dx:r+dx]
    same=cv2.inRange(cv2.absdiff(left,right),(0,0,0),(4,4,4))
    moved=cv2.bitwise_not(cv2.inRange(cv2.absdiff(left,b[y:t,x:r]),(0,0,0),(15,15,15)))
    fixed=cv2.bitwise_and(same,moved)
    return dict(same=round(cv2.mean(same)[0]/255,5),least=round(float(cv2.resize(
                same,(2,2),interpolation=cv2.INTER_AREA).min())/255,5),
                restored=round(cv2.mean(fixed)[0]/255,5),restored_min=round(float(cv2.resize(
                fixed,(2,2),interpolation=cv2.INTER_AREA).min())/255,5))


def repeated_patch(a,b):
    """Seek a textured rigid foreground which visibly left its former position.

    Use independent corners across a large discontinuity. Reject ambiguous
    uniform patches, repeated motifs and apparent motion at the search origin.
    """
    h,w=a.shape[:2]
    if max(w,h)>416 or min(w,h)<60:
        return None
    y1,y2=[cv2.cvtColor(v,cv2.COLOR_BGR2GRAY) for v in (a,b)]
    moved=cv2.bitwise_not(cv2.inRange(cv2.absdiff(a,b),(0,0,0),(28,28,28)))
    half=max(5,min(w,h)//18)
    points=cv2.goodFeaturesToTrack(y1,24,.04,half*1.1,mask=moved,blockSize=5)
    if points is None: return None
    votes={}
    for point in points:
        x,y=map(int,point[0])
        if min(x,y)<half or y+half>=h or x+half>=w: continue
        t=y1[y-half:y+half+1,x-half:x+half+1]
        if cv2.meanStdDev(t)[1][0,0]<15: continue
        surface=cv2.matchTemplate(y2,t,cv2.TM_CCOEFF_NORMED)
        _,best,_,(u,v)=cv2.minMaxLoc(surface)
        if best<.96:continue
        dx,dy=u+half-x,v+half-y
        if max(abs(dx)/w,abs(dy)/h)<.12:continue
        earlier=a[y-half:y+half+1,x-half:x+half+1]
        later=b[v:v+len(t),u:u+len(t)]
        if max(cv2.mean(cv2.absdiff(earlier,later))[:3])>7:
            match=y2[v:v+len(t),u:u+len(t)]
            if best<.985 or cv2.mean(cv2.absdiff(match,t))[0]>4:continue
            rev=cv2.matchTemplate(y1,match,cv2.TM_CCOEFF_NORMED)
            _,peak,_,(sx,sy)=cv2.minMaxLoc(rev)
            if peak<.985 or abs(sx+half-x)+abs(sy+half-y)>1:continue
        surface[max(0,v-2):v+3,max(0,u-2):u+3]=0
        if cv2.minMaxLoc(surface)[1]>.95:continue
        votes.setdefault((dx,dy),[]).append((x,y))
    for (dx,dy),hits in sorted(votes.items(),key=lambda item:-len(item[1])):
        if len(hits)<3:break
        xs,ys=zip(*hits)
        if (max(xs)-min(xs))>=half and (max(ys)-min(ys))>=half:
            return dict(offset=[dx,dy],support=len(hits))
    return None


def review_pair(a,b):
    evidence=consensus(a,b)
    if follows(evidence):
        return evidence
    if evidence and any(evidence['offset']) and evidence['correlation']>.95:
        grid=on_grid(a,b,*evidence['offset'])
        if (grid['same']>.60 and grid['restored']>.05 and grid['restored_min']>.032
              and evidence['coverage']>=3 and evidence['agreement']>=.30):
            return {**evidence,'grid':grid,'contour_confirmed':True}
        if evidence['agreement']>=.33 and evidence['gain_support']>.27 and evidence['residual']<4:
            mono=aligned_luma(a,b,*evidence['offset'])
            if (mono['same']>=.62 and mono['least']>.45 and mono['restored_min']>.033
                and grid['same']>.48 and evidence['coverage']>=3):
                return {**evidence,'grid':mono,'color_grid':grid,'contour_confirmed':True}
    if min(a.shape[:2])>=60:
        stationary=on_grid(a,b,0,0)
        identity=aligned_luma(a,b,0,0)
        if (stationary['same']>=.57 and stationary['least']>=.32 or
                identity['same']>=.60 and identity['least']>.45 and stationary['same']>.50):
            foreground=repeated_patch(a,b)
            if foreground:
                return dict(offset=[0,0],grid=stationary,moving_patch=foreground,
                            contour_confirmed=True)
    return evidence


def _regions(gray):
    """Full-field novelty and best re-registration in overlapping search zones."""
    return cv2.resize(gray,(8,6),interpolation=cv2.INTER_AREA)


def _independent(x,y):
    # A pan or a translating occluder preserves texture, sometimes far from
    # its original location. Search the opposite image, not just a small ROI.
    w,h=x.shape[1],x.shape[0]
    useful = supported = 0
    best=[]
    for j in range(3):
        for i in range(4):
            x0,x1=w*i//4,w*(i+1)//4
            y0,y1=h*j//3,h*(j+1)//3
            p=x[y0:y1,x0:x1]
            if cv2.meanStdDev(p)[1][0,0]<3.5:
                continue
            useful+=1
            value=cv2.minMaxLoc(cv2.matchTemplate(y,p,cv2.TM_CCOEFF_NORMED))[1]
            best.append(value)
            if value>.52:supported+=1
    return useful>=9 and supported<=2 and sorted(best)[len(best)//2]<.34


def _lost_texture(a,b):
    """Require background texture independently lost in both directions."""
    x,y=[cv2.cvtColor(fr,cv2.COLOR_BGR2GRAY) for fr in (a,b)]
    if not _independent(x,y) or not _independent(y,x):
        return None
    shifted=cv2.absdiff(x,y)
    density=_regions(shifted)
    if cv2.mean(shifted)[0]<5 or np.count_nonzero(density>=4)<39:
        return None
    # Camera blur or a lighting pulse removes detail asymmetrically.
    ratios=[]
    for lo in (a,b):
        delta=cv2.absdiff(lo,cv2.GaussianBlur(lo,(5,5),.9))
        q=_regions(cv2.cvtColor(delta,cv2.COLOR_BGR2GRAY))
        ratios.append(float(np.median(q)))
    if min(ratios)<2 or max(ratios)>2.25*min(ratios):return None
    return {'texture_energy':ratios,'changed_cells':int(np.count_nonzero(density>=4))}


def contrast_surface(a,b):
    """Test if two informative chroma axes both lost spatial registration."""
    left,right=[cv2.cvtColor(p,cv2.COLOR_BGR2YCrCb) for p in (a,b)]
    if min([float(np.std(p[:,:,0]))for p in (left,right)])<8:
        return None
    proof=[]
    for axis in (1,2):
        u,v=[p[:,:,axis] for p in (left,right)]
        energy=cv2.resize(cv2.absdiff(u,v),(8,6),interpolation=cv2.INTER_AREA)
        if int(np.count_nonzero(energy>=6))<40:return None
        # Broad chroma detail, not a global tint or displaced flat stripes.
        for plane in (u,v):
            smooth=cv2.GaussianBlur(plane,(5,5),1.4)
            detail=cv2.resize(cv2.absdiff(plane,smooth),(8,6),interpolation=cv2.INTER_AREA)
            if int(np.count_nonzero(detail>=4))<35:return None
        medians=[]
        for target,template in ((u,v),(v,u)):
            values=[]
            for y in range(0,54,18):
                for x in range(0,96,24):
                    region=template[y:y+18,x:x+24]
                    if cv2.meanStdDev(region)[1][0,0]<5:continue
                    value=cv2.minMaxLoc(cv2.matchTemplate(target,region,cv2.TM_CCOEFF_NORMED))[1]
                    values.append(value)
            if len(values)<9 or sum(v>.56 for v in values)>3:return None
            center=sorted(values)[len(values)//2]
            if center>.35:return None
            medians.append(round(center,4))
        proof.append(medians)
    return dict(chroma_loss=proof)


class Probe:
    def __init__(self,origin):
        self.origin=origin
        self.frames=deque(maxlen=4)
        self.band=[]
        self.events=[]
        self.changes=set()

    def push(self,i,ms,picture):
        now=cv2.resize(picture,(96,54),interpolation=cv2.INTER_AREA)
        energy=0.
        if self.frames:
            last=self.frames[-1][2]
            step=cv2.absdiff(last,now)
            gray=cv2.cvtColor(step,cv2.COLOR_BGR2GRAY)
            tile=_regions(gray)
            # Median through a partition avoids a large full image sort.
            energy=float(np.partition(tile.ravel(),24)[24])
            if cv2.mean(gray)[0]>=2.0:
                self._track(i,ms,gray,last,now)
            else:
                self.band=[]
        # A compact additional plane, no clip-length raster storage.
        high=cv2.cvtColor(cv2.resize(picture,(160,90),interpolation=cv2.INTER_AREA),
                          cv2.COLOR_BGR2GRAY)
        self.frames.append((i,ms,now,energy,high))
        if len(self.frames)==4:
            prev,left,right,tail=self.frames
            if (prev[1]<left[1]<right[1]<tail[1] and tail[1]-prev[1]<300 and
                5<=right[3]<=48 and max(left[3],tail[3])<=2):
                self._inspect(left,right)

    def _inspect(self,left,right):
        a,b=left[2],right[2]
        if max(abs(x-y) for x,y in zip(cv2.mean(a),cv2.mean(b)))>8:return
        # Neighboring frames can share a large object. Require distributed
        # residuals away from it and no identifiable background match.
        proof=None
        if right[3]>=8:
            proof=_lost_texture(a,b)
            if proof is None:
                proof=contrast_surface(a,b)
        if proof is None and right[3]<12 and max(left[3],self.frames[-1][3])<=1:
            proof=fine_change(left,right)
        if proof:
            self.changes.add(right[0])
            self.events.append(dict(frame=right[0],type='hard',score=.64,
                reasons=['distributed_texture_change'],evidence=proof))

    def _track(self,i,ms,gray,last,now):
        mask=cv2.threshold(gray,25,255,cv2.THRESH_BINARY)[1]
        area=cv2.mean(mask)[0]/255
        if not .021<=area<=.35:
            self.band=[]
            return
        x=cv2.reduce(mask,0,cv2.REDUCE_AVG,dtype=cv2.CV_32F).ravel()/255
        y=cv2.reduce(mask,1,cv2.REDUCE_AVG,dtype=cv2.CV_32F).ravel()/255
        axis,distribution=(0,x) if x.max()>=y.max() else (1,y)
        columns=np.flatnonzero(distribution>=.64)
        if len(columns)<2 or columns[-1]-columns[0]+1>len(columns)*1.35:
            self.band=[]
            return
        lo=float(columns[0])/len(distribution)
        hi=float(columns[-1]+1)/len(distribution)
        if hi-lo>.34 or (hi-lo)<area*.65:
            self.band=[]
            return
        if self.band:
            old=self.band[-1]
            if (axis!=old[0] or i!=old[1]+1 or not 0<ms-old[2]<=140 or
                ms-self.band[0][2]>2150 or len(self.band)>88):
                self.band=[]
        if not self.band:
            if lo>.12 and hi<.88:return
            direction=1 if lo<.12 else -1
            self.start=last.copy()
            self.first_ms=self.frames[-1][1]
            self.distance=0.
        else:
            _,_,_,p,q,direction=self.band[-1]
            if direction*(lo+hi-p-q)<=.003 or abs((lo-q)if direction==1 else (hi-p))>.065:
                self.band=[]
                return
        self.distance+=cv2.norm(last,now,cv2.NORM_L1)
        self.band.append((axis,i,ms,lo,hi,direction))
        if (hi>=.955 if direction==1 else lo<=.045):
            span=ms-self.first_ms
            keep=cv2.norm(self.start,now,cv2.NORM_L1)/max(1,self.distance)
            if (len(self.band)>=4 and 105<=span<=2250 and keep>=.52 and
                   sum(t[4]-t[3] for t in self.band)>=.77):
                cumulative=cv2.cvtColor(cv2.absdiff(self.start,now),cv2.COLOR_BGR2GRAY)
                valid=float(cv2.mean(cv2.threshold(cumulative,18,255,cv2.THRESH_BINARY)[1])[0]/255)
                if valid>.71:
                    mid=min(self.band,key=lambda e:(abs((e[3]+e[4])*.5-.5),e[1]))
                    ev=dict(start_frame=self.band[0][1]-1,end_frame=i,span_ms=round(span,5),
                        retained=round(keep,5),coverage=round(valid,5),observations=len(self.band))
                    self.events.append(dict(frame=mid[1],type='gradual',score=.77,
                                 reasons=['persistent_full_field_replacement'],evidence=ev))
            self.band=[]

    def supplement(self,old):
        events=list(old)
        spans=sorted((min(x['frame'],x['evidence'].get('start_frame',x['frame'])),
                      max(x['frame'],x['evidence'].get('end_frame',x['frame']))) for x in old)
        cursor=0
        latest=-4
        for event in sorted(self.events,key=lambda x:x['frame']):
            k=event['frame']
            a,b=event['evidence'].get('start_frame',k),event['evidence'].get('end_frame',k)
            while cursor<len(spans) and spans[cursor][0]<=b+2:
                latest=max(latest,spans[cursor][1])
                cursor+=1
            if latest>=a-2:continue
            events.append(event)
            latest=b
        return sorted(events,key=lambda x:x['frame'])
