"""Streaming keyframe features and shot-local ranking in presentation order.

The owner supplies a new file name and manages its lifetime. A successful
finish seals the file for arbitrary [start, end) queries and read-only reuse.
Only the previous small luma image is kept while ingesting frames.
"""

from __future__ import annotations

import math
import operator
import os
import struct
from dataclasses import dataclass

import cv2
import numpy as np


_MAGIC = b"KFRAME01"
_HEADER = struct.Struct("<8sqq")  # magic, first global frame, number of records
_PACK = struct.Struct("<d6f48s")
_DTYPE = np.dtype([
    ("ms", "<f8"), ("sharpness", "<f4"), ("luma", "<f4"),
    ("contrast", "<f4"), ("dark", "<f4"), ("bright", "<f4"),
    ("motion", "<f4"), ("tiles", "u1", (48,)),
])
assert _PACK.size == _DTYPE.itemsize
_BLOCK = 2048
_PROBES = 129


def _features(image: np.ndarray, previous: np.ndarray | None):
    if (not isinstance(image, np.ndarray) or image.dtype != np.uint8
            or image.ndim != 3 or image.shape[2] != 3 or not image.size):
        raise ValueError("expected a nonempty uint8 BGR frame")
    if max(image.shape[:2]) > 384:
        raise ValueError("keyframe input must be scaled to a maximum side of 384")
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    mean, deviation = cv2.meanStdDev(gray)
    # Laplacian deviation measures high-frequency detail. Keep the native
    # analysis scale so that downsampling does not hide defocus.
    _, edges = cv2.meanStdDev(cv2.Laplacian(gray, cv2.CV_16S))
    dark = np.count_nonzero(gray <= 8) / gray.size
    bright = np.count_nonzero(gray >= 247) / gray.size
    small = cv2.resize(gray, (48, 32), interpolation=cv2.INTER_AREA)
    motion = 0.0 if previous is None else cv2.mean(cv2.absdiff(small, previous))[0]
    tiles = cv2.resize(image, (4, 4), interpolation=cv2.INTER_AREA)
    return small, (edges.item(), mean.item(), deviation.item(), dark, bright,
                   motion, tiles.tobytes())


def _blank_fields(rows):
    flat = rows["contrast"] <= 4
    black = (rows["dark"] >= .98) | ((rows["luma"] <= 18) & flat)
    white = (rows["bright"] >= .98) | ((rows["luma"] >= 235) & flat)
    return black, white


@dataclass(frozen=True)
class _Reference:
    tiles: np.ndarray
    luma: float
    contrast: float
    sharpness: float
    distance: float
    outlier: float

    @classmethod
    def estimate(cls, probes):
        # Even a long fade to black should not make the one visible subject
        # look like an outlier. The all-blank case still needs a fallback.
        black, white = _blank_fields(probes)
        visible = ~(black | white)
        if visible.any() and not visible.all():
            probes = probes[visible]
        tiles = np.median(probes["tiles"], axis=0)
        distances = np.abs(probes["tiles"] - tiles).mean(axis=1)
        typical = float(np.median(distances))
        mad = float(np.median(np.abs(distances - typical)))
        return cls(tiles, float(np.median(probes["luma"])),
                   float(np.median(probes["contrast"])),
                   float(np.percentile(probes["sharpness"], 75)),
                   typical, max(24.0, typical + 4 * mad + 8))


def _score(rows, motion, ref):
    detail = rows["sharpness"].astype(np.float64)
    luma = rows["luma"].astype(np.float64)
    contrast = rows["contrast"]
    distance = np.abs(rows["tiles"] - ref.tiles).mean(axis=1)
    clipping = np.maximum(rows["dark"], rows["bright"])
    exposure = (1 - .65 * np.clip((np.abs(luma - 127.5) - 80) / 47.5, 0, 1)
                - .35 * np.clip((clipping - .35) / .65, 0, 1))
    # The floor keeps mostly defocused shots from assigning full clarity to
    # a blurred frame. Cap the reward for extreme high-frequency detail.
    clarity = (.65 * np.minimum(detail / max(ref.sharpness, 16), 1)
               + .35 * detail / (detail + 16))
    stability = 1 / (1 + motion / 16)
    similarity = 1 / (1 + distance / max(16, 1.5 * ref.distance))
    score = .35 * clarity + .20 * exposure + .15 * stability + .30 * similarity

    outlier = distance > ref.outlier
    lost_detail = (ref.sharpness >= 4) & (detail < .18 * ref.sharpness)
    lost_contrast = (ref.contrast >= 8) & (contrast < .25 * ref.contrast)
    black, white = _blank_fields(rows)
    flags = {
        "black": black, "white": white,
        "flash": outlier & (luma > ref.luma + 40),
        "occlusion": (outlier & (luma < ref.luma - 40)) | (lost_detail & lost_contrast),
        "blur": lost_detail,
        "content_outlier": outlier,
    }
    metrics = {"score": score, "sharpness": detail, "clarity": clarity,
               "exposure": exposure, "stability": stability,
               "content_similarity": similarity, "luma": luma, "motion": motion}
    return metrics, flags


