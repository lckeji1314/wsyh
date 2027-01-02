"""Conservative checks for apparent blends on the two existing detector rings.

Only the ordinary sustained spatial path and the coherent blend hypothesis
are eligible. No event objects or image buffers are changed by this module.
"""
from __future__ import annotations

import cv2
import numpy as np


def _gradient(y):
    return cv2.merge(cv2.spatialGradient(y)).astype(np.float32) * .125


def _pool(x):
    return cv2.resize(x, (12, 8), interpolation=cv2.INTER_AREA)


def _power(g):
    return _pool(np.sum(g*g, axis=2))


def _mixture_error(a, m, b):
    """Least-squares residual, allowing any blend phase including eased ramps."""
    delta, step = b - a, m - a
    alpha = float(np.sum(delta*step)) / max(1., cv2.norm(delta, cv2.NORM_L2SQR))
    return cv2.norm(step - alpha*delta)


def _register(pair, other):
    h, w = pair[0].shape
    sy, sx = h//5, w//5
    scores = [cv2.matchTemplate(dst, src[sy:-sy, sx:-sx], cv2.TM_CCOEFF_NORMED)
              for src, dst in zip(pair, other)]
    joint = (scores[0] + scores[1]) * .5
    _, strength, _, (x, z) = cv2.minMaxLoc(joint)
    return x-sx, z-sy, strength, strength - float(joint[sy, sx])


