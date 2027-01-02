"""Review a short light excursion using texture inside the illuminated area.

Use only the existing detector ring. A return to the original framing is
necessary, but says nothing about the middle of a possible insert.
"""
import cv2
import numpy as np


def _eligible(event):
    if not event or event.get("type") != "hard":
        return False
    tags = event.get("reasons", ())
    return ("abrupt_change" in tags and not ("insert_start" in tags and "insert_end" in tags)
            and all(t in ("abrupt_change", "spatial_rearrangement", "insert_start", "insert_end")
                    for t in tags))


def _returns(i, pics, changes, tags):
    """Look for a peak or trough in the same affected cells, in source time."""
    tagged = "insert_start" in tags or "insert_end" in tags
    for sign in (1, -1):
        if tagged and (sign == 1) != ("insert_start" in tags):
            continue
        base, mid = (i-1, i) if sign == 1 else (i, i-1)
        p, m = pics[base], pics[mid]
        grid = p.grid.astype(np.float32)
        arm = m.grid - grid
        energy = cv2.norm(arm)
        if energy < 14 * (arm.shape[0]*arm.shape[1])**.5:
            continue
        j = mid
        while True:
            j += sign
            frame = pics.get(j) if abs(j-i) <= 21 else None
            if (frame is None or max(j, j-sign) not in changes or frame.blank
                    or frame.bgr.shape != p.bgr.shape
                    or not 0 < sign*(frame.ms-pics[j-sign].ms) <= 120
                    or sign*(frame.ms-p.ms) > 360):
                break
            # Follow changes along this local colour field. A large sideways
            # move in colour or location is a different event.
            delta = frame.grid - grid
            level = (arm*delta).sum() / (energy*energy)
            if (cv2.norm(delta-level*arm) > .40*energy*max(1., level)
                    or not -.56 <= level <= 4):
                break
            if cv2.norm(delta) <= (.42 if tagged else .56)*energy:
                yield mid, j, (min(base,j)+1, max(base,j))
                break
            if tagged:
                break


def _tiles(values):
    return cv2.resize(values, (12, 8), interpolation=cv2.INTER_AREA)


def _drift(a, m, b):
    """Interpolate a small observed drift from the two outer pictures."""
    gray = cv2.extractChannel(a.ycc, 0)
    other = cv2.extractChannel(b.ycc, 0)
    scores = cv2.matchTemplate(other, gray[4:-4, 4:-4], cv2.TM_CCOEFF_NORMED)
    _, score, _, (x, y) = cv2.minMaxLoc(scores)
    if score < .82 or score - scores[4, 4] < .04:
        return None, None
    t = (m.ms-a.ms)/(b.ms-a.ms)
    return ((x-4)*t, (y-4)*t), ((x-4)*(t-1), (y-4)*(t-1))


def _align(frame, shift):
    if not shift:
        return frame
    matrix = np.float32([[1, 0, shift[0]], [0, 1, shift[1]]])
    return cv2.warpAffine(frame, matrix, (96, 64), borderMode=cv2.BORDER_REFLECT)


def _detail(pic, shift=None):
    frame = cv2.resize(pic.bgr, (96, 64), interpolation=cv2.INTER_AREA).astype(np.float32)
    frame = _align(frame, shift)
    # Remove smooth illumination and sensor noise before comparing local
    # signed detail. Saturated channels cannot vote against a visible one.
    band = cv2.GaussianBlur(frame, (3, 3), .64) - cv2.GaussianBlur(frame, (7, 7), 1.45)
    visible = _tiles(((frame > 6) & (frame < 249)).astype(np.float32)) > .68
    return _tiles(frame), band, _tiles(band*band), visible


def _registered(a, b):
    p, x, u, vp = a
    q, y, v, vq = b
    field = q - p
    amplitude = np.linalg.norm(field, axis=2)
    # A flare can be one-sided. Test the changed region independently of
    # the quiet part of the picture, without requiring any particular hue.
    if np.linalg.norm(field.mean(axis=(0, 1))) < .72*amplitude.mean():
        return False
    strong = amplitude >= max(16., .26*amplitude.max())
    if strong.sum() < 8:
        return False
    quality = _tiles(x*y) / np.sqrt((u+.4)*(v+.4))
    shared = np.minimum(u, v) > 1.1
    agreed = shared & (quality > .55)
    good = agreed.any(axis=2)
    if (good.sum() < 22 or (good & strong).sum() < max(7, .36*strong.sum())
            or agreed.sum() < .64*shared.sum()
            or agreed[strong].sum() < .40*shared[strong].sum()):
        return None  # Too few shared details, still eligible for motion review.
    # Look for independently replaced detail, even in a single channel or
    # inside a small panel over the same brightened background.
    available = vp & vq
    lost = (shared | (np.maximum(u, v) > 3)) & (quality < .32)
    bad = available & lost
    if bad.sum(axis=(0, 1)).max() > 13:
        return False
    cluster = cv2.blur(bad.any(axis=2).astype(np.float32), (2, 2))[1:, 1:]
    return cluster.max() < 1.


