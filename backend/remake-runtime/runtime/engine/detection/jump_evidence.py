"""Localized discontinuity evidence on a measured frame window.

Copyright 2026 JuneYaooo. SPDX-License-Identifier: Apache-2.0
Source and notices in licenses/new-rea/{jump-source.json,LICENSE,NOTICE}.
Original revision fc2879f92e7392311aa312bbba2fe5c1a7c30362.
Changes: extracted constants, _returns and _jump_cut unchanged from shots.py.
The local FrameTrack and bounded_jump adapters use WSYH frame data only.
"""
from __future__ import annotations

from typing import NamedTuple
import numpy as np
import cv2


class FrameTrack(NamedTuple):
    n: int
    thumbs: list[np.ndarray]
    changed: np.ndarray
    pix_diff: np.ndarray


JUMP_MIN_CHANGED, JUMP_RATIO, JUMP_QUIET, JUMP_MIN_RETURN = 0.17, 2.5, 2, 0.7


def _returns(thumbs: list[np.ndarray], i: int, span: int = 4) -> float:
    """How far the picture stays away after frame i, relative to the jump into frame i: ~1 for a cut
    (the new shot never looks like the old one), well below 1 when a flash or strobe fades back. The
    reference is any of the three frames before i, so the second frame of a two-frame flash also counts."""
    n = len(thumbs)
    if i < 1 or i + 1 >= n:
        return 1.0
    cur = thumbs[i].astype(np.float32)
    first = float(np.abs(cur - thumbs[i - 1].astype(np.float32)).mean()) + 1e-6
    best = float("inf")
    for j in range(max(0, i - 3), i):
        a = thumbs[j].astype(np.float32)
        jump = float(np.abs(cur - a).mean()) + 1e-6
        if jump < 0.2 * first:
            continue  # frame j already looks like frame i: not a reference for "before"
        later = min(float(np.abs(thumbs[k].astype(np.float32) - a).mean()) for k in range(i + 1, min(n, i + 1 + span)))
        best = min(best, later / jump)
    return best if best != float("inf") else 1.0


def _jump_cut(track: FrameTrack, i: int) -> bool:
    """Same camera, same background, the subject's position jumps: a talking-head jump cut or a punch-in.
    Too little of the frame changes for the cut rules above, but the change happens in one frame while the
    frames on both sides are steady, and nothing similar happens just before or after (frame-skipped
    'staccato' motion jumps every second frame)."""
    n = track.n
    if i < 4 or i + 4 > n:
        return False
    c, d = track.changed, track.pix_diff
    if c[i] < JUMP_MIN_CHANGED:
        return False
    side_c = max(float(np.median(c[max(0, i - 6):i])), float(np.median(c[i + 1:i + 7])))
    side_d = max(float(np.median(d[max(0, i - 6):i])), float(np.median(d[i + 1:i + 7])))
    if c[i] < JUMP_RATIO * (side_c + 0.02) or d[i] < 2.0 * (side_d + 0.004):
        return False
    near = np.concatenate([c[i - JUMP_QUIET:i], c[i + 1:i + 1 + JUMP_QUIET]])
    if float(near.max()) > 0.5 * float(c[i]):
        return False
    return _returns(track.thumbs, i) >= JUMP_MIN_RETURN


def bounded_jump(i, pictures, changes):
    """Audit a motion veto on a limited, steady, timed neighborhood."""
    if i-7 not in pictures or i+6 not in pictures:
        return False
    before, after = pictures[i-1], pictures[i]
    delta = changes[i]
    if not (.16 < delta.energy < .58 and delta.area >= .25 and delta.spread >= .50
            and delta.edge > .12 and abs(delta.brightness) < .45 * delta.pixel):
        return False
    if not 0 < after.ms-before.ms <= 100:
        return False
    # Exclude a stuttering pan: two quiet duplicates beside a step are
    # insufficient when other nontrivial displacements persist nearby.
    if any(changes[j].energy > .30 * delta.energy
           for j in range(i-6,i+7) if j != i):
        return False
    thumbs = [cv2.cvtColor(pictures[j].bgr, cv2.COLOR_BGR2GRAY) for j in range(i-7,i+7)]
    if any(x.shape != thumbs[0].shape for x in thumbs):
        return False
    changed, distances = [0.], [0.]
    for left, right in zip(thumbs,thumbs[1:]):
        diff = cv2.absdiff(left,right)
        cutoff = max(6., .35 * min(float(left.std()), float(right.std())))
        changed.append(float((diff > cutoff).mean()))
        distances.append(float(diff.mean()) / 255)
    return _jump_cut(FrameTrack(len(thumbs),thumbs,np.array(changed),np.array(distances)),7)
