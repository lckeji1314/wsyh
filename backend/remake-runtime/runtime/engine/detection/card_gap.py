"""Supplement a held title or isolated emblem cutting to empty black."""

import cv2
import numpy as np


def _empty(p, ink):
    # Allow mild coding noise but no remaining picture or channel bug.
    if (not p.blank or p.edges > 8 or p.level > 3 or p.contrast > 1.1
            or p.bgr.shape[:2] != ink.shape or p.grid[:, :, 0].max() > p.level + 3):
        return False
    maximum = p.bgr.max()
    if maximum == 0:
        return True
    if maximum > 18:
        return False
    # An attenuated copy can pass the global tests. Look inside the strokes.
    field, local = cv2.mean(p.bgr), cv2.mean(p.bgr, ink)
    if max(abs(x-y) for x, y in zip(field, local)) >= .75:
        return False
    # Coherent near-black texture can vanish when luma is rounded to uint8.
    # Average in floating point and tolerate sparse noisy compression blocks.
    blocks = cv2.resize(p.bgr.astype(np.float32), (24, 16), interpolation=cv2.INTER_AREA)
    disturbed = cv2.absdiff(blocks, field)
    return cv2.countNonZero(cv2.inRange(disturbed, (0,)*3, (.45,)*3)) >= .88*24*16


def _strokes(image):
    """Locate a centered title block and count rows/columns with separate strokes."""
    h, w = image.shape[:2]
    # Test all visible support, including weak coloured marks outside the text.
    visible = cv2.bitwise_not(cv2.inRange(image, (0, 0, 0), (12, 12, 12)))
    x, y, width, height = cv2.boundingRect(visible)
    if (width < 6 or height < 5 or width > .76*w
            or abs(x + width/2 - w/2) > .12*w or abs(y + height/2 - h/2) > .10*h
            or x < .04*w or x + width > .96*w or y < .04*h or y + height > .96*h):
        return None
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    ink = cv2.compare(gray, max(12., .30*gray.max()), cv2.CMP_GE)
    x, y, width, height = cv2.boundingRect(ink)
    count = cv2.countNonZero(ink)
    if count < 24 or count > min(.08*w*h, .72*width*height):
        return None
    # A tall title needs separately centered lines, not an unrelated logo
    # and subtitle whose combined bounding box happens to span the center.
    if height > .4*h:
        active = np.any(ink, axis=1)
        spans = np.flatnonzero(np.diff(np.r_[False, active, False])).reshape(-1, 2)
        if len(spans) < 2:
            return None
        for top, bottom in spans:
            left, _, span, _ = cv2.boundingRect(ink[top:bottom])
            if abs(left + span/2 - w/2) > .15*w or bottom-top > .32*h:
                return None
    # A solid object usually has one run per crossing. A simple outline has
    # two. Repeated strokes in one direction also need transverse detail.
    pad = np.pad(ink[y:y+height, x:x+width] > 0, 1)
    rows = np.count_nonzero(pad[:, 1:] & ~pad[:, :-1], axis=1)
    cols = np.count_nonzero(pad[1:, :] & ~pad[:-1, :], axis=0)
    lines = max(np.count_nonzero(rows >= 3), np.count_nonzero(cols >= 3))
    if lines < 3 or min(np.count_nonzero(rows >= 2), np.count_nonzero(cols >= 2)) < 2:
        return None
    return ink, dict(layout="small", stroke_lines=int(lines))


