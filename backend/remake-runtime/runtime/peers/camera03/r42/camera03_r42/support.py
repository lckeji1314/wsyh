"""Spatial evidence outside a dominant moving region; never a semantic track."""
import numpy as np
import cv2
from engine.common.serialization import digest
from .contract import require


def candidates(doc,expected,cfg,selection):
    """Only pre-motion shot-start suggestions are admissible. Never extrapolate."""
    if doc is None:
        require(expected.get('proposal_digest') is None,'Missing foreground evidence')
        return {},None,None
    signature=digest(doc)
    require(signature==expected.get('proposal_digest') and
            doc['schema_version']=='wsyh.r41.visual_candidates.1' and
            doc['algorithm_version']=='targets41.motion.1' and
            doc['coordinate_space']=='display_xywh','Unsupported foreground evidence')
    for key in ('result_digest','index_digest','pixel_digest'):
        require(doc[key]==expected[key],'Foreign foreground '+key)
    require(doc['source_id']==cfg.source and type(doc['stream_index']) is int and
            doc['stream_index']==cfg.stream and doc['time_base']==cfg.base and
            doc['selection']==selection and doc['display_size']==list(cfg.size),
            'Different foreground selection')
    size=doc['analysis_size']
    require(len(size)==2 and all(type(v) is int and v>0 for v in size),'Bad ROI dimensions')
    regions={}
    for s in doc['shots']:
        if s['status']!='candidate':
            continue
        k=s['start_frame']
        require((k==cfg.start or k in cfg.cuts) and k not in regions and
                s['target']['source_frame']==k,'Invalid candidate ownership')
        roi=s['evidence']['analysis_xywh']
        x,y,w,h=roi
        require(all(type(v) is int for v in roi) and 0<=x<x+w<=size[0] and
                0<=y<y+h<=size[1],'Bad candidate ROI')
        regions[k]=(s['pts'],tuple(roi))
    return regions,tuple(size),signature


