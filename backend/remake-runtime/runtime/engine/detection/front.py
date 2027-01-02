"""Narrow change fronts on sparse imagery.

Track spatially concentrated changes that move monotonically across the frame.
Only the candidate chain is retained; far-side checks reuse the detector ring.
"""
from __future__ import annotations

from collections import deque

import cv2
import numpy as np

from .photometric import motion_explains

# Enough for a full 2300 ms reveal through 60 fps, still within the picture ring.
_TRACK_FRAMES = 138


def _peak(a, b):
    step = cv2.absdiff(a, b)
    x = cv2.reduce(step, 0, cv2.REDUCE_AVG, dtype=cv2.CV_32F).reshape(-1,3).mean(1)
    mean = float(x.mean())
    if mean < .15 or mean > 40:
        return None
    y = cv2.reduce(step, 1, cv2.REDUCE_AVG, dtype=cv2.CV_32F).reshape(-1,3).mean(1)
    xpeak, ypeak = int(x.argmax()), int(y.argmax())
    if x[xpeak] > y[ypeak]:
        axis, pos, peak = 1, xpeak / len(x), float(x[xpeak])
    else:
        axis, pos, peak = 0, ypeak / len(y), float(y[ypeak])
    if peak < max(2.25, 7.5 * mean):
        return None
    return axis, pos, peak / mean


def _verify(track, pics):
    if len(track) < 7:
        return None
    start, end = track[0][0]-1, track[-1][0]
    if start not in pics or end not in pics:
        return None
    elapsed = pics[end].ms - pics[start].ms
    if not 140 <= elapsed <= 2300:
        return None
    offsets = np.array([entry[1] for entry in track])
    distance = abs(float(offsets[-1] - offsets[0]))
    if distance < .25 or distance < .8 * np.abs(np.diff(offsets)).sum():
        return None
    ts = np.array([pics[x[0]].ms for x in track])
    delta = offsets-offsets.mean()
    time = ts-ts.mean()
    corr = abs(float(delta@time)) / max(1.e-9, float(np.linalg.norm(delta)*np.linalg.norm(time)))
    if corr < .93 or np.median([row[2] for row in track]) < 10.:
        return None
    a, b = pics[start], pics[end]
    if a.blank or b.blank or min(a.contrast,b.contrast) < 12:
        return None
    # A travelling obstacle has both an entering and a trailing edge. Cells
    # usually change twice and return to a similar value. A reveal leaves
    # a greater fraction of its intermediate changes visible at the end.
    positions = [start, *(track[round((len(track)-1)*k/4)][0] for k in (1,2,3)), end]
    travel = sum(cv2.norm(pics[x].ycc, pics[y].ycc, cv2.NORM_L1)
                 for x,y in zip(positions,positions[1:]))
    retained = cv2.norm(a.ycc,b.ycc,cv2.NORM_L1) / max(1.,travel)
    if retained < .60:
        return None
    for p in (a,b):
        # A passing board may cover most of a textured scene. A narrow
        # moving edge plus a large solid foreground is insufficient evidence.
        q = p.bgr.astype(np.uint16) >> 3
        cells = (q[:,:,0] << 10) + (q[:,:,1] << 5) + q[:,:,2]
        counts = np.bincount(cells.ravel(),minlength=2)
        if counts[1:].max() > .40*cells.size:
            return None
    if motion_explains(a.ycc[:,:,0], b.ycc[:,:,0]):
        return None
    x, y = a.bgr.astype(np.float32), b.bgr.astype(np.float32)
    visible = np.maximum(x.max(axis=2), y.max(axis=2)) > 20
    changed = np.abs(x-y).mean(axis=2) > 12
    fraction = float(changed.sum()) / max(1, int(visible.sum()))
    if changed.mean() < .075 or fraction < .42:
        return None
    # An object that travels over the background leaves its trail unchanged.
    # The changed support of a replacement is both broad and persistent.
    location = (offsets[0]+offsets[-1])*.5
    i = track[int(np.argmin(np.abs(offsets-location)))][0]
    return {"frame":i, "type":"gradual", "score":round(.55+.34*corr,4),
            "reasons":["moving_change_front"],
            "evidence":{"start_frame":start,"end_frame":end,"span_ratio":round(distance,4),
                        "elapsed_ms":round(elapsed,5),"path_correlation":round(corr,4),
                        "front_steps":len(track), "retained_change":round(retained,4),
                        "changed_fraction":round(min(1.,fraction),4)}}


class FrontScanner:
    """Fit on absolute source time. Gaps may be duplicate frames from a conversion."""
    def __init__(self):
        self.axis = None
        self.track = []
        self.events = []
        self.overlong = False
        self.last_ms = None
        # Only retain the existing 12x8 grids, never an extra picture ring.
        self.path = deque(maxlen=241)
        self.returns = []

    def push(self, i, pics, change):
        peak = _peak(pics[i-1].ycc,pics[i].ycc) if .23 <= change.pixel < 65 else None
        if self.track:
            _, last, _ = self.track[-1]
            if (pics[i].ms-self.last_ms > 100
                    or (peak and (peak[0]!=self.axis or abs(peak[1]-last) > .23))):
                self.flush(pics)
        if peak:
            # A long uninterrupted motion has no observed endpoint. Splitting
            # it into 101-frame pieces would make the inferred fronts depend
            # on the decoder's first frame. Wait for an actual break instead.
            if self.track and (self.overlong or i-self.track[0][0] >= _TRACK_FRAMES):
                self.overlong = True
                self.track.clear()
            self.axis = peak[0]
            self.track.append((i, peak[1], peak[2]))
            self.last_ms = pics[i].ms
            self.path.append((i, self.last_ms, peak[1], pics[i].grid))

    def _record_return(self):
        """A front travelled out and back to the same position AND content."""
        end, now, origin, image = self.path[-1]
        excursion = 0.
        for start, ms, pos, grid in reversed(self.path):
            if now-ms > 4000:
                break
            excursion = max(excursion, abs(pos-origin))
            if end-start < _TRACK_FRAMES or excursion < .25 or abs(pos-origin) > .05:
                continue
            if cv2.norm(grid, image, cv2.NORM_L1) < 4*image.size:
                self.returns.append((start, end))
                break

    def filter_returns(self, candidates):
        """Only veto a travelling reveal contained in an observed round trip."""
        if not self.returns:
            return candidates
        keep = []
        k = 0
        for candidate in candidates:
            i = candidate["frame"]
            while k < len(self.returns) and self.returns[k][1] < i:
                k += 1
            if k < len(self.returns) and "two_region_sequence" in candidate["reasons"]:
                left, right = self.returns[k]
                ev = candidate["evidence"]
                a, b = ev["start_frame"], ev["end_frame"]
                if left <= i and min(b, right)-max(a, left) >= .9*(b-a):
                    continue
            keep.append(candidate)
        return keep

    def flush(self, pics):
        if self.overlong:
            self._record_return()
        segment = None if self.overlong else _verify(self.track,pics)
        if segment is not None:
            self.events.append(segment)
        self.track.clear()
        self.path.clear()
        self.overlong = False

    def finish(self, pics):
        self.flush(pics)
        return self.events
