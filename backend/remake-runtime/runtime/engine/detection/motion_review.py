"""Temporal review of motion-blurred or clipped candidate transitions.

Reads the existing bounded picture ring. Distinct samples provide rate
context only. An actual spatial correspondence is required for every veto.
No source identifiers, cut scores, global state or decoder access are used.
"""
from __future__ import annotations

from statistics import median

import cv2
import numpy as np

from .cadence import apply_decision


def _registration(a, b, color=None):
    """Find one translation matching intensity or chroma AND oriented edges.

    Score both directions because the camera may be moving past an occlusion.
    All positions compare the same central support (about 36% of the image).
    Normalized correlation allows offset/gain changes. A nearly flat template
    is uninformative, even when OpenCV reports a perfect correlation for it.
    """
    h, w = a.shape
    my, mx = round(h / 5), round(w / 5)
    if a.shape != b.shape or min(h, w) < 18:
        return None
    y = [cv2.GaussianBlur(x, (5, 5), 1.) for x in (a, b)]
    edges = [cv2.merge(cv2.spatialGradient(x)).astype(np.float32) for x in y]
    uv = [cv2.GaussianBlur(x.astype(np.float32), (5, 5), 1.) for x in color] if color else None
    best = None
    for k in (0, 1):
        def response(pair, minimum):
            tile = pair[k][my:-my, mx:-mx]
            if cv2.norm(cv2.meanStdDev(tile)[1]) < minimum:
                return None
            return cv2.matchTemplate(pair[1-k], tile, cv2.TM_CCOEFF_NORMED)

        low, grad = response(y, 3.), response(edges, 4.)
        if low is None or grad is None:
            continue
        chroma = response(uv, 1.5) if uv else None
        layout = low if chroma is None else np.maximum(low, chroma)
        joint = .5 * (layout + grad)
        _, strength, _, (x, z) = cv2.minMaxLoc(joint)
        if best is None or strength > best[0]:
            best = (strength, float(layout[z, x]), float(grad[z, x]),
                    float(chroma[z, x]) if chroma is not None else 0.,
                    (x-mx)**2 + (z-my)**2, strength - float(joint[my, mx]))
    return best


def blend_veto(first, middle, last, fit_error):
    """Review only coherent blend proposals, using existing 96x64 luma samples.

    A translation can look linear at 32x18. Verify a real interpolation again
    with the best possible blend coefficient before testing endpoint motion.
    """
    if (fit_error < .10 or first.shape != last.shape or middle.shape != first.shape
            or first.dtype != np.uint8 or last.dtype != np.uint8):
        return None
    delta = last.astype(np.float32) - first
    energy = float((delta*delta).sum())
    if energy < first.size * 12**2:
        return None
    center = middle.astype(np.float32) - first
    alpha = float((delta*center).sum()) / energy
    if not .1 < alpha < .9 or cv2.norm(center - alpha*delta, cv2.NORM_L2SQR) < .25**2 * energy:
        return None
    match = _registration(first, last)
    if match:
        strength, layout, grad, _, shift2, gain = match
        if shift2 >= 4 and gain > .08 and strength > .74 and layout > .80 and grad > .55:
            return "translated_blend"
    return None


def _motion_floor(i, pics, changes):
    """Use actual PTS to bound the search, skipping near-duplicate observations.

    Do not censor large movements. Compute the reference over up to six
    distinct steps per side. Four isolated cuts do not by themselves prove
    ongoing motion, and a long static flank is not a held motion sample.
    """
    steps = []
    for direction in (-1, 1):
        side = []
        for distance in range(1, 81):
            j = i + direction * distance
            if j not in changes or j not in pics:
                break
            if not 0 <= direction * (pics[j].ms - pics[i].ms) <= 400:
                break
            step = changes[j]
            if step.energy >= .035 and step.pixel >= 2:
                side.append(step)
                if len(side) == 6:
                    break
        if len(side) < 2:
            return None
        steps.extend(side)
    if len(steps) < 6 or sum(s.energy > .09 and s.edge > .13 and s.correlation > .20
                             for s in steps) < 4:
        return None
    base = median(s.energy for s in steps)
    mad = median(abs(s.energy-base) for s in steps)
    return 1.72*base + 1.65*mad + .055


def veto(i, pics, changes, decision) -> str | None:
    """Run on each candidate after short_mix and before merge in d2 advance."""
    if not decision:
        return None
    reasons = decision["reasons"]
    if decision["type"] == "gradual":
        if not ("sustained_spatial_change" in reasons or "coherent_blend" in reasons):
            return None
        ev = decision["evidence"]
        a, m, b = ev["start_frame"], decision["frame"], ev["end_frame"]
        if not (a in pics and m in pics and b in pics and a < m < b):
            return None
        return blend_veto(pics[a].ycc[:, :, 0], pics[m].ycc[:, :, 0], pics[b].ycc[:, :, 0],
                          ev.get("path_error", ev.get("fit_error", 0.)))
    # Preserve insert edges, blank bridges, mixed fields, static replacements
    # and isolated reframing jumps. Only unqualified abrupt changes are eligible.
    if (any(tag not in ("abrupt_change", "spatial_rearrangement") for tag in reasons)
            or i not in changes or i not in pics or i-1 not in pics):
        return None
    a, b, d = pics[i-1], pics[i], changes[i]
    if not 0 < b.ms - a.ms <= 150 or a.blank or b.blank:
        return None
    if apply_decision(i, pics, changes, decision):
        return "repeated_motion"
    floor = _motion_floor(i, pics, changes)
    if floor is None:
        return None
    # Large exposure changes can remain outliers even after cadence correction.
    light = (abs(d.brightness) > max(.65*d.pixel, 35)
             and (min(a.level, b.level) < 28 or max(a.level, b.level) > 227))
    if not light and (d.energy > 1.15*floor or d.color > .34):
        return None
    match = _registration(a.ycc[:, :, 0], b.ycc[:, :, 0],
                          (a.ycc[:, :, 1:], b.ycc[:, :, 1:]))
    if match is None:
        return None
    strength, layout, grad, chroma, shift2, gain = match
    if shift2 < 4 or gain < .03:
        return None
    if light and chroma > .78 and grad > .35 and d.correlation > .25:
        return "moving_exposure"
    if d.energy > 1.15*floor:
        return None
    if strength > .72 and layout > .67 and grad > .45:
        return "translated_detail"
    # In a clipped or dark pan, only a small part of the signal survives.
    # Confirm matching chroma at the same offset as the remaining gradients.
    if (strength > .65 and chroma > .70 and grad > .40 and d.color < .15
            and min(a.level, b.level) < 60):
        return "translated_low_light"
    return None
