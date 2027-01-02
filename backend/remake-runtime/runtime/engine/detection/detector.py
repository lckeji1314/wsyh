"""Delayed, bounded decisions over a forward-only stream of decoded frames."""

from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Iterable
from math import isfinite
from operator import index, itemgetter
from statistics import median

import numpy as np

from .features import Change, Picture, describe, difference
from .gradual import (MAX_RADIUS, merge, proposal, short_mix, fade_to_hold,
                      dark_hold_frame, protected_cut, finish_event, plateau_path)
from .illumination import consistent_gain
from .photometric import block_diff
from .front import FrontScanner
from .moving_overlay import graphic_or_reflection, mixed_frame
from .soft_edits import propose as phase_mix
from .jump_evidence import bounded_jump
from .motion_review import veto
from .dark_edits import propose as dark_detail
from .late_gradient import propose as geometric_replacement
from .settled import propose as settled_replacement
from .detail_change import propose as detail_replacement
from .faint_slate import propose as faint_slate
from .insert_review import inset_return
from . import (continuity, extended_gradients, layered_transition,
               lighting_returns, page_evidence, whip_pair, zoom_track)
from . import active_region, uniform_kernel, palette, relighting, scale_run
from . import lowlight, light_flare, card_gap, soft_gradual, trims, plate, drift


# The event merger only needs the transition detector's neighborhood. Exposure
# recovery, however, must cover the same elapsed time at 24, 60 and 240 fps.
_RADIUS = MAX_RADIUS + 2
_BASELINE = 8
_FLASH_MS = 330.0
_FLASH_FRAMES = 80  # defensive upper bound including the 240 fps stress case
_CONTEXT = max(_RADIUS, _FLASH_FRAMES + 1)


def _baseline(changes: dict[int, Change], i: int) -> tuple[float, float]:
    values = [changes[j].energy for j in range(i - _BASELINE, i + _BASELINE + 1)
              if i != j and j in changes]
    if not values:
        return 0.0, 0.0
    base = median(values)
    # Repeated frames can drive both robust statistics to zero inside a pan
    # or dissolve. Estimate its cadence from moderate, distinct steps only.
    # Leave large spikes out, so genuinely short shots keep both boundaries.
    if base < 0.035:
        active = [x for x in values if 0.035 <= x < 0.40]
        if len(active) >= 4:
            values = active
            base = median(values)
    return base, median(abs(x - base) for x in values)


def _static_replacement(i: int, pics: dict[int, Picture],
                        changes: dict[int, Change]) -> str | None:
    """A change confined to the visible content of a nearly static frame."""
    d = changes[i]
    # The static-content test also applies just above the ordinary peak
    # threshold, where a shared layout can still trigger an identity veto.
    if not (0.08 <= d.energy < 0.40 and d.area >= 0.15 and d.spread > 0.30):
        return None
    # Confirm a stable plateau on *both* sides, not one isolated peak in
    # an otherwise moving sequence or a brief overlay that reverts.
    for j in range(i - 8, i + 9):
        if j != i and (j not in changes or changes[j].energy > 0.20 * d.energy):
            return None
    a, b = pics[i - 1], pics[i]
    if (d.edge > 0.5 and d.correlation < 0.4
            and (max(a.level, b.level) < 24 or min(a.level, b.level) > 231)):
        # Check that the replaced detail is the subject of the frame. A
        # changing caption at the lower margin has no central edge support.
        if all(p.edges >= 40 and np.count_nonzero(p.contour[16:48, 18:78]) > 0.35 * p.edges
               for p in (a, b)):
            return "sparse_replacement"
    if (d.area >= 0.25 and d.spread >= 0.75 and d.pixel >= 11 and d.block >= 6
            and d.correlation < 0.94 and d.edge > 0.06):
        # A fixed layout may retain its frame and axes while the content
        # changes throughout. Demand evidence in all four quadrants.
        raw = np.abs(a.ycc.astype(np.int16) - b.ycc)
        changed = raw[:, :, 0] + 0.75 * (raw[:, :, 1] + raw[:, :, 2]) >= 18
        if all(q.mean() > 0.055 for row in np.vsplit(changed, 2) for q in np.hsplit(row, 2)):
            return "distributed_replacement"
    # Check whether a coherent colored region persists despite local shifts.
    # Captions generally change a sparse subset or are nearly achromatic.
    if d.area >= .35 and d.spread >= .5 and d.color >= .17 and d.chroma > 6:
        blocks = block_diff(a.ycc[:, :, 0], b.ycc[:, :, 0])
        mask = blocks >= 15
        if (mask.mean() >= .20 and max(mask.mean(axis=1)) > .83
                and d.edge > .06 and abs(d.brightness) < .70 * d.pixel):
            return "persistent_region_replacement"
    return None


