"""Validate an already authorized projection. Never resolve a project or infer a version."""
import re

from engine.common.errors import EngineError, check_cancel
from engine.common.serialization import digest, wire_tick

ID_FIELDS = {
    "projectId": "project_id", "roundId": "round_id", "taskId": "task_id",
    "imageId": "image_id", "productId": "product_id", "skuId": "sku_id",
    "routeRun": "route_run", "outputIndex": "output_index",
    "sourceResourceId": "source_resource_id", "deliverableId": "deliverable_id",
    "selectionRevision": "selection_revision",
}
STYLE = {"style", "competitor", "sample", "old_product"}
MAX_INT = (1 << 53) - 1


def require(condition, code):
    if not condition:
        raise EngineError(code, f"F09 input or evidence contract violated ({code})", stage="product")


def integer(n):
    return type(n) is int and 0 <= n <= MAX_INT


def identifier(x):
    return isinstance(x, str) and 0 < len(x) <= 256 and x == x.strip() and x.isprintable()


def binding(item):
    require(isinstance(item, dict) and ID_FIELDS.keys() <= item.keys(), "INCOMPLETE_BINDING")
    out = {}
    for src, dst in ID_FIELDS.items():
        x = item[src]
        if src in ("outputIndex", "routeRun", "selectionRevision"):
            require(integer(x), "INVALID_ORDINAL")
        elif src == "deliverableId" and x is None:
            pass
        else:
            require(identifier(x), "INVALID_ID")
        out[dst] = x
    return out


def resource(item):
    require(isinstance(item, dict), "INVALID_OUTPUT")
    rid, key = item.get("resourceId"), item.get("storageKey")
    if isinstance(key, str) and key.startswith("resource:"):
        require(rid is None or rid == key[9:], "RESOURCE_CONFLICT")
        rid = key[9:]
    require(identifier(rid), "INVALID_OUTPUT")
    return rid


def adapt(snapshot):
    require(isinstance(snapshot, dict) and snapshot.get("schemaVersion") == "f09.snapshot.v1"
            and snapshot.get("authorized") is True, "SNAPSHOT_REQUIRED")
    require(snapshot.keys() <= {"schemaVersion","authorized","selection","adoption","outputs",
                                "targetVersion","facts","references"}, "AMBIGUOUS_SNAPSHOT")
    chosen = binding(snapshot.get("selection"))
    head = snapshot.get("adoption")
    require(chosen == binding(head), "STALE_SELECTION")
    require(set(snapshot["selection"])==set(ID_FIELDS) and head.keys()<=
            (set(ID_FIELDS)|{"resourceId","storageKey","sourceId","streamIndex"}),
            "AMBIGUOUS_BINDING")
    images = snapshot.get("outputs")
    i = chosen["output_index"]
    require(isinstance(images, list) and i < len(images), "OUTPUT_NOT_FOUND")
    for pos,item in enumerate(images):
        require(isinstance(item,dict) and ("outputIndex" not in item or
                (integer(item["outputIndex"]) and item["outputIndex"]==pos)), "OUTPUT_ORDER")
    original = resource(images[i])
    require(original == chosen["source_resource_id"], "WRONG_ORIGINAL")
    did = chosen["deliverable_id"]
    result = resource(head)
    original_ids={resource(row) for row in images}
    require((did is None and result == original) or
            (did is not None and result not in original_ids), "WRONG_DELIVERY")
    chosen["adopted_resource_id"] = result
    require(identifier(snapshot.get("targetVersion")), "TARGET_VERSION_REQUIRED")
    chosen["target_version"] = snapshot["targetVersion"]
    refs = snapshot.get("references")
    require(isinstance(refs, list) and len(refs) <= 64, "INVALID_REFERENCES")
    reserved = original_ids | {result}
    selected = []
    for r in refs:
        rid = resource(r)
        role = r.get("role")
        require(rid not in reserved, "REFERENCE_ROLE_CONFLICT")
        reserved.add(rid)
        require(identifier(role) and role in STYLE | {"primary","sku","detail","package","logo","alternate"},
                "INVALID_REFERENCE_ROLE")
        if role in STYLE:
            continue
        if role in ("primary", "sku", "alternate"):
            require(identifier(r.get("productId")) and identifier(r.get("view")), "UNBOUND_VIEW")
            sku = r.get("skuId")
            if role == "alternate":
                require(identifier(sku) and (r["productId"],sku) !=
                        (chosen["product_id"],chosen["sku_id"]), "INVALID_ALTERNATE")
            elif r["productId"] != chosen["product_id"] or sku != chosen["sku_id"]:
                continue
            else:
                require(r.get("targetVersion")==chosen["target_version"], "STALE_TARGET_REFERENCE")
            selected.append({"resource_id":rid, "role":role, "view":r["view"],
                             "sku_id":sku, "product_id":r["productId"]})
    # A general image may support review but cannot stand in for missing SKU evidence.
    return chosen, selected, digest({"binding":chosen, "references":refs,
                                     "facts":snapshot.get("facts",{})})


def tick(x):
    if x is None:
        return None
    if isinstance(x, str):
        require(re.fullmatch(r"0|-?[1-9][0-9]{0,39}", x), "INVALID_TICK")
        return int(x)
    require(type(x) is int and abs(x) <= MAX_INT, "INVALID_TICK")
    return x


