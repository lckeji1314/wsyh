"""Test whether moving image detail also transports the signed frame changes.

Call on provisional hard boundaries after the existing motion reviews. All
observations come from the bounded detector ring in source time. No decoding,
resampling of time, changes to the decision object or persistent state.
"""
from __future__ import annotations

from math import hypot

import cv2
import numpy as np

from engine.detection.photometric import GRID


def _side(edge, direction, pics, changes):
    """Find a distinct sample across a short run of repeated observations."""
    for distance in range(1, 41):
        j = edge + direction * distance
        k = j if direction > 0 else j + 1
        step = changes.get(k)
        if (step is None or j not in pics or pics[j].blank
                or not 0 < pics[k].ms - pics[k-1].ms <= 120
                or direction * (pics[j].ms - pics[edge].ms) > 140
                or pics[j].bgr.shape != pics[edge].bgr.shape):
            break
        if step.pixel <= 1.8 and step.energy < .035:
            continue
        if step.pixel >= 4 and step.color < .32:
            return j, step
        break
    return None


def _signal(picture):
    # Preserve chromatic detail even at constant luminance. Limit the influence
    # of sharp linework so a second, less textured layer remains measurable.
    low = cv2.GaussianBlur(picture.ycc, (3, 3), .65).astype(np.float32)
    high = low - cv2.GaussianBlur(low, (11, 11), 2.4)
    return low, np.clip(high, -12, 12)


def _peaks(left, right):
    """High-pass correlation with zero padding and fixed full-image energy."""
    h, w = left.shape[:2]
    norm = cv2.norm(left) * cv2.norm(right)
    if norm < 20*h*w:
        return []
    mx, my = w//3, h//3
    padded = cv2.copyMakeBorder(right, my, my, mx, mx, cv2.BORDER_CONSTANT)
    scores = cv2.matchTemplate(padded, left, cv2.TM_CCORR) / norm
    scores[scores < cv2.dilate(scores, None, iterations=3)] = 0
    peaks = []
    for _ in range(3):
        _, score, _, (x, y) = cv2.minMaxLoc(scores)
        if score < .14:
            break
        if x != mx or y != my:
            peaks.append((x-mx, y-my, score))
        scores[max(0,y-3):y+4, max(0,x-3):x+4] = 0
    return peaks


def _track(central, neighbours, ratio, skip=None):
    """Require forward progress, similar direction and plausible PTS velocity."""
    x, y, _ = central
    length = hypot(x, y)
    for dx, dy, score in neighbours:
        moved = hypot(dx, dy)
        if ((dx, dy, score) != skip and dx*x + dy*y > 0
                and abs(x*dy - y*dx) <= length*(1.2 + .20*moved)
                and .32*length*ratio <= moved <= 2.8*length*ratio):
            return dx, dy, score
    return None


def _overlap(image, dx, dy):
    h, w = image.shape[:2]
    old = np.s_[max(-dy,0):h-max(0,dy), max(-dx,0):w-max(0,dx)]
    new = np.s_[max(dy,0):h-max(0,-dy), max(dx,0):w-max(0,-dx)]
    return old, new


def _propagation(mid, flank, v, side, sign, mask=None):
    """Compare signed colour increments at transported interval midpoints."""
    dx, dy = (sign*round((v[k] + side[k])*.5) for k in (0, 1))
    a, b = _overlap(mid, dx, dy)
    # Different speeds make the two streaks different widths.
    sigma = max(1., min(4., .35*hypot(v[0]-side[0], v[1]-side[1])))
    p = cv2.GaussianBlur(mid, (0, 0), sigma)[a]
    q = cv2.GaussianBlur(flank, (0, 0), sigma)[b]
    if mask is not None:
        support = mask[a].astype(np.uint8)
        if cv2.countNonZero(support) < .10*mask.size:
            return 0.
        p, q = cv2.copyTo(p, support), cv2.copyTo(q, support)
    return sum(cv2.sumElems(cv2.multiply(p, q))) / max(1., cv2.norm(p)*cv2.norm(q))


def _distance(a, b):
    y, u, v = cv2.split(cv2.absdiff(a, b))
    return y + .75*(u + v)


def _plate_jump(l, p, q, r, raw, sa, sb):
    """Preserve a replacement of stationary detail inside otherwise moving layers."""
    # Sliding support avoids losing a small stationary panel between grid cells.
    size = (8, 8)
    rest = cv2.max(cv2.blur(_distance(l, p), size), cv2.blur(_distance(q, r), size))
    jump = cv2.blur(raw, size)
    stable = (rest < 5) & (jump > 16) & (jump > 5*rest)
    count = np.count_nonzero(stable)
    if count < 24:
        return False
    if count >= .03*raw.size:
        return True
    detail = [cv2.blur(sum(cv2.split(cv2.absdiff(s, 0))), size) for s in (sa, sb)]
    return np.count_nonzero(stable & (np.minimum(*detail) > 5)) >= 24


def _unexplained(a, b, motion):
    """Allow the object to cover or uncover its background at a moving edge."""
    old, new = _overlap(a, *motion[:2])
    residual = _distance(a[old], b[new])
    out = np.full(a.shape[:2], np.inf, np.float32)
    out[old] = residual
    out[new] = np.minimum(out[new], residual)
    return out


