# Source: https://github.com/nexu-io/openmotion/blob/7390abc9237e80bf1846d5975f00a532c5c5466c/library/design/skills/ui-animation/scripts/track_motion.py
# MIT. Copyright (c) 2026 Matthew Blode. See licenses/ui-animation.LICENSE.
# C04 modification: extract calculation only, omit CLI, I/O and unrelated imports.
import cv2
import numpy as np


MIN_AREA_FRAC = 0.002


SHARPNESS_CEILING = 1000.0


DEFAULT_THRESHOLD = 25


def foreground_mask(gray, ref, threshold, invert):
    """Foreground = pixels that differ from the first frame (the resting background).

    Works for an element that enters/moves over a static backdrop, which is the
    common screen-recording case. Pass --bbox to restrict detection to a region.
    """
    diff = cv2.absdiff(gray, ref)
    # Fixed intensity-difference threshold. ~25/255 sits above JPEG/video
    # compression and anti-aliasing noise (typically <15) yet well below the edge
    # contrast of any real UI element, so it isolates the moving element across a
    # static backdrop. A statistical threshold (mean+k*std) misfires here: when the
    # element covers a large, high-contrast area it pushes the cutoff past 255 and
    # detects nothing. Override with --threshold for low-contrast motion.
    t = threshold if threshold is not None else DEFAULT_THRESHOLD
    _, mask = cv2.threshold(diff, t, 255, cv2.THRESH_BINARY)
    if invert:
        mask = cv2.bitwise_not(mask)
    return mask


def measure(img, mask, min_area):
    ys, xs = np.where(mask > 0)
    area = xs.size
    if area < min_area:
        return None  # element effectively absent in this frame

    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    bw, bh = x1 - x0 + 1, y1 - y0 + 1

    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    region = gray[y0:y1 + 1, x0:x1 + 1]

    # opacity proxy: how much of the bounding box the foreground fills. A fading-in
    # element fills less; a solid one fills its box. Normalized by box area.
    opacity = float(area) / float(bw * bh)

    # blur proxy: Laplacian variance is high for sharp edges, low for blurred.
    # Invert + normalize so 1.0 = most blurred, 0.0 = sharp.
    sharp = float(cv2.Laplacian(region, cv2.CV_64F).var())
    blur = 1.0 - min(sharp / SHARPNESS_CEILING, 1.0)

    # radius proxy: fraction of the four bounding-box corners NOT covered by the
    # mask. Rounded corners leave the box corners empty; sharp corners fill them.
    sub = mask[y0:y1 + 1, x0:x1 + 1]
    corner = max(2, min(bw, bh) // 8)  # sample an 1/8-edge corner patch, min 2px
    corners = [sub[:corner, :corner], sub[:corner, -corner:], sub[-corner:, :corner], sub[-corner:, -corner:]]
    filled = sum(c.mean() / 255.0 for c in corners) / 4.0
    radius = float(1.0 - filled)

    return {
        "x": x0, "y": y0, "width": bw, "height": bh,
        "cx": (x0 + x1) / 2.0, "cy": (y0 + y1) / 2.0,
        "opacity": round(opacity, 4), "blur": round(blur, 4), "radius": round(radius, 4),
    }