def source_contract(result, adopted, tracks, transitions):
    require(isinstance(result,dict) and result.get("status") == "ok", "BAD_SOURCE")
    media, clock = result.get("media"), result.get("timeline")
    require(isinstance(media,dict) and isinstance(clock,dict), "BAD_SOURCE")
    sha = result.get("sha256")
    require(isinstance(sha,str) and re.fullmatch(r"[a-f0-9]{64}",sha)
            and media.get("source_id") == sha, "WRONG_SOURCE")
    unit, stream = clock.get("time_base"), media.get("stream_index")
    require(integer(stream) and isinstance(unit,str) and
            re.fullmatch(r"[1-9][0-9]{0,18}/[1-9][0-9]{0,18}",unit), "BAD_CLOCK")
    key = dict(source_id=sha, stream_index=stream, time_base=unit)
    require(isinstance(adopted,dict) and adopted.get("sourceId")==sha
            and integer(adopted.get("streamIndex")) and adopted["streamIndex"] == stream,
            "DELIVERY_MEDIA_CONFLICT")
    for doc, expected in ((tracks,"f09.tracks.v1"),(transitions,"f09.transitions.v1")):
        require(isinstance(doc,dict) and doc.get("schema_version")==expected and
                integer(doc.get("stream_index")) and all(doc.get(k)==v for k,v in key.items()),
                "UPSTREAM_MISMATCH")
    size = (media.get("width"),media.get("height"))
    require(all(integer(x) and x>0 for x in size), "INVALID_DISPLAY_SIZE")
    selection = result.get("selection")
    require(isinstance(selection,dict), "BAD_SELECTION")
    a,b = selection.get("start_frame"),selection.get("end_frame")
    require(integer(a) and integer(b) and a<b and integer(clock.get("frames"))
            and b<=clock["frames"], "BAD_SELECTION")
    shots = result.get("shots")
    require(isinstance(shots,list) and shots, "NO_SHOTS")
    cursor, ids = a,set()
    for shot in shots:
        require(isinstance(shot,dict) and identifier(shot.get("shot_id"))
                and shot["shot_id"] not in ids and integer(shot.get("start_frame"))
                and integer(shot.get("end_frame")) and shot["start_frame"] == cursor
                and cursor < shot["end_frame"] <= b, "SHOT_GAP_OR_OVERLAP")
        ids.add(shot["shot_id"])
        roles=[shot.get(key) for key in ("first","middle","last","representative") if key in shot]
        samples=shot.get("samples",[])
        require(isinstance(samples,list) and all(integer(n) and cursor<=n<shot["end_frame"]
                for n in roles+samples), "INVALID_KEYFRAME_REF")
        cursor = shot["end_frame"]
    require(cursor==b, "SHOT_GAP_OR_OVERLAP")
    return key, size, a, b


def clock_rows(rows, a, b, tb, wanted, cancel):
    """Read 01 JSONL once. Retain only sampled frames and flag both sides of ties."""
    saved = {}
    prev = None
    prior_duration = None
    cursor = a
    for row in rows:
        if (cursor-a) % 128 == 0:
            check_cancel(cancel,"product_clock")
        require(isinstance(row,dict) and cursor < b and integer(row.get("source_frame"))
                and row["source_frame"] == cursor and integer(row.get("clip_frame"))
                and row["clip_frame"] == cursor-a
                and row.get("time_base") == tb and "pts" in row, "CLOCK_GAP")
        pts, best, effective, duration = map(tick, (row["pts"],row.get("best_effort"),
                                                  row.get("effective_pts"),row.get("duration_ticks")))
        src = "pts" if pts is not None else "best_effort" if best is not None else "previous_duration"
        require(effective is not None and row.get("timestamp_source") == src and
                (prev is None or effective >= prev), "INVALID_CLOCK")
        if pts is not None or best is not None:
            require(effective == (pts if pts is not None else best), "INVALID_CLOCK")
        elif prev is not None:
            require(prior_duration is not None and prior_duration > 0 and
                    effective == prev + prior_duration, "INVALID_CLOCK")
        else:
            # At a non-zero clip start the preceding record is outside the input.
            require(a>0, "INVALID_CLOCK")
        if cursor-1 in saved and effective == prev:
            saved[cursor-1]["repeated_pts"] = True
        if cursor in wanted:
            saved[cursor] = dict(source_frame=cursor, pts=wire_tick(pts), time_base=tb,
                                 effective_pts=wire_tick(effective), best_effort=wire_tick(best),
                                 duration_ticks=wire_tick(duration), timestamp_source=src,
                                 repeated_pts=prev==effective, estimated=pts is None)
        cursor += 1
        prev,prior_duration = effective,duration
    require(cursor==b and saved.keys()==wanted, "CLOCK_GAP")
    return saved


def barriers(events, a, b):
    require(isinstance(events,list), "BAD_TRANSITIONS")
    hard, gradual = set(), []
    for event in events:
        require(isinstance(event,dict), "BAD_TRANSITIONS")
        if event.get("type") == "hard":
            edge = event.get("frame")
            require(integer(edge) and a<=edge<=b, "BAD_TRANSITIONS")
            hard.add(edge)
        elif event.get("type") == "gradual":
            left,right=event.get("start_frame"),event.get("end_frame_exclusive")
            require(integer(left) and integer(right) and a<=left<right<=b, "BAD_TRANSITIONS")
            gradual.append((left,right))
        else:
            require(False,"BAD_TRANSITIONS")
    return sorted(hard), sorted(set(gradual))


def blocked_pair(first, last, hard, gradual):
    # A tail at b is excluded. A gradual [s,e) excludes tail indices [s,e+1).
    return (any(first < k <= last for k in hard) or
            any(first < end and last >= start for start,end in gradual))
