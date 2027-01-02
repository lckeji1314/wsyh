"""Check for a measured foreground fade underneath an existing page jump."""
import cv2
import numpy as np


def _ordinary(event):
    if not event or event['type'] != 'hard' or 'uncertain_frames' in event['evidence']:
        return False
    tags = set(event['reasons'])
    return (tags == {'stable_local_replacement'} or 'abrupt_change' in tags and
            tags <= {'abrupt_change', 'spatial_rearrangement', 'distributed_replacement',
                     'local_jump'})


def _flank(i, pics, sign):
    """First quiet interval on this side of the peak, on the source clock."""
    plate = pics[i-1].ycc
    scale = (plate.size//3)**.5
    j = end = i-1 if sign < 0 else i
    while abs(j-i) < 80:
        while abs(end-j) < 2 or abs(pics[end].ms-pics[j].ms) < 96:
            k = end+sign
            if (k not in pics or abs(k-i) > 80 or abs(pics[k].ms-pics[i].ms) > 1350
                    or not 0 <= sign*(pics[k].ms-pics[end].ms) <= 140):
                return None
            end = k
        frame = pics[j].ycc
        depth = cv2.norm(plate, frame)/scale
        if sign < 0 and pics[i].ms-pics[j].ms > 225 and depth < .6:
            return None
        if depth >= 5 and all(cv2.norm(frame,pics[t].ycc) <= scale*max(2.8,.035*depth)
                              for t in range(end,j,-sign)):
            return j, end
        j += sign


def _path(pics, origin, stop):
    """Fit a common opacity to the same signed YCrCb pixels at every sample."""
    sign = 1 if stop > origin else -1
    base = pics[origin].ycc.astype(np.float32)
    layer = pics[stop].ycc-base
    power = float(np.sum(layer*layer))
    if power < 16*base.shape[0]*base.shape[1]:
        return None
    progress, error = [0.], 0.
    for t in range(origin+sign,stop,sign):
        y = pics[t].ycc-base
        amount = float(np.sum(y*layer))/power
        residual = np.maximum(np.abs(y-amount*layer)-4.,0.)
        error = max(error,cv2.norm(residual)/power**.5)
        if error > .18 or not -.035 <= amount-progress[-1] <= .44:
            return None
        progress.append(amount)
    progress.append(1.)
    steps = np.diff(progress)
    # Duplicate samples are fine, but do not count a change at the same PTS
    # as independent evidence of a ramp.
    elapsed = np.fromiter((pics[t+sign].ms != pics[t].ms
                           for t in range(origin,stop,sign)), dtype=bool)
    if (steps.max() > .44 or -steps[steps < 0].sum() > .085
            or np.any(np.abs(steps[~elapsed]) > .035)
            or np.count_nonzero(steps[elapsed] > .45/len(steps)) < 4):
        return None
    # Convert the projection from relative opacity to signed code levels.
    # A very low residual percentage can still span several visible levels
    # when the foreground is bright or the easing curve has a long tail.
    return progress, error, power/cv2.norm(layer,cv2.NORM_L1)


def _body(plate, old, new):
    """Require spatially coincident but distinct graphics and a retained field."""
    flat = plate.astype(np.float32)
    layers = [im-flat for im in (old,new)]
    masks = [np.sum(delta*delta,axis=2) > 22**2 for delta in layers]
    fixed = np.maximum(*(np.max(np.abs(d),axis=2) for d in layers)) < 8
    if fixed.mean() < .30 or any(q.mean()<.10 for row in np.vsplit(fixed,2) for q in np.hsplit(row,2)):
        return None

    def detail(x):
        return np.abs(x-cv2.GaussianBlur(x,(7,7),1.3)).sum(axis=2)

    retained = detail(flat)
    profiles = []
    for mask, layer, other in zip(masks,layers,masks[::-1]):
        y,x = np.nonzero(mask)
        if (len(y) < .012*mask.size or not .24 < y.mean()/mask.shape[0] < .74
                or not .20 < x.mean()/mask.shape[1] < .80
                or np.ptp(y) < .10*mask.shape[0] or np.ptp(x) < .17*mask.shape[1]):
            return None
        near = cv2.dilate(other.astype(np.uint8),np.ones((11,11),np.uint8))
        if near[mask].mean() < .32:
            return None
        profile = detail(layer)
        edges = mask & (profile > 9)
        if edges.sum() < 32 or cv2.norm(retained[edges]) > .26*cv2.norm(profile[edges]):
            return None
        profiles.append(profile)
    a,b = profiles
    similarity = float(np.sum(a*b))/(cv2.norm(a)*cv2.norm(b))
    if similarity > .80:
        return None
    return float(fixed.mean()), similarity


def inspect(i, pics, changes, event):
    """Read the live ring only for a surviving hard peak. Return scalar evidence."""
    if (not _ordinary(event) or event['frame'] != i or i not in changes
            or i-5 not in pics or i+2 not in pics or i not in pics or i-1 not in pics
            or pics[i].blank or pics[i-1].blank
            or not 0 < pics[i].ms-pics[i-1].ms <= 140):
        return None
    before = _flank(i,pics,-1)
    if not before:
        return None
    a, left = before
    if i-1-a < 4 or pics[i-1].ms-pics[a].ms < 85:
        return None
    after = _flank(i,pics,1)
    if not after:
        return None
    b, right = after
    plate, old, new = (pics[j].ycc for j in (i-1,a,b))
    body = _body(plate,old,new)
    if not body:
        return None
    fixed, similarity = body
    trace = _path(pics,i-1,a)
    if not trace:
        return None
    opacity, error, code_levels = trace
    half = next(a+k for k,v in enumerate(reversed(opacity)) if v <= .5)
    # Find the first frame of the final run indistinguishable from the
    # exposed plate, allowing half a quantization level in the fitted layer.
    clear = i-1
    for value in opacity[1:]:
        if abs(value)*code_levels > .5:
            break
        clear -= 1
    if pics[i].ms-pics[clear].ms > 180:
        return None
    if b != i:
        # A second layer may build up, but the arriving layer must survive.
        peak = pics[i].ycc.astype(np.float32)-plate
        final = new.astype(np.float32)-plate
        growth = _path(pics,i,b)
        if (not growth or cv2.norm(peak) < .5*cv2.norm(final)
                or float(np.sum(peak*final)) < .91*float(np.sum(peak*peak))):
            return None
        error = max(error,growth[1])
    # Review an apparent return even if no competing event was reported.
    while right+1 in pics and pics[right+1].ms-pics[i].ms <= 330:
        right += 1
        if (not 0 <= pics[right].ms-pics[right-1].ms <= 140
                or cv2.norm(new,pics[right].ycc) > .28*cv2.norm(old,new)):
            return None
    return dict(start_frame=a, end_frame=b, peak_frame=i, clear_frame=clear, half_frame=half,
                guard_start=left, guard_end=right, elapsed_ms=round(pics[b].ms-pics[a].ms,3),
                fit_error=round(error,4), fixed_fraction=round(fixed,4),
                detail_similarity=round(similarity,4), fade_steps=len(opacity)-1,
                layer_levels=round(code_levels,3))


def reconcile(events, hints):
    """Preserve the number and order of events. Never claim an adjacent edit."""
    if not hints:
        return events
    result = list(events)
    first, last = [], []
    for e in events:
        v, j = e['evidence'], e['frame']
        lo,hi = v.get('uncertain_frames',(j,j+1))
        first.append(min(j,lo,v.get('start_frame',j)))
        last.append(max(j,hi-1,v.get('end_frame',j)))
    for k in range(1,len(events)):
        last[k] = max(last[k],last[k-1])
        first[-k-1] = min(first[-k-1],first[-k])
    for k,e in enumerate(events):
        hint = hints.get(e['frame'])
        if (not hint or not _ordinary(e) or hint['peak_frame'] != e['frame']
                or k and last[k-1] >= hint['guard_start']
                or k+1 < len(events) and first[k+1] <= hint['guard_end']):
            continue
        result[k] = dict(frame=hint['clear_frame'], type='gradual', score=e['score'],
                         reasons=['fixed_plate_fade'], evidence=dict(hint, original_peak=e))
    return result

