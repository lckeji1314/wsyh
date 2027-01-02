"""Optional alignment of two *already matched* single-shot spans from E."""
from fractions import Fraction

import numpy as np

from . import SCHEMA, VERSION
from .clock import check, integer, time_base, wire
from engine.common.serialization import digest


def _segment(record, span):
    check(record["schema_version"] == SCHEMA and record["algorithm_version"] in (VERSION,"0.1.0-d06.5"),
          "unrecognized visual measurement")
    check(record["frame_clock_digest"]==digest(record["frames"]), "changed frame clock")
    check(record["source_id"] == span["source_id"] and
          integer(record["stream_index"]) == integer(span["stream_index"]) and
          time_base(record["time_base"]) == time_base(span["time_base"]),
          "matched segment belongs to another source")
    lo,hi = integer(span["start_frame"]), integer(span["end_frame_exclusive"])
    check(0 <= lo < hi and any(s["shot_id"] == span["shot_id"]
          and integer(s["start_frame"]) <= lo < hi <= integer(s["end_frame_exclusive"])
          for s in record["pacing"]["shots"]), "match must be inside one supplied shot")
    check(hi-lo <= 257, "outside small alignment limits")
    pairs = record["visual"]["pairs"]
    if not pairs:
        return [], "no_pixel_evidence"
    offset = lo-integer(record["selection"]["start_frame"])
    selected = pairs[offset:offset+hi-lo-1]
    check(len(selected) == hi-lo-1, "truncated frame-pair series")
    if len(selected) < 3:
        return [], "insufficient_pairs"
    for j, row in enumerate(selected, lo+1):
        check(integer(row["source_frame"]) == j, "invalid sequence")
        if row["status"] != "ok" or row["flags"] or row["pts"] is None:
            return [], "discontinuous_evidence"
        check(integer(row["delta_ticks"]) > 0 and np.isfinite(row["value"]), "invalid energy")
    return selected, None


def _curve(rows):
    t0 = integer(rows[0]["start_effective_pts"])
    elapsed = [integer(r["pts"])-t0 for r in rows]
    check(elapsed[0] > 0 and all(a<b for a,b in zip(elapsed,elapsed[1:])),
          "nonmonotone observations")
    t = [Fraction(x,elapsed[-1]) for x in elapsed]
    values = np.asarray([r["value"] for r in rows],dtype=np.float64)
    scale = float(values.std())
    return t, (values-values.mean())/scale if scale > 1e-9 else None


def _endpoint(record, region, source):
    check(source["source_id"] == record["source_id"] and
          integer(source["stream_index"]) == integer(record["stream_index"]) and
          time_base(source["time_base"]) == time_base(record["time_base"]) and
          integer(source["origin_us"]) == integer(record["container_origin_us"]),
          "E has a different source or time base")
    for key in ("start_frame","end_frame_exclusive"):
        check(integer(source[key]) == integer(record["selection"][key]),"different E selection")
    check(source["versions"] == record["source_versions"],"different E input implementation")
    if "display_size_wh" in source:
        check(source["display_size_wh"] == record["display_size_wh"],"E geometry mismatch")
    if "canonical_result_digest" in source or "clock_digest" in source:
        check(source["canonical_result_digest"] == record["input_result_digest"]
              and source["clock_digest"] == record["e_clock_digest"],"stale E result or clock")
    else:
        check(source["hashes"]["result"] == record["input_result_digest"]
              and source["hashes"]["index"] in (record["input_index_digest"],record["e_clock_digest"]),
              "unverified legacy E result or clock")
    check(isinstance(region,dict) and isinstance(region["shot_ids"],list)
          and len(region["shot_ids"])==1,"not a single shot")
    lo,hi=integer(region["start_frame"]),integer(region["end_frame_exclusive"])
    check(region["member_ranges"]==[[lo,hi]], "non-contiguous E membership")
    shot=next((s for s in record["pacing"]["shots"] if s["shot_id"]==region["shot_ids"][0]),None)
    check(shot and (lo,hi)==(integer(shot["start_frame"]),integer(shot["end_frame_exclusive"])),
          "E shot range mismatch")
    for key,f,t in (("start",lo,shot["start_effective_pts"]),("end",hi,shot["end_effective_pts_exclusive"])):
        point=region[key]
        check(integer(point["source_frame"])==f and t is not None and
              integer(point["effective_pts"])==integer(t),"different E anchor")
        if f<integer(record["selection"]["end_frame_exclusive"]):
            frame=record["frames"][f-integer(record["selection"]["start_frame"])]
            check(frame["pts"] is not None and integer(point["pts"])==integer(frame["pts"])
                  and not frame["duplicate_pts"],"ambiguous E anchor")
        else:
            check(not record["end_basis"].startswith("estimated"),"unknown E endpoint")
    return {**region,"shot_id":region["shot_ids"][0],
            **{k:source[k] for k in ("source_id","stream_index","time_base")}}


