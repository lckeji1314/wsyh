"""Compute source shot intervals from decoded frame PTS and small RGB thumbnails.

Invoked only by the media worker, without network or third-party dependencies.
The final JPEGs are selected by decoder frame number, including for VFR input.
"""
import bisect
import json
import re
import statistics
import sys

PIXELS = 16 * 10
FRAME_SIZE = PIXELS * 3
MAX_SHOTS = 240
MAX_FRAMES = 72000
MAX_DURATION_MS = 600000


def read_times():
    times = []
    with open("timing.log", "rb") as source:
        for line in source:
            if b"Parsed_showinfo" not in line:
                continue
            match = re.search(rb"\bn:\s*(\d+)\s+pts:.*?pts_time:\s*([^\s]+)", line)
            if not match:
                continue
            if int(match[1]) != len(times):
                raise ValueError("nonsequential frames")
            times.append(round(float(match[2]) * 1000))
    if len(times) > MAX_FRAMES:
        sys.exit(3)
    if not times or any(a > b for a, b in zip(times, times[1:])):
        raise ValueError("invalid PTS")
    # ffmpeg already maps timestamps to the container start. A track may
    # begin after another one; subtracting its first PTS loses this offset.
    return [max(0, t) for t in times]


def difference(a, b):
    return sum(abs(x - y) for x, y in zip(a, b)) / (FRAME_SIZE * 255)


def measure(count):
    # A 4x4x4 RGB histogram catches colour changes; per-pixel distance adds
    # spatial evidence. Do not keep an unbounded set of full-resolution frames.
    scores = [0.0]
    levels = []
    with open("thumbs.rgb", "rb") as frames:
        prev = None
        for _ in range(count):
            frame = frames.read(FRAME_SIZE)
            if len(frame) != FRAME_SIZE:
                raise ValueError("missing thumbnail")
            hist = [0] * 64
            for i in range(0, FRAME_SIZE, 3):
                hist[(frame[i] >> 6) * 16 + (frame[i+1] >> 6) * 4 + (frame[i+2] >> 6)] += 1
            levels.append(sum(frame) / FRAME_SIZE)
            if prev is not None:
                colour = sum(abs(x - y) for x, y in zip(hist, previous_hist)) / (2 * PIXELS)
                # During a fade many pixels can cross a histogram boundary
                # together despite changing by just a few RGB levels.
                spatial = difference(frame, prev)
                scores.append(0.68 * spatial + 0.32 * min(colour, 5 * spatial))
            prev, previous_hist = frame, hist
    return scores, levels


def cuts(times):
    scores, levels = measure(len(times))
    candidates = []
    for i in range(1, len(scores)):
        if scores[i] < 0.21 or times[i] == times[i-1]:
            continue
        left = bisect.bisect_left(times, times[i] - 520)
        right = bisect.bisect_right(times, times[i] + 520)
        neighbours = scores[left:i] + scores[i+1:right]
        baseline = statistics.median(neighbours) if neighbours else 0
        # Reject ordinary pans and local movement in busy shots.
        if scores[i] > min(0.65, max(0.21, baseline * 2.3 + 0.055)):
            candidates.append(i)

    kept = []
    skip = set()
    flashes = set()
    with open("thumbs.rgb", "rb") as frames:
        def frame_at(i):
            frames.seek(i * FRAME_SIZE)
            return frames.read(FRAME_SIZE)

        for position, i in enumerate(candidates):
            if i in skip:
                continue
            # A brief glitch returning to the previous shot is not a cut.
            # If an exposure spike bridges two different shots, keep the
            # second boundary and never use the flash as evidence.
            if position + 1 < len(candidates):
                j = candidates[position + 1]
                if times[j] - times[i] <= 105:
                    returns = difference(frame_at(i-1), frame_at(j)) < 0.085
                    spike = (levels[i] > max(levels[i-1], levels[j]) + 50
                             or levels[i] < min(levels[i-1], levels[j]) - 50)
                    if returns or spike:
                        flashes.update(range(i, j))
                        if returns:
                            skip.add(j)
                        continue
            if kept and times[i] - times[kept[-1]] < 65:
                if scores[i] > scores[kept[-1]]:
                    kept[-1] = i
                continue
            kept.append(i)
    return kept, flashes


def plan(duration):
    times = read_times()
    if times[-1] >= duration:
        gaps = [b-a for a, b in zip(times, times[1:]) if b > a]
        duration = times[-1] + (max(1, round(statistics.median(gaps))) if gaps else 1)
    if duration > MAX_DURATION_MS:
        sys.exit(3)
    boundaries, flashes = cuts(times)
    if len(boundaries) >= MAX_SHOTS:
        sys.exit(3)
    boundaries = [0, *boundaries, len(times)]
    shots = []
    for left, right in zip(boundaries, boundaries[1:]):
        start = times[left] if left else 0
        end = times[right] if right < len(times) else duration
        valid = [i for i in range(left, right) if i not in flashes] or [left]
        pts = [times[i] for i in valid]

        def nearest(t):
            pos = bisect.bisect_left(pts, t)
            options = valid[max(0, pos-1):pos+1]
            return min(options, key=lambda i: abs(times[i]-t))

        # Additional observations do not split a continuous take into fake cuts.
        middle = nearest((times[left] + end) / 2)
        indices = [valid[0], middle, valid[-1]]
        for t in range(times[left] + 5000, end - 1500, 5000):
            index = nearest(t)
            if abs(t - times[middle]) > 1000 and index not in indices:
                indices.append(index)
        shots.append({"startMs": start, "endMs": end, "frames": [[i, times[i]] for i in indices]})
    fps = len(times) * 1000 / (duration - times[0])
    return {"durationMs": duration, "fps": round(fps, 3), "shots": shots}


if __name__ == "__main__":
    print(json.dumps(plan(int(sys.argv[1])), separators=(",", ":")))
