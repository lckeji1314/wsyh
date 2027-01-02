"""Verify spatially varying colour excursions using the existing picture ring."""

import cv2
import numpy as np


def _tiles(values):
    return cv2.resize(values, (12, 8), interpolation=cv2.INTER_AREA)


def _scaled(pic):
    return cv2.resize(pic.bgr, (96, 64), interpolation=cv2.INTER_AREA)


def _gradient(frame, channel):
    x, y = cv2.spatialGradient(cv2.extractChannel(frame, channel))
    return x.astype(np.float32) * .125, y.astype(np.float32) * .125


def _direct(a, b):
    x, y = a
    u, v = b
    g, h = _tiles(x*x + y*y), _tiles(u*u + v*v)
    # Regularize by one squared code level so blank margins have no vote.
    score = _tiles(x*u + y*v) / np.sqrt((g + 1) * (h + 1))
    return score, np.minimum(g, h) > 4


def _correspondence(a, b):
    # Compare signed derivatives under small local motion. Their direction
    # survives positive changes in contrast, even if another channel clips.
    x, y = a
    u, v = (cv2.copyMakeBorder(z, 2, 2, 2, 2, cv2.BORDER_REFLECT) for z in b)
    g = _tiles(x*x + y*y) + 1
    h = u*u + v*v
    best = np.full(g.shape, -1., dtype=np.float32)
    for r in range(5):
        for c in range(5):
            if (r - 2)**2 + (c - 2)**2 > 4:
                continue
            sl = np.s_[r:r+x.shape[0], c:c+x.shape[1]]
            dot = _tiles(x*u[sl] + y*v[sl])
            np.maximum(best, dot / np.sqrt(g * (_tiles(h[sl]) + 1)), out=best)
    return best


def _channel(a, b):
    # Choose the same channel for every tile and every exposure. Per-tile
    # selection would allow unrelated patches to assemble a spurious match.
    scores = []
    for k in range(3):
        g, h = _gradient(a, k), _gradient(b, k)
        local, visible = _direct(g, h)
        scores.append((float(local.mean()), k, g, h, local, visible))
    return sorted(scores, key=lambda row: row[0], reverse=True)


def _texture(frame, channel):
    plane = cv2.extractChannel(frame, channel).astype(np.float32)
    detail = plane - cv2.GaussianBlur(plane, (5, 5), 1.)
    return detail / max(1., cv2.norm(detail))


def _tracks(support, strong):
    good = support > .60
    if (good.mean() < .70 or good[2:6, 3:9].mean() < .85 or good[strong].mean() < .5
            or cv2.blur(support[1:-1, 2:-2], (2, 2)).min() < .35):
        return False
    return all(q.mean() > .45 for row in np.vsplit(support, 2) for q in np.hsplit(row, 2))


def veto(i, pics, changes, decision) -> str | None:
    """Only consider unqualified, strongly chromatic hard candidates."""
    if (not decision or decision.get("type") != "hard" or decision.get("frame") != i
            or tuple(decision.get("reasons", ())) != ("abrupt_change",)
            or i not in changes or i not in pics or i-1 not in pics):
        return None
    a, b, d = pics[i-1], pics[i], changes[i]
    if (a.blank or b.blank or a.bgr.shape != b.bgr.shape or min(a.bgr.shape[:2]) < 48
            or not 0 < b.ms - a.ms <= 100 or d.chroma < 15 or d.area < .5 or d.edge > .35):
        return None
    left, right = _scaled(a), _scaled(b)
    # Look for a spatially varying field with an overall direction. Check
    # the most affected third of the picture independently of the rest.
    field = _tiles(right.astype(np.float32) - left)
    delta = np.linalg.norm(field, axis=2)
    amplitude = delta.mean()
    if (amplitude < 24 or delta.std() < .22 * amplitude
            or np.linalg.norm(field.mean(axis=(0, 1))) < .6 * amplitude):
        return None
    scores = _channel(left, right)
    quality, channel, ga, gb, local, visible = scores[0]
    extreme = max(a.level, b.level) > 190 or min(a.level, b.level) < 65
    if quality < .45 or scores[2][0] < (.10 if extreme else .25):
        return None
    strong = delta >= np.partition(delta.ravel(), 64)[64]
    evidence = _correspondence(ga, gb)
    if not _tracks(evidence, strong):
        return None
    ta, tb = _texture(left, channel), _texture(right, channel)
    loss = cv2.norm(ta, tb, cv2.NORM_L2SQR)
    # Require a third observation in a distinct illumination state. Its
    # fine structure must register across the candidate on the same channel.
    for j, h, other, near, base, detail in ((i-2, i-1, gb, ga, left, ta),
                                            (i+1, i, ga, gb, right, tb)):
        p = pics.get(j)
        q = changes.get(max(j, h))
        if (p is None or q is None or p.blank or p.bgr.shape != a.bgr.shape
                or not 0 < (p.ms - pics[h].ms) * (j-h) <= 100 or q.chroma < 3):
            continue
        frame = _scaled(p)
        movement = _tiles(frame.astype(np.float32) - base)
        ratio = np.linalg.norm(movement, axis=2).mean() / amplitude
        if not .05 < ratio < .80:
            continue
        # A newly blended subject leaves an isolated change in high-frequency
        # detail, even when all three frames share the dominant background.
        side_loss = cv2.norm(detail, _texture(frame, channel), cv2.NORM_L2SQR)
        # Require the RMS texture change to be within a factor of two of
        # the observed side motion, allowing a small quantization floor.
        if loss > 4 * side_loss + .003:
            continue
        neighbor = _gradient(frame, channel)
        # If a small patch is stationary on the supporting side, its texture
        # should also agree at the candidate, without a displacement search.
        before, _ = _direct(near, neighbor)
        penalty = visible * np.clip((before - .70) / .30, 0, 1) * (1 - local)
        if cv2.blur(penalty, (2, 2)).max() > .35 or penalty.mean() > .06:
            continue
        aligned = _correspondence(other, neighbor)
        joint = (aligned > .60) & (evidence > .60)
        if joint.mean() > .50 and joint[2:6, 3:9].mean() > .65:
            return "chromatic_continuity"
    return None

