"""Confirm an accelerating optical or graphic zoom at a suspected jump."""
import cv2
import numpy as np


def _correlation(a, b):
    return float(cv2.matchTemplate(a, b, cv2.TM_CCOEFF_NORMED)[0, 0])


def _fit(a, b):
    # Always register the larger depiction into the smaller one. Work on the
    # existing 96x64 YCrCb thumbnails and fit only on the middle of the image.
    h, w = a.shape[:2]
    my, mx = round(.16*h), round(.16*w)
    crop = a[my:-my, mx:-mx]
    ch, cw = crop.shape[:2]
    # Fit one informative chroma plane. Verify full colour independently.
    std = cv2.meanStdDev(crop)[1][1:,0]
    if max(std) < 4:
        return None
    channel = 1 + int(np.argmax(std))
    source = cv2.extractChannel(crop, channel)
    image = cv2.extractChannel(b, channel)
    best = None
    for n in range(11, 21):
        tw, th = round(cw * n/20), round(ch * n/20)
        tile = cv2.resize(source, (tw, th), interpolation=cv2.INTER_AREA)
        _, score, _, (x, y) = cv2.minMaxLoc(cv2.matchTemplate(image, tile, cv2.TM_CCOEFF_NORMED))
        if best is None or score > best[0]:
            best = score, n/20, x, y, tile
    score, scale, x, y, tile = best
    if score < .86 or scale == 1:
        return None
    th, tw = tile.shape[:2]
    tile = cv2.resize(crop, (tw, th), interpolation=cv2.INTER_AREA)
    target = b[y:y+th, x:x+tw]
    if (min(cv2.meanStdDev(u)[1][0,0] for u in (tile, target)) < 8
            or _correlation(tile, target) < .72
            or _correlation(tile[:,:,1:], target[:,:,1:]) < .88):
        return None
    # Check oriented fine detail separately from the fitted colour layout.
    g, q = (cv2.merge(cv2.spatialGradient(u[:,:,0])).astype(np.float32)
            for u in (tile, target))
    if _correlation(g, q) < .48:
        return None
    # Predict previously unseen margins. A matching inset or central logo
    # with different content in the surrounding image must not pass.
    sx, sy = tw/cw, th/ch
    transform = np.float32([[sx, 0, x-mx*sx], [0, sy, y-my*sy]])
    warped = cv2.warpAffine(a, transform, (w,h))
    ring = cv2.warpAffine(np.ones((h,w), np.uint8), transform, (w,h)) > 0
    ring[y:y+th, x:x+tw] = False
    if ring.sum() < .12*h*w:
        return None
    residual = cv2.absdiff(warped, b)[ring].mean(axis=1)
    if (residual < 22).mean() < .76:
        return None
    return scale, np.array((x+(tw-w)/2, y+(th-h)/2))


def _accelerating(frames, reverse):
    def fit(j):
        a,b = frames[j],frames[j+1]
        return _fit(b,a) if reverse else _fit(a,b)

    # Require a common centre of projection. At each step the displacement
    # should equal (1 - scale) times that centre, modulo sampling error.
    last = fit(2)
    if not last or last[0] > .90:
        return False
    scale, shift = last
    focus = shift / (1-scale)
    for j in (1,0):
        step = fit(j)
        if step is None:
            return False
        s, d = step
        if (s < scale or 1-scale > 3.1*(1-s)
                or np.linalg.norm(d - focus*(1-s)) > 2.75):
            return False
        scale = s
    return scale > last[0]


def veto(i, pics, changes, decision) -> str | None:
    if (not decision or decision.get("type") != "hard" or decision.get("frame") != i
            or "abrupt_change" not in decision.get("reasons", ())
            or any(s not in ("abrupt_change", "spatial_rearrangement")
                   for s in decision["reasons"])
            or any(j not in pics or pics[j].blank for j in range(i-3, i+1))):
        return None
    for j in range(i-2, i+1):
        d = changes.get(j)
        if (not d or d.energy < .14 or d.color > .32 or d.correlation < .2
                or not 0 < pics[j].ms - pics[j-1].ms <= 120):
            return None
    frames = [cv2.GaussianBlur(pics[j].ycc,(3,3),.7) for j in range(i-3, i+1)]
    if _accelerating(frames, False) or _accelerating(frames, True):
        return "continuous_zoom"
    return None
