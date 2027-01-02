"""Private, full-source 5.1 analysis. No approval, model call or upload."""
from collections import Counter, defaultdict
from fractions import Fraction
import json
from pathlib import Path

import camera51
import cuts43
import guard
import main42
import pipeline4
import targets41
import vision
from engine.common.jobs import Job
from engine.common.serialization import digest, write_json
from shared import stage, require
from wsyh_r4.api import visual_stream
from observations import motion, sound


DIRECTIONS = {"right": "右移", "left": "左移", "up": "上移", "down": "下移",
              "enlarge": "放大", "shrink": "缩小", "clockwise": "顺时针旋转",
              "counterclockwise": "逆时针旋转", "static": "静止"}
TRANSITIONS = {"hard": "硬切", "wipe": "擦除", "dissolve": "叠化", "gradual": "渐变",
               "fade_in": "淡入", "fade_out": "淡出", "fade": "淡变"}


def checked(root, name, mark):
    return guard.load(camera51.member(root, name, mark, None))


def host_plan(folder, info, one, rows):
    meta = info["business"]
    require(meta["file"] == "business.json" and meta["limit"] == 3, "HOST_LIMIT")
    business = checked(folder, meta["file"], meta["sha256"])
    require(business.get("code") == "RESOURCE_BINDING_REQUIRED" and
            business["schema_version"] == "wsyh.offline.business.42" and
            business["status"] == "review" and business["submission_eligible"] is False and
            business["source_plan_eligible"] is True and business["resource_binding_required"] is True and
            business["sampling_scope"] == "full" and business["sampling_status"] == "measured" and
            business["safe_samples"] is True and not business["review_required"],
            business.get("code", "NO_SAMPLES"))
    ticket = checked(folder, "sampling51.json", business["sample_receipt"])
    plan = business["plan"]
    require(ticket == business["sampling51"] and ticket["schema_version"] == "wsyh.sample.51" and
            ticket["algorithm"] == "5.1" and ticket["approval"] is False and
            ticket["implementation"] == guard.sha(guard.BASE / "sampling51.py") and
            ticket["source_id"] == one["sha256"] and ticket["stream_index"] == info["stream"] and
            ticket["time_base"] == info["time_base"] and ticket["selection"] == one["selection"] and
            ticket["parent"]["index"] == digest(rows) and ticket["parent"]["result"] == digest(one) and
            ticket["plan_digest"] == digest(plan) == business["binding"]["plan_digest"], "SAMPLE_RECEIPT")
    dirty = set(ticket["blocked"])
    for shot, proof, slot in zip(one["shots"], ticket["shots"], plan["shots"], strict=True):
        left, right = proof["source_range"]
        require((left, right) == (shot["start_frame"], shot["end_frame"]) and
                proof["shot_id"] == shot["shot_id"], "SHOT_RANGE")
        for sample, (frame, ms) in zip(proof["samples"], slot["frames"], strict=True):
            require(left <= frame < right and frame not in dirty and
                    frame == sample["source_frame"] == rows[frame]["source_frame"] and
                    sample["pts"] == rows[frame]["pts"] and sample["clip_ms"] == ms and
                    sample["time_base"] == info["time_base"], "UNSAFE_SLOT")
    return plan, ticket


def directions(folder, module, info, rows):
    require(module["file"] == "camera51.json", "CAMERA_FILE")
    cam = checked(folder, module["file"], module["sha256"])
    if not cam["adopted"]:
        return {}
    require(cam["schema_version"] == "wsyh.camera.selection.51" and
            cam["version"] == module["version"] == "camera03-cpu-0.4.2" and
            (cam["source"], cam["stream"]) == (info["source_id"], info["stream"]) and
            cam["time_base"] == info["time_base"] and cam["selection"] == info["selection"] and
            cam["coordinate_system"] == "display_xy_right_down_cw", "CAMERA_SOURCE")
    path = camera51.member(folder, cam["intervals"], cam["sha256"], None)
    values, counts = {}, Counter()
    with path.open("rb") as f:
        for row, line in zip(rows, f, strict=True):
            item = json.loads(line)
            require(all(row[k] == item[k] for k in ("source_frame", "pts", "effective_pts", "time_base"))
                    and item["source_id"] == info["source_id"] and item["stream_index"] == info["stream"],
                    "CAMERA_TIME")
            counts[item["status"]] += 1
            if item["status"] == "measured":
                values[row["source_frame"]] = [DIRECTIONS[x] for x in item["directions"] if x in DIRECTIONS]
    require(dict(counts) == cam["counts"], "CAMERA_COUNT")
    return values


