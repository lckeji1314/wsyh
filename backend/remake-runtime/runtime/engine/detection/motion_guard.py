"""Conservative pairwise evidence for continuity across a proposed boundary.

All transforms describe image coordinates. A coherent foreground alone (for
example, a persistent logo) is insufficient evidence for background continuity.
"""

from __future__ import annotations

import math

import cv2
import numpy as np


def _estimate_similarity(a: np.ndarray, b: np.ndarray):
    """Use distinctive ORB correspondences to propose one similarity transform."""
    orb = cv2.ORB_create(nfeatures=240, nlevels=4, edgeThreshold=8,
                         patchSize=19, fastThreshold=8)
    p, d = orb.detectAndCompute(a, None)
    q, e = orb.detectAndCompute(b, None)
    if min(len(p), len(q)) < 5:
        return None
    # Multiple descriptors may claim the same target in a repeating pattern.
    # Keep only one vote per target before robust geometric estimation.
    unique = {}
    for best, second in cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(d, e, k=2):
        if best.distance < 0.78 * second.distance:
            other = unique.get(best.trainIdx)
            if other is None or best.distance < other.distance:
                unique[best.trainIdx] = best
    if len(unique) < 5:
        return None
    src = np.float32([p[m.queryIdx].pt for m in unique.values()])
    dst = np.float32([q[m.trainIdx].pt for m in unique.values()])
    matrix, mask = cv2.estimateAffinePartial2D(
        src, dst, method=cv2.RANSAC, ransacReprojThreshold=2.5,
        maxIters=250, confidence=0.99, refineIters=10,
    )
    if matrix is None or not np.isfinite(matrix).all():
        return None
    inliers = int(mask.sum())
    scale = math.hypot(*matrix[0, :2])
    if inliers < max(5, 0.25 * len(src)) or not 0.6 <= scale <= 1.65:
        return None
    # A coherent second displacement spanning a large part of the image
    # suggests rearranged regions. Reject the proposal even if its crop fits.
    residual = dst - cv2.transform(src[:, None], matrix)[:, 0]
    h, w = a.shape
    far = residual[(np.abs(residual[:, 0]) > w / 3) | (np.abs(residual[:, 1]) > h / 3)]
    if len(far) >= 4:
        distances = np.linalg.norm(far[:, None] - far[None, :], axis=2)
        if (distances < 3).sum(axis=1).max() >= max(4, len(far) * 0.20):
            return None
    return matrix, inliers, len(src)


def _exposure(a, b, valid):
    """Estimate one gain and offset on a sparse grid, excluding local outliers."""
    mask = valid[::5, ::5]
    x = a[::5, ::5][mask].astype(np.float32).ravel()
    y = b[::5, ::5][mask].astype(np.float32).ravel()
    # Clipped channels no longer follow the same linear exposure curve.
    usable = (x > 7) & (x < 248) & (y > 7) & (y < 248)
    if usable.sum() >= 32:
        x, y = x[usable], y[usable]
    close = np.abs((y - x) - np.median(y - x)) <= 36
    u = x[close]
    v = y[close]
    gain = 1.0
    if u.size >= 12 and u.std() > 8:
        u -= u.mean()
        gain = float(np.clip(np.dot(u, v - v.mean()) / np.dot(u, u), 0.55, 1.8))
    offset = float(np.clip(np.median(y - gain * x), -80, 80))
    return gain, offset