def _motion_tail(i: int, pics: dict[int, Picture], changes: dict[int, Change]) -> bool:
    """Recognize a brief loss of detail at the end of accelerating motion."""
    a, b = pics[i - 1], pics[i]
    if b.blank or b.contrast >= 0.25 * a.contrast or b.edges >= 0.10 * a.edges:
        return False
    moving = [changes[j] for j in range(i - _BASELINE, i) if j in changes
              and changes[j].pixel > 6 and changes[j].edge > 0.30]
    if len(moving) < 3 or moving[-1].pixel <= moving[0].pixel:
        return False
    # Require a stronger, competing boundary as soon as detail reappears.
    for j in range(i + 1, i + 5):
        if j not in pics or not 0 <= pics[j].ms - b.ms <= 150:
            break
        if pics[j].contrast > 0.5 * a.contrast:
            return changes[j].energy > 1.5 * changes[i].energy
    return False


def _exposure(d: Change) -> bool:
    # After affine exposure, even a large brightness shift preserves the
    # normalized structure. A uniform slide has no such structural evidence.
    shift = abs(d.brightness)
    # A common layout can preserve most contours across a genuine cut.
    # When colour changes as much as luminance, require the intensities
    # inside the contours to remain strongly correlated as well.
    preserved = d.edge < 0.10 and d.correlation > 0.94
    return (shift > 6 and shift > 0.45 * d.pixel and d.correlation > 0.87
            and (d.chroma < shift * 0.85 or preserved) and d.edge < 0.5)


def _clipped(a: Picture, b: Picture) -> bool:
    # For an overdriven sensor, estimate the offset on surviving channel
    # samples and test the predicted saturation on *all* samples.
    if a.bgr.shape != b.bgr.shape:
        return False
    for source, target in ((a, b), (b, a)):
        if not (target.level < 42 or target.level > 213):
            continue
        valid = (target.bgr > 8) & (target.bgr < 247)
        if valid.mean() < 0.025:
            continue
        delta = target.bgr.astype(np.int16) - source.bgr
        offset = int(np.median(delta[valid]))
        predicted = np.clip(source.bgr.astype(np.int16) + offset, 0, 255)
        if abs(offset) > 20 and np.abs(target.bgr - predicted).mean() < 6:
            return True
    return False


