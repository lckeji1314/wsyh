"""Trace attenuation of old fine texture during a spatially advancing reveal."""
import cv2
import numpy as np

from .motion_review import _registration


def _detail(p):
    y = p.ycc[:,:,0].astype(np.float32)
    return y - cv2.GaussianBlur(y,(5,5),1.)


def _texture_votes(old, image):
    def pool(v):
        return cv2.resize(v,(8,6),interpolation=cv2.INTER_AREA)
    a, b, cross = pool(old*old), pool(image*image), pool(old*image)
    corr = cross / np.sqrt(np.maximum(1., a*b))
    gain = cross / np.maximum(1., a)
    votes = ((a > 4**2) & (b > 1.2**2) & (corr > .25) & (gain > .02) & (gain < .55))
    return votes, float(cv2.matchTemplate(old,image,cv2.TM_CCOEFF_NORMED)[0,0])


def _reveal(first, middle, last):
    # Check progression in two ways. Project each picture on the endpoint
    # colour change, and count cells closer to the incoming than outgoing plate.
    a, b = first.grid.astype(np.float32), last.grid.astype(np.float32)
    active = np.linalg.norm(a-b, axis=2) > 26
    if active.mean() < .60:
        return None
    a,b = a[active],b[active]
    delta = (b-a).ravel()
    power = float(delta@delta)
    phase, fraction, error = 0.,0.,0.
    seen = np.zeros(len(a),bool)
    for p in middle:
        m = p.grid[active].astype(np.float32)
        travel = (m-a).ravel()
        t = float(travel@delta)/power
        after = np.linalg.norm(m-b, axis=1) < np.linalg.norm(m-a, axis=1)
        if (not phase+.035 < t < min(.97,phase+.55)
                or after.mean() < fraction-.02 or (seen & ~after).mean() > .12):
            return None
        error = max(error, cv2.norm(travel - t*delta)/power**.5)
        if error > .42:
            return None
        phase, fraction, seen = t, after.mean(), after
    if phase > .6 and fraction > .6:
        return error
    return None


def trace(i, pics, changes):
    # The caller has already checked for an unprotected hard change.
    start = pics[i-1]
    if i-1 not in changes or changes[i-1].correlation < .7:
        return None
    old = _detail(start)
    if old.std() < 6:
        return None
    track = []
    strong = 0
    for j in range(i,i+81):
        current = pics.get(j)
        if (current is None or current.blank or j not in changes
                or not 0 < current.ms - pics[j-1].ms <= 120 or current.ms - start.ms > 400):
            return None
        if changes[j].pixel < 2 and changes[j].energy < .035:
            continue
        detail = _detail(current)
        votes, score = _texture_votes(old,detail)
        count = int(votes.sum())
        if count <= 3 and score < .10:
            break
        if (score < .12 or count < 8 or votes.any(0).sum() < 4 or votes.any(1).sum() < 3
                or detail.std() > .65*old.std()):
            return None
        if score > .32 and count >= 18 and votes[1:-1,2:-2].sum() >= 5:
            strong += 1
        track.append((j,count))
    else:
        return None
    # A surviving logo alone, or one mixed sample, cannot absorb adjacent cuts.
    if len(track) < 3 or strong < 2:
        return None
    middle = [pics[t] for t,_ in track]
    error = _reveal(start,middle,current)
    if error is None:
        return None
    # Independently track the incoming layer across the end of the reveal.
    for a,b in ((middle[-2],middle[-1]), (middle[-1],current)):
        reg = _registration(a.ycc[:,:,0],b.ycc[:,:,0])
        if not reg or reg[1] < .85 or reg[2] < .4:
            return None
    return {"frame":i,"type":"gradual","score":round(.9-.4*error,4),
            "reasons":["texture_reveal"],
            "evidence":{"start_frame":i-1,"end_frame":track[-1][0],
                        "texture_cells":[n for _,n in track],"fit_error":round(error,4)}}