def _layout(card):
    """Require independent geometric evidence outside the small-mark regime."""
    if card.edges < 96:
        return None
    image = card.bgr
    h, w = image.shape[:2]
    visible = cv2.bitwise_not(cv2.inRange(image, (0, 0, 0), (12, 12, 12)))
    x, y, width, height = cv2.boundingRect(visible)
    # Even a full paragraph must leave an uninterrupted dark rim on all sides.
    if (x == 0 or y == 0 or x+width == w or y+height == h
            or abs(x+width/2-w/2) > .10*w or abs(y+height/2-h/2) > .10*h):
        return None
    # A saturated emblem can carry most of its contrast in just one channel.
    cutoff = max(41, int(.30*image.max()))
    ink = cv2.bitwise_not(cv2.inRange(image, (0, 0, 0), (cutoff,)*3))
    m = cv2.moments(ink, binaryImage=True)
    count = m["m00"]
    if (not .02*w*h <= count <= .30*w*h
            or abs(m["m10"]/count-w/2) > .09*w or abs(m["m01"]/count-h/2) > .10*h):
        return None
    x, y, width, height = cv2.boundingRect(ink)
    if width >= .70*w:
        # Measure occupied horizontal bands independently. A corner bug plus
        # a subtitle can form a centered box but not centered lines of type.
        active = np.count_nonzero(ink, axis=1) >= 2
        spans = np.flatnonzero(np.diff(np.r_[False, active, False])).reshape(-1, 2)
        if len(spans) < 2 or height < .16*h:
            return None
        runs = np.count_nonzero(ink[:, 1:] > ink[:, :-1], axis=1)
        long_lines = 0
        for top, bottom in spans:
            left, _, span, _ = cv2.boundingRect(ink[top:bottom])
            if abs(left+span/2-w/2) > .15*w or bottom-top > .25*h:
                return None
            if span >= .36*w:
                if np.count_nonzero(runs[top:bottom] >= 4) < 2:
                    return None
                long_lines += 1
        if long_lines >= 2:
            return ink, dict(layout="multiline", text_rows=len(spans))
    else:
        # A compact symbol needs internal contours on both axes. A lamp,
        # filled tile, outline or thin line has too few distinct crossings.
        edges = card.contour
        eh, ew = edges.shape
        center = cv2.countNonZero(edges[eh//4:3*eh//4, ew//4:3*ew//4])
        # A picture seen through a solid matte can have complex contours,
        # but the occupied region itself still has very few separate runs.
        rows = np.count_nonzero(ink[:, 1:] > ink[:, :-1], axis=1)
        cols = np.count_nonzero(ink[1:] > ink[:-1], axis=0)
        if (center >= .65*card.edges and count <= min(.20*w*h, .82*width*height)
                and np.count_nonzero(rows >= 3) >= .12*height
                and np.count_nonzero(cols >= 3) >= .12*width
                and np.count_nonzero(np.count_nonzero(edges, axis=0) >= 4) >= .10*ew
                and np.count_nonzero(np.count_nonzero(edges, axis=1) >= 4) >= .10*eh):
            return ink, dict(layout="emblem", center_edges=center)
    return None


def _recovered(card, j, pics, changes, stop):
    """Require a sustained new picture, independent of exposure and rate."""
    p, step = pics[j], changes.get(j)
    if (not step or step.energy < .16 or step.area < .20
            or p.blank or p.level <= 15 or p.edges < 36):
        return False
    steps = 0
    for t in range(j, stop):
        q = pics.get(t)
        follow = changes.get(t)
        if (q is None or follow is None or q.blank or q.bgr.shape != card.bgr.shape
                or not 0 <= q.ms-pics[t-1].ms <= 150):
            return False
        # A picture gradually gaining exposure can have plenty of edges already.
        limit = .04 if follow.correlation > .96 else .18
        if (abs(q.level-p.level) >= limit*p.level
                or cv2.matchTemplate(card.ycc[:, :, 0], q.ycc[:, :, 0],
                                     cv2.TM_CCOEFF_NORMED)[0, 0] >= .55):
            return False
        steps += t > j and q.ms > pics[t-1].ms
        if steps >= 2 and q.ms-p.ms >= 60:
            return True
    return False


def _black_run(i, pics, changes, ink, broad):
    """Short runs require recovery. Longer runs still need a check for returns."""
    card, first = pics[i-1], pics[i]
    steps = speckles = 0
    clean = first.edges == 0 and first.contrast < .8
    elapsed = 0.
    for j in range(i+1, i+82):
        p = pics.get(j)
        if p is None:
            break
        dt = p.ms-pics[j-1].ms
        if p.bgr.shape != card.bgr.shape or not 0 <= dt <= 150:
            return None
        elapsed = p.ms-first.ms
        if not _empty(p, ink):
            # The next distinct picture confirms the duration of the final
            # black frame. A flash, fading recovery or return cannot do so.
            if (steps >= 4 and elapsed > 330 and j < i+81
                    and _recovered(card, j, pics, changes, i+82)):
                return elapsed, True
            return None
        clean = clean and p.edges == 0 and p.contrast < .8
        speckles += p.edges > min(3, .08*card.edges)
        if speckles > 1:
            return None
        steps += dt > 0
    if steps < 5 or elapsed < 500 or (broad and (not clean or elapsed < 1000)):
        return None
    return elapsed, False


def _held(i, pics, ink, broad, minimum):
    """Check each observation against the last card, bounding cumulative drift."""
    card = pics[i-1]
    if broad:
        support = cv2.countNonZero(ink)
        outside = cv2.bitwise_not(cv2.dilate(ink, None))
        level = cv2.mean(cv2.cvtColor(card.bgr, cv2.COLOR_BGR2GRAY), ink)[0]
        if level <= 0:
            return None
        gains = [1.]
    else:
        limit = .06*cv2.norm(card.bgr, cv2.NORM_L2, ink)
    steps = 0
    for j in range(i-2, i-82, -1):
        p = pics.get(j)
        if p is None or p.bgr.shape != card.bgr.shape:
            return None
        dt = pics[j+1].ms-p.ms
        if not 0 <= dt <= 150:
            return None
        peak = cv2.norm(card.bgr, p.bgr, cv2.NORM_INF)
        if not broad:
            # A small mark may only contain a handful of meaningful samples.
            if (peak > 24 or cv2.norm(card.bgr, p.bgr, cv2.NORM_L2, ink) > limit
                    or cv2.countNonZero(card.contour & p.nearby) < .85*card.edges):
                return None
        elif peak:
            # Local hue changes and coding residuals need not move the glyphs.
            # Check edge retention in both directions and actual ink occupancy.
            if (cv2.countNonZero(card.contour & p.nearby) < .90*card.edges
                    or cv2.countNonZero(p.contour & card.nearby) < .90*p.edges):
                return None
            cutoff = max(41, int(.30*p.bgr.max()))
            mask = cv2.bitwise_not(cv2.inRange(p.bgr, (0,)*3, (cutoff,)*3))
            if (cv2.countNonZero(ink & mask) < .85*max(support, cv2.countNonZero(mask))
                    or cv2.countNonZero(outside & mask) > max(8, .01*support)):
                return None
            gain = cv2.mean(cv2.cvtColor(p.bgr, cv2.COLOR_BGR2GRAY), ink)[0]/level
            if abs(gain-1) > .10:
                return None
            gains.append(gain)
        else:
            gains.append(1.)
        steps += dt > 0
        elapsed = card.ms-p.ms
        if steps >= 5 and elapsed >= minimum:
            if broad:
                # Looking backwards, a fading foreground becomes steadily
                # brighter. Reject a coherent ramp even with perfect contours.
                delta = np.diff(gains)
                rise = gains[-1]-1
                if (rise > .035 and rise > .8*np.abs(delta).sum()
                        and np.count_nonzero(delta > .001) >= 4):
                    return None
            return elapsed
    return None


def propose(i, pics, changes):
    """One-way supplemental hard cut. Merge last with _add_unclaimed."""
    a, b = pics[i-1], pics[i]
    if (not b.blank or b.level > 3 or a.edges < 18 or b.edges > min(3, .08*a.edges)
            or not 0 < b.ms - a.ms <= 150):
        return None
    # The shared edge loss has a 64-edge floor. Check the actual edge count
    # and shape of the small mark, then confirm both plateaus in source time.
    mark = _strokes(a.bgr) if a.level <= 11 and changes[i].energy < .20 else None
    broad = mark is None
    if broad:
        mark = _layout(a)
    if mark is None:
        return None
    ink, details = mark
    if not _empty(b, ink):
        return None
    gap = _black_run(i, pics, changes, ink, broad)
    if gap is None:
        return None
    black_ms, recovered = gap
    # Without an observed new scene, a larger graphic needs at least a
    # second of stable structure on one side and clean black on the other.
    detail_ms = _held(i, pics, ink, broad, 1000 if broad and not recovered else 500)
    if detail_ms is None:
        return None
    evidence = changes[i].evidence()
    evidence.update(start_frame=i-1, end_frame=i, vanished_edges=a.edges-b.edges,
                    detail_ms=round(detail_ms, 3), black_ms=round(black_ms, 3),
                    recovered=recovered, **details)
    return {"frame": i, "type": "hard", "score": .49,
            "reasons": ["abrupt_change", "isolated_card_exit"], "evidence": evidence}
