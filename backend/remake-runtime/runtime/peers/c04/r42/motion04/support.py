"""Additional evidence for ambiguous template peaks, occluded regions and scale."""
from collections import Counter
from copy import deepcopy
import math
from weakref import ref
import cv2
import numpy as np


class FrameEvidence:
    """Borrow one immutable BGR frame. Never put this object in a target or carry.

    Only pixel calculations can be shared. Predictions, ID decisions, display
    conversion and suppression of occupied peaks are private to each caller.
    """

    def __init__(self, image):
        self._image = ref(image)
        self._items = {}
        self._remaining = 4 * 1024 * 1024  # combined template bytes and score maps

    def measure(self, image, tile, query, compute, *, map_bytes=0):
        if self._image() is not image:
            raise ValueError("Frame evidence belongs to a different image")
        cost = tile.nbytes + map_bytes
        if cost > 4 * 1024 * 1024:
            return compute()
        # Even a one-channel difference matters. The much looser equivalence
        # test for grouping competing IDs is not a valid cache key.
        key = (query, tile.shape, tile.dtype.str, tile.tobytes())
        if key in self._items:
            value = self._items[key]
            return value.copy() if isinstance(value, np.ndarray) else deepcopy(value)
        value = compute()
        if cost <= self._remaining and len(self._items) < 128:
            self._remaining -= cost
            self._items[key] = value.copy() if isinstance(value, np.ndarray) else deepcopy(value)
        return value


def match_response(image, tile, window, *, _cache=None):
    """Return a private score map, before track-specific peak suppression."""
    left, top, right, bottom = window
    def compute():
        return cv2.matchTemplate(image[top:bottom, left:right], tile, cv2.TM_CCOEFF_NORMED)
    if _cache is None:
        return compute()
    h, w = tile.shape[:2]
    size = (bottom - top - h + 1) * (right - left - w + 1) * 4
    return _cache.measure(image, tile, ("peaks", tuple(window)), compute, map_bytes=size)


def choose_peak(response, target, now, best, alt, offset):
    """Two well-separated appearance peaks. First ambiguous frame stays unresolved."""
    if target.motion_limits or now is None or target.last_seen is None or now<=target.last_seen:
        return None
    dt=float(now-target.last_seen)
    if target.last_velocity is None and target.missing_since is None:
        return None
    w,h=target.roi[2:]
    center=target.last_position
    if target.last_velocity is not None:
        center=[p+v*dt for p,v in zip(center,target.last_velocity)]
    center=[z/s for z,s in zip(center,target.display_scale)]
    _,_,_,p=cv2.minMaxLoc(response)
    candidates=[(math.dist(center,(l+w/2,t+h/2)),l,t,s)
                for (l,t),s in ((offset,best),(p,alt))]
    first,second=sorted(candidates)
    if (first[3]<.78 or first[0]>.55*min(w,h) or
            second[0]-first[0]<.25*min(w,h)):
        return None
    return first[1:]


