"""Short, spatially coherent multi-frame changes and online event merging."""

import cv2

from .features import Change, Picture, difference
from .photometric import progress


RADII = (1, 2, 3, 4, 5, 7, 9, 12, 16, 19)
MAX_RADIUS = max(RADII)


def _error(a: Picture, sample: Picture, b: Picture, phase: float, distance: float) -> float:
    estimate = cv2.addWeighted(a.grid, 1 - phase, b.grid, phase, 0)
    return cv2.norm(estimate, sample.grid, cv2.NORM_L2) / max(1.0, distance)


def _path(pics: dict[int, Picture], start: int, end: int) -> float:
    """Deviation at interior points, relative to total spatial displacement."""
    a, b = pics[start], pics[end]
    distance = cv2.norm(a.grid, b.grid, cv2.NORM_L2)
    if distance < 270:
        return 1.0
    duration = end - start
    center = (start + end) // 2
    error = _error(a, pics[center], b, (center - start) / duration, distance)
    if error > 0.30 or duration < 4:
        return error
    q = round(duration * 0.25)
    left = _error(a, pics[start + q], b, q / duration, distance)
    right = _error(a, pics[end - q], b, 1 - q / duration, distance)
    return 0.5 * error + 0.25 * (left + right)


def _split_error(a, center, b, split: int, axis: int) -> float:
    # A contiguous front reveals tiles of the next shot in order.
    if axis == 0:
        a, center, b = a[:split], (center[:split], center[split:]), b[split:]
    else:
        a, center, b = a[:, :split], (center[:, :split], center[:, split:]), b[:, split:]
    return (cv2.norm(a, center[0], cv2.NORM_L2SQR)
            + cv2.norm(b, center[1], cv2.NORM_L2SQR))