def _translating(a, m, b):
    """Require two consistent moves AND a better prediction of actual detail.

    At coarse resolution, a drifting edge can look exactly like interpolation.
    Reconstruct middle gradients both ways. A dissolve between two translated
    copies can have a strong endpoint match, but its mixed gradients are exact.
    """
    y = [v.astype(np.float32) for v in (a, m, b)]
    if _mixture_error(*y) < .08 * max(1., cv2.norm(y[0], y[-1])):
        return False
    pairs = []
    for frame in (a, m, b):
        blurred = cv2.GaussianBlur(frame, (3, 3), .6)
        g = _gradient(blurred)
        if cv2.norm(g) < 2 * frame.size**.5:
            return False
        pairs.append((blurred, g))
    left, center, right = pairs
    dx, dy, score, gain = _register(left, right)
    h, w = a.shape
    if (score < .78 or gain < .06 or dx*dx + dy*dy < 1
            or max(abs(dx)/w, abs(dy)/h) > .125):
        return False
    for src, dst in ((left, center), (center, right)):
        x, z, score, _ = _register(src, dst)
        if (score < .88 or dx*x + dy*z <= 0
                or (x-dx*.5)**2 + (z-dy*.5)**2 > 1.5**2):
            return False
    # Use the same valid interior for every permitted displacement. A small
    # matching logo surrounded by unrelated texture cannot explain this test.
    sy, sx = h//10, w//10
    region = np.s_[sy:-sy, sx:-sx]
    ga, gm, gb = [_gradient(frame) for frame in (a, m, b)]
    # A moving inset can fill the matching template. A substantial
    # stationary textured border makes the global pan ambiguous.
    fixed = (cv2.absdiff(a, m) < 5) & (cv2.absdiff(a, b) < 5)
    if cv2.norm(ga[fixed], cv2.NORM_L2SQR) > .20 * cv2.norm(ga, cv2.NORM_L2SQR):
        return False
    residual = _mixture_error(ga[region], gm[region], gb[region])
    if residual < .10 * max(1., cv2.norm(ga[region], gb[region])):
        return False
    transform = np.float32([[1, 0, dx*.5], [0, 1, dy*.5]])
    first = cv2.warpAffine(ga, transform, (w, h))
    last = cv2.warpAffine(gb, transform, (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
    # When both shots pan together, undoing the motion can itself expose
    # a precise dissolve. Keep it unless the aligned endpoints are identical
    # within the quantisation noise of their gradients.
    distance = cv2.norm(first[region], last[region])
    if (distance > .75 * cv2.norm(ga[region], gb[region])
            or (distance > first[region].size**.5
                and _mixture_error(first[region], gm[region], last[region]) < .12*distance)):
        return False
    model = cv2.addWeighted(first, .5, last, .5, 0)
    return cv2.norm(gm[region], model[region]) < .80 * residual


def _fixed_effect(frames):
    """A non-monotone transient moving across still, persistent texture.

    A fixed layout alone is insufficient. Require substantial excursions
    outside the range of both endpoints and low retention of the actual path.
    Neither a monotone wipe nor a crossfade has such excursions.
    """
    a, b = frames[0], frames[-1]
    travel = sum(cv2.norm(x, y, cv2.NORM_L1) for x, y in zip(frames, frames[1:]))
    if not travel or cv2.norm(a, b, cv2.NORM_L1) > .45 * travel:
        return False
    lo, hi = np.minimum(a, b), np.maximum(a, b)
    low, high = lo, hi
    for frame in frames[1:-1]:
        low, high = np.minimum(low, frame), np.maximum(high, frame)
    excess = np.maximum(lo-low, high-hi)
    if cv2.norm(excess) < .30 * max(1., cv2.norm(a, b)):
        return False
    # A flash or a short insert can interrupt a valid dissolve. A few
    # outlying samples do not invalidate the rest of its mixed frames.
    first, last = a.astype(np.float32), b.astype(np.float32)
    threshold = .22 * max(1., cv2.norm(a, b))
    unexplained = sum(_mixture_error(first, y.astype(np.float32), last) > threshold
                      for y in frames[1:-1])
    if 2*unexplained < len(frames)-2:
        return False
    g0 = _gradient(a)
    start = _power(g0)
    weakest = strongest = start
    keep = start > 9
    for frame in frames[1:]:
        g = _gradient(frame)
        power = _power(g)
        dot = _pool(np.sum(g*g0, axis=2))
        keep &= (power > 9) & (dot > .70*np.sqrt(power*start))
        weakest, strongest = np.minimum(weakest, power), np.maximum(strongest, power)
        if np.count_nonzero(keep) < keep.size//8:
            return False
    keep &= weakest > .25 * strongest
    weight = np.sqrt(power * start)
    # Require surviving detail in the region that actually changes.
    # A fixed border surrounding a fully replaced inset is insufficient.
    changed = _pool(cv2.absdiff(a, b).astype(np.float32))
    return (np.count_nonzero(keep) >= keep.size//8
            and changed[keep].mean() > 2
            and keep.any(axis=0).sum() >= keep.shape[1]//3
            and keep.any(axis=1).sum() >= keep.shape[0]//2
            and weight[keep].sum() > .40*weight.sum()
            and weakest[keep].sum() > .55*weakest.sum())


def _relit(samples):
    """Same textured scene brightens with an independently varying color cast.

    An actual linear dissolve has collinear mean RGB values even under a
    strongly nonlinear timing curve. Test this separately from brightness.
    """
    a, b = samples[0].gray, samples[-1].gray
    delta = b.astype(np.float32) - a
    shift = abs(float(delta.mean()))
    if (shift < 30 or shift < .95 * np.abs(delta).mean()
            or np.count_nonzero(np.abs(delta) > 12) < .85 * delta.size):
        return False
    colors = [np.array(cv2.mean(s.image)[:3]) for s in samples]
    scale = cv2.norm(colors[0], colors[-1])
    errors = [_mixture_error(colors[0], v, colors[-1]) for v in colors[1:-1]]
    if (max(errors) < max(3., .035*scale)
            or sum(e > max(2., .025*scale) for e in errors) < max(2, len(errors)//6)):
        return False
    x, y, z = _gradient(a), _gradient(b), _gradient(samples[len(samples)//2].gray)
    xx, yy, zz = _power(x), _power(y), _power(z)
    weight = np.sqrt(xx * yy)
    locked = (xx > 9) & (yy > 9) & (zz > 9)
    locked &= _pool(np.sum(x*y, axis=2)) > .75*weight
    locked &= _pool(np.sum(x*z, axis=2)) > .70*np.sqrt(xx*zz)
    locked &= _pool(np.sum(y*z, axis=2)) > .70*np.sqrt(yy*zz)
    return (locked.mean() > .38 and weight[locked].sum() > .60 * weight.sum()
            and all(tile.sum() >= 4 for row in np.vsplit(locked, 2)
                    for tile in np.hsplit(row, 2)))


def opening_growth(pics, start, end):
    """Observe the first marks growing on a hitherto empty, uniform plate.

    Require the actual origin of the stream. No inference from the first
    local index of an independently processed chunk is permissible.
    """
    if (not 0 < start < end or 0 not in pics or len(pics) <= end
            or any(j not in pics for j in range(end+1))
            or pics[0].contrast > 2 or not pics[0].blank
            or not 0 < pics[end].ms - pics[0].ms <= 1500):
        return False
    plate = pics[0].ycc
    if max(cv2.meanStdDev(plate)[1].ravel()) > 2:
        return False

    def marks(i):
        return cv2.absdiff(pics[i].ycc, plate).max(axis=2) > 24

    final = marks(end)
    if not .06 < final.mean() < .35:
        return False
    near = cv2.dilate(final.astype(np.uint8), None)
    energy = cv2.norm(plate, pics[end].ycc, cv2.NORM_L1)
    previous = 0.
    lost = 0.
    for j in range(1, end+1):
        now = marks(j)
        size = float(now.mean())
        if j <= start and size > min(.18, .65*final.mean()):
            return False
        if j == start and (size < .01 or np.sum(now & near) < .90*now.sum()):
            return False
        # Count change in code values, so two new scanlines at low
        # resolution do not look like a single jump of the entire mark.
        mass = cv2.norm(plate, pics[j].ycc, cv2.NORM_L1)
        lost += max(0., previous-mass)
        if mass-previous > .25*energy or lost > .10*energy:
            return False
        previous = mass
    return True


def veto(pics, changes, event):
    """Call on an ordinary gradual proposal before the detector merges it."""
    if (not event or event.get("type") != "gradual"
            or tuple(event.get("reasons", ())) != ("sustained_spatial_change",)):
        return None
    ev = event["evidence"]
    a, b = ev["start_frame"], ev["end_frame"]
    if (b-a < 4 or any(j not in pics or pics[j].blank for j in range(a, b+1))
            or any(j not in changes or pics[j].ms < pics[j-1].ms
                   for j in range(a+1, b+1))
            or not 0 < pics[b].ms - pics[a].ms <= 2400):
        return None
    if opening_growth(pics, a, b):
        return "empty_plate_growth"
    y = [pics[j].ycc[:, :, 0] for j in range(a, b+1)]
    if _translating(y[0], y[len(y)//2], y[-1]):
        return "continuous_translation"
    if _fixed_effect(y):
        return "persistent_texture_effect"
    return None


def blend_veto(frames, middle, radius, method):
    """Call at the end of temporal._proposal with the existing sampled ring."""
    if method != "coherent_blend" or radius < 2:
        return None
    a, b = middle-radius, middle+radius
    if a < 0 or b >= len(frames):
        return None
    samples = [frames[j] for j in range(a, b+1)]
    if (not 0 < samples[-1].ms - samples[0].ms <= 2400
            or any(x.ms >= y.ms for x, y in zip(samples, samples[1:]))):
        return None
    if _relit(samples):
        return "persistent_relighting"
    if _translating(samples[0].gray, samples[radius].gray, samples[-1].gray):
        return "continuous_translation"
    return None