def stationary(a,b,size,roi=None):
    """Test identity as a second hypothesis with two-dimensional interior support.

    Require textured unchanged tiles spanning three sides and the actual interior.
    A border or an isolated logo is insufficient. Reject agreement if local
    LK reveals a coherent subpixel shift. No bypass of a failed transition mask.
    """
    h,w=a.shape
    if min(w,h)<64:
        return None
    ny,nx=8,12
    sy,sx=h//ny,w//nx
    def tiles(im):
        return im[:ny*sy,:nx*sx].reshape(ny,sy,nx,sx)
    aa,bb=tiles(a),tiles(b)
    exact=(aa==bb).mean(axis=(1,3))>=.985
    if exact.sum()<24:
        return None
    gx=cv2.Sobel(a,cv2.CV_32F,1,0,ksize=3)
    gy=cv2.Sobel(a,cv2.CV_32F,0,1,ksize=3)
    texture=(tiles(np.abs(gx)).mean(axis=(1,3))>16)&(tiles(np.abs(gy)).mean(axis=(1,3))>16)
    support=exact&texture&(aa.std(axis=(1,3))>6)
    if roi is not None:
        x,y,rw,rh=roi
        support[y//sy:(y+rh+sy-1)//sy,x//sx:(x+rw+sx-1)//sx]=False
    yy,xx=np.nonzero(support)
    n=len(yy)
    if n<24 or support[1:-1,1:-1].sum()<12:
        return None
    edges=sum(int(x.sum()>=3) for x in (support[0],support[-1],support[:,0],support[:,-1]))
    if edges<3 or np.ptp(xx)<4 or np.ptp(yy)<3:
        return None
    pts=np.float32(np.column_stack((xx*sx+(sx-1)/2,yy*sy+(sy-1)/2)))
    dest,ok,_=cv2.calcOpticalFlowPyrLK(a,b,pts[:,None],None,winSize=(7,7),maxLevel=0)
    delta=dest[:,0]-pts
    valid=(ok[:,0]==1)&(np.linalg.norm(delta,axis=1)<=.04)
    if valid.sum()<max(20,.85*n):
        return None
    hits=np.zeros_like(support)
    hits[yy[valid],xx[valid]]=True
    sides=sum(int(x.sum()>=2) for x in (hits[0],hits[-1],hits[:,0],hits[:,-1]))
    if sides<3 or hits[1:-1,1:-1].sum()<10:
        return None
    err=np.linalg.norm(delta[valid]*(np.asarray(size)/[w,h]),axis=1)
    return dict(method='distributed_static_background',analysis_roi_xywh=[0,0,w,h],
                matches=n,inliers=int(valid.sum()),cells=int(valid.sum()),edge_sides=sides,
                inlier_fraction=float(valid.mean()),grid_wh=[nx,ny],tested_tiles=nx*ny,
                interior_tiles=int(hits[1:-1,1:-1].sum()),textured_support_fraction=float(hits.mean()),
                error_median_px=float(np.median(err)),error_p95_px=float(np.percentile(err,95)),
                confidence=min(.88,.46+.65*float(hits.mean())+.04*sides))


def outside_model(a,b,size,roi):
    """Small flow patches propose a rival. Opposite strips alone cannot prove it."""
    h,w=a.shape
    if min(w,h)<72:
        return None
    mask=np.zeros_like(a)
    width=max(3,min(7,min(w,h)//40))
    mask[1:-1,1:-1]=1
    mask[width+1:-width-1,width+1:-width-1]=0
    if roi:
        x,y,rw,rh=roi
        mask[y:y+rh,x:x+rw]=0
    seeds=cv2.goodFeaturesToTrack(a,220,.002,4,mask=mask)
    if seeds is None or len(seeds)<24:
        return None
    q,f,_=cv2.calcOpticalFlowPyrLK(a,b,seeds,None,winSize=(5,5),maxLevel=0)
    back,g,_=cv2.calcOpticalFlowPyrLK(b,a,q,None,winSize=(5,5),maxLevel=0)
    ok=(f[:,0]==1)&(g[:,0]==1)&(np.linalg.norm(back-seeds,axis=2)[:,0]<.35)
    p,dest=seeds[ok,0],q[ok,0]
    if len(p)<20:
        return None
    m,inliers=cv2.estimateAffinePartial2D(p,dest,method=cv2.RANSAC,ransacReprojThreshold=.30,
                                         maxIters=300,refineIters=10)
    if m is None or not np.isfinite(m).all() or not .85<np.linalg.det(m[:,:2])<1.18:
        return None
    keep=inliers[:,0].astype(bool)
    xy=p[keep]
    if len(xy)<max(20,.48*len(seeds)) or np.min(np.ptp(xy,axis=0)/[w,h])<.78:
        return None
    sides=[xy[:,1]<=width,xy[:,1]>=h-width-1,xy[:,0]<=width,xy[:,0]>=w-width-1]
    full=[v.sum()>=6 and np.ptp(xy[v,j])>=.52*dim for v,j,dim in
          zip(sides,(0,0,1,1),(w,w,h,h))]
    if not ((full[0] and full[1]) or (full[2] and full[3])):
        return None
    corners=np.array([[0,0],[0,h-1],[w-1,0],[w-1,h-1]])
    radius=float(np.max(np.linalg.norm(corners@m[:,:2].T+m[:,2]-corners,axis=1)))
    if radius<.045 and np.median(np.linalg.norm(dest[keep]-xy,axis=1))<.028:
        m=np.eye(3)[:2]
    # Demand interior agreement after alignment, including texture. Exclude
    # invalid edge fill and erode uncertain contacts using local patch means.
    warped=cv2.warpAffine(a,m,(w,h))
    valid=cv2.warpAffine(np.full_like(a,255),m,(w,h))==255
    error=cv2.absdiff(warped,b).astype(np.float32)
    error[~valid]=255
    grad=np.abs(cv2.Sobel(b,cv2.CV_32F,1,0))+np.abs(cv2.Sobel(b,cv2.CV_32F,0,1))
    reliable=(cv2.blur(error,(7,7))<10)&(cv2.blur(grad,(7,7))>38)
    if roi:
        reliable[y:y+rh,x:x+rw]=False
    y0,x0=max(7,h//9),max(7,w//9)
    inner=reliable[y0:-y0,x0:-x0]
    fraction=float(inner.mean())
    rows,cols=np.nonzero(inner)
    spatial=(fraction>=.16 and
             max(np.ptp(rows)/inner.shape[0],np.ptp(cols)/inner.shape[1])>=.70)
    residual=(xy@m[:,:2].T+m[:,2]-dest[keep])*(np.asarray(size)/[w,h])
    err=np.linalg.norm(residual,axis=1)
    proof=dict(method='outer_flow_interior_check',matches=len(seeds),inliers=len(xy),
               edge_sides=sum(bool(i) for i in full),cells=len(np.unique(
                   np.floor(xy*[8/w,6/h]),axis=0)),analysis_roi_xywh=[0,0,w,h],
               interior_support=fraction,inlier_fraction=len(xy)/len(seeds),
               error_median_px=float(np.median(err)),error_p95_px=float(np.percentile(err,95)),
               confidence=min(.86,.35+.3*len(xy)/len(seeds)+.4*fraction))
    return np.vstack((m,[0.,0.,1.])),proof,spatial


def better_alignment(a,b,primary,rival,size,roi):
    """Test the two predictions on common interior pixels, not feature counts."""
    h,w=a.shape
    sx,sy=size[0]/w,size[1]/h
    basis=np.array([[sx,0,(sx-1)/2],[0,sy,(sy-1)/2],[0,0,1.]])
    local=np.linalg.inv(basis)@primary@basis
    def residual(m):
        aligned=cv2.warpAffine(a,m[:2],(w,h),borderMode=cv2.BORDER_REPLICATE)
        return cv2.blur(cv2.absdiff(aligned,b).astype(np.float32),(7,7))
    orig,new=residual(local),residual(rival)
    if roi:
        x,y,rw,rh=roi
        new[y:y+rh,x:x+rw]=orig[y:y+rh,x:x+rw]
    yy,xx=h//9,w//9
    # In a disocclusion or on the moving object neither model is a good
    # explanation. Their random error difference must not decide the fit.
    common=np.minimum(orig,new)[yy:-yy,xx:-xx]<10
    diff=(orig-new)[yy:-yy,xx:-xx][common]
    return (common.mean()>=.16 and (diff>.5).mean()>.25
            and (diff>.5).sum()>3*(diff<-.5).sum())
