"""Audit competing motion with small, checked, independently sampled border tracks."""
import cv2
import numpy as np


def consensus(a,b,full_shape,offset,size):
    h,w=a.shape
    if min(h,w)<56:
        return None
    sx,sy=max(7,round(.076*w)),max(7,round(.09*h))
    mask=np.full_like(a,255)
    mask[sy:-sy,sx:-sx]=0
    p=cv2.goodFeaturesToTrack(a,180,.008,4,mask=mask,blockSize=3)
    if p is None or len(p)<25:
        return None
    q,f,_=cv2.calcOpticalFlowPyrLK(a,b,p,None,winSize=(7,7),maxLevel=1)
    back,s,_=cv2.calcOpticalFlowPyrLK(b,a,q,None,winSize=(7,7),maxLevel=1)
    ok=(s[:,0]==1)&(f[:,0]==1)&(np.linalg.norm(back-p,axis=2)[:,0]<.5)
    p,q=p[ok,0],q[ok,0]
    if len(p)<25:
        return None
    fit,_=cv2.estimateAffinePartial2D(p,q,method=cv2.RANSAC,ransacReprojThreshold=.55,
                                      maxIters=400,refineIters=10)
    if fit is None or not np.isfinite(fit).all() or not .8<np.linalg.det(fit[:,:2])<1.25:
        return None
    delta=p@fit[:,:2].T+fit[:,2]-q
    hit=np.linalg.norm(delta,axis=1)<=.55
    fh,fw=full_shape
    xy=p+np.array(offset)
    supports=[]
    for border in (xy[:,0]<sx,xy[:,0]>=fw-sx,xy[:,1]<sy,xy[:,1]>=fh-sy):
        supports.append(float(hit[border].mean()) if border.sum()>=5 else 0.)
    # No decision based solely on a logo, a single bar or a moving half-plane.
    if min(supports)<.62 or hit.mean()<.80:
        return None
    err=np.linalg.norm(delta[hit]*np.asarray(size)/[fw,fh],axis=1)
    cells=np.floor(xy[hit]*[6/fw,6/fh]).astype(int)
    info=dict(method="perimeter_lk",matches=len(p),inliers=int(hit.sum()),
              inlier_fraction=float(hit.mean()),edge_sides=4,side_support=supports,
              cells=int(len(np.unique(cells,axis=0))),error_median_px=float(np.median(err)),
              error_p95_px=float(np.percentile(err,95)),
              confidence=min(.83,.5*float(hit.mean())+.35*min(supports)))
    return np.vstack((fit,[0,0,1])),info
