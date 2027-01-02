"""Image motion in the display plane. No physical camera model is inferred."""
import math

import cv2
import numpy as np

from .contract import require
from .upstream import rea
from .upstream.sharingan import Estimator
from .perimeter import consensus


def gray(image):
    require(isinstance(image,np.ndarray) and image.dtype == np.uint8
            and image.ndim in (2,3) and min(image.shape[:2]) >= 32,
            "Expected uint8 display-corrected BGR or gray frame >= 32 px")
    if image.ndim == 2:
        return image.copy()  # The producer may reuse its decoder buffer.
    require(image.shape[2] == 3, "Expected BGR24")
    return cv2.cvtColor(image,cv2.COLOR_BGR2GRAY)


def center(size):
    w,h = size
    return np.array([(w-1)*.5,(h-1)*.5,1.])


def components(matrix, size):
    c = center(size)
    dx,dy = (matrix @ c - c)[:2]
    return np.array([dx,dy,math.log(math.sqrt(np.linalg.det(matrix[:2,:2]))),
                     math.degrees(math.atan2(matrix[1,0],matrix[0,0]))])


def to_display(m, shape, size):
    # OpenCV pixel centres are at integers. Include the half-pixel translation.
    h,w = shape
    sx,sy = size[0]/w,size[1]/h
    basis = np.array([[sx,0,(sx-1)/2],[0,sy,(sy-1)/2],[0,0,1.]])
    return basis @ m @ np.linalg.inv(basis)


def projected_error(m, p, q):
    return np.linalg.norm(p @ m[:2,:2].T + m[:2,2] - q, axis=1)


def candidates(p,q,tol):
    available = np.ones(len(p),bool)
    if np.count_nonzero(np.linalg.norm(q-p,axis=1)<.12) >= 12:
        yield np.eye(3)
    for _ in range(3):
        if available.sum() < 12:
            break
        fit,_ = cv2.estimateAffinePartial2D(p[available],q[available],method=cv2.RANSAC,
                                            ransacReprojThreshold=tol, maxIters=500,
                                            refineIters=10)
        if fit is None or not np.isfinite(fit).all():
            break
        m = np.vstack((fit,[0,0,1]))
        support = projected_error(m,p,q) <= tol
        if np.count_nonzero(available & support) < 12:
            break
        available &= ~support
        yield m


def score(m,p,q,shape,tol,size,full_shape,offset):
    h,w = shape
    residual = projected_error(m,p,q)
    mask = residual <= tol
    count = int(mask.sum())
    if count < 12 or not .5 < np.linalg.det(m[:2,:2]) < 2:
        return None
    coverage,cells,span = rea._spread(p,mask,(w,h))
    spread = np.ptp(p[mask],axis=0)/[w,h]
    if cells < 5 or span < .35 or min(spread) < .16:
        return None
    # A compact, centred foreground is insufficient support by itself.
    full_h,full_w = full_shape
    xy = (p[mask]+offset)/[full_w,full_h]
    low = (xy<.18).sum(axis=0) >= 2
    high = (xy>.82).sum(axis=0) >= 2
    sides = int(low.sum()+high.sum())
    if not np.any(low & high):
        return None
    delta = (p[mask] @ m[:2,:2].T + m[:2,2]-q[mask]) * (np.array(size)/[full_w,full_h])
    errors = np.linalg.norm(delta,axis=1)
    return float(coverage), m, dict(matches=len(p), inliers=count, cells=int(cells),
        edge_sides=sides, span=span, inlier_fraction=count/len(p),
        error_median_px=float(np.median(errors)), error_p95_px=float(np.percentile(errors,95)),
        residual_fraction=float(np.median(residual[mask])/tol))


def orb_matches(a,b):
    orb = cv2.ORB_create(nfeatures=700,edgeThreshold=12,fastThreshold=9)
    pa,da = orb.detectAndCompute(a,None)
    pb,db = orb.detectAndCompute(b,None)
    if da is None or db is None:
        return None
    matches = cv2.BFMatcher(cv2.NORM_HAMMING,crossCheck=True).match(da,db)
    keep = [r for r in matches if r.distance <= 54]
    if len(keep)<12:
        return None
    return np.float32([pa[i.queryIdx].pt for i in keep]),np.float32([pb[i.trainIdx].pt for i in keep])


