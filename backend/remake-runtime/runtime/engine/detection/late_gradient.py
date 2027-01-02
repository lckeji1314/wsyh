"""Independent, bounded proposals for geometric replacements.

Keep these proposals out of the primary cut merger. Consolidate them separately
and call temporal.supplement after all existing detections have been decided.
"""

import cv2
import numpy as np

from .features import Change, Picture
from .photometric import block_diff, motion_explains, same_structure


_REACH = 80  # Includes both confirmation frames. The detector retains 81.
_QUIET = 2.0  # Approximate code-level noise in the existing Change descriptor.


_BLOB = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))


def _luma(p):
    return cv2.extractChannel(p.ycc, 0)


def _extent(base, sign, center, pics, changes):
    """Follow an active run to a measured quiet flank, skipping duplicates."""
    last = base
    peak = 0.
    k = base
    while abs(k + sign - center) <= _REACH:
        j = k + sign
        step = changes.get(max(k, j))
        if j not in pics or step is None or not 0 <= sign * (pics[j].ms - pics[k].ms) <= 250:
            return None
        if abs(pics[j].ms - pics[base].ms) > 1900:
            return None
        peak = max(peak, step.pixel)
        if step.pixel >= max(_QUIET, .26 * peak):
            last = j
        elif abs(j - last) >= 2 and abs(pics[j].ms - pics[last].ms) >= 50:
            if peak >= 18 and abs(last - base) >= 3 and abs(pics[last].ms - pics[base].ms) >= 75:
                return last
            return None
        k = j
    return None


def _different_images(a, b):
    """Require replacement of detailed content on both sides, excluding bars."""
    for gray in (a, b):
        detail = cv2.absdiff(gray, cv2.GaussianBlur(gray, (5, 5), 1))
        if gray.std() < 14 or np.count_nonzero(detail > 4) < .12 * gray.size:
            return False
    return ((block_diff(a, b) >= 15).mean() >= .50
            and not same_structure(a, b) and not motion_explains(a, b))