def summarize(folder, info, one, rows, plan, ticket, rhythm, transitions, sync):
    cam = directions(folder, info["modules"]["03"], info, rows)
    tracks = motion(folder / info["vision42"]["folder"], info["vision42"].get("04_05", {}), one, rows)
    changes = {record["shot"] for record in ticket["changes"]}
    events = defaultdict(set)
    for e in transitions["transitions"]:
        if e["type"] in TRANSITIONS:
            for frame in e["boundary_frames"]:
                events[frame].add(TRANSITIONS[e["type"]])
    shots = []
    for shot, slot, pace in zip(one["shots"], plan["shots"], rhythm["pacing"]["shots"], strict=True):
        l, r = shot["start_frame"], shot["end_frame"]
        record = dict(index=shot["index"], startMs=slot["startMs"], endMs=slot["endMs"],
                      reselected=shot["index"] in changes)
        reasons = []
        if l:
            if len(events[l]) == 1:
                record["transition"] = next(iter(events[l]))
            elif l in one["hard_cuts"] and not events[l]:
                record["transition"] = "硬切"
            else:
                reasons.append("转场类型待确认")
        observed = Counter(d for i in range(l+1, r) for d in cam.get(i, ()))
        if observed:
            record["camera"] = "背景" + "、".join(f"{key} {n} 对" for key, n in observed.most_common(3))
        if any(i not in cam for i in range(l+1, r)) or r == l+1:
            reasons.append("部分帧缺少可靠背景运动依据" if observed else "背景运动未知")
        if shot["index"] in tracks:
            record.update(tracks[shot["index"]])
            reasons.append("跟踪区域为自动候选，需确认主体")
        require(pace["shot_id"] == shot["shot_id"], "PACE_SHOT")
        if pace["duration_ticks"] is not None:
            length = int(pace["duration_ticks"]) * Fraction(info["time_base"])
            record["rhythm"] = f"镜长 {float(length):.3f} 秒"
            if pace["duration_share"]:
                record["rhythm"] += f"，占画面时长 {float(Fraction(pace['duration_share'])):.1%}"
        if l in sync:
            record["audioVisual"] = sync[l]
        if reasons:
            record["reviewReasons"] = reasons
        shots.append(record)
    return shots


def side(path, folder, request, job):
    folder.mkdir()
    (folder / "clock").mkdir()
    # Same first video stream and 224px shared raster as the handed-off host-plan route.
    params = dict(stream_index=None, start_frame=None, end_frame=None, start_ms=None, end_ms=None,
                  long_edge=224, decode="stream")
    cfg = dict(modules=["01", "02", "03"], host_plan=True, limit=3, trial=False,
               window=120, overlap=16, options={"camera_api": vision.camera_api()})
    for base, rows, clock, sel, pairs, audit in stage(path, folder / "clock/01", params, True, job):
        require(base["sha256"] == request["sha256"] and 0 < len(rows) <= 72000 and
                sel.frames.start == 0 and sel.frames.end == len(rows) == len(clock.index) and
                bool(base["media"]["audio_streams"]) == request["hasAudio"], "SOURCE_SPAN")
        one, lineage = cuts43.project(folder, base, rows, pairs, audit, job)
        require(lineage["applied"] and lineage["version"] == "01.visual.5.1", "UNVERIFIED_CUTS")
        require(0 < len(one["shots"]) <= 240, "SHOT_LIMIT")
        info = dict(source_id=one["sha256"], stream=one["media"]["stream_index"],
                    time_base=one["timeline"]["time_base"], selection=one["selection"],
                    frames=len(rows), decode=audit, cut43=lineage)
        proposals = targets41.propose(one, rows, pairs("candidate regions"), cancel=job.cancelled)
        write_json(folder / "proposals.json", proposals)
        main42.inspect_side(path, folder, one, rows, clock, sel, pairs, audit, cfg, job, info)
        plan, ticket = host_plan(folder, info, one, rows)
        modules, _, _ = pipeline4.windows(folder / "vision", one, rows, clock, sel, pairs, job, cfg, {})
        require(all(x["status"] != "error" for x in modules.values()), "UNVERIFIED_WINDOWS")
        info["modules"] = modules
        report = dict(schema_version="wsyh.integration.v51", production_approved=False,
                      sides={folder.name: info}, modules={}, applied={})
        camera51.publish(folder.parent, report, job)
        write_json(folder / "report.json", report)
        require(cuts43.verify(folder, one, rows) == info["cut_verification_abc"], "CUT_CHANGED")
        v = info["vision42"]
        a = checked(folder / v["folder"], "A42.json", v["02"]["sha256"])["report"]
        tick = (sel.end_us + clock.file_origin) / clock.us_per_tick
        end = int(tick) if tick.denominator == 1 else None
        rhythm = visual_stream(one, rows, transitions=a, exclusive_tick=end, cancel=job.cancelled)
        sync = {}
        if request["audio"] and request["hasAudio"] and end is not None:
            sync = sound(path, folder, one, rows, rhythm, a, end, job)
        shots = summarize(folder, info, one, rows, plan, ticket, rhythm, a, sync)
        receipt = dict(source=one["sha256"], stream=info["stream"], timeBase=info["time_base"],
                       frames=len(rows), sampling=info["business"]["sample_receipt"],
                       segmentation=lineage["segmentation"], plan=ticket["plan_digest"])
        result = dict(plan=plan, shots=shots, receipt=receipt)
    return result


def run(root, tools):
    request = guard.load(root / "request.json")
    path = root / "source.mp4"
    with Job() as job:
        result = side(path, root / "input", request, job)
        if "rendered" in request:
            second = request["rendered"]
            require(second["sha256"] != request["sha256"], "SELF_COMPARISON")
            # The frozen streaming clock owns a per-Job provisional index.
            # Keep both sides under one guard, with independent scratch space.
            with Job() as rendered_job:
                other = side(root / "rendered.mp4", root / "rendered", second, rendered_job)
            a, b = result["plan"], other["plan"]
            result["rendered"] = other["receipt"]
            result["comparison"] = (f"原片 {len(a['shots'])} 镜，成片 {len(b['shots'])} 镜，"
                                    f"成片与原片时长差 {b['durationMs'] - a['durationMs']:+d} 毫秒。"
                                    "仅比较分镜数量与时长，未核实主体及逐镜对应。")
        result.update(version="5.1", submission_eligible=False, toolchain=digest(tools))
        guard.save(root / "result.json", result)