def _covered(raw, residual):
    # A moving border cannot stand in for the replacement of a central panel.
    valid = np.isfinite(residual)
    weight = np.minimum(90, np.maximum(0, raw-10))*valid
    mass = float(weight.sum())
    if mass < 5*raw.size:
        return False
    bad = valid & (raw > 16) & (residual > np.maximum(19., .38*raw))
    tiles = cv2.resize(bad.astype(np.float32), GRID, interpolation=cv2.INTER_AREA)
    return float((bad*weight).sum()) < .10*mass and tiles.max() < .38


def _fixed_layer(mid, flank, direction, displacement):
    """Check a transparent moving layer on a fixed plate, in one time direction.

    With translation T and moving foreground F the two signed increments equal
    (T_v - I) F and (I - T_-u) F. A stationary background cancels. Translations
    commute, so applying the opposite difference operator yields the same image.
    Test this identity over the complete common support and its local regions.
    """
    h, w = mid.shape[:2]
    x, y = direction[:2]
    u, v = displacement[:2]
    y0, y1 = max(-y, 0, v), h+min(-y, 0, v)
    x0, x1 = max(-x, 0, u), w+min(-x, 0, u)
    if (y1-y0)*(x1-x0) < .30*h*w:
        return False

    def part(a, dx, dy):
        return a[y0+dy:y1+dy, x0+dx:x1+dx]

    a = part(mid, 0, 0) - part(mid, x, y)
    b = part(flank, -u, -v) - part(flank, 0, 0)
    if cv2.norm(a, b) >= .18*max(cv2.norm(a), cv2.norm(b)):
        return False
    error = cv2.absdiff(a, b)
    blocks = cv2.resize(error, (4, 3), interpolation=cv2.INTER_AREA)
    return blocks.max() < 15


def _transparent(p, q, left, mid, right, u, v, w):
    # The difference identity cannot detect an added constant on its own.
    old, new = _overlap(p, *v[:2])
    if max(abs(c) for c in cv2.mean(p[old] - q[new])) > 10:
        return False
    mid, left, right = (cv2.GaussianBlur(x, (7, 7), 1.25) for x in (mid, left, right))
    return (_fixed_layer(mid, left, u, v)
            and _fixed_layer(-mid, -right, (-w[0], -w[1]), (-v[0], -v[1])))


def veto(i, pics, changes, decision) -> str | None:
    """Return a diagnostic reason only for an otherwise unqualified hard cut."""
    if (not decision or decision.get("type") != "hard" or decision.get("frame") != i
            or "abrupt_change" not in decision.get("reasons", ())
            or any(tag not in ("abrupt_change", "spatial_rearrangement")
                   for tag in decision["reasons"])
            or i not in changes or i-1 not in pics or i not in pics):
        return None
    a, b, d = pics[i-1], pics[i], changes[i]
    if (not 0 < b.ms-a.ms <= 120 or a.blank or b.blank or d.color > .28
            or d.area < .20 or d.pixel < 11 or a.bgr.shape != b.bgr.shape):
        return None
    early, late = _side(i-1, -1, pics, changes), _side(i, 1, pics, changes)
    if not early or not late or min(early[1].pixel, late[1].pixel) < .20*d.pixel:
        return None
    first, last = pics[early[0]], pics[late[0]]
    # Represent short holds by the midpoints of their observed PTS ranges.
    start = .5*(a.ms + pics[early[0]+1].ms)
    end = .5*(b.ms + pics[late[0]-1].ms)
    dt = end - start
    before_rate, after_rate = (start-first.ms)/dt, (last.ms-end)/dt

    p, sa = _signal(a)
    q, sb = _signal(b)
    main = _peaks(sa, sb)
    if not main or main[0][2] < .28 or hypot(*main[0][:2]) < 2.5:
        return None
    l, sl = _signal(first)
    r, sr = _signal(last)
    before, after = _peaks(sl, sa), _peaks(sb, sr)
    v = main[0]
    u, w = _track(v, before, before_rate), _track(v, after, after_rate)
    if not u or not w or min(u[2], w[2]) < .20:
        return None
    left, mid, right = p-l, q-p, r-q
    f = _propagation(mid, left, v, u, -1)
    g = _propagation(mid, right, v, w, 1)
    if min(f, g) < .25:
        return None
    raw = _distance(p, q)
    if _plate_jump(l, p, q, r, raw, sa, sb):
        return None
    err = _unexplained(p, q, v)
    if min(f, g) >= .48 and f+g >= 1.15 and _covered(raw, err):
        return "transported_change"
    if (min(f, g) >= .78 and min(u[2], v[2], w[2]) >= .40 and d.color < .21
            and _transparent(p, q, left, mid, right, u, v, w)):
        return "transported_overlay"

    # A second moving layer must have its own track on both sides, explain a
    # substantial region and pass the temporal test on that region separately.
    for alt in main[1:]:
        if hypot(*alt[:2]) < 2.5 or hypot(alt[0]-v[0], alt[1]-v[1]) < 5:
            continue
        prev = _track(alt, before, before_rate, skip=u)
        post = _track(alt, after, after_rate, skip=w)
        if not prev or not post:
            continue
        extra = _unexplained(p, q, alt)
        if not _covered(raw, np.minimum(err, extra)):
            continue
        for track, old, new, mask in ((v, u, w, err+8 < extra), (alt, prev, post, extra+8 < err)):
            if (_propagation(mid, left, track, old, -1, mask) < .42
                    or _propagation(mid, right, track, new, 1, mask) < .42):
                break
        else:
            return "transported_layers"
    return None