def _verify(prev, curr, matrix=None, inliers=0, matches=0):
    """Validate the proposal densely on overlapping, independently textured tiles."""
    h, w = curr.shape[:2]
    grid = (min(8, w // 8), min(6, h // 8))
    if matrix is None:
        scale, angle, dx, dy = 1.0, 0.0, 0.0, 0.0
        valid = np.ones((h, w), bool)
    else:
        scale = math.hypot(*matrix[0, :2])
        angle = math.degrees(math.atan2(matrix[0, 1], matrix[0, 0]))
        dx, dy = matrix @ (w / 2, h / 2, 1) - (w / 2, h / 2)
        bgra = cv2.warpAffine(cv2.cvtColor(prev, cv2.COLOR_BGR2BGRA), matrix, (w, h))
        # Remove interpolation borders and their gradient neighbourhood.
        valid = cv2.erode(bgra[:, :, 3], np.ones((5, 5), np.uint8)) == 255
        prev = bgra[:, :, :3]
    overlap = float(valid.mean()) / max(1.0, scale * scale)
    if overlap < 0.35:
        return None

    def pool(x):
        return cv2.resize(x, grid, interpolation=cv2.INTER_AREA)

    # Compare gradient directions as well as magnitudes. Flat regions carry
    # no structural votes, even if they account for most of the overlap.
    a = cv2.cvtColor(prev, cv2.COLOR_BGR2GRAY)
    b = cv2.cvtColor(curr, cv2.COLOR_BGR2GRAY)
    ax, ay = (g.astype(np.float32) for g in cv2.spatialGradient(a))
    bx, by = (g.astype(np.float32) for g in cv2.spatialGradient(b))
    coverage = pool(valid.astype(np.float32))
    interior = coverage >= 0.65
    aa = pool(valid * (ax * ax + ay * ay))
    bb = pool(valid * (bx * bx + by * by))
    cross = pool(valid * (ax * bx + ay * by))
    corr = np.clip(cross / np.sqrt(np.maximum(aa * bb, 1.0)), -1, 1)
    # An OpenCV 3x3 Sobel derivative has a scale of 8.
    textured = interior & (np.maximum(aa, bb) >= (4 * 8) ** 2 * coverage)

    gain, offset = _exposure(prev, curr, valid)
    adjusted = cv2.addWeighted(prev, gain, curr, 0.0, offset)
    # Check all channels to catch palette changes with nearly equal luma.
    diff = cv2.absdiff(adjusted, curr)
    changed = valid & ((diff[:, :, 0] > 34) | (diff[:, :, 1] > 34) | (diff[:, :, 2] > 34))
    stable = pool(changed.astype(np.float32)) <= 0.38 * coverage
    ok = textured & stable & (corr >= 0.60)
    n = np.count_nonzero(ok)
    support = float(n / max(1, np.count_nonzero(textured)))
    texture = float(n / max(1, np.count_nonzero(interior)))
    correlation = float(corr[ok].mean()) if n else 0.0
    local_change = float(changed.mean())
    unchanged = 1 - local_change / float(valid.mean())
    # A global hue shift may preserve most edges while changing the scene.
    # Sampling avoids another dense full-resolution colour reduction.
    delta = curr[::3, ::3].astype(np.int16) - adjusted[::3, ::3]
    chroma_change = float((np.ptp(delta, axis=2)[valid[::3, ::3]] > 18).mean())
    corrected = cv2.cvtColor(adjusted, cv2.COLOR_BGR2GRAY)
    aligned = cv2.mean(cv2.absdiff(corrected, b), mask=valid.astype(np.uint8))[0] / 255
    # Spatial spread prevents one persistent corner graphic or subtitle
    # strip from masking a genuine change in the rest of the frame.
    spread = 2 if inliers >= 15 and inliers >= 0.8 * matches else 3
    reliable = bool(
        n >= 5 and texture >= 0.22 and support >= 0.45
        and ok.any(axis=0).sum() >= spread and ok.any(axis=1).sum() >= spread
        and chroma_change < 0.5
        and (local_change < 0.30 or support >= 0.65)
        and (unchanged >= 0.75 or aligned < 0.12)
    )
    score = 0.30 * support + 0.40 * correlation + 0.30 * unchanged if reliable else 0.0
    if matrix is not None:
        # A small shared crop, or multiple conflicting geometric motions, is
        # less persuasive than a single fit explaining most of both frames.
        consensus = min(1.0, 2 * overlap, 2 * inliers / matches)
        score *= 0.75 + 0.25 * consensus
    return {
        "continuity": float(score), "reliable": reliable,
        "method": "similarity" if matrix is not None else "identity",
        "matches": matches, "inliers": inliers, "overlap": overlap,
        "scale": scale, "rotation_deg": angle, "shift_x": float(dx / w), "shift_y": float(dy / h),
        "gain": gain, "offset": offset, "support": support, "texture": texture,
        "correlation": correlation, "chroma_change": chroma_change,
        "local_change": local_change, "aligned_residual": aligned,
    }


def assess_motion(before_bgr: np.ndarray, after_bgr: np.ndarray) -> dict:
    """Return JSON-safe continuity evidence for two equal-sized uint8 BGR frames.

    Residuals are mean absolute luma differences divided by 255. The aligned
    value includes exposure correction within valid overlap. Shifts are image
    centre displacements in frame widths/heights. Rotation is in image-plane
    degrees, positive counter-clockwise. Local change is the fraction
    of the entire frame occupied by unexplained pixels in the overlap.
    Support is the fraction of textured tiles matching after alignment,
    texture the fraction of all visible tiles supplying that evidence.
    An unreliable result abstains and must never veto a cut.
    """
    if (not isinstance(before_bgr, np.ndarray) or not isinstance(after_bgr, np.ndarray)
            or before_bgr.shape != after_bgr.shape or before_bgr.ndim != 3
            or before_bgr.shape[2] != 3 or not before_bgr.size
            or before_bgr.dtype != np.uint8 or after_bgr.dtype != np.uint8):
        raise ValueError("expected two equally sized non-empty uint8 BGR frames")
    h, w = before_bgr.shape[:2]
    ratio = min(1.0, 256 / max(w, h))
    size = (max(1, round(w * ratio)), max(1, round(h * ratio)))
    frames = (before_bgr, after_bgr)
    if ratio < 1:
        frames = tuple(cv2.resize(f, size, interpolation=cv2.INTER_AREA) for f in frames)
    a, b = (cv2.cvtColor(f, cv2.COLOR_BGR2GRAY) for f in frames)
    residual = cv2.mean(cv2.absdiff(a, b))[0] / 255
    if min(size) < 24:
        return {"continuity": 0.0, "reliable": False, "method": "unavailable",
                "matches": 0, "inliers": 0, "overlap": 0.0, "support": 0.0,
                "residual": residual, "aligned_residual": residual, "local_change": 0.0,
                "scale": 1.0, "rotation_deg": 0.0, "shift_x": 0.0, "shift_y": 0.0,
                "gain": 1.0, "offset": 0.0, "texture": 0.0, "correlation": 0.0,
                "chroma_change": 0.0}

    prev, curr = (cv2.GaussianBlur(f, (5, 5), 1.0) for f in frames)
    best = _verify(prev, curr)
    if best["continuity"] < 0.72 and min(a.std(), b.std()) > 4:
        proposal = _estimate_similarity(a, b)
        if proposal is not None:
            warped = _verify(prev, curr, *proposal)
            if warped is not None and warped["continuity"] > best["continuity"]:
                best = warped
    best["residual"] = residual
    return best
