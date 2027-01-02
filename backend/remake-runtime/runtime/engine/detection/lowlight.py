"""Resolve a short, independently textured shot inside a near-black pulse.

Uses the existing picture ring only. A blank middle with no measurable
structure, or with ambiguous membership, remains the detector's decision.
"""

import cv2
import numpy as np


_DARK = 18.0
_HORIZON_MS = 330.0
_LIMIT = 80  # Includes the recovery sample within detector._CONTEXT.
_CORE = np.s_[8:56, 12:84]


def _bands(raw):
    # Two bands suppress exposure changes and illumination gradients. Limit
    # isolated highlights independently so a logo cannot dominate a match.
    smooth = cv2.GaussianBlur(raw, (5, 5), .9)
    middle = cv2.GaussianBlur(smooth, (13, 13), 2.4)
    coarse = cv2.GaussianBlur(middle, (25, 25), 4.8)
    detail, broad = smooth - middle, middle - coarse

    def scale(band):
        limit = max(.5, 2 * cv2.mean(abs(band[_CORE]))[0])
        return np.clip(band / limit, -1, 1)

    return cv2.merge((scale(detail), scale(broad))), smooth, detail, broad


def _view(pic):
    # Average before rounding: a single code value may be significant here.
    grey = cv2.cvtColor(pic.bgr, cv2.COLOR_BGR2GRAY)
    raw = cv2.resize(grey.astype(np.float32), (96, 64), interpolation=cv2.INTER_AREA)
    bands, smooth, detail, broad = _bands(raw)

    def pool(field):
        return cv2.resize(abs(field[_CORE]), (9, 6), interpolation=cv2.INTER_AREA)

    fine, signal, coarse = pool(raw - smooth), pool(detail), pool(broad)
    # A blurred pool of light is strong at the coarse scale alone. Require
    # changes of sign within tiles and reject high-frequency grain.
    floor = max(.19, .035 * min(pic.level, _DARK))
    offset = cv2.resize(detail[_CORE], (9, 6), interpolation=cv2.INTER_AREA)
    active = ((signal > np.maximum(floor, .80 * fine)) & (coarse > .12)
              & (signal > abs(offset) + .10))
    count = int(active.sum())
    spread = active.any(0).sum() >= 5 and active.any(1).sum() >= 4
    if count < 7:
        return None
    if pic.level <= _DARK:
        # A second copy of the central motif far from its own position is
        # ambiguous (for example, a repeating grid mask on a black plate).
        repeats = cv2.matchTemplate(bands, bands[18:46, 30:66], cv2.TM_CCORR_NORMED)
        repeats[10:27, 22:39] = 0
        if cv2.minMaxLoc(repeats)[1] > .75:
            return None
    if spread and count >= 23 and np.median(signal / (.01 + coarse)) > .6:
        return bands, count, 0
    if (spread and count >= 14 and np.median(signal) > .26
            and np.mean(smooth[_CORE] > 1.5) > .85):
        return bands, count, 0
    # Sparse points of light can also form a spatially distinct image. Do
    # not accept a single lamp, a caption strip or watermark on an empty field.
    lit = (smooth[_CORE] > max(4., pic.level + 3.5)).astype(np.uint8)
    _, _, stats, centers = cv2.connectedComponentsWithStats(lit)
    points = centers[1:][stats[1:, cv2.CC_STAT_AREA] >= 4]
    if (len(points) >= 3 and np.ptp(points[:, 0]) >= 18
            and np.ptp(points[:, 1]) >= 10):
        return bands, count, len(points)
    return None


def _match(candidate, reference):
    # A small pan during a flash should still recover the same detail.
    match = cv2.matchTemplate(reference, candidate[_CORE], cv2.TM_CCORR_NORMED)
    return float(cv2.minMaxLoc(match)[1])


def _inherited(bands, pic, reference):
    score = _match(bands, reference)
    if score >= .34:
        return score
    # Rotation and zoom move the outskirts more than the centre.
    central = cv2.matchTemplate(reference[12:52, 18:78], bands[20:44, 30:66],
                                cv2.TM_CCORR_NORMED)
    peak = float(cv2.minMaxLoc(central)[1])
    if peak >= .45:
        return peak
    # A deep colour cast can preserve one channel and almost no luma.
    for plane in cv2.split(pic.bgr):
        raw = cv2.resize(plane.astype(np.float32), (96, 64), interpolation=cv2.INTER_AREA)
        score = max(score, _match(bands, _bands(raw)[0]))
        if score >= .34:
            break
    return score


