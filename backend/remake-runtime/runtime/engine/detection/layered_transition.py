"""Check moving blends against a motion estimate fitted before the candidate."""
import cv2
import numpy as np

from .texture_dissolve import trace
from .zoom_track import _fit, _correlation


def _blend(left, middle, right):
    delta = (right - left).ravel()
    travel = (middle - left).ravel()
    power = float(delta @ delta)
    if power < delta.size * 6**2:
        return None
    phase = float(travel @ delta) / power
    residual = cv2.norm(travel - phase * delta, cv2.NORM_L2)
    # The mixture must predict the middle better than either pure endpoint.
    if residual > .75 * min(cv2.norm(travel), cv2.norm(travel - delta)):
        return None
    return phase, residual / power**.5


def _zoom_mix(i, pics, changes):
    # Require motion before, and persistent incoming detail after the mix.
    if (i-3 not in pics or i+2 not in pics or i-2 not in changes or i-1 not in changes
            or i+2 not in changes or changes[i+2].correlation < .80
            or min(changes[j].energy for j in (i-2,i-1)) < .14
            or max(changes[j].color for j in (i-2,i-1)) > .32
            or any(pics[j].blank or not 0 < pics[j].ms - pics[j-1].ms <= 120
                   for j in range(i-2,i+3))):
        return None
    # Predict the outgoing layer without looking at the suspect image.
    older, prior, last = [cv2.GaussianBlur(pics[j].ycc,(3,3),.7) for j in range(i-3,i)]
    recent = _fit(last, prior)
    if not recent or recent[0] > .9:
        return None
    early = _fit(prior, older)
    if (not early or early[0] < recent[0]
            or np.linalg.norm(early[1] - recent[1]*(1-early[0])/(1-recent[0])) > 3):
        return None
    scale = 2*recent[0] - early[0]
    shift = 2*recent[1] - early[1]
    a, m, b = [cv2.GaussianBlur(pics[j].ycc.astype(np.float32),(0,0),2.)
               for j in range(i-1,i+2)]
    h,w = m.shape[:2]
    tx,ty = shift + np.array((w-1,h-1)) * ((1-scale)/2)
    if not (.5 <= scale < 1 and 0 <= tx <= (1-scale)*(w-1)
            and 0 <= ty <= (1-scale)*(h-1)):
        return None
    warp = np.float32([[scale,0,tx],[0,scale,ty]])
    a = cv2.warpAffine(a,warp,(w,h),flags=cv2.INTER_LINEAR|cv2.WARP_INVERSE_MAP)
    # Luminance, chroma, and four disjoint quadrants should independently
    # support the same mixture. The distribution protects unrelated inserts.
    votes = []
    for part in (np.s_[:,:,0],np.s_[:,:,1:],np.s_[:h//2,:w//2],np.s_[:h//2,w//2:],
                 np.s_[h//2:,:w//2],np.s_[h//2:,w//2:]):
        result = _blend(a[part],m[part],b[part])
        if not result or result[1] > .40 or not .25 < result[0] < .75:
            return None
        votes.append(result[0])
    if abs(votes[0]-votes[1]) > .10 or max(votes)-min(votes) > .25:
        return None
    def gradients(z):
        return cv2.merge(cv2.spatialGradient(z[:,:,0].astype(np.uint8))).astype(np.float32)
    g, f, q = map(gradients,(a,m,b))
    if min(_correlation(g,f),_correlation(f,q)) < max(.25,_correlation(g,q)+.16):
        return None
    phase,error = _blend(a,m,b) or (0.,1.)
    if error > .35:
        return None
    return {"frame":i, "type":"gradual", "score": round(.90-.4*error,4),
            "reasons":["zoom_blend"],
            "evidence":{"start_frame":i-1, "end_frame":i+1, "fit_error":round(error,4),
                        "mix_fraction":round(phase,4), "inverse_scale":round(scale,4)}}


def proposal(i, pics, changes, decision):
    """Return a gradual only when the existing hard change is explained."""
    if (not decision or decision.get("type") != "hard" or decision.get("frame") != i
            or "abrupt_change" not in decision.get("reasons", ())
            or any(s not in ("abrupt_change", "spatial_rearrangement")
                   for s in decision["reasons"])
            or any(k not in pics or pics[k].blank for k in (i-1,i,i+1))
            or i not in changes or changes[i].energy < .30):
        return None
    if i+1 in changes and changes[i+1].energy >= .30:
        mixed = _zoom_mix(i,pics,changes)
        if mixed:
            return mixed
    return trace(i,pics,changes)
