"""Secondary, time-aware continuity check for non-instantaneous boundaries.

A bounded set of thumbnails supplements the frame-by-frame detector. It looks
for a persistent state change with stable flanks. It deliberately does not
attempt to label transition types or to recover the editor's intent.
"""
from __future__ import annotations

from dataclasses import dataclass
from collections import deque
from bisect import bisect_left, bisect_right
from math import floor, sqrt

import cv2
import numpy as np

from .illumination import consistent_gain
from . import continuity
from .photometric import motion_explains
from .motion_review import blend_veto

_SHAPE = (32, 18)
_RADII = (2, 3, 4, 5, 7, 9, 12, 15, 18, 23, 28)
_HEAD = max(_RADII) + max(_RADII)//2
_NORM = sqrt(3 * _SHAPE[0] * _SHAPE[1])


def sample_bucket(ms: float) -> int:
    """Canonical 30 Hz sampling bin on the source timeline, never a frame index."""
    return floor((ms + 1.0) * .030)


@dataclass(slots=True)
class _Sample:
    index: int
    ms: float
    image: np.ndarray
    step: float
    gray: np.ndarray


def _dist(a, b):
    return cv2.norm(a, b, cv2.NORM_L2) / _NORM


def _fit(tiles, gap):
    """Return quality of a directed five-point evolution, or no evidence."""
    a, b = tiles[0], tiles[-1]
    diff = b - a
    mag = np.sum(diff * diff, axis=2)
    support = mag > 3 * 18 ** 2
    occupied = float(np.count_nonzero(support)) / support.size
    visible = np.maximum(a.max(axis=2), b.max(axis=2)) > 16
    # A graphic on a fixed backdrop can trace a perfect cross-fade. Demand an
    # actual state replacement over the visible content, not just local motion.
    if (occupied < .15 or support.sum() < .50 * visible.sum()
            or min(support.any(axis=0).mean(), support.any(axis=1).mean()) < .29):
        return None
    # Gains/offsets from exposure changes preserve an affine image relation.
    # Neutral blank endpoints instead require a separate dark-interval test.
    gray_a = cv2.cvtColor(a, cv2.COLOR_BGR2GRAY)
    gray_b = cv2.cvtColor(b, cv2.COLOR_BGR2GRAY)
    if min(gray_a.std(), gray_b.std()) < 12:
        return None
    ga, gb = gray_a - gray_a.mean(), gray_b - gray_b.mean()
    correlation = float(np.sum(ga * gb) / max(1., cv2.norm(ga) * cv2.norm(gb)))
    hue_a, hue_b = a - a.mean(axis=2, keepdims=True), b - b.mean(axis=2, keepdims=True)
    color_lock = float(np.sum(hue_a * hue_b) / max(1., cv2.norm(hue_a) * cv2.norm(hue_b)))
    bias = abs(float(diff.mean())) / gap
    # Sensor clipping and permanent black bars reduce the mean/RMS ratio.
    # A nearly one-way change on all channels *and* unchanged spatial order
    # still identifies the gain ramp. A wipe can be one-way but loses order.
    directional = abs(float(diff.mean())) / max(1., float(np.mean(np.abs(diff))))
    if correlation > .89 and directional > .96:
        return None
    # A global exposure pulse scales chromatic differences while retaining
    # their direction. A short translation has near-zero net luminance bias
    # and retains both texture and chromatic structure.
    if (bias > .90 or (color_lock > .52 and bias > .72)
            or (correlation > .5 and color_lock > .60 and bias < .16)
            or (correlation > .95 and color_lock > .90)):
        return None
    energy = float(mag.sum())
    phase = [float(np.sum((tile - a) * diff)) / energy for tile in tiles[1:-1]]
    if not (.15 < phase[1] < .85 and phase[2] - phase[0] > .26):
        return None
    # An abrupt discontinuity cannot account for three intermediate states.
    if max(np.diff([0., *phase, 1.])) > .68 or min(np.diff(phase)) < -.015:
        return None
    norm = sqrt(energy)
    residuals = [cv2.norm(row - (a + fraction * diff)) / norm
                 for row, fraction in zip(tiles[1:-1], phase)]
    error = (residuals[0] + 2*residuals[1] + residuals[2]) / 4
    if correlation > .45 and bias > .24 and consistent_gain(a, b):
        return None
    if error < .21 and occupied >= .25:
        return "coherent_blend", error, occupied
    # A moving reveal has two unchanged regions separated by an advancing
    # front. Fit its position per sample on the changed support, not on bars.
    if error < .29:
        return None
    # A curtain or a solid foreground rectangle can hide the scene completely
    # before revealing it again. Require actual content on both sides. Dark
    # borders are excluded so that letterboxed edits remain observable.
    for endpoint in (a, b):
        quant = np.floor(endpoint / 8).astype(np.uint16)
        bins = (quant[:, :, 0] << 10) + (quant[:, :, 1] << 5) + quant[:, :, 2]
        bins[endpoint.max(axis=2) < 16] = 0
        if np.bincount(bins.ravel(), minlength=2)[1:].max() > .32 * bins.size:
            return None
    spatial_errors = []
    for sample in tiles[1:-1]:
        da = np.sum((sample-a)**2, axis=2)
        db = np.sum((sample-b)**2, axis=2)
        spatial_errors.append((da, db))
    best = 1.
    for axis in (0, 1):
        costs = []
        for da, db in spatial_errors:
            left = np.cumsum(da.sum(axis=axis), dtype=np.float64)
            right = np.cumsum(db.sum(axis=axis), dtype=np.float64)
            costs.append(np.stack((left + right[-1] - right, right + left[-1] - left)))
        surface = np.array(costs)
        for direction in (0, 1):
            pos = surface[:, direction, :].argmin(axis=1)
            shifts = np.diff(pos)
            if abs(int(pos[-1]) - int(pos[0])) < 2 or int(shifts[0]) * int(shifts[1]) < 0:
                continue
            total = float(surface[:, direction, :].min(axis=1).mean())
            best = min(best, sqrt(max(total, 0.) / energy))
    if best < .26:
        return "two_region_sequence", best, occupied
    if occupied > .65 and gap >= 32:
        # A large mask expanding from a compact region is another monotone
        # change. The changed area must grow coherently at all three probes.
        at = np.stack([(da > .45 * mag) & support for da, _ in spatial_errors])
        area = at.sum(axis=(1, 2)) / support.sum()
        reversal = float((at[:-1] & ~at[1:]).sum()) / support.sum()
        if (.08 < area[0] < .65 and .32 < area[1] < .90 and area[2] > .63
                and min(np.diff(area)) > .09 and reversal < .04):
            mask = at[0].astype(np.uint8)
            x, y, w, h = cv2.boundingRect(mask)
            dense = float(mask.sum()) / max(1, w*h)
            if dense > .72 and w < mask.shape[1] and h < mask.shape[0]:
                return "coherent_replacement", .24 - .08*dense, occupied
    return None


