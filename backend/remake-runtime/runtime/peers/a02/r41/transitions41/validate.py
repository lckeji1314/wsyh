"""Domain invariants beyond the structural draft schema; standard library only."""
from fractions import Fraction
import json
import math
import re

from .contracts import SCHEMA, require, tick
from .masks import masks, union


def validate(report):
    require(report["schema_version"]==SCHEMA,"SCHEMA")
    first,stop=report["source_range"]
    require(0 <= first < stop,"RANGE")
    if "input_evidence" in report:
        require(report["input_evidence"]["status"] in ("observed_unbound","verified_input_receipt"),
                "UNSUPPORTED_BINDING")
        if report["input_evidence"]["status"]=="verified_input_receipt":
            require(not report["input_evidence"]["missing"],"INCOMPLETE_RECEIPT")
        require(all(re.fullmatch("[a-f0-9]{64}",report.get(k,"")) for k in
                    ("source_id","result_digest","index_digest","pixel_digest","implementation_sha256")),
                "IDENTITY_DIGEST")
        require(report["selection"]["start_frame"]==first and report["selection"]["end_frame"]==stop,
                "SELECTED_DOMAIN")
        require(report["coordinates"]["roi_xywh"]==[0,0,*report["display_size_wh"]]
                and all(type(v) is int and v>0 for v in report["display_size_wh"]+report["analysis_size_wh"]),
                "DISPLAY_COORDINATES")
    unit=Fraction(report["time_base"])
    require(unit>0,"TIME_BASE")
    registered=report["break_frames"]
    require(sorted(set(registered))==registered and
            all(first<b<stop for b in registered),"BREAK_FRAMES")
    mandatory_pairs=[[b,b+1] for b in registered]
    mandatory_frames=[]
    for risk in report.get("edge_risks",[]):
        k=risk["source_frame"]
        require(k in (first,stop-1) and risk["reason"]=="saturated_window_edge"
                and risk["scene_continuity"]=="unknown","INVALID_EDGE_RISK")
        f,p=masks(first,stop,k,k+1)
        mandatory_pairs.extend(p)
        mandatory_frames.extend(f)
    previous_ticks={item["source_frame"]:item["effective_pts"] for item in report["time_anomalies"]}
    for item in report["time_anomalies"]:
        if item["duplicate_pts"]:
            j=item["source_frame"]
            if previous_ticks.get(j-1)==item["effective_pts"]:
                mandatory_pairs.append([j,j+1])
    observed=[]
    for lane in ("transitions","discovery_candidates","rejected_candidates"):
        for item in report[lane]:
            typ=item["type"]
            a,b,z=(item[k] for k in ("start_frame","center_frame","end_frame_exclusive"))
            require(first<=a<=b<=z<stop,"ANCHOR_RANGE")
            if item["origin"]=="01":
                observed.extend(item["boundary_frames"])
            if "evidence_status" in item:
                expected="insufficient" if typ=="unknown" else "rejected" if typ=="none" else "measured"
                require(item["evidence_status"]==expected,"EVIDENCE_STATUS")
            if lane=="discovery_candidates":
                require(item["origin"]=="discovery" and not item["boundary_frames"],"PROMOTED_DISCOVERY")
            require((lane=="rejected_candidates") == (typ=="none"),"INCORRECT_LANE")
            for pos,role,attr in ((a,"start","start_pts"),(b,"center","center_pts"),
                                  (z,"end_exclusive","end_pts_exclusive")):
                stamp=item["anchors"][role]
                require(stamp["source_frame"]==pos and stamp["pts"]==item[attr],"ANCHOR_ID")
                if pos in previous_ticks:
                    require(previous_ticks[pos]==stamp["effective_pts"],"CLOCK_ANOMALY")
                    if any(previous_ticks.get(pos+sign)==stamp["effective_pts"] for sign in (-1,1)):
                        require(stamp["duplicate_pts"] is True,"DUPLICATE_ANCHOR")
                require((stamp["timestamp_source"]=="pts")== (stamp["pts"] is not None),"ORIGINAL_PTS")
                if stamp["pts"] is not None:
                    require(tick(stamp["pts"])==tick(stamp["effective_pts"]),"ORIGINAL_PTS")
            if typ=="hard":
                require(a==b==z and item["duration_ms"]==0,"CUT_DURATION")
            elif typ=="unknown":
                require(not item["extent_known"] and item["uncertainty_reasons"]
                        and item["confidence"] is None and item["duration_ms"] is None,
                        "UNKNOWN_AS_MEASURED")
            elif typ!="none":
                require(a<=b<z,"CENTER_OUTSIDE")
                start=tick(item["anchors"]["start"]["effective_pts"])
                end=tick(item["anchors"]["end_exclusive"]["effective_pts"])
                require(start < end and round(float((end-start)*unit*1000),6)==item["duration_ms"],
                        "DURATION")
            for quantity in ("confidence","strength"):
                value=item[quantity]
                require(value is None or (math.isfinite(value) and 0<=value<=1),"NONFINITE_SCORE")
            if typ=="none" and item["evidence"].get("rejection")!="same_scene_flash":
                expected=masks(first,stop,b,b,b if item["origin"]=="01" else None)
            elif typ=="unknown" and a==z:
                expected=masks(first,stop,a,z,b if item["origin"]=="01" else None)
            else:
                expected=masks(first,stop,a,z,b)
            if item["origin"]=="photometric_artifact":
                require(typ=="none" and a<z and item["evidence"].get("rejection")=="same_scene_flash",
                        "UNVERIFIED_PHOTOMETRIC_EVENT")
            require(expected==(item["exclude_frames"],item["exclude_pair_end_frames"]),"MISSING_EXCLUSION")
            if item["origin"]=="01" or (item["origin"]=="photometric_artifact" and
                                        item["evidence"].get("rejection")=="same_scene_flash"):
                mandatory_frames+=item["exclude_frames"]
                mandatory_pairs+=item["exclude_pair_end_frames"]
    require(sorted(observed)==registered,"CHANGED_BOUNDARIES")
    require(report["exclude_frames"]==union(mandatory_frames) and
            report["exclude_pair_end_frames"]==union(mandatory_pairs),"MASK_MISMATCH")
    json.dumps(report,allow_nan=False)
    return report