def _verified_translation(a,b,p,q,m,info):
    """Prefer a nested translation only when textured pixels independently match.

    LK can admit points on a slightly faster object. Never round an arbitrary
    pan/zoom. Check the integer hypothesis across the actual native image.
    """
    if info["edge_sides"]<4 or info["cells"]<12:
        return None
    h,w=a.shape
    delta=q-p
    shift=np.rint(np.median(delta,axis=0))
    if np.count_nonzero(np.linalg.norm(delta-shift,axis=1)<.08)<max(20,len(p)*.55):
        return None
    corners=np.array([[0,0],[0,h-1],[w-1,0],[w-1,h-1]])
    if projected_error(m,corners,corners+shift).max()>.45:
        return None
    dx,dy=map(int,shift)
    rw,rh=w-abs(dx),h-abs(dy)
    if min(rw,rh)<24 or rw*rh<.6*w*h:
        return None
    # Exclude newly revealed strips. A fixed UI border alone cannot qualify.
    rw-=rw%6
    rh-=rh%4
    x,y=max(0,-dx),max(0,-dy)
    left=a[y:y+rh,x:x+rw].reshape(4,rh//4,6,rw//6)
    right=b[y+dy:y+dy+rh,x+dx:x+dx+rw].reshape(left.shape)
    ok=((left==right).mean(axis=(1,3))>=.94)&(left.std(axis=(1,3))>6)
    if ok.sum()<15 or not all(z.sum()>=2 for z in (ok[0],ok[-1],ok[:,0],ok[:,-1])):
        return None
    if not all(ok[y:y+2,x:x+3].sum()>=2 for y in (0,2) for x in (0,3)):
        return None
    out=np.eye(3)
    out[:2,2]=shift
    return out,int(ok.sum())


def _tight_consensus(p,q,m,shape,size,full_shape,offset):
    """Re-fit a similarity only for bimodal residuals, without snapping axes."""
    dist=projected_error(m,p,q)
    if len(p)<48 or np.count_nonzero(dist>.38)<max(5,.03*len(p)):
        return None
    tol=max(.11,.00045*max(shape))
    robust,_=cv2.estimateAffinePartial2D(p,q,method=cv2.RANSAC,
        ransacReprojThreshold=tol,maxIters=350,refineIters=10)
    if robust is None or not np.isfinite(robust).all():
        return None
    candidate=np.vstack((robust,[0.,0.,1.]))
    residual=projected_error(candidate,p,q)
    # The tighter model must improve *all-track* quantiles, not merely
    # discard difficult samples and report a lower inlier-only score.
    if (np.median(residual)>=.82*np.median(dist) or
            np.percentile(residual,60)>np.percentile(dist,60)):
        return None
    result=score(candidate,p,q,shape,tol,size,full_shape,offset)
    if not result:
        return None
    support=result[2]
    if (support["inlier_fraction"]<.62 or support["cells"]<14 or
            support["edge_sides"]!=4 or support["span"]<.65):
        return None
    support["refinement"]="distributed_similarity"
    support["original_median_analysis_px"]=float(np.median(dist))
    support["refit_median_analysis_px"]=float(np.median(residual))
    return result


def estimate(a,b,size):
    """Return a forward affine, reason and diagnostics. No gap filling."""
    require(a.shape == b.shape, "Changing analysis geometry")
    if min(float(a.std()),float(b.std())) < 3.0:
        return None,"low_texture",{}
    ys,xs = rea._picture(a,b)
    left = np.ascontiguousarray(a[ys,xs])
    right = np.ascontiguousarray(b[ys,xs])
    h,w = left.shape
    meta = {"analysis_roi_xywh":[xs.start,ys.start,w,h]}
    if min(w,h)<24:
        return None,"insufficient_area",meta
    p,q = rea._follow(left,right)
    tol = max(.8, .0025*max(a.shape))
    for method in ("grid_lk","orb"):
        if method == "orb":
            matched = orb_matches(left,right)
            if matched is None:
                break
            p,q = matched
        if len(p)<12:
            continue
        fits = []
        for m in candidates(p,q,tol):
            result = score(m,p,q,left.shape,tol,size,a.shape,(xs.start,ys.start))
            if result:
                fits.append(result)
        if not fits:
            continue
        fits.sort(key=lambda r:(-r[0],r[2]["error_median_px"]))
        cover,m,info = fits[0]
        meta.update(info, method=method, coverage_score=cover)
        alternate=None
        if method=="grid_lk" and (info["inlier_fraction"]<.88 or info["edge_sides"]==2):
            alternate=consensus(left,right,a.shape,(xs.start,ys.start),size)
        if alternate is not None:
            outer,proof=alternate
            discrepancy=float(np.median(np.linalg.norm(
                p@(m[:2,:2]-outer[:2,:2]).T+m[:2,2]-outer[:2,2],axis=1)))
            if (discrepancy>1.5*tol or (discrepancy<tol and info["inlier_fraction"]<.48)
                    or info["edge_sides"]==2):
                # The independent border fit needs matching votes from the
                # original full-frame tracks too. A static UI rim alone fails.
                support=int((projected_error(outer,p,q)<=tol).sum())
                if support<max(12,.12*len(p)):
                    return None,"inconsistent_perimeter",meta
                offset=np.eye(3)
                offset[:2,2]=[xs.start,ys.start]
                proof.update(analysis_roi_xywh=meta["analysis_roi_xywh"],primary_inliers=support,
                             disagreement_analysis_px=discrepancy,primary=meta)
                return to_display(offset@outer@np.linalg.inv(offset),a.shape,size),None,proof
        if info["edge_sides"]==2:
            # Opposite sides of a single stripe can both be on one subject.
            # The independent perimeter check above failed to supply a plane.
            return None,"single_axis_support",meta
        for alt,other,_ in fits[1:]:
            diff = np.linalg.norm(p @ (m[:2,:2]-other[:2,:2]).T
                                  + m[:2,2] - other[:2,2],axis=1)
            if np.median(diff) > 2*tol and alt*1.25 > cover:
                meta["rival_coverage"] = alt
                return None,"competing_motion",meta
        if info["inlier_fraction"] < (.48 if method=="grid_lk" else .58):
            return None,"ambiguous_support",meta
        if method=="grid_lk":
            choice=_verified_translation(left,right,p,q,m,info)
            if choice is not None:
                model,tiles=choice
                confirmed=score(model,p,q,left.shape,.08,size,a.shape,(xs.start,ys.start))
                if confirmed and confirmed[2]["edge_sides"]==4 and confirmed[2]["cells"]>=12:
                    cover,m,info=confirmed
                    meta.update(info,coverage_score=cover,refinement="verified_pixel_translation",
                                exact_textured_tiles=tiles,tiles_tested=24)
            if choice is None and info["edge_sides"]==4:
                tight=_tight_consensus(p,q,m,left.shape,size,a.shape,(xs.start,ys.start))
                if tight is not None:
                    cover,m,info=tight
                    meta.update(info,coverage_score=cover)
        # Restore the full image origin before mapping to display pixels.
        offset = np.eye(3)
        offset[:2,2] = [xs.start,ys.start]
        native = offset @ m @ np.linalg.inv(offset)
        confidence = (.40*info["inlier_fraction"] + .30*min(1,info["cells"]/20)
                      + .15*info["edge_sides"]/4 + .15*max(0,1-info["residual_fraction"]))
        meta["confidence"] = min(.98,confidence)*(.85 if method=="orb" else 1.)
        return to_display(native,a.shape,size),None,meta
    return None,"insufficient_background",meta


def reference_pair(name,a,b):
    """Unmodified upstream pair functions. For isolated numerical comparisons only."""
    if name == "rea":
        v = rea.read_step(a,b)
        if isinstance(v,str):
            return None
        dx,dy,log_s,ccw = v
        h,w = a.shape
        ys,xs = rea._picture(a,b)
        c = ((xs.stop+xs.start)/2,(ys.stop+ys.start)/2)
        m = cv2.getRotationMatrix2D(c,float(ccw),math.exp(log_s))
        m[:,2] += [dx*w,dy*h]
    else:
        require(name in ("lk","orb"),"Unknown reference")
        m,inside,_ = Estimator(name).pair(a,b)
        if m is None or inside<10:
            return None
    return np.vstack((m,[0,0,1]))
