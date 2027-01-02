"""Shot-local visual proposals. Input is one 01 selection, never a reference ROI."""
from fractions import Fraction
from hashlib import sha256
import math

import cv2
import numpy as np
from engine.common.errors import check_cancel
from engine.common.serialization import digest

VERSION = "targets41.motion.1"
_KERNEL = np.ones((3, 3), np.uint8)
_STEPS = (1, 2, 4, 7)  # Probe distinct observed instants, never infer time from a rate.


def _require(ok, code):
    if not ok:
        raise ValueError(code)


def _gray(im):
    return cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)


def _residual(first, nxt, dx, dy):
    """Absolute BGR error at baseline pixel centres. Do not wrap uncovered edges."""
    h, w = first.shape[:2]
    x, y = max(0, -dx), max(0, -dy)
    b, r = h - max(0, dy), w - max(0, dx)
    out = np.zeros((h, w), np.uint8)
    if b > y and r > x:
        out[y:b, x:r] = cv2.absdiff(first[y:b, x:r], nxt[y+dy:b+dy, x+dx:r+dx]).max(axis=2)
    return out


def _background(first, nxt):
    """Translation hypothesis, verified by robust block statistics outside the outliers."""
    h, w = first.shape[:2]
    a, b = (_gray(im).astype(np.float32) for im in (first, nxt))
    shifts = {(0, 0)}
    (x, y), _ = cv2.phaseCorrelate(a, b)
    if math.isfinite(x+y) and abs(x) < .24*w and abs(y) < .24*h:
        for dx in range(round(x)-1, round(x)+2):
            for dy in range(round(y)-1, round(y)+2):
                shifts.add((dx, dy))
    def cost(shift):
        dx, dy = shift
        xx, yy = max(0, -dx), max(0, -dy)
        r, bot = w-max(0, dx), h-max(0, dy)
        # Clipping isolated high errors reduces foreground influence.
        d = cv2.absdiff(a[yy:bot:3, xx:r:3], b[yy+dy:bot+dy:3, xx+dx:r+dx:3])
        return float(np.minimum(d, 32).mean()), dx*dx+dy*dy, dy, dx
    return min(shifts, key=cost)


def _components(mask, *, max_area=.32):
    h, w = mask.shape
    cleaned = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, _KERNEL)
    cleaned = cv2.morphologyEx(cleaned, cv2.MORPH_OPEN, _KERNEL)
    stats = cv2.connectedComponentsWithStats(cleaned, connectivity=8)[2]
    rows = [list(map(int, row)) for row in stats[1:]
            if min(row[2:4]) >= 7 and row[4] >= max(49, h*w*.0008)
            and row[2]*row[3] <= max_area*h*w and row[4] >= row[2]*row[3]*.35]
    return sorted(rows, key=lambda r: (-r[4], r[0], r[1]))[:4]


def _iou(a, b):
    x, y, w, h = a[:4]
    r, s, u, v = b[:4]
    area = max(0, min(x+w, r+u)-max(x, r))*max(0, min(y+h, s+v)-max(y, s))
    return area / (w*h+u*v-area)