def _push(i, pics, changes):
    """A bounded slide moves two distinct pictures together across a seam."""
    peak = changes[i].pixel
    if (peak < 15 or changes[i].area < .45
            or max(changes[i-1].pixel, changes[i-2].pixel) > .30 * peak):
        return None
    start = i - 1
    end = _extent(start, 1, i, pics, changes)
    if end is None or end - start < 4:
        return None
    # A continuous pan can match a translated strip. A push has a new
    # discontinuity at the join, and the entire new view settles in place.
    a, b = _luma(pics[start]), _luma(pics[end])
    middle = _luma(pics[(start + end) // 2])
    if min(pics[start].contrast, pics[end].contrast) < 14:
        return None
    best = None
    for axis in (0, 1):
        for reverse, pair in enumerate(((a, b), (b, a))):
            strip = np.concatenate(pair, axis=axis)
            match = cv2.matchTemplate(strip, middle, cv2.TM_CCOEFF_NORMED)
            score = float(match.max())
            if best is None or score > best[0]:
                best = score, axis, reverse, strip
    support, axis, reverse, strip = best
    if support < .84:
        return None
    width = a.shape[axis]
    gradients = np.abs(np.diff(strip.astype(np.int16), axis=axis)).mean(axis=1-axis)
    seam = gradients[width-1]
    if (seam < 1.65 * gradients.mean() or (gradients < seam).mean() < .90
            or not _different_images(a, b)):
        return None
    phases = [0.]
    marked = 0
    for k in range(i, end):
        frame = _luma(pics[k])
        match = cv2.matchTemplate(strip, frame, cv2.TM_CCOEFF_NORMED)
        support = min(support, float(match.max()))
        offset = int(match.argmax())
        phase = (width - offset if reverse else offset) / width
        if support < .80 or not 0 <= phase - phases[-1] <= .36:
            return None
        phases.append(phase)
        # Require the observed edge to travel with the predicted join.
        boundary = width - offset - 1
        if 0 < boundary < width - 2:
            edges = np.abs(np.diff(frame.astype(np.int16), axis=axis)).mean(axis=1-axis)
            # Resampling can split the seam across two adjacent derivatives.
            strength = edges[boundary] + max(edges[boundary-1], edges[boundary+1])
            marked += int(strength > max(2.15 * edges.mean(), .70 * seam))
    if phases[-1] < .64 or marked < .6 * (end-i):
        return None
    frame = start + next(j for j, phase in enumerate(phases) if phase >= .5)
    return {"frame": frame, "type": "gradual", "score": round(.90 * support, 4),
            "reasons": ["translated_pair"],
            "evidence": {"start_frame": start, "end_frame": end,
                         "elapsed_ms": round(pics[end].ms - pics[start].ms, 3),
                         "min_correlation": round(support, 4), "axis": axis,
                         "seam_strength": round(float(seam/gradients.mean()), 4)}}


def _region(p, background):
    """Largest connected departure from a locally observed backdrop."""
    y = _luma(p)
    raw = cv2.GaussianBlur(cv2.absdiff(y, background), (5, 5), 1.2)
    mask = cv2.threshold(raw, 18, 255, cv2.THRESH_BINARY)[1]
    # Thin animated borders or lettering can join unrelated regions.
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, _BLOB)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None
    x, top, w, h = cv2.boundingRect(max(contours, key=cv2.contourArea))
    return y[top:top+h, x:x+w]


def _scaled_match(reference, sample):
    """Verify internal texture at the observed scale, allowing a soft edge."""
    h, w = sample.shape
    mx, my = max(2, w//8), max(2, h//8)
    reduced = cv2.resize(reference, (w, h), interpolation=cv2.INTER_AREA)
    template = cv2.GaussianBlur(reduced, (5, 5), 1.2)[my:-my, mx:-mx]
    if template.std() < 6:
        return 0.
    image = cv2.GaussianBlur(sample, (5, 5), 1.2)
    return float(cv2.matchTemplate(image, template, cv2.TM_CCOEFF_NORMED).max())


def _shrinks(reference, edge, hold, background, pics):
    """Trace from a settled image towards the hold in either time direction."""
    sign = 1 if hold > edge else -1
    previous = 1.
    scales = []
    for j in range(edge + sign, hold, sign):
        sample = _region(pics[j], background)
        area = sample.size / reference.size if sample is not None else 0.
        if area > previous + .10:
            return False
        previous = min(area, previous)
        if not .10 <= area <= .90 or min(sample.shape) < 10:
            continue
        sy, sx = (s / r for s, r in zip(sample.shape, reference.shape))
        if abs(sy - sx) > .14 or _scaled_match(reference, sample) < .78:
            if area >= .30:
                return False
            continue
        scales.append(area)
    # Matching successive smaller copies rules out a stationary fade,
    # a passing object, and a pair of abrupt cuts into a still card.
    return (len(scales) >= 2 and scales[-1] < .47 and scales[0] - scales[-1] > .18)


def _exchange(i, pics, changes):
    """An outgoing image shrinks, the backdrop holds, a new image grows."""
    if max(changes[i-1].pixel, changes[i-2].pixel) >= _QUIET:
        return None
    left = right = i - 1
    while left in changes and changes[left].pixel < _QUIET:
        if (i - left >= _REACH or left - 1 not in pics
                or not 0 <= pics[left].ms - pics[left-1].ms <= 250):
            return None
        left -= 1
    hold_ms = pics[right].ms - pics[left].ms
    if left not in changes or not 60 <= hold_ms <= 1200:
        return None
    start = _extent(left, -1, i, pics, changes)
    if start is None:
        return None
    end = _extent(right, 1, i, pics, changes)
    if end is None or pics[end].ms - pics[start].ms > 2400:
        return None
    frame = next(j for j in range(left, right+1)
                 if pics[j].ms - pics[left].ms >= hold_ms / 2)
    if pics[frame].contrast > .65 * min(pics[start].contrast, pics[end].contrast):
        return None
    background = _luma(pics[frame])
    a, b = (_region(pics[j], background) for j in (start, end))
    if any(x is None or x.size < .40 * background.size for x in (a, b)):
        return None
    if (not _shrinks(a, start, left, background, pics)
            or not _shrinks(b, end, right, background, pics)):
        return None
    views = (cv2.resize(x, (64, 48), interpolation=cv2.INTER_AREA) for x in (a, b))
    if not _different_images(*views):
        return None
    return {"frame": frame, "type": "gradual", "score": .81,
            "reasons": ["scaled_image_exchange"],
            "evidence": {"start_frame": start, "end_frame": end,
                         "elapsed_ms": round(pics[end].ms - pics[start].ms, 3),
                         "plateau": [left, right+1], "hold_ms": round(hold_ms, 3)}}


def propose(i: int, pics: dict[int, Picture], changes: dict[int, Change]) -> dict | None:
    """Read only the existing detector ring. Return one optional supplement."""
    if (i not in changes or changes[i].pixel < _QUIET or i not in pics
            or i-1 not in pics or i-1 not in changes or i-2 not in changes):
        return None
    return _push(i, pics, changes) or _exchange(i, pics, changes)