def _blank_pulse(pics: dict[int, Picture], i: int) -> tuple[str, int, int] | None:
    """Both arms of a pulse see the same endpoints, even across a chunk seam."""
    enter = i
    while (enter - 1 in pics and pics[enter - 1].blank and i - enter < _FLASH_FRAMES
           and pics[i].ms - pics[enter - 1].ms <= _FLASH_MS):
        enter -= 1
    exit_ = i
    while (exit_ in pics and pics[exit_].blank and exit_ - enter <= _FLASH_FRAMES
           and pics[exit_].ms - pics[enter].ms <= _FLASH_MS):
        exit_ += 1
    if exit_ - enter > _FLASH_FRAMES or enter - 1 not in pics or exit_ not in pics:
        return None
    before, after = pics[enter - 1], pics[exit_]
    if (before.blank or after.blank
            or not 0 <= after.ms - pics[enter].ms <= _FLASH_MS):
        return None
    gap = difference(before, after)
    if (gap.energy < 0.30 or (gap.energy < 0.58 and gap.color < 0.13 and gap.edge < 0.55)
            or (gap.correlation > 0.42 and gap.edge < 0.33)
            or (gap.correlation > 0.58 and gap.edge < 0.48) or _exposure(gap)):
        return "flash", enter, exit_
    # The first dark picture can already contain the new scene's linework.
    # Require it to persist after recovery, unlike a fixed channel logo.
    first = pics[enter]
    if first.edges >= 120 and exit_-enter >= 3:
        retained = np.count_nonzero(first.contour & after.nearby) / first.edges
        inherited = np.count_nonzero(first.contour & before.nearby) / first.edges
        if retained > .82 and inherited < .55 and gap.energy > .30:
            return ("bridge" if i == enter else "defer"), enter, exit_
    # The exact cut is unobservable inside a flash. Bound its localization
    # error by choosing the median possible index and reporting the interval.
    return ("bridge" if i == (enter + exit_) // 2 else "defer"), enter, exit_


def _insert(pics: dict[int, Picture], i: int) -> str | None:
    """Tag the two independent edges of a one-frame return, without a dead zone."""
    for center, tag in ((i, "insert_start"), (i - 1, "insert_end")):
        if center - 1 not in pics or center + 1 not in pics:
            continue
        left, middle, right = pics[center - 1], pics[center], pics[center + 1]
        if middle.blank or left.blank or right.blank:
            continue
        restored = difference(left, right)
        if restored.energy > 0.20:
            continue
        arm = difference(left, middle)
        if arm.energy < max(0.17, restored.energy * 2.25):
            continue
        if _exposure(arm) or (abs(arm.brightness) > 0.53 * arm.pixel
                              and arm.correlation > 0.65 and arm.edge < 0.43):
            return "flash"
        return tag
    return None


def _abrupt_reframe(i, motion, pics, changes):
    """Separate a stationary-to-stationary framing jump from a sustained pan."""
    if motion["method"] != "similarity" or motion["inliers"] < 20:
        return False
    if ((max(abs(motion["shift_x"]), abs(motion["shift_y"])) < .055
         and abs(motion["scale"]-1) < .105) or motion["overlap"] < .62):
        return False
    if not 0 < pics[i].ms-pics[i-1].ms <= 90:
        return False
    peak = changes[i].energy
    # Require stable flanks in source time, including at least one fully
    # settled side. An oscillation or a translation that keeps going fails.
    sides = []
    for direction in (-1,1):
        values = []
        for step in range(1,42):
            j = i + direction*step
            if j not in changes or j not in pics or abs(pics[j].ms-pics[i].ms) > 205:
                break
            values.append(changes[j].energy)
        if len(values) < 3 or max(values) > .24*peak:
            return False
        sides.append(median(values))
    return min(sides) < .04*peak and max(sides) < .15*peak


def _hard(i: int, pics: dict[int, Picture], changes: dict[int, Change],
          mode: str, counts: Counter) -> dict | None:
    a, b = pics[i - 1], pics[i]
    d = changes[i]
    pulse = None
    if a.blank or b.blank:
        window = _blank_pulse(pics, i)
        if window:
            pulse, enter, exit_ = window
            if pulse != "bridge":
                if d.energy >= 0.14:
                    counts["flash_vetoes" if pulse == "flash" else "blank_merges"] += 1
                return None
            a, b = pics[enter - 1], pics[exit_]
            d = difference(a, b)
    static = _static_replacement(i, pics, changes) if not pulse else None
    if d.energy < 0.14 and not static:
        return None
    if _exposure(d) or (abs(d.brightness) > 32 and _clipped(a, b)):
        counts["exposure_vetoes"] += 1
        return None
    if not static and (d.overlay or d.area < 0.20):
        counts["overlay_vetoes"] += 1
        return None
    base, mad = _baseline(changes, i)
    threshold = max(0.20, min(0.64, 1.72 * base + 1.65 * mad + 0.055))
    # A broad peak with a nearly unchanged palette is common during a
    # whip pan. Only use the dense-cut ceiling with independent color evidence.
    if d.color < 0.14 and base > 0.33:
        threshold = max(threshold, 1.45 * base + 1.1 * mad)
    if (d.energy < threshold and pulse != "bridge" and not static
            and not any(j in changes and changes[j].energy >= 0.17 for j in (i - 1, i + 1))):
        return None
    insert = _insert(pics, i) if not pulse else None
    if insert == "flash":
        counts["flash_vetoes"] += 1
        return None
    if d.energy < threshold and not insert and pulse != "bridge" and not static:
        return None
    if d.color < 0.085 and d.edge < 0.27 and d.correlation > 0.64 and not insert and not static:
        return None
    if not static and (d.pixel < 11 or (d.block < 6 and d.edge < 0.35)):
        return None
    if mode == "d2" and not static and d.correlation > .45 and abs(d.brightness) > 8:
        if consistent_gain(a.bgr, b.bgr):
            counts["gain_vetoes"] += 1
            return None
    if not insert and not pulse:
        # A delayed chroma update just after a large jump can have nearly
        # identical luma structure. Do not collapse a two-sided insert.
        if (d.correlation > 0.97 and d.chroma > d.pixel
                and any(j in changes and changes[j].energy > 2 * d.energy
                        for j in range(i - 4, i))):
            counts["chroma_vetoes"] += 1
            return None
        if _motion_tail(i, pics, changes):
            counts["blur_vetoes"] += 1
            return None
    if mode=="d2" and not (static or insert or pulse):
        dynamic = graphic_or_reflection(i,pics,changes,d)
        if dynamic:
            counts[dynamic+"_vetoes"] += 1
            return None
    evidence = d.evidence()
    reasons = ["abrupt_change"]
    if static:
        reasons.append(static)
    if insert:
        reasons.append(insert)
    if pulse == "bridge":
        reasons.append("blank_bridge")
        evidence["uncertain_frames"] = [enter, exit_ + 1]
    if d.color < 0.10:
        reasons.append("spatial_rearrangement")
    if mode == "d2" and a.bgr.shape == b.bgr.shape and (d.color < 0.34 or d.energy < 0.59 or base > 0.20):
        from .motion_guard import assess_motion

        movement = assess_motion(a.bgr, b.bgr)
        counts["motion_checks"] += 1
        if (movement["reliable"] and movement["continuity"] >= 0.72
                and not (static and movement["method"] == "identity")):
            inset = inset_return(i, insert, pics)
            if inset:
                evidence["inset"] = inset
                reasons.append("possible_inset_return")
            elif _abrupt_reframe(i, movement, pics, changes):
                reasons.append("isolated_geometric_jump")
            elif mixed_frame(i,pics,changes):
                reasons.append("mixed_frame_change")
            elif bounded_jump(i, pics, changes):
                reasons.append("local_jump")
            else:
                counts["motion_vetoes"] += 1
                return None
        evidence["motion"] = movement
    evidence.update({"baseline": round(base, 4), "mad": round(mad, 4),
                     "threshold": round(threshold, 4)})
    strength = min(1.0, 0.48 + 0.34 * d.energy + 0.20 * max(0.0, d.energy - threshold)
                   + 0.08 * d.area)
    if pulse == "bridge":
        strength = min(strength, 0.78)
    if "isolated_geometric_jump" in reasons:
        strength = min(strength, .68)
    if "possible_inset_return" in reasons:
        strength = min(strength, .59)
    return {"frame": i, "type": "hard", "score": round(strength, 4),
            "evidence": evidence, "reasons": reasons}


def _consolidate_masks(masks):
    """Retire confirmed masks once no future proposal can compete with them."""
    if not masks:
        return []
    reach = max(m["frame"] - m["evidence"]["start_frame"] for m in masks)
    done, active = [], []
    for proposal in sorted(masks, key=itemgetter("frame")):
        earliest = proposal["frame"] - reach
        while active and active[0]["evidence"]["end_frame"] + 2 < earliest:
            done.append(active.pop(0))
        merge(active, None, proposal)
    return done + active


def _add_unclaimed(result, suggestions):
    """Never let an extra hypothesis split an existing supported change."""
    if not suggestions:
        return result
    spans = []
    for event in result:
        ev, point = event["evidence"], event["frame"]
        a, b = point, point+1
        if event["type"] == "gradual":
            a, b = min(a,ev["start_frame"]), max(b,ev["end_frame"]+1)
        if "uncertain_frames" in ev:
            first, stop = ev["uncertain_frames"]
            a,b = min(a,first),max(b,stop)
        spans.append((a,b))
    starts, stops = [], []
    for a, b in sorted(spans):
        starts.append(a)
        stops.append(max(stops[-1],b) if stops else b)
    available = []
    for event in suggestions:
        ev,point = event["evidence"],event["frame"]
        a,b = ((ev["start_frame"], ev["end_frame"]+1) if event["type"]=="gradual"
               else (point,point+1))
        last = bisect_left(starts,b)-1
        if last < 0 or stops[last] <= a:
            available.append(event)
    return sorted([*result,*available],key=itemgetter("frame"))


class SequenceReview:
    """Sparse measurements owned by the frame at which they were made.

    A provisional hard peak can be supported by a chain of other peaks.
    Shortening that chain at a decoder edge changes the outcome. Collect
    measurements with local context, then reconcile once over the complete
    selection. No image or decoded frame is retained.
    """

    def __init__(self):
        self.light = {}
        self.trim = {}
        self.plate = {}
        self.soft = {}
        self.drift = {}
        self.cards = {}

    def channels(self):
        return self.light, self.trim, self.plate, self.soft, self.drift, self.cards

    def claim(self, partial, core):
        for output, local in zip(self.channels(), partial.channels(), strict=True):
            for frame, observation in local.items():
                if frame in core:
                    if frame in output:
                        raise ValueError("Duplicate review ownership")
                    output[frame] = observation

    def signature(self, center, radius):
        """Check local evidence at exactly the same source seam as the peaks."""
        return tuple(tuple(channel.get(i) for i in range(center-radius, center+radius))
                     for channel in self.channels())

    def inspect(self, i, pics, changes, event):
        for channel, algorithm in ((self.light, light_flare), (self.trim, trims),
                                   (self.plate, plate)):
            hint = algorithm.inspect(i, pics, changes, event)
            if hint:
                channel[i] = hint

    def finish(self, result, counts, source_stop):
        # Process observations in global presentation order. The proposed
        # point itself can fall in a different core from its observation.
        for label, entries in (("soft_gradual", self.soft), ("drift", self.drift),
                               ("card_gap", self.cards)):
            before = len(result)
            suggestions = list(entries.values())
            if entries is not self.cards:
                suggestions = _consolidate_masks(suggestions)
            result = _add_unclaimed(result, suggestions)
            counts[label + "_additions"] = len(result) - before
        before = len(result)
        result = light_flare.reconcile(result, self.light)
        counts["light_flare_duplicates"] = before - len(result)
        if source_stop is not None:
            for hint in self.trim.values():
                if hint["edge"] == "tail":
                    hint["source_stop"] = source_stop
        before = len(result)
        result = trims.reconcile(result, self.trim)
        counts["trims_duplicates"] = before - len(result)
        before = sum(event["type"] == "hard" for event in result)
        result = plate.reconcile(result, self.plate)
        counts["plate_revisions"] = before - sum(event["type"] == "hard" for event in result)
        return result


def detect(frames: Iterable[tuple[int, float, np.ndarray]], *, mode: str = "d2",
           segment_seconds: float = 30.0, temporal: bool = True,
           source_end: bool = True, _deferred: SequenceReview | None = None) -> dict:
    """Locate the first frame of each new shot. Input numbers stay absolute.

    A segment partitions ownership of outputs, never resets the neighborhood.
    The ring and delayed center advance once per input frame.
    Set source_end=False for a cropped stream or unverified final frame.
    The default treats the supplied stream as the entire source.
    """
    if not isinstance(source_end, bool):
        raise ValueError("source_end must be a boolean")
    if mode not in ("d1", "d2"):
        raise ValueError("mode must be d1 or d2")
    if not isfinite(segment_seconds) or segment_seconds < 0:
        raise ValueError("segment_seconds must be finite and nonnegative")
    width = segment_seconds * 1000
    from .temporal import TemporalScanner, supplement
    scanner = TemporalScanner() if mode == "d2" and temporal else None
    fronts = FrontScanner() if scanner is not None else None
    pics: dict[int, Picture] = {}
    changes: dict[int, Change] = {}
    counts = Counter(frames=0, segments=0, motion_checks=0, motion_vetoes=0,
                     flash_vetoes=0, exposure_vetoes=0, overlay_vetoes=0, blank_merges=0,
                     chroma_vetoes=0, blur_vetoes=0)
    warnings: list[str] = []
    result: list[dict] = []
    segment: list[dict] = []
    pending: list[dict] = []
    masks: list[dict] = []
    geometry, extra_cuts = [], []
    extended = []
    regional_hard, regional_gradual = [], []
    reflected = {}
    review = SequenceReview() if _deferred is None else _deferred
    lowlight_window = {}
    exposure = lowlight.AdjacentExposure() if mode == "d2" else None
    late_holds: list[dict] = []
    waiting_hold = None
    origin = 0.0
    bucket = 0
    last = None
    center = None

    def advance(i: int) -> None:
        nonlocal bucket, waiting_hold
        current = bucket
        if width:
            elapsed = pics[i].ms - origin
            if isfinite(elapsed/width):
                current = int(elapsed/width)
            else:
                from fractions import Fraction
                current = (Fraction(pics[i].ms)-Fraction(origin)) // Fraction(width)
        if current > bucket:
            bucket = current
            counts["segments"] += 1
            result.extend(segment)
            segment.clear()
        if exposure is not None and i not in lowlight_window:
            pair = lowlight.observe(i, pics, changes, fine=exposure.clipped)
            # Do not protect a run of ordinary visible images as an
            # insert. Only disambiguate a blank pulse or a one-frame shot.
            if pair and (pair[1]["frame"] == i + 1 or
                         any(pics[j].blank for j in range(i, pair[1]["evidence"]["recovered_frame"]))):
                # The recovered image belongs to the second shot. A brightness
                # change while it becomes visible does not start another shot.
                recovered = pair[-1]["evidence"]["recovered_frame"]
                lowlight_window.update(dict.fromkeys(range(i, recovered + 1)))
                lowlight_window.update((e["frame"], e) for e in pair)
                counts["lowlight_inserts"] += 1
        decision = (lowlight_window.pop(i) if i in lowlight_window
                    else _hard(i, pics, changes, mode, counts))
        if scanner is not None:
            mask = phase_mix(i, pics, changes)
            if mask is not None:
                masks.append(mask)
        ramp = proposal(i, pics, changes, protect_motion=mode == "d2")
        if mode == "d2" and not ramp and decision:
            ramp = plateau_path(pics,decision)
        if mode == "d2" and not ramp and not decision:
            ramp = fade_to_hold(i, pics, changes, allow_pending=last == i + _CONTEXT)
            if ramp and ramp["evidence"]["hold_ms"] is None:
                # Keep only the onset time and scalar evidence, never the frames.
                waiting_hold = (pics[i].ms, ramp)
                ramp = None
        if mode == "d2" and decision and not ramp:
            refined = short_mix(pics, changes, decision)
            if refined:
                ramp = refined
                decision = None
                counts["mixed_peaks"] += 1
        explained = False
        if mode == "d2":
            reason = (veto(i, pics, changes, decision)
                      or lighting_returns.veto(i,pics,changes,decision)
                      or zoom_track.veto(i,pics,changes,decision)
                      or relighting.veto(i,pics,changes,decision)
                      or uniform_kernel.veto(i,pics,changes,decision)
                      or palette.veto(i,pics,changes,decision)
                      or scale_run.trailing(i,pics,changes,decision,pending))
            if reason:
                counts[reason + "_vetoes"] += 1
                explained = True
                decision = None
            reason = veto(i, pics, changes, ramp) or continuity.veto(pics,changes,ramp)
            if reason:
                counts[reason + "_vetoes"] += 1
                explained = True
                ramp = None
            if decision and not ramp:
                ramp = layered_transition.proposal(i,pics,changes,decision)
        if scanner is not None:
            if (whip_pair.eligible(decision) and pending and pending[-1]["frame"]==i-1
                    and whip_pair.eligible(pending[-1])):
                pair = whip_pair.trailing_duplicate(i,pics,changes)
                if pair is not None:
                    reflected[i] = pair
            if decision and decision["frame"] == i:
                review.inspect(i, pics, changes, decision)
            candidate = geometric_replacement(i, pics, changes)
            if candidate is not None:
                geometry.append(candidate)
            candidate = extended_gradients.propose(i,pics,changes)
            if candidate is not None:
                extended.append(candidate)
            candidate = soft_gradual.propose(i,pics,changes)
            if candidate is not None:
                review.soft[i] = candidate
            candidate = drift.propose(i,pics,changes)
            if candidate is not None:
                review.drift[i] = candidate
            candidate = card_gap.propose(i,pics,changes)
            if candidate is not None:
                review.cards[i] = candidate
            if not explained and decision is None and ramp is None:
                candidate = dark_detail(i, pics, changes) or settled_replacement(i, pics, changes)
                if candidate is None and _exposure(changes[i]):
                    candidate = detail_replacement(i,pics,changes)
                if candidate is None:
                    candidate = faint_slate(i,pics,changes)
                if candidate is not None:
                    extra_cuts.append(candidate)
                    hint = plate.inspect(i,pics,changes,candidate)
                    if hint:
                        review.plate[i] = hint
                else:
                    regional = active_region.propose(i,pics,changes)
                    if regional is not None:
                        if regional["type"] == "hard":
                            regional_hard.append(regional)
                        else:
                            regional_gradual.append(regional)
        merge(pending, decision, ramp)
        while pending and pending[0]["frame"] < i - 2 * _RADIUS:
            segment.append(finish_event(pending.pop(0)))
        if exposure is not None:
            exposure.clipped.pop(i, None)
        expired = i - _CONTEXT - 1
        pics.pop(expired, None)
        changes.pop(expired, None)

    for number, ms, image in frames:
        i = index(number)
        ms = float(ms)
        if i < 0 or (last is not None and i != last + 1):
            raise ValueError("expected contiguous nonnegative frame numbers")
        if not isfinite(ms):
            raise ValueError("expected finite source timestamp")
        pics[i] = describe(ms, image)
        if exposure is not None:
            exposure.add(i, image, pics[i])
        if waiting_hold is not None:
            onset, draft = waiting_hold
            if not dark_hold_frame(pics[i]):
                waiting_hold = None
            elif ms - onset >= 500:
                draft["evidence"]["hold_ms"] = round(ms - onset, 3)
                late_holds.append(draft)
                waiting_hold = None
        if scanner is not None:
            scanner.add(i, ms, pics[i].bgr)
        if last is None:
            origin, center = ms, i + 1
            counts["segments"] = 1
        else:
            if ms < pics[last].ms and not warnings:
                warnings.append("non_monotonic_pts")
            changes[i] = difference(pics[last], pics[i])
            if fronts is not None:
                fronts.push(i, pics, changes[i])
        last = i
        counts["frames"] += 1
        if i - center >= _CONTEXT:
            advance(center)
            center += 1
    if last is None:
        raise ValueError("empty frame stream")
    front_events = fronts.finish(pics) if fronts is not None else []
    for i in range(center, last + 1):
        advance(i)
    result.extend(segment)
    result.extend(finish_event(event) for event in pending)
    # A late proposal may have a center earlier than its confirming frame.
    # All subsequent interval searches require chronological order.
    result.sort(key=itemgetter("frame"))
    # Late confirmations may precede already committed decisions. Supplement
    # in absolute frame order without replacing any existing cuts.
    if late_holds:
        result = supplement(result, late_holds)
    if scanner is not None:
        proposals = scanner.finish()
        counts["temporal_proposals"] = len(proposals)
        proposals = fronts.filter_returns(proposals)
        if len(proposals) < counts["temporal_proposals"]:
            counts["front_return_vetoes"] = counts["temporal_proposals"] - len(proposals)
        count_before = len(result)
        result = supplement(result, proposals)
        counts["temporal_additions"] = len(result) - count_before
        # A single spike inside an independently established travelling front
        # is the observed boundary. Keep its exact index. Never collapse bursts.
        by_frame = itemgetter("frame")
        for event in front_events:
            a = event["evidence"]["start_frame"]
            z = event["evidence"]["end_frame"]
            left = bisect_left(result, a - 2, key=by_frame)
            right = bisect_right(result, z + 2, lo=left, key=by_frame)
            conflict = result[left:right]
            if (len(conflict)==1 and conflict[0]["type"]=="hard" and a+2 < conflict[0]["frame"] < z-2
                    and not protected_cut(conflict[0])):
                original = conflict[0]
                original["type"] = "gradual"
                original["reasons"].extend(event["reasons"])
                original["evidence"].update(event["evidence"])
        after = supplement(result, front_events)
        counts["front_additions"] = len(after)-len(result)
        result = after
        verified = _consolidate_masks(masks)
        result = supplement(result, verified)
        counts["mask_additions"] = len(result)-len(after)
        before = len(result)
        result = _add_unclaimed(result, _consolidate_masks(geometry))
        counts["geometric_additions"] = len(result)-before
        before = len(result)
        result = _add_unclaimed(result, extra_cuts)
        counts["local_additions"] = len(result)-before
        before = len(result)
        result = whip_pair.review(result, reflected)
        counts["reflected_motion_duplicates"] = before-len(result)
        changes_through_plate = _consolidate_masks(extended)
        before = len(result)
        result = page_evidence.reconcile(result, changes_through_plate)
        counts["combined_page_peaks"] = before-len(result)
        before = len(result)
        result = _add_unclaimed(result, changes_through_plate)
        counts["extended_additions"] = len(result)-before
        before = len(result)
        result = _add_unclaimed(result,regional_hard)
        result = _add_unclaimed(result,_consolidate_masks(regional_gradual))
        counts["regional_additions"] = len(result)-before
        if _deferred is None:
            result = review.finish(result, counts, last + 1 if source_end else None)
    return {"boundaries": result, "warnings": warnings, "stats": dict(counts, mode=mode)}