def parts(image,tile):
    """Use independent, textured subpatches to verify a rigid translation."""
    h,w=tile.shape[:2]
    if min(h,w)<21:
        return None
    votes=Counter()
    for row in range(3):
        for col in range(3):
            y,x=row*h//3,col*w//3
            t=tile[y:(row+1)*h//3,x:(col+1)*w//3]
            if t.std(axis=(0,1)).max()<6:
                continue
            response=cv2.matchTemplate(image,t,cv2.TM_CCOEFF_NORMED)
            _,score,_,(i,j)=cv2.minMaxLoc(response)
            if score<.9:
                continue
            response[max(0,j-2):j+3,max(0,i-2):i+3]=-1
            if score-cv2.minMaxLoc(response)[1]<.09:
                continue
            left,top=i-x,j-y
            if 0<=left<=image.shape[1]-w and 0<=top<=image.shape[0]-h:
                votes[left,top]+=1
    if not votes or max(votes.values())<3:
        # A narrow visible strip may not contain an intact third of the patch.
        strips=Counter()
        for vertical in (True,False):
            for j in range(4):
                for side in (0,1):
                    x,y=(side*(w-w//5),j*h//4) if vertical else (j*w//4,side*(h-h//5))
                    sw,sh=(w//5,h//4) if vertical else (w//4,h//5)
                    part=tile[y:y+sh,x:x+sw]
                    if min(sw,sh)<5 or part.std(axis=(0,1)).max()<10:
                        continue
                    diff=cv2.matchTemplate(image,part,cv2.TM_CCOEFF_NORMED)
                    _,peak,_,(i,k)=cv2.minMaxLoc(diff)
                    if peak<.96:
                        continue
                    diff[max(0,k-2):k+3,max(0,i-2):i+3]=-1
                    if peak-cv2.minMaxLoc(diff)[1]>.12 and 0<=i-x<=image.shape[1]-w and 0<=k-y<=image.shape[0]-h:
                        strips[i-x,k-y]+=1
        if not strips:
            return None
        (l,t),n=strips.most_common(1)[0]
        if n<4 or n<2*(sum(strips.values())-n):
            return None
        return [l,t,w,h],"partial_support",min(.8,n/16),{"patch_votes":n,"box_basis":"edge_strips"}
    (l,t),n=votes.most_common(1)[0]
    if n<3 or n<2*(sum(votes.values())-n):
        return None
    return [l,t,w,h],"partial_support",min(.89,n/9),{"patch_votes":n,"box_basis":"rigid_extent"}


def affine_match(seed_gray, image, roi):
    """Forward/backward seed features, RANSAC similarity and independent photometric check."""
    x,y,w,h=roi
    if min(w,h)<18:
        return None
    mask=np.zeros_like(seed_gray)
    mask[y+3:y+h-3,x+3:x+w-3]=255
    points=cv2.goodFeaturesToTrack(seed_gray,80,.025,3,mask=mask)
    if points is None or len(points)<7:
        return None
    gray=cv2.cvtColor(image,cv2.COLOR_BGR2GRAY)
    opts=dict(winSize=(11,11),maxLevel=2)
    current,ok,_=cv2.calcOpticalFlowPyrLK(seed_gray,gray,points,None,**opts)
    if current is None:
        return None
    back,good,_=cv2.calcOpticalFlowPyrLK(gray,seed_gray,current,None,**opts)
    if back is None:
        return None
    valid=(ok.ravel()==1)&(good.ravel()==1)&(np.linalg.norm(back-points,axis=2).ravel()<1.25)
    if valid.sum()<7:
        return None
    affine,inliers=cv2.estimateAffinePartial2D(points[valid],current[valid],
        method=cv2.RANSAC,ransacReprojThreshold=1.2,maxIters=200)
    if affine is None or inliers.sum()<max(7,.6*valid.sum()):
        return None
    scale=math.hypot(*affine[:,0])
    if not .55<=scale<=1.85:
        return None
    # Pull back current pixels. Mask the interpolation boundary.
    translation=affine[:,2]+affine[:,:2]@np.array([x,y])
    crop=cv2.warpAffine(gray,np.column_stack([affine[:,:2],translation]),(w,h),
                        flags=cv2.INTER_LINEAR|cv2.WARP_INVERSE_MAP)
    template=seed_gray[y:y+h,x:x+w]
    score=float(cv2.matchTemplate(crop[2:-2,2:-2],template[2:-2,2:-2],cv2.TM_CCOEFF_NORMED)[0,0])
    if score<.76:
        return None
    points=np.array([[x,y],[x+w,y],[x+w,y+h],[x,y+h]])-.5
    corners=points@affine[:,:2].T+affine[:,2]+.5
    if np.any(corners<0) or np.any(corners>[gray.shape[1],gray.shape[0]]):
        return None
    box=np.r_[corners.min(axis=0),np.ptp(corners,axis=0)].tolist()
    return box,"similarity",round(min(.99,score),5),dict(inliers=int(inliers.sum()),
            scale=scale,rotation_deg=math.degrees(math.atan2(affine[1,0],affine[0,0])),
            aligned_correlation=score,quad_xy_analysis=corners.tolist())