class _Timeline:
    """Find the nearest displayed frames, including across block boundaries."""

    def __init__(self, start, begin_ms, end_ms, interval):
        self.origin = begin_ms
        span = end_ms - begin_ms
        self.midpoint = begin_ms + span / 2
        # Millisecond timestamps lose precision far into a recording. Bound
        # tie tolerance by the input precision, not a fixed decimal rounding.
        self.tolerance = 4 * max(math.ulp(t) for t in (begin_ms, end_ms, span))
        self.middle = start
        self.error = math.inf
        self.interval = interval
        self.previous = (start, begin_ms)
        self.samples = []
        self.tick = 1
        self.limit = math.ceil((span - self.tolerance) / interval) - 1 if interval else 0

    def nearest(self, errors):
        return int(np.argmax(errors <= errors.min() + self.tolerance))

    def add(self, offset, times):
        errors = np.abs(times - self.midpoint)
        i = self.nearest(errors)
        if errors[i] + self.tolerance < self.error:
            self.middle = offset + i
            self.error = errors[i]
        if self.tick <= self.limit:
            self._sample(offset, times)
        return errors

    def _sample(self, offset, times):
        # A large VFR gap may cross many sampling ticks. Only the two real
        # frames bordering it can be selected, so never expand all those ticks.
        previous, before = self.previous
        for i, stamp in enumerate(times):
            if stamp == before:
                continue  # preserve earliest frame among identical timestamps
            elapsed = stamp - self.origin + self.tolerance
            crossed = min(self.limit, math.floor(elapsed / self.interval))
            if crossed >= self.tick:
                half = (before - self.origin) + (stamp - before) / 2 + self.tolerance
                if self.tick * self.interval <= half:
                    self.samples.append(previous)
                if crossed * self.interval > half:
                    self.samples.append(offset + i)
                self.tick = crossed + 1
            previous, before = offset + i, stamp
        self.previous = previous, before

    def extra(self, roles):
        if self.tick <= self.limit:
            self.samples.append(self.previous[0])
        return [n for n in dict.fromkeys(self.samples) if n not in roles]