def _moving_front(pics: dict[int, Picture], i: int, r: int, axis: int, direction: int) -> int:
    """Confirm the spatial progression of a wipe independently of its endpoints."""
    center = pics[i].ycc
    n = center.shape[axis]

    def strip(image, lo, hi):
        return image[:, lo:hi] if axis == 1 else image[lo:hi]

    # A passing, featureless foreground can reveal an apparently perfect
    # wipe during a pan. Look for two visible, independently textured sides.
    for lo, hi in ((0, n // 3), (n - n // 3, n)):
        if cv2.norm(cv2.meanStdDev(strip(center, lo, hi))[1]) < 9:
            return 0

    # At successive phases the expected moving strip must be more active
    # than the frame as a whole. A close fit on a still background is weak
    # evidence without this directional signal.
    strong = 0
    for k in range(5):
        j = i - r + 1 + int((k + 0.5) * (2 * r - 1) / 5)
        x = round((r - direction * (j - i - 0.5)) * n / (2 * r))
        delta = cv2.absdiff(pics[j - 1].ycc, pics[j].ycc)
        zone = strip(delta, max(0, x - n // 6), min(n, x + n // 6))
        strong += sum(cv2.mean(zone)) > 1.40 * sum(cv2.mean(delta))
    return strong


def _sweep(pics: dict[int, Picture], i: int, r: int) -> float:
    a, center, b = pics[i - r].grid, pics[i].grid, pics[i + r].grid
    distance = cv2.norm(a, b, cv2.NORM_L2SQR)
    if distance < 360 ** 2 or min(pics[j].contrast for j in range(i - r, i + r + 1)) < 7:
        return 1.0
    mid, axis, direction = min(
        (_split_error(first, center, second, center.shape[k] // 2, k), k, sign)
        for k in (0, 1)
        for first, second, sign in ((a, b, 1), (b, a, -1))
    )
    if mid > 0.50 * distance:
        return 1.0
    first, second = (a, b) if direction > 0 else (b, a)
    residual = 2 * mid
    for step in (-round(r / 2), round(r / 2)):
        split = round((r - direction * step) * center.shape[axis] / (2 * r))
        residual += _split_error(first, pics[i + step].grid, second, split, axis)
    # Allow movement within the two shots when the travelling strip itself
    # is supported by the fine-resolution temporal differences.
    error = 0.33 * (residual / (4 * distance)) ** 0.5
    votes = _moving_front(pics, i, r, axis, direction)
    if votes >= 4:
        error *= .87
    elif mid > .38 * distance:
        return 1.0
    if error > 0.19 or votes < 3:
        return 1.0
    return error


def _trough(pics: dict[int, Picture], i: int) -> bool:
    level = pics[i].level
    prev, following = pics[i - 1].level, pics[i + 1].level
    if level < 33 and level < prev and level <= following:
        return True
    return level > 222 and level > prev and level >= following


def proposal(i: int, pics: dict[int, Picture], changes: dict[int, Change], *, protect_motion=False) -> dict | None:
    """Compare a short family of centered trajectories without retaining a video."""
    if i + 1 not in changes:
        return None
    trough = _trough(pics, i)
    if not trough and min(changes[i].pixel, changes[i + 1].pixel) < 1.8:
        return None
    best = None
    for r in RADII:
        start, end = i - r, i + r
        if start not in pics or end not in pics:
            break
        a, b = pics[start], pics[end]
        if a.blank or b.blank:
            continue
        sweep = False
        if r == 1:
            if trough or min(changes[i].energy, changes[i + 1].energy) < 0.18:
                continue
            error = _path(pics, start, end)
            if error > 0.055:
                continue
        elif trough:
            error = max(_path(pics, start, i), _path(pics, i, end))
        else:
            error = _path(pics, start, end)
        if (not trough and 0.30 <= error < 0.69 and r >= 4
                and changes[i].energy < 0.28 and changes[i + 1].energy < 0.28):
            error = _sweep(pics, i, r)
            sweep = True
        if error > 0.19:
            continue
        gap = difference(a, b)
        if (gap.energy < 0.35 or gap.area < 0.38 or gap.spread < 0.60
                or gap.correlation > 0.78 or gap.block < 22):
            continue
        if not trough:
            # A smooth, nearly uniform gain change follows a line in RGB
            # space too. Check preservation of texture on its individual steps.
            exposed = sum(
                abs(d.brightness) > 0.43 * d.pixel and d.correlation > 0.79
                and d.edge < 0.25
                for d in (changes[j] for j in range(start + 1, end + 1))
            )
            if exposed >= 1.18 * r:
                continue
            mean_edge = sum(changes[j].edge for j in range(start + 1, end + 1)) / (2 * r)
            if (not sweep and gap.correlation > 0.25 and mean_edge < 0.11
                    and abs(gap.brightness) > 0.40 * gap.pixel):
                continue
            if sweep and mean_edge > 0.24:
                continue
            if (protect_motion and sweep and not _concentrated_front(pics,start,end)
                    and gap.color < .35 and _mix_residual(pics, start, end)[0] > .22):
                continue
            if (gap.chroma < .15 * gap.pixel
                    and abs(gap.brightness) > .8 * gap.pixel and gap.edge < .45):
                # A global change of light on a moving scene may look linear
                # on a small grid, while fine detail moves through the blend.
                if (_mix_residual(pics, start, end)[0] > .20 and
                        (not sweep or not _concentrated_front(pics,start,end))):
                    continue
        # A jump with a long stable prefix or suffix is not a trajectory.
        steps = [changes[j].block for j in range(start + 1, end + 1)]
        path = sum(steps)
        # In a travelling reveal, much of the fine-scale change survives
        # pooling. A translating textured region instead gives alternating
        # signs that cancel within the same tile.
        if sweep and path < 0.40 * sum(changes[j].pixel for j in range(start + 1, end + 1)):
            continue
        if (not path or max(steps) / path > max(0.21, 0.80 / r)
                or sum(x > 0.25 * path / (2 * r) for x in steps) < 1.35 * r):
            continue
        # Require a local ramp, rejecting a long pan or uniform color drift.
        outside = [changes[j].block for j in (start - 1, start, end + 1, end + 2)
                   if j in changes]
        flank = sum(outside) / max(1, len(outside)) / (path / (2 * r))
        if not trough:
            if gap.color < 0.11 and error > 0.085:
                continue
            if (flank > 1.18 or (flank > 0.80 and error > 0.12)
                    or (flank > 0.52 and error > 0.09 and gap.color < 0.21)):
                continue
        score = (0.40 + 0.27 * min(1.0, gap.energy) + 0.23 * (1 - error / 0.19)
                 + 0.10 * (1 - min(1.0, flank)))
        if best is None or score > best["score"]:
            best = {
                "frame": i,
                "type": "gradual",
                "score": round(score, 4),
                "reasons": ["sustained_spatial_change"],
                "evidence": {
                    "start_frame": start, "end_frame": end,
                    "path_error": round(error, 4),
                    "endpoint_energy": round(gap.energy, 4),
                    "flank_ratio": round(flank, 4),
                },
            }
    if best is not None and not trough:
        # Use the measured half-progress crossing when the search window
        # contains a long plateau. Keep the search support for deduplication.
        ev = best["evidence"]
        a, b = ev["start_frame"], ev["end_frame"]
        if b-a >= 4:
            luminance = [pics[j].ycc[:, :, 0] for j in range(a,b+1)]
            u = progress(luminance, 0, b-a, 0, b-a)
            crossing = next((k for k,v in enumerate(u) if v >= .5), b-a)
            if 0 < crossing < b-a and all(y >= x-.10 for x,y in zip(u,u[1:])):
                ev["window_center"] = best["frame"]
                ev["progress"] = round(float(u[crossing]), 4)
                best["frame"] = a + crossing
    return best


def _concentrated_front(pics, start, end):
    """Separate a narrow travelling seam from a broad shadow crossing a scene."""
    ratios = []
    for j in range(start+1,end+1):
        d = cv2.absdiff(pics[j-1].ycc,pics[j].ycc)
        mean = sum(cv2.mean(d))
        if mean < 1:
            continue
        peak = max(cv2.reduce(d, k, cv2.REDUCE_AVG, dtype=cv2.CV_32F).reshape(-1,3).sum(axis=1).max()
                   for k in (0,1))
        ratios.append(float(peak)/mean)
    return sum(v >= 4 for v in ratios) > len(ratios)*.5


def _mix_residual(pics, start, end):
    """Track luminance progress, test the blend again at image resolution."""
    frames = [pics[k].ycc[:,:,0] for k in range(start,end+1)]
    n = end-start
    u = progress(frames, 0, n, 0, n)
    norm = max(1., cv2.norm(frames[0],frames[-1],cv2.NORM_L1))
    probes = sorted({max(1, min(n-1, round(n*p/4))) for p in (1,2,3)})
    errors = []
    for j in probes:
        alpha = float(u[j])
        estimate = cv2.addWeighted(frames[0],1-alpha,frames[-1],alpha,0)
        errors.append(cv2.norm(estimate, frames[j], cv2.NORM_L1)/norm)
    return sum(errors)/len(errors), u


def short_mix(pics, changes, decision):
    """A short monotone ramp may contain one steep step. Verify mixed frames."""
    if any("insert" in tag or "bridge" in tag for tag in decision["reasons"]):
        return None
    i = decision["frame"]
    peak = changes[i]
    if peak.pixel < 22:
        return None
    for direction in (-1, 1):
        neighbor = changes.get(i+direction)
        if not neighbor or not .11 * peak.pixel < neighbor.pixel < peak.pixel:
            continue
        for r in (7, 6, 5, 4, 3):
            start, end = (i-r, i) if direction == -1 else (i-1, i-1+r)
            if start-1 not in pics or end+1 not in pics:
                continue
            if (max(changes[start].pixel, changes[end+1].pixel) > .15 * peak.pixel
                    or pics[end].ms-pics[start].ms > 390
                    or any(pics[k].blank for k in range(start,end+1))):
                continue
            error,u = _mix_residual(pics,start,end)
            if error > .065 or sum(.1 < x < .9 for x in u) < 2:
                continue
            if not all(-.015 <= y-x < .67 for x,y in zip(u,u[1:])):
                continue
            center = start+next(k for k, v in enumerate(u) if v >= .5)
            if center in (start,end):
                continue
            return {"frame": center, "type": "gradual", "score": round(.9-2*error,4),
                    "reasons": ["verified_intermediate_frames"],
                    "evidence": {"start_frame":start, "end_frame":end,
                                 "peak_frame":i, "fit_error":round(error,4)}}
    return None


def dark_hold_frame(p):
    return p.blank and p.level <= 8 and p.contrast <= 9


def fade_to_hold(i, pics, changes, *, allow_pending=False):
    """Only admit a dark interval after a sustained fade and a real hold.

    The onset of an isolated exposure pulse or one black end frame cannot
    qualify. Require a half second of nearly black display observations.
    """
    if not dark_hold_frame(pics[i]) or dark_hold_frame(pics[i-1]):
        return None
    last = i
    while last+1 in pics and dark_hold_frame(pics[last+1]):
        last += 1
        if pics[last].ms - pics[i].ms >= 500:
            break
    duration = pics[last].ms-pics[i].ms
    # A high-rate source can exhaust the lookahead while the hold continues.
    # Return an unconfirmed shape only when no nonblack frame has appeared.
    if duration < 500 and (not allow_pending or last+1 in pics):
        return None
    first = i
    while first-1 in pics and i-first < 38:
        if pics[first-1].level - pics[first].level < 1.5:
            break
        first -= 1
    if i-first < 4 or pics[i].ms - pics[first].ms < 120 or pics[first].level < 42:
        return None
    if pics[first].contrast < 14 or max(changes[j].pixel for j in range(first+1,i+1)) > .36*pics[first].level:
        return None
    error,u = _mix_residual(pics, first, i)
    if error > .20 or not all(0 <= y-x < .36 for x,y in zip(u,u[1:])):
        return None
    center = first + next(j for j,v in enumerate(u) if v >= .5)
    return {"frame":center,"type":"gradual","score":round(.87-error,4),
            "reasons":["dark_interval_after_ramp"],
            "evidence":{"start_frame":first,"end_frame":i,"hold_ms":round(duration,3) if duration >= 500 else None,
                        "fit_error":round(error,4)}}


def _plateau_side(pics, edge, sign):
    """Measure the departure from an extreme level on one side of a gap."""
    flat = pics[edge]
    polarity = 1 if flat.level < 128 else -1
    profile = [0.]
    end = edge
    for offset in range(1, MAX_RADIUS + 1):
        j = edge + sign * offset
        if j not in pics or abs(pics[j].ms - flat.ms) > 640:
            break
        contrast = polarity * (pics[j].level - flat.level)
        if contrast - profile[-1] < 2:
            break
        profile.append(contrast)
        end = j
    if len(profile) < 4 or profile[-1] < 45 or pics[end].contrast < 12:
        return None
    # A jump into a uniform flash must not be interpreted as interpolation.
    if max(y-x for x,y in zip(profile,profile[1:])) > .49 * profile[-1]:
        return None
    normal = cv2.norm(pics[end].grid, flat.grid, cv2.NORM_L1)
    error = 0.
    for offset, value in enumerate(profile[1:-1], 1):
        alpha = value/profile[-1]
        model = cv2.addWeighted(pics[end].grid,alpha,flat.grid,1-alpha,0)
        observed = pics[edge + sign*offset].grid
        error = max(error,cv2.norm(model,observed,cv2.NORM_L1)/max(1.,normal))
    if error > .12:
        return None
    return end, error


def plateau_path(pics, decision):
    """Review only an existing blank bridge. Does not add or move a boundary."""
    if decision is None or "blank_bridge" not in decision["reasons"]:
        return None
    first, stop = decision["evidence"]["uncertain_frames"]
    last = stop - 2
    if (last < first or abs(pics[last].level - pics[first].level) > 16
            or any(not pics[k].blank for k in range(first,last+1))):
        return None
    left = _plateau_side(pics,first,-1)
    right = _plateau_side(pics,last,1)
    if not (left and right):
        return None
    diff = difference(pics[left[0]],pics[right[0]])
    if diff.energy < .35 or diff.area < .38 or diff.correlation > .78:
        return None
    error = max(left[1],right[1])
    return {"frame":decision["frame"],"type":"gradual","score":round(.84-error,4),
            "reasons":["two_sided_plateau"],
            "evidence":{"start_frame":left[0],"end_frame":right[0],
                        "plateau":[first,last+1],"fit_error":round(error,4)}}


def _contains(event: dict, frame: int) -> bool:
    evidence = event["evidence"]
    return evidence["start_frame"] < frame <= evidence["end_frame"]


def protected_cut(event):
    return (event is not None and event["type"] == "hard"
            and any(tag in ("insert_start", "insert_end", "blank_bridge")
                    for tag in event.get("reasons", ())))


def _coincident(bridge, ramp):
    """Accept a confirmed path through a plateau while retaining both clocks."""
    if "blank_bridge" not in bridge["reasons"]:
        return
    if bridge["frame"] != ramp["frame"]:
        # The fade trough is at the first extreme sample, while an unknown
        # hard cut through a flash belongs to the middle of the hidden range.
        # Require an actual trajectory on either side of the whole plateau.
        a, b = bridge["evidence"]["uncertain_frames"]
        ev = ramp["evidence"]
        if not (a <= ramp["frame"] < b and "sustained_spatial_change" in ramp["reasons"]
                and ev.get("path_error") is not None and ev["start_frame"] <= a-2
                and ev["end_frame"] >= b+1):
            return
    prior = bridge.get("_coincident_ramp")
    if prior is None or prior["score"] < ramp["score"]:
        bridge["_coincident_ramp"] = ramp


def finish_event(event):
    """Keep the bridge anchored until competition in the local window ends."""
    ramp = event.pop("_coincident_ramp", None)
    if ramp is None:
        return event
    return {**ramp, "frame":event["frame"], "reasons": [*ramp["reasons"], "blank_bridge"],
            "evidence": {**ramp["evidence"], "bridge": event,
                         "observed_trough":ramp["frame"],
                         "uncertain_frames": event["evidence"]["uncertain_frames"]}}


def merge(pending: list[dict], hard: dict | None, gradual: dict | None) -> None:
    """One event per trajectory. Adjacent hard cuts have no suppression radius."""
    # The ramp can be recognized before, at, or after a tagged hard cut.
    # A verified return or a blank bridge takes priority in every order.
    if protected_cut(hard):
        for p in pending:
            if p["type"] == "gradual":
                _coincident(hard, p)
        pending[:] = [p for p in pending
                      if p["type"] != "gradual" or not _contains(p, hard["frame"])]
        if gradual and _contains(gradual, hard["frame"]):
            _coincident(hard, gradual)
            gradual = None
    if gradual:
        for p in pending:
            if protected_cut(p) and _contains(gradual, p["frame"]):
                _coincident(p, gradual)
                gradual = None
                break
    if gradual:
        start = gradual["evidence"]["start_frame"]
        # Two overlapping supports can describe the same ramp even when
        # the center of one just falls outside the support of the other.
        competing = [p for p in pending if p["type"] == "gradual"
                     and p["evidence"]["end_frame"] + 2 >= start
                     and not any(q["type"] == "hard" and p["frame"] < q["frame"] < start
                                 for q in pending)]
        if not competing or gradual["score"] > max(p["score"] for p in competing):
            pending[:] = [p for p in pending if p not in competing
                          and not (p["type"] == "hard" and _contains(gradual, p["frame"]))]
            pending.append(gradual)
    if hard and not any(p["type"] == "gradual" and _contains(p, hard["frame"]) for p in pending):
        pending.append(hard)
