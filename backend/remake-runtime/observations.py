"""Summarize verified C42 and native-timestamp audio. Unknowns never earn a score."""
from bisect import bisect_right
from collections import defaultdict
import re
import subprocess

import numpy as np
from camera51 import member
from engine.common.serialization import digest
from engine.common.versions import tool_path
from engine.media._process import input_args
from groups43 import index_group
from guard import load
from shared import require
from wsyh_d07.pcm import PCMBlock
from wsyh_r4.api import audio_stream

CURVES = {"linear": "线性", "ease_in": "缓入", "ease_out": "缓出", "ease_in_out": "缓入缓出",
          "cubic_bezier": "三次贝塞尔", "spring": "弹簧", "bounce": "弹跳"}


def packets(folder, meta, one, rows):
    if meta.get("status") not in ("measured", "partial"):
        return
    require(not meta["identity_approved"] and meta["origin"] == "auto_candidate", "TARGET_APPROVAL")
    path = member(folder, meta["file"], meta["index_sha256"], None)
    data = load(path)
    groups = [(path.parent, data)]
    if meta.get("groups"):
        require(data["source_id"] == one["sha256"] and data["index_digest"] == digest(rows) and
                digest(index_group(path.parent, data, one, rows)) == meta["owner_digest"], "GROUP_CHAIN")
        groups = []
        for n, g in enumerate(data["groups"]):
            root = path.parent / f"part-{n}" / "C42"
            groups.append((root, load(member(root, "index.json", g["index"], None))))
    for root, index in groups:
        for entry in index["entries"]:
            block = load(member(root, entry["file"], entry["sha256"], None))
            require(block["proof_digest"] == entry["digest"] and
                    block["motion"]["source_id"] == one["sha256"], "TRACK_SOURCE")
            yield block


def motion(folder, meta, one, rows):
    points, curves = defaultdict(list), defaultdict(set)
    for packet in packets(folder, meta, one, rows):
        for frame in packet["motion"]["frames"]:
            i = frame["source_frame"]
            require(frame["pts"] == rows[i]["pts"], "MOTION_TIME")
            if frame["frame_excluded"]:
                continue
            for ob in frame["observations"]:
                box = ob.get("screen_xywh")
                if box is not None:
                    x, y, w, h = box
                    key = (bisect_right(one["cuts"], i) + 1, ob["track_id"])
                    points[key].append((i, x + w/2, y + h/2))
        for layer in packet["layers"]["layers"]:
            if layer["space"] != "screen":
                continue
            for prop in ("x", "y"):
                for seg in layer["bundle"]["channels"][prop]["segments"]:
                    k = seg["kind"]
                    if seg["fit_status"] == "fitted" and k in CURVES:
                        i = bisect_right(one["cuts"], seg["start_frame"])
                        if i == bisect_right(one["cuts"], seg["end_frame_exclusive"] - 1):
                            curves[i+1, layer["track_id"]].add(prop + " 轴" + CURVES[k])
    out = {}
    for key, pts in points.items():
        i, _ = key
        if len(pts) < 2 or i in out:
            continue
        a, b = pts[0], pts[-1]
        item = {"subjectMotion": f"候选区域中心在画面第 {a[0]+1} 至 {b[0]+1} 帧"
                f"从 ({a[1]:.0f}, {a[2]:.0f}) 到 ({b[1]:.0f}, {b[2]:.0f}) 像素，观测 {len(pts)} 帧"}
        if curves[key]:
            item["easing"] = "局部拟合为" + "、".join(sorted(curves[key])[:3])
        out[i] = item
    return out


STAMP = re.compile(rb"\bn:\s*(\d+) pts:\s*(-?\d+) .*?fmt:flt channels:(\d+) .*?rate:(\d+) nb_samples:(\d+)")


def sound(path, folder, one, rows, visual, transitions, end, job):
    # Use the actual first track, as the host WAV export does. Preserve raw PTS
    # rather than treating silence inserted for the host timeline as a signal.
    stream = one["media"]["audio_streams"][0]
    rate, channels, index = int(stream["sample_rate"]), int(stream["channels"]), stream["index"]
    if not (8000 <= rate <= 96000 and 1 <= channels <= 2):
        return {}
    raw, log = folder / "native.f32", folder / "pcm.log"
    cmd = [str(tool_path("ffmpeg")), "-nostdin", "-nostats", "-hide_banner", "-copyts",
           "-filter_threads", "1", *input_args(path), "-map", f"0:{index}", "-vn", "-sn", "-dn",
           "-af", f"aformat=sample_fmts=flt,asettb=1/{rate},ashowinfo",
           "-t", "600", "-threads", "1", "-f", "f32le", "-fs", str(480 << 20), str(raw)]
    with log.open("xb") as f:
        status = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=f,
                                timeout=90, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if status.returncode or log.stat().st_size > 64 << 20:
        return {}

    def blocks():
        n = start = 0
        with raw.open("rb") as f, log.open("rb") as stamps:
            for line in stamps:
                if b"Parsed_ashowinfo" not in line:
                    continue
                match = STAMP.search(line)
                if not match:
                    raise ValueError("PCM_STAMP")
                ordinal, pts, count, hz, size = map(int, match.groups())
                require((ordinal, count, hz) == (n, channels, rate) and 0 < size <= rate, "PCM_SHAPE")
                data = f.read(size * count * 4)
                require(len(data) == size * count * 4, "PCM_LENGTH")
                yield PCMBlock(one["sha256"], index, start, pts, np.frombuffer(data, "<f4").reshape(size, count))
                n += 1
                start += size
            require(n and not f.read(1), "PCM_END")

    pairs = []

    def receive(event):
        if event["kind"] == "sync_window":
            hypothesis = event["data"]["local_hypothesis"]
            if hypothesis["status"] == "measured":
                pairs.extend(hypothesis["pairs"])

    try:
        av = audio_stream(one, rows, visual, blocks(), stream_index=index, pcm_time_base=f"1/{rate}",
                          transitions=transitions, exclusive_tick=end, measure_loudness=False,
                          emit=receive, cancel=job.cancelled)
    except ValueError:
        # A discontinuous or unobserved audio clock supplies no timing hint.
        return {}
    if av["status"] != "measured" or av["coverage"]["status"] != "complete":
        return {}
    result = {}
    for pair in pairs:
        frame = pair["source_frame"]
        require(frame in one["hard_cuts"] and int(pair["pts"]) == int(rows[frame]["pts"]), "AV_SLOT")
        result[frame] = f"切点时间减去声音起音时间约 {pair['offset_us']/1000:+.1f} 毫秒"
    return result
