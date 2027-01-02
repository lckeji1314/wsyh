"""Test for a coherent exchange of weak luma structure in translating layers."""
import cv2
import numpy as np

from engine.detection.features import Picture, Change
from engine.detection.active_region import _registered
from engine.detection.soft_gradual import _span, _features, _masks, _luma


def _shift(x, v):
    matrix = np.float32([[1,0,v[0]], [0,1,v[1]]])
    return cv2.warpAffine(x,matrix,x.shape[1::-1],flags=cv2.INTER_LINEAR)


def _interior(first,last):
    dark = (_luma(first)<13)&(_luma(last)<13)
    bars = (dark.mean(1)[:,None]>.96)|(dark.mean(0)[None,:]>.96)
    interior = ~cv2.dilate(np.uint8(bars),np.ones((13,13),np.uint8)).astype(bool)
    interior[:3] = interior[-3:] = False
    interior[:,:3] = interior[:,-3:] = False
    return interior


def _flow(a,b,dt,inside):
    """Solve the symmetric optical flow constraint for the two Sobel channels."""
    mid = cv2.addWeighted(a,.5,b,.5,0.)
    kernel = np.float32([[1,-8,0,8,-1]])/12
    u,v = (cv2.filter2D(mid,-1,k) for k in (kernel,kernel.T))
    u[~inside] = v[~inside] = 0.
    u,v,y = u.ravel(),v.ravel(),(a-b).ravel()
    uu,vv,uv = float(u@u),float(v@v),float(u@v)
    det = uu*vv-uv**2
    if dt==0 or det<.01*(uu+vv)**2 or det<=0.:
        return None
    du,dv = float(u@y),float(v@y)
    motion = np.array([vv*du-uv*dv,uu*dv-uv*du])/(det*dt)
    return motion if np.linalg.norm(motion)*abs(dt)<1.5 else None


def _velocities(span,pics,a,b,masks,inside):
    """Estimate from flanks only. The predicted motion must lower their error."""
    start,end,before,after = span
    velocities = []
    flank = raw = corrected = 0.
    difference = b-a
    delta = [max(1.,cv2.norm(difference[m])) for m in masks]
    for k,x,j in ((before,a,start),(after,b,end)):
        out = _features(pics[k],False)
        dt = pics[k].ms-pics[j].ms
        v = _flow(x,out,dt,inside)
        if v is None:
            return None
        velocities.append(v)
        before_fit = out-x
        after_fit = out-_shift(x,v*dt)
        for mask,scale in zip(masks,delta):
            error = cv2.norm(after_fit[mask])/scale
            raw += (cv2.norm(before_fit[mask])/scale)**2
            corrected += error**2
            flank = max(flank,error)
            if flank>.21:
                return None
    if corrected>=.5*raw:
        return None
    return velocities,flank,corrected/raw


def _coherent(y,a,b,inside):
    """A single opacity must describe the changing cells across the image."""
    # Restrict both layers to their shared interior, including the edge
    # neighbourhood excluded around any fixed bars.
    a[~inside] = b[~inside] = 0.
    def pool(x):
        return cv2.resize(x,(6,4),interpolation=cv2.INTER_AREA).sum(axis=2)
    cross = float(pool(a*b).sum())
    energy = float(pool(a*a).sum())*float(pool(b*b).sum())
    if energy<=0. or abs(cross)>.45*energy**.5:
        return None
    delta = b-a
    power = pool(delta*delta)
    dot = pool((y-a)*delta)
    total = float(power.sum())
    if total<1.:
        return None
    t = float(dot.sum())/total
    local = dot/np.maximum(1.e-6,power)
    spread = (float((power*(local-t)**2).sum())/total)**.5
    if not .25<t<.75 or spread>.14:
        return None
    return spread


def _trajectory(i,span,pics,a,b,masks,inside):
    start,end,_,_ = span
    ta,tb = pics[start].ms,pics[end].ms
    fit = _velocities(span,pics,a,b,masks,inside)
    if not fit:
        return None
    (va,vb),flank,ratio = fit
    n = end-start
    progress = np.zeros((2,n+1))
    progress[:,-1] = 1.
    errors = [.0,.0]
    idx = tuple(np.flatnonzero(m) for m in masks)
    # Check the temporal probe first so non-uniform reveals and moved copies
    # are rejected before projecting each remaining sample.
    for j in (i,*range(start+1,i),*range(i+1,end)):
        image = _features(pics[j],False)
        ms = pics[j].ms
        left = _shift(a,va*(ms-ta))
        right = _shift(b,vb*(ms-tb))
        if j==i:
            spread = _coherent(image,left,right,inside)
            if spread is None:
                return None
        travel = (image-left).reshape(-1,2)
        delta = (right-left).reshape(-1,2)
        for k,ids in enumerate(idx):
            z = travel.take(ids,axis=0).ravel()
            d = delta.take(ids,axis=0).ravel()
            norm = float(d@d)
            if norm<1.:
                return None
            t = float(d@z)/norm
            error = max(0.,float(z@z)/norm-t*t)**.5
            if error>.37:
                return None
            errors[k] += error
            progress[k,j-start] = t
    residual = max(errors)/(n-1)
    steps = np.diff(progress,axis=1)
    forward = np.diff([pics[j].ms for j in range(start, end+1)]) > 0
    if np.any(np.abs(steps[:, ~forward]) > 1e-6):
        return None
    steps = steps[:, forward]
    if steps.shape[1] < 7:
        return None
    if (residual>.22 or np.max(np.abs(progress[0]-progress[1]))>.14
            or steps.max()>.28 or np.minimum(steps,0.).sum(1).min()<-.08
            or (steps > .3/steps.shape[1]).sum(1).min()<7):
        return None
    mid = start+int(np.argmax(progress.sum(0)>=1.))
    if not ta<pics[mid].ms<tb:
        return None
    return mid,residual,flank,spread,ratio,[np.round(v*1000,4).tolist() for v in (va,vb)]


def propose(i: int,pics: dict[int,Picture],changes: dict[int,Change]) -> dict | None:
    """Return a supplementary candidate. Leave consolidation to the caller."""
    span = _span(i,pics,changes)
    if not span:
        return None
    start,end,before,after = span
    first,last = pics[start],pics[end]
    if min(first.level,last.level)<13 or any(
            pics[j].bgr.shape!=first.bgr.shape for j in range(before,after+1)):
        return None
    gap = cv2.norm(first.grid,last.grid,cv2.NORM_L1)/(first.grid.size/3)
    if not 2. < gap < 28:
        return None
    a,b = _features(first,False),_features(last,False)
    masks = _masks(first,last,False,a.copy(),b.copy())
    if not masks:
        return None
    inside = _interior(first,last)
    masks = tuple(m&inside for m in masks)
    if any(m.mean()<.045 for m in masks):
        return None
    fit = _trajectory(i,span,pics,a,b,masks,inside)
    if not fit or _registered(first,last):
        return None
    mid,residual,flank,spread,ratio,v = fit
    return {"frame":mid,"type":"gradual","score":round(.86-residual-.3*flank,4),
            "reasons":["moving_ridge_exchange"],
            "evidence":{"start_frame":start,"end_frame":end,
                        "elapsed_ms":round(last.ms-first.ms,3),
                        "fit_error":round(residual,4),"flank_error":round(flank,4),
                        "flank_energy_ratio":round(ratio,4),"tile_phase_sd":round(spread,4),
                        "ridge_px_per_s":v,
                        "support_fraction":[round(float(x.mean()),4) for x in masks]}}