def _verify(first, nxt, bg, err, box, threshold):
    """A moving seed must match outside the dominant translation and match back."""
    x, y, bw, bh = box
    h, w = err.shape
    cw, ch = max(6, bw//2), max(6, bh//2)
    x += (bw-cw)//2
    y += (bh-ch)//2
    roi = first[y:y+ch, x:x+cw]
    if np.max(cv2.meanStdDev(roi)[1]) < 9:
        return None
    radius = max(8, min(max(bw, bh), min(h, w)//3))
    def locate(im, tile):
        sx, sy = max(0, x-radius), max(0, y-radius)
        left = im[sy:min(h,y+ch+radius), sx:min(w,x+cw+radius)]
        res = cv2.matchTemplate(left, tile, cv2.TM_CCOEFF_NORMED)
        _, peak, _, (ux, uy) = cv2.minMaxLoc(res)
        # A second copy is not an independently identifiable object.
        res[max(0,uy-2):uy+3, max(0,ux-2):ux+3] = -1
        return [ux+sx, uy+sy], round(peak, 6), round(float(peak-res.max()), 6)
    (u,v), peak, margin = locate(nxt, roi)
    dx, dy = u-x, v-y
    if peak < .72 or margin < .06 or (dx, dy) == bg:
        return None
    (rx,ry), rpeak, rmargin = locate(first, nxt[v:v+ch, u:u+cw])
    if max(abs(x-rx), abs(y-ry)) > 1 or rpeak < .72 or rmargin < .06:
        return None
    own = _residual(first,nxt,dx,dy)
    # The moving strip can uncover an arbitrary new background. Require the
    # putative object's own photometric error to resemble its matched centre.
    local_q = float(np.percentile(own[y:y+ch,x:x+cw], 85))
    support = ((err.astype(np.int16)-own >= 12) & (err >= threshold)
               & (own <= min(62, max(10, 2*local_q))))
    if dx < 0:
        support[:,:-dx] = False
    if dx > 0:
        support[:,w-dx:] = False
    if dy < 0:
        support[:-dy,:] = False
    if dy > 0:
        support[h-dy:,:] = False
    parts = _components(support.astype(np.uint8))
    if not parts:
        return None
    region = max(parts, key=lambda r:_iou(r, box))
    if _iou(region,box) < .32:
        return None
    xx, yy, ww, hh = region[:4]
    patch = support[yy:yy+hh,xx:xx+ww]
    if patch.mean() < .4:
        return None
    return dict(box=region[:4], background_xy=list(bg), template_xy=[dx,dy],
                forward_ncc=peak, backward_ncc=rpeak, uniqueness_margin=margin,
                pixel_support=round(float(patch.mean()),6))


def _probe(first, nxt):
    bg = _background(first,nxt)
    err = _residual(first,nxt,*bg)
    median = float(np.median(err))
    high = max(22, int(median*2+12))
    changed = (err >= high).astype(np.uint8)
    summary = dict(background_xy=list(bg), changed_fraction=round(float(changed.mean()),6),
                   median_error=median, threshold=high)
    if median > 30 or changed.mean() > .42:
        return dict(summary,code='BACKGROUND_UNSTABLE'), []
    boxes = _components(changed)
    if not boxes:
        return dict(summary,code='NO_LOCAL_RESIDUAL'), []
    found=[]
    for row in boxes:
        item = _verify(first,nxt,bg,err,row[:4],high)
        if item and not any(_iou(item['box'],f['box'])>.5 for f in found):
            found.append(item)
    return dict(summary,code='MOTION_CANDIDATE' if found else 'UNVERIFIED_RESIDUAL',
                region=boxes[0][:4]), found


def _display(box, size, shape):
    if box is None:
        return None
    x,y,w,h = box
    width,height = size
    a,b = shape[1],shape[0]
    # Inward rounding avoids the neighbouring rows when C projects back to analysis pixels.
    xx,yy = math.ceil(x*width/a),math.ceil(y*height/b)
    return [xx,yy,(x+w)*width//a-xx,(y+h)*height//b-yy]


def _pick(first, probes, locations):
    groups=[]
    for p in locations:
        group=max(groups,key=lambda g:_iou(g[0]['box'],p['box']),default=None)
        if group and _iou(group[0]['box'],p['box']) >= .6:
            if p['frame']!=group[-1]['frame']:
                group.append(p)
        else:
            groups.append([p])
    groups.sort(key=lambda g:(len(g),sum(k['pixel_support'] for k in g)),reverse=True)
    if groups:
        best=groups[0]
        box=list(map(int,np.median([p['box'] for p in best],axis=0)))
        if len(best)<2:
            return box,'INSUFFICIENT_MOTION_PAIRS',best
        # Reject two separately supported objects that later travel together.
        # A wider union is not evidence of a unique object.
        earlier = {}
        for p in locations:
            if _iou(box,p['box']) >= .2:
                earlier.setdefault(p['frame'],[]).append(p['box'])
        merged = any(_iou(x,y)<.15 for boxes in earlier.values() for i,x in enumerate(boxes)
                     for y in boxes[i+1:])
        if merged or (len(groups)>1 and len(groups[1])>=max(2,len(best)-1)):
            return box,'AMBIGUOUS_MULTIPLE_REGIONS',best
        return box,None,best
    region = next((p['region'] for p in probes if p.get('region')),None)
    if region:
        return region,'UNVERIFIED_RESIDUAL',[]
    # No temporal evidence. A contrast island can localize a review request only.
    gray = _gray(first)
    dr = cv2.absdiff(gray,cv2.GaussianBlur(gray,(0,0),max(1.5,min(gray.shape)*.035)))
    parts = _components((dr>=max(20,float(np.median(dr))*2)).astype(np.uint8))
    region = parts[0][:4] if parts else None
    reason = ('NO_DISTINCT_TIME_PAIR' if not probes else 'BACKGROUND_UNSTABLE'
              if all(p['code']=='BACKGROUND_UNSTABLE' for p in probes) else 'NO_INDEPENDENT_MOTION')
    return region,reason,[]


def propose(one,refs,pairs,cancel=None):
    """Consume exactly one read-only (absolute display slot, BGR) stream."""
    check_cancel(cancel,'subject_proposal')
    media,sel=one['media'],one['selection']
    source=one['sha256']
    display=[media['width'],media['height']]
    stream=media['stream_index']
    tb=media['time_base']
    start,end=sel['start_frame'],sel['end_frame']
    _require(source==media['source_id'] and one['timeline']['time_base']==tb and Fraction(tb)>0,
             'CANDIDATE_SOURCE_MISMATCH')
    _require(start<end and len(refs)==end-start,'CANDIDATE_INDEX_LENGTH')
    edges=[start,*one['cuts'],end]
    _require(all(a<b for a,b in zip(edges,edges[1:])) and
             [(s['start_frame'],s['end_frame']) for s in one['shots']]==list(zip(edges,edges[1:])),
             'CANDIDATE_SHOT_COVERAGE')
    data=[]
    targets=[]
    shape=prev_tick=None
    pixels=iter(pairs)
    raster=sha256()
    for shot in one['shots']:
        a,b=shot['start_frame'],shot['end_frame']
        base=None
        probes=[]
        locations=[]
        distinct=0
        local=sha256()
        for i in range(a,b):
            check_cancel(cancel,'subject_proposal')
            row=refs[i-start]
            pair=next(pixels,None)
            _require(pair is not None and pair[0]==i==row['source_frame'] and row['time_base']==tb,
                     'CANDIDATE_FRAME_MISMATCH')
            tick=int(row['effective_pts'])
            _require(prev_tick is None or tick>=prev_tick,'CANDIDATE_PTS_ORDER')
            im=pair[1]
            _require(isinstance(im,np.ndarray) and im.dtype==np.uint8 and im.ndim==3 and im.shape[2]==3 and
                     not im.flags.writeable and 8<=min(im.shape[:2])<=max(im.shape[:2])<=768 and
                     (shape is None or im.shape==shape),'CANDIDATE_RASTER_MISMATCH')
            shape=im.shape
            prefix=f"{i}:{im.shape}:{im.dtype}:".encode("ascii")
            raw=memoryview(im).cast("B") if im.flags.c_contiguous else im.tobytes()
            raster.update(prefix);raster.update(raw)
            if base is None:
                base=im.copy()
                local.update(prefix);local.update(raw)
            elif tick!=prev_tick:
                distinct+=1
                if distinct in _STEPS:
                    local.update(prefix);local.update(raw)
                    trace,regions=_probe(base,im)
                    trace.update(source_frame=i,pts=row['pts'],effective_pts=row['effective_pts'])
                    probes.append(trace)
                    locations.extend(dict(m,frame=i) for m in regions)
            prev_tick=tick
        box,reason,best=_pick(base,probes,locations)
        roi=_display(box,display,shape)
        target=None
        anchor=refs[a-start]
        if not reason and min(roi[2:])<4:
            reason='SMALL_DISPLAY_ROI'
        if not reason and anchor['pts'] is None:
            reason='ESTIMATED_ANCHOR'
        if not reason:
            target=dict(track_id=f"auto_{source[:16]}_{stream}_{a}",source_frame=a,roi_xywh=roi,
                        kind='unknown',method='template')
            targets.append(target)
        data.append(dict(shot_id=shot['shot_id'],start_frame=a,end_frame=b,pts=anchor['pts'],
            effective_pts=anchor['effective_pts'],status='candidate' if target else 'review' if roi else 'unknown',
            code=reason,target=target,proposed_roi_xywh=roi,identity='unconfirmed',
            evidence=dict(analysis_xywh=box,probes=probes,matched=best,probe_digest=local.hexdigest())))
    _require(next(pixels,None) is None,'CANDIDATE_EXTRA_FRAME')
    check_cancel(cancel,'subject_proposal')
    return dict(schema_version='wsyh.r41.visual_candidates.1',algorithm_version=VERSION,
        status='candidate' if len(targets)==len(data) else 'partial' if targets else 'unknown',
        targets=targets,shots=data,source_id=source,stream_index=stream,time_base=tb,selection=sel,
        coordinate_space='display_xywh',display_size=display,analysis_size=list(shape[1::-1]),
        result_digest=digest(one),index_digest=digest(refs),pixel_digest=raster.hexdigest(),
        assumptions=['single_dominant_motion','translation_only','shot_start_probe','not_semantic_identity'])