def _stationary(a, b):
    """If the outer frames coincide, look for new texture at full scale.

    The Laplacian cancels the local illumination slope. On unclipped
    samples, a positive local gain can explain scaling of existing detail
    but cannot explain a superimposed second picture.
    """
    # Sample after taking derivatives. Averaging first would mix clipped
    # pixels across the boundary and remove the finest edges.
    def sample(values):
        return cv2.resize(values, (96, 64), interpolation=cv2.INTER_NEAREST).astype(np.float32)
    open_ = (a >= 4) & (a <= 251) & (b >= 4) & (b <= 251)
    mask = sample(cv2.erode(open_.astype(np.uint8), None))
    x = sample(cv2.Laplacian(a, cv2.CV_16S))
    y = sample(cv2.Laplacian(b, cv2.CV_16S))
    w = _tiles(mask)
    u, v = _tiles(mask*x*x), _tiles(mask*y*y)
    dot = _tiles(mask*x*y)
    quality = dot / np.sqrt((u+.1)*(v+.1))
    lost = (w > .23) & (np.maximum(u, v) > 26) & (quality < .45)
    poor = lost.sum(axis=2) / np.maximum(1, (w > .23).sum(axis=2))
    if cv2.blur(poor, (2, 2))[1:, 1:].max() >= .5:
        return False
    signal = np.minimum(u, v)
    fit = (w > .55) & (signal > 40)
    error = signal*(1-np.maximum(quality, 0.)**2)
    return fit.sum() >= 15 and (fit & (error < 6*w)).sum() >= .50*fit.sum()


def _recurs(mid, pics, changes):
    """Find a separate local rise or fall, away from both arms of this one."""
    def field(j):
        return pics[j].grid[:, :, 0].astype(np.float32)

    t = (pics[mid].ms-pics[mid-1].ms)/(pics[mid+1].ms-pics[mid-1].ms)
    base = (1-t)*field(mid-1) + t*field(mid+1)
    beam = field(mid) - base
    energy = cv2.norm(beam)
    if energy < 120:
        return False
    for sign in (-1, 1):
        prev = field(mid+sign)
        for distance in range(2, 21):
            j = mid + sign*distance
            d = changes.get(max(j, j-sign))
            if (j not in pics or d is None or pics[j].blank
                    or pics[j].bgr.shape != pics[mid].bgr.shape
                    or not 0 < sign*(pics[j].ms-pics[j-sign].ms) <= 120
                    or sign*(pics[j].ms-pics[mid].ms) > 720):
                break
            current = field(j)
            jump = current - prev
            power = cv2.norm(jump)
            if (.17*energy < power < 2.5*energy
                    and abs((jump*beam).sum()) > .62*power*energy
                    and min(cv2.norm(current, base), cv2.norm(prev, base)) < .48*energy):
                return True
            prev = current
    return False


def _gradient(y):
    x, y = cv2.spatialGradient(cv2.GaussianBlur(y, (3, 3), .65))
    # Removing the local slope of the beam leaves the subject's edge directions.
    return tuple((g-cv2.blur(g, (7, 7))).astype(np.float32) for g in (x, y))