def _proposal(frames, middle, r):
    p = max(1, r//2)
    if middle < r+p or middle+r+p >= len(frames):
        return None
    first, center, last = frames[middle-r], frames[middle], frames[middle+r]
    duration_ms = last.ms - first.ms
    if not 95 <= duration_ms <= 2400:
        return None
    a, c, b = first.image, center.image, last.image
    gap = _dist(a, b)
    # A transition must exceed the same RMS scale used to count affected
    # cells. This also excludes low-amplitude transitions of a local overlay.
    if gap < 18.0:
        return None
    # Require a local increase in the *rate* of appearance change. Smooth pans
    # continue at comparable speed on one or both sides of each short window.
    before = _dist(frames[middle-r-p].image, a)
    after = _dist(frames[middle+r+p].image, b)
    flank = (before+after) / (2*gap)
    if flank > .21 or max(before,after) > .38 * gap:
        return None
    da, db = _dist(a, c)/gap, _dist(c, b)/gap
    if not .23 < min(da, db) or max(da, db) > .92:
        return None
    steps = [frames[j].step for j in range(middle-r+1, middle+r+1)]
    if max(steps) > .55 * gap or max(steps) > .44 * sum(steps):
        return None
    q = max(1, round(r/2))
    sample = (a, frames[middle-q].image, c, frames[middle+q].image, b)
    fit = _fit(sample, gap)
    if fit is None:
        return None
    method, error, coverage = fit
    if method == "two_region_sequence":
        # Sweeping illumination and animated shadows can also leave two
        # regions. Require a narrow, localized moving front for a change
        # almost entirely explained by a one-way luminance field.
        change = b - a
        magnitude = max(1., float(np.abs(change).mean()))
        chromatic = float(np.abs(change-change.mean(axis=2, keepdims=True)).mean())
        if abs(float(change.mean())) > .84*magnitude and chromatic < .16*magnitude:
            sharp = informative = 0
            for j in range(middle-r+1,middle+r+1):
                diff = cv2.absdiff(frames[j-1].gray,frames[j].gray)
                mean = cv2.mean(diff)[0]
                if mean > 1:
                    informative += 1
                    sharp += max(cv2.reduce(diff,axis,cv2.REDUCE_AVG,dtype=cv2.CV_32F).max()
                                 for axis in (0,1)) > 4*mean
            if not informative or 2*sharp < informative:
                return None
    if method == "coherent_blend" and gap < 45 and motion_explains(first.gray,last.gray):
        return None
    if method == "coherent_blend" and blend_veto(first.gray,center.gray,last.gray,error):
        return None
    if flank + error > .36:
        return None
    if continuity.blend_veto(frames,middle,r,method):
        return None
    score = .68 + .16 * (1 - min(1., (flank + error)/.28)) + .12 * (1 - abs(da-db))
    return {"frame":center.index, "type":"gradual","score":round(score,4),
            "reasons":["stable_flanks", method],
            "evidence":{"start_frame":first.index,"end_frame":last.index,
                        "elapsed_ms":round(duration_ms,3), "fit_error":round(error,4),
                        "flank_ratio":round(flank,4), "endpoint_rms":round(gap,4),
                        "changed_fraction":round(coverage,4)}}


def _overlap(a, b):
    x, y = a["evidence"], b["evidence"]
    gap = max(x["start_frame"], y["start_frame"]) - min(x["end_frame"], y["end_frame"])
    smaller = min(i["end_frame"] - i["start_frame"] for i in (x, y))
    return gap <= smaller * .35


class TemporalScanner:
    """A bounded second channel, independent of adjacent-frame cut proposals."""
    def __init__(self):
        self.buffer = deque(maxlen=2*_HEAD+1)
        self.last_sample = None
        self.bucket = None
        self.last_center = -1
        self.candidates = []
        self.inspected = 0

    def _evaluate(self, pos):
        rows = self.buffer
        mid = rows[pos]
        if mid.index <= self.last_center:
            return
        self.last_center = mid.index
        if max(mid.step, rows[pos+1].step, rows[pos-1].step) < .75:
            return
        candidates = (_proposal(rows, pos, r) for r in _RADII)
        best = max((item for item in candidates if item), key=lambda x:x["score"], default=None)
        self.inspected += 1
        if not best:
            return
        if self.candidates and _overlap(self.candidates[-1], best):
            if best["score"] > self.candidates[-1]["score"]:
                self.candidates[-1] = best
        else:
            self.candidates.append(best)

    def add(self, frame, ms, image):
        # All frames still go to the original instantaneous branch. This sparse
        # path uses actual timestamps for its horizon even on VFR sources.
        # Align on the original clock, not the first decoded frame of a chunk.
        # A 1 ms offset tolerates container tick quantisation at 30/60 fps.
        bucket = sample_bucket(ms)
        if bucket == self.bucket:
            return
        self.bucket = bucket
        thumb = cv2.resize(image, _SHAPE, interpolation=cv2.INTER_AREA).astype(np.float32)
        step = _dist(self.last_sample.image, thumb) if self.last_sample else 0.
        gray = cv2.cvtColor(cv2.resize(image, (96,64), interpolation=cv2.INTER_AREA),
                            cv2.COLOR_BGR2GRAY)
        self.last_sample = _Sample(frame, ms, thumb, step, gray)
        self.buffer.append(self.last_sample)
        if len(self.buffer) >= _HEAD + 4:
            self._evaluate(len(self.buffer)-_HEAD-1)

    def finish(self):
        for pos in range(max(3,len(self.buffer)-_HEAD), len(self.buffer)-3):
            self._evaluate(pos)
        return self.candidates


def supplement(boundaries, candidates):
    """Add independent support for gradual changes without erasing a hard cut.

    Any existing point within the proposed window owns that time. Windows
    touching an existing ramp also belong to that original ramp.
    """
    if not candidates:
        return boundaries
    points = [row["frame"] for row in boundaries]
    ramps = [row for row in boundaries if row["type"] == "gradual"]
    ramp_points = [row["frame"] for row in ramps]
    added = []
    for candidate in candidates:
        support = candidate["evidence"]
        left, right = support["start_frame"], support["end_frame"]
        if bisect_right(points, right) != bisect_left(points, left):
            continue
        k = bisect_left(ramp_points, candidate["frame"])
        if any(_overlap(r, candidate) for r in ramps[max(k-1,0):k+1]):
            continue
        added.append(candidate)
    return sorted([*boundaries, *added], key=lambda r: r["frame"])