def align_report(reference, rendered, report, match_id):
    """Consume an actual E report, including numeric zero. No matching upstream."""
    check(report["schema_version"] in ("e08.1","e08.2"),"unknown E schema")
    rows=report["alignment"]["matches"]
    check(type(match_id) in (str,int) and (match_id>=0 if type(match_id) is int else match_id.strip()),
          "invalid E match_id")
    found=[r for r in rows if type(r["match_id"]) is type(match_id) and r["match_id"]==match_id]
    check(len(found)==1,"absent or duplicate E match")
    return align_matched(reference,rendered,found[0],report=report)


def align_matched(reference, candidate, match, *, report=None):
    """Match event tails inside E's two spans. Never creates a shot link."""
    if "rendered" in match:
        check(report is not None and report["schema_version"] in ("e08.1","e08.2")
              and report["alignment"]["method"] in ("source_intersection","verified_units"),
              "a confirmed E report is required")
        mid=match["match_id"]
        check((type(mid) is int and mid>=0) or (isinstance(mid,str) and mid.strip()),"invalid E match_id")
        check([m for m in report["alignment"]["matches"] if m["match_id"]==mid]==[match]
              and match["confirmed"] is True and match["reordered"] is False
              and match["relation"]=="match" and match.get("structure_ok",True) is True,
              "ambiguous, reordered or unconfirmed E association")
        pair={"match_id":mid}
        for axis,doc in (("reference",reference),("rendered",candidate)):
            span=_endpoint(doc,match[axis],report[axis])
            check(sum(span["shot_id"] in (m.get(axis) or {}).get("shot_ids",[])
                      for m in report["alignment"]["matches"])==1, "duplicate E membership")
            pair["reference" if axis=="reference" else "candidate"]=span
        result=_local(reference,candidate,pair)
        result["rendered"]=result.pop("candidate")
        result.update(time_domains=["reference","rendered"],e_report_digest=digest(report),
                      e_version=report["algorithm_version"],e_match=match)
        for point in result["path"] or ():
            point["rendered"]=point.pop("candidate")
        return wire(result)
    check(report is None and isinstance(match["match_id"],str) and match["match_id"].strip(), "missing E match")
    check(match.get("confirmed") is True and match.get("reordered") is False
          and match.get("relation")=="match" and match.get("structure_ok",True) is True,
          "unsafe legacy association")
    return _local(reference,candidate,match)


def _local(reference, candidate, match):
    a, e1 = _segment(reference, match["reference"])
    b, e2 = _segment(candidate, match["candidate"])
    result = {"schema_version":"wsyh.d06.alignment.v1","algorithm_version":VERSION,
              "match_id":match["match_id"], "reference":match["reference"],
              "candidate":match["candidate"], "status":"unknown","mean_cost":None,
              "path":None,"confidence":None,"reason":e1 or e2}
    if e1 or e2:
        return wire(result)
    ta, va = _curve(a)
    tb, vb = _curve(b)
    if va is None or vb is None:
        return wire({**result,"reason":"flat_energy"})
    # Bounded by a fifth of observed elapsed time. At most two consecutive
    # horizontal or vertical steps; retain direction as part of the DP state.
    costs = {(0,0,0):0.0}
    parent = {}
    last = (len(a),len(b))
    for i,t in enumerate(ta,1):
        for j,u in enumerate(tb,1):
            if abs(t-u) > Fraction(1,5):
                continue
            error = abs(float(va[i-1]-vb[j-1]))
            for di,dj in ((1,1),(1,0),(0,1)):
                for old in (0,-1,1,-2,2):
                    prev = (i-di,j-dj,old)
                    if prev not in costs:
                        continue
                    run = 0 if di == dj else max(0,old)+1 if di else min(0,old)-1
                    if abs(run) > 2:
                        continue
                    point = (i,j,run)
                    value = costs[prev]+error+(0.05 if run else 0)
                    if value < costs.get(point,float("inf")):
                        costs[point],parent[point] = value,prev
    tails = [k for k in costs if k[:2] == last]
    if not tails:
        return wire({**result,"reason":"outside_alignment_band"})
    cur = min(tails,key=costs.get)
    total = costs[cur]
    path = []
    while cur in parent:
        i,j,_ = cur
        path.append({k:{"source_frame":r["source_frame"],"pts":r["pts"]}
                     for k,r in (("reference",a[i-1]), ("candidate",b[j-1]))})
        cur = parent[cur]
    return wire({**result, "status":"ok", "mean_cost":total/len(path),
                 "path":list(reversed(path)), "reason":None})