def _moving_peak(p, m, q, left, right):
    """Test visible contours in a recurrent one-sided pulse with motion."""
    def luma(pic, shift):
        return _align(cv2.extractChannel(pic.ycc, 0), shift)

    a, peak, b = luma(p, left), luma(m, None), luma(q, right)
    t = (m.ms-p.ms)/(q.ms-p.ms)
    base = cv2.addWeighted(a, 1-t, b, t, 0.)
    delta = peak.astype(np.float32)-base
    shift = delta.mean()
    if abs(shift) < max(12., .84*np.abs(delta).mean()):
        return False

    # Neither unchanged margins nor saturated pixels can certify a match.
    visible = (base > 5) & (base < 248) & (peak > 5) & (peak < 248)
    stable = cv2.absdiff(a, b) < 17
    affected = delta*np.sign(shift) > max(9., .32*abs(shift))
    x, y = _gradient(base)
    u, v = _gradient(peak)
    g, h = x*x+y*y, u*u+v*v
    texture = visible & stable & (g > 12**2) & (h > 10**2)
    orientation = (x*u+y*v)/np.sqrt((g+16)*(h+16))
    matched = texture & (orientation > .60)
    hit = _tiles((affected & matched).astype(np.float32))
    total = _tiles((affected & texture).astype(np.float32))
    if (hit.sum() < max(1.1, .56*total.sum()) or matched.sum() < .62*texture.sum()
            or (texture & (orientation < 0)).sum() > .19*texture.sum()):
        return False
    cells = (hit > .06) & (hit > .52*total)
    return cells.sum() >= 6 and min(cells.any(0).sum(), cells.any(1).sum()) >= 3


def inspect(i, pics, changes, event):
    """Return scalar evidence for one provisional hard edge or None."""
    if (not _eligible(event) or event.get("frame") != i
            or i-1 not in pics or i not in pics or i not in changes):
        return None
    a, b, d = pics[i-1], pics[i], changes[i]
    if (a.blank or b.blank or a.bgr.shape != b.bgr.shape or min(a.bgr.shape[:2]) < 40
            or not 0 < b.ms-a.ms <= 120 or d.area < .2 or d.pixel < 15
            or abs(d.brightness)+d.chroma < .55*d.pixel):
        return None
    for mid, end, span in _returns(i, pics, changes, event["reasons"]):
        base = i-1 if mid == i else i
        p, m, q = pics[base], pics[mid], pics[end]
        outer_delta = cv2.norm(p.bgr, q.bgr, cv2.NORM_L1)
        static = outer_delta <= .10*p.bgr.size
        left, right = (None, None) if static else _drift(p, m, q)
        # Both arms must show the texture of the excursion itself. The two
        # outside frames can be identical even for an unrelated insert.
        middle = _detail(m)
        support = _registered(_detail(p, left), middle)
        if support:
            support = (_stationary(p.bgr, m.bgr) if static
                       else _registered(_detail(q, right), middle))
        if support:
            # In A/B/A the return alone says nothing about B. Only mark
            # exact recurrences after the signed-detail and Laplacian tests.
            if outer_delta == 0 and "insert_start" in event["reasons"]:
                return {"span": span, "exact_return": True}
            return {"span": span}
        if (support is None and not static and abs(end-mid) == 1
                and _recurs(mid, pics, changes) and _moving_peak(p, m, q, left, right)):
            return {"span": span, "recurring": True}
    return None


def reconcile(events, hints):
    """Keep any excursion crossing an unverified edit, including linked inserts."""
    if not hints:
        return events
    seen = {e["frame"]: e for e in events}
    ready = {i for i in hints if _eligible(seen.get(i))}
    # A/B/A followed by B/A/B verifies both the change into A at i
    # and the return at i+1. Only let this pair stand on its own if
    # both states and both texture checks recur on each side of i.
    exact = {i for i in ready if hints[i].get("exact_return")
             and hints[i]["span"] == (i, i+1) and "insert_start" in seen[i]["reasons"]}
    bracketed = {i for i in exact if i-1 in exact}
    closed = {i+1 for i in bracketed if i-2 in bracketed and i+2 in bracketed}
    blocked, depends = set(), {}
    for i in ready:
        if i in closed:
            continue
        first, last = hints[i]["span"]
        tags = seen[i]["reasons"]
        if (("insert_start" in tags and i+1 not in ready)
                or ("insert_end" in tags and i-1 not in ready)):
            blocked.add(i)
        for j in range(first, last+1):
            if j in seen and j != i:
                if j in ready:
                    depends.setdefault(j, []).append(i)
                else:
                    blocked.add(i)
    # An alternating pulse can carry consecutive insert_start tags. Each
    # edge must pass its own check, even if it belongs to two excursions.
    while blocked:
        i = blocked.pop()
        if i in ready:
            ready.remove(i)
            blocked.update(depends.get(i, ()))
    return [e for e in events if e["frame"] not in ready]