def _clipped_black(source, dark):
    """One surviving channel fixes the only possible uniform subtraction."""
    if source.shape != dark.shape:
        return False
    k = dark.argmax()
    peak = int(dark.flat[k])
    drop = int(source.flat[k]) - peak
    # Saturating subtraction also checks every channel that went black.
    return (peak > 0 and drop > 0
            and np.array_equal(cv2.subtract(source, (drop,) * 4), dark))


class AdjacentExposure:
    """Exact per-edge evidence before the detector's second reduction.

    Interpolation and clipping do not commute. Keep one owned source preview
    (no larger than the public 384-pixel analysis limit) and only booleans for
    the delayed decisions. False is conclusive; None means not observed.
    """

    def __init__(self):
        self.previous = None
        self.level = None
        self.clipped = {}

    def add(self, i, image, current):
        if not 192 < max(image.shape[:2]) <= 384:
            self.previous = None
            self.level = None
            return
        if self.previous is None or self.previous.shape != image.shape:
            self.previous = image.copy()
        else:
            dark = current.level <= _DARK
            if dark != (self.level <= _DARK):
                self.clipped[i] = (_clipped_black(self.previous, image) if dark
                                   else _clipped_black(image, self.previous))
            # The decoder may reuse its buffer on the next iteration.
            np.copyto(self.previous, image)
        self.level = current.level


def observe(i, pics, changes, *, fine=None):
    """Propose both exact boundaries once, at the first dark frame only."""
    first, left = pics.get(i), pics.get(i - 1)
    if (not first or not left or i not in changes or first.level > _DARK
            or first.contrast < .45 or left.level <= _DARK or left.blank
            or left.level - first.level < max(8., .45 * left.level)
            or not 0 < first.ms - left.ms <= 150):
        return None

    # A recovery is a reference, never by itself proof of an exit cut.
    for r in range(i + 1, i + _LIMIT + 1):
        p = pics.get(r)
        if (not p or r not in changes or not 0 < p.ms - pics[r - 1].ms <= 150
                or p.ms - first.ms > _HORIZON_MS):
            return None
        if p.level > _DARK:
            break
    else:
        return None
    if p.blank:
        return None

    middle = _view(first)
    if middle is None:
        return None
    bands, tiles, lights = middle
    old, recovered = _view(left), _view(p)
    if old is None or recovered is None:
        return None
    before = _inherited(bands, left, old[0])
    if before >= .34:
        return None
    after = _inherited(bands, p, recovered[0])
    if after >= .34:
        return None

    # Require exactly one switch. The first frame of a rising scene can be
    # nominally blank, as long as its detail belongs to the recovery.
    stop, alignment = r, 1.
    previous = bands
    for j in range(i + 1, r):
        view = _view(pics[j])
        if view is None:
            return None
        other = view[0]
        same = _match(other, bands)
        restored = _match(other, recovered[0])
        if stop == r and same >= .48 and restored < .34:
            previous = other
            continue
        if same >= .34 or restored < .48:
            return None
        if stop == r:
            if _match(other, previous) >= .34:
                return None
            stop = j
        alignment = min(alignment, restored)
    if _match(previous, recovered[0]) >= .34:
        return None
    # Clipping may leave too few landmarks for correlation. Defer to _hard
    # only if one flank explains the entire proposed insert exactly.
    for edge, flank in ((i, left), (r, p)):
        # Only direct neighbours have a full-resolution comparison for the
        # whole excursion. Never overrule a negative match with a thumbnail.
        checked = None
        if fine is not None and stop == i+1 and (edge == i or r == stop):
            checked = fine.get(edge)
        if checked is True or (checked is None and all(
                _clipped_black(flank.bgr, pics[j].bgr) for j in range(i, stop))):
            return None

    def event(k, reason):
        ev = changes[k].evidence()
        ev.update(start_frame=k - 1, end_frame=k, lowlight_tiles=tiles,
                  lowlight_points=lights, previous_similarity=round(before, 4),
                  recovered_similarity=round(after, 4), recovered_frame=r,
                  recovery_alignment=round(alignment, 4),
                  insert_ms=round(pics[stop].ms - first.ms, 3))
        return {"frame": k, "type": "hard", "score": .68,
                "reasons": ["abrupt_change", reason, "lowlight_texture"], "evidence": ev}

    return event(i, "insert_start"), event(stop, "insert_end")