class KeyframeBank:
    """Append contiguous global frames, then rank any contained shot.

    The cache stores a 24-byte header and 80 bytes per frame. Selections hold
    at most one block plus bounded reference probes and the requested samples.
    open_existing() never modifies an existing cache.
    """

    def __init__(self, path: str | os.PathLike, *, read_only=False):
        self._first = self._count = 0
        self._previous = None
        self._last_ms = -math.inf
        self._sealed = read_only
        self._file = open(path, "rb" if read_only else "x+b")
        try:
            if read_only:
                header = self._file.read(_HEADER.size)
                if len(header) != _HEADER.size:
                    raise ValueError("incomplete keyframe header")
                magic, self._first, self._count = _HEADER.unpack(header)
                size = self._file.seek(0, os.SEEK_END)
                if (magic != _MAGIC or self._first < 0 or self._count < 0
                        or size != _HEADER.size + self._count * _PACK.size):
                    raise ValueError("invalid or incomplete keyframe cache")
            else:
                self._file.write(bytes(_HEADER.size))
        except BaseException:
            self._file.close()
            raise

    @classmethod
    def open_existing(cls, path: str | os.PathLike) -> KeyframeBank:
        return cls(path, read_only=True)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        try:
            if exc_type is None:
                self.finish()
        finally:
            self.close()

    def close(self):
        self._file.close()
        self._previous = None

    def add(self, frame_no: int, source_ms: float, image_bgr: np.ndarray):
        if self._sealed:
            raise RuntimeError("keyframe cache has already been sealed")
        frame_no = operator.index(frame_no)
        source_ms = float(source_ms)
        if frame_no < 0 or (self._count and frame_no != self._first + self._count):
            raise ValueError("frame numbers must be nonnegative and contiguous")
        if not math.isfinite(source_ms) or source_ms < self._last_ms:
            raise ValueError("timestamps must be finite and nondecreasing")
        small, values = _features(image_bgr, self._previous)
        self._file.write(_PACK.pack(source_ms, *values))
        if not self._count:
            self._first = frame_no
        self._count += 1
        self._last_ms = source_ms
        self._previous = small

    def finish(self):
        if not self._sealed:
            self._file.seek(0)
            self._file.write(_HEADER.pack(_MAGIC, self._first, self._count))
            self._file.flush()
            self._previous = None
            self._sealed = True

    def _read(self, start, count):
        self._file.seek(_HEADER.size + (start - self._first) * _PACK.size)
        return np.frombuffer(self._file.read(count * _PACK.size), _DTYPE, count=count)

    def opening(self, end: int, end_ms: float, *, following_cut: bool):
        """Surface a possible embedded title card. Never suppress the shot."""
        if not self._sealed or not self._first < end <= self._first + self._count:
            raise ValueError("opening must refer to a complete first interval")
        if self._first:
            return {"status": "out_of_selection"}
        if not following_cut:
            return {"status": "undetermined", "reason": "no_following_hard_cut"}
        probe, _ = self._shot(self._first, end)
        elapsed = end_ms - float(probe["ms"][0])
        black, white = _blank_fields(probe)
        motion = float(np.percentile(probe["motion"][1:], 90)) if len(probe) > 1 else None
        texture = float(np.median(probe["contrast"]))
        if elapsed > 6000:
            status, reason = "undetermined", "extended_opening"
        elif (black | white).mean() > .8:
            status, reason = "undetermined", "blank_opening"
        elif motion is None:
            status, reason = "undetermined", "one_frame_opening"
        elif motion <= 1.8 and texture >= 6:
            status, reason = "possible_cover", "short_still_before_hard_cut"
        else:
            status, reason = "undetermined", "no_static_card_evidence"
        return {"status": status, "reason": reason, "duration_ms": round(elapsed, 6),
                "contrast": round(texture, 4), "motion_p90": None if motion is None else round(motion, 4)}

    def _shot(self, start, end):
        length = end - start
        if length <= _BLOCK:
            rows = self._read(start, length)
            return rows, ((start, rows),)
        # The endpoints double as the timestamps for the query. Each block
        # carries one lookahead record for measuring two-sided stability.
        probes = np.empty(_PROBES, _DTYPE)
        for i in range(_PROBES):
            probes[i] = self._read(start + (length - 1) * i // (_PROBES - 1), 1)[0]
        blocks = ((s, self._read(s, min(end - s, _BLOCK + 1)))
                  for s in range(start, end, _BLOCK))
        return probes, blocks

    def select(self, start: int, end: int, end_ms: float, *, sample_ms: int = 5000,
               exact_middle: int | None = None) -> dict:
        """Rank [start, end); end_ms is the exclusive end in source time.

        Supplementary samples follow start_time + k * sample_ms, with role
        duplicates removed. Pass zero to disable supplementary sampling.
        """
        if not self._sealed:
            raise RuntimeError("call finish before selecting keyframes")
        start, end, sample_ms = map(operator.index, (start, end, sample_ms))
        if not self._first <= start < end <= self._first + self._count:
            raise ValueError("empty or out-of-range keyframe interval")
        if sample_ms < 0:
            raise ValueError("sample_ms must be nonnegative")
        probes, blocks = self._shot(start, end)
        end_ms = float(end_ms)
        if not math.isfinite(end_ms) or end_ms < probes["ms"][-1]:
            raise ValueError("end_ms precedes the last frame or is nonfinite")
        timeline = _Timeline(start, float(probes["ms"][0]), end_ms, sample_ms)
        ref = _Reference.estimate(probes)
        best_rank = -math.inf
        best_error = math.inf
        rejected = 0
        counts = {}
        for offset, block in blocks:
            rows = block[:_BLOCK]
            errors = timeline.add(offset, rows["ms"])
            # The first stored delta may come from a different shot. Likewise
            # the final frame has no following neighbor in this query.
            motion = rows["motion"].astype(np.float64)
            if offset == start:
                motion[0] = 0
            following = block["motion"][1:]
            motion[:len(following)] += following
            motion *= .5
            if offset == start:
                motion[0] *= 2
            if offset + len(rows) == end:
                motion[-1] *= 2
            metrics, flags = _score(rows, motion, ref)
            for name, mask in flags.items():
                counts[name] = counts.get(name, 0) + int(np.count_nonzero(mask))
            bad = np.logical_or.reduce(list(flags.values()))
            rejected += int(np.count_nonzero(bad))
            # Every acceptable frame outranks every flagged one. Retain a
            # deterministic best effort even if the entire shot is unusable.
            rank = metrics["score"] - 2 * bad - 2 * (flags["black"] | flags["white"])
            tied = np.flatnonzero(rank == rank.max())
            i = int(tied[timeline.nearest(errors[tied])])
            if (rank[i] > best_rank
                    or (rank[i] == best_rank and errors[i] + timeline.tolerance < best_error)):
                best_rank = rank[i]
                best_error = errors[i]
                representative = offset + i
                quality = {name: round(float(v[i]), 6) for name, v in metrics.items()}
                quality["bad_flags"] = [k for k, v in flags.items() if v[i]]
        quality["excluded_frames"] = rejected
        quality["flag_counts"] = counts
        quality["fallback"] = rejected == end - start
        if exact_middle is not None and (type(exact_middle) is not int or not start <= exact_middle < end):
            raise ValueError("exact middle must belong to this shot")
        middle = timeline.middle if exact_middle is None else exact_middle
        roles = {"first": start, "middle": middle, "last": end - 1,
                 "representative": representative}
        return {**roles, "samples": timeline.extra(set(roles.values())), "quality": quality}
