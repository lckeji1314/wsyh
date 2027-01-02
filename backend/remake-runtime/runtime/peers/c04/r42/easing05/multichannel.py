"""Linked scalar reports with replay at the original presentation slots."""
import math
from engine.common.serialization import digest
from .fit import _fit_track, needs_review, replay, samples
from . import VERSION

CHANNELS=("x","y","width","height","scale_x","scale_y","rotation_deg","opacity")
_HISTORICAL_PAIRS={("05.2.2","04.3.7"),("05.3.0","04.4.0")}


def fit_channels(motion,track_id,space="screen",*,cancel=None,_carry=None):
    motion_digest=digest(motion)
    tracks={key:_fit_track(motion,track_id,key,space,cancel=cancel,motion_digest=motion_digest,
                           carry=_carry) for key in CHANNELS}
    first=tracks["x"]
    meta={k:first[k] for k in ("source_id","stream_index","time_base","selection","start_frame",
         "end_frame_exclusive","display_size","track_id","space","input_digest","input_algorithm",
         "source_versions","pixel_digest","binding_digest","index_digest","result_digest",
         "source_version","evidence_status")}
    if _carry is not None:
        meta["continuation"]=dict(_carry)
    return dict(**meta,schema_version="c05.multichannel.1",algorithm_version=VERSION,
                coordinate_space="display_xy_right_down_cw",channels=tracks,
                channel_digests={k:digest(v) for k,v in tracks.items()})


def replay_channels(bundle,*,motion=None):
    if bundle.get("schema_version")!="c05.multichannel.1" or set(bundle["channels"])!=set(CHANNELS):
        raise ValueError("Incomplete channel bundle")
    if motion is not None and digest(motion)!=bundle["input_digest"]:
        raise ValueError("Wrong motion input")
    current=bundle.get("algorithm_version")==VERSION
    if not current and (bundle.get("algorithm_version"),bundle.get("input_algorithm")) not in _HISTORICAL_PAIRS:
        raise ValueError("Unsupported or mixed curve algorithm")
    common=("source_id","stream_index","time_base","selection","start_frame","end_frame_exclusive",
            "display_size","source_version","source_versions","index_digest","binding_digest",
            "pixel_digest","result_digest","evidence_status")
    if motion is not None and (bundle["input_algorithm"]!=motion["algorithm_version"] or
            any(digest(bundle[k])!=digest(motion.get(k)) for k in common)):
        raise ValueError("Different source or selection in motion report")
    if bundle["coordinate_space"]!="display_xy_right_down_cw":
        raise ValueError("Unknown coordinate space")
    first=bundle["start_frame"]
    axis=bundle["channels"]["x"]["raw"]
    if len(axis)!=bundle["end_frame_exclusive"]-first:
        raise ValueError("Truncated sample axis")
    rows=[{**{k:v[k] for k in ("source_frame","pts","effective_pts","timestamp_source","anchor_frame")},
           "identity_level":v.get("identity_level"),"seed_basis":v.get("seed_basis"),
           "values":{},"status":{},"basis":{}} for v in axis]
    for key,track in bundle["channels"].items():
        if (digest(track)!=bundle["channel_digests"][key] or track["property"]!=key or
            any(digest(track[k])!=digest(bundle[k]) for k in (*common,"input_digest","input_algorithm",
                "algorithm_version","space","track_id"))):
            raise ValueError("Mixed track or changed content")
        # A historical bundle has neither the new fields nor the new input
        # version. Changing the function version alone cannot skip validation.
        if not current and any("identity_level" in r or "seed_basis" in r for r in track["raw"]):
            raise ValueError("Mixed current and historical observations")
        if motion is not None and current:
            source=list(samples(motion,bundle["track_id"],key,bundle["space"],
                                _carry=bundle.get("continuation")))
            if digest(source)!=digest(track["raw"]):
                raise ValueError("Raw samples differ from 04")
        statuses=["unknown"]*len(rows)
        for seg in track["segments"]:
            a,b=seg["start_frame"]-first,seg["end_frame_exclusive"]-first
            if not 0<=a<b<=len(rows):
                raise ValueError("Out-of-range segment")
            keys=seg["keyframes"]
            if (not keys or keys[0]["source_frame"]!=first+a or
                    keys[-1]["source_frame"] not in (first+b-1,first+b) or
                    keys[-1]["source_frame"]>=first+len(rows)):
                raise ValueError("Keyframe outside the segment")
            if current:
                end=keys[-1]["source_frame"]-first+1
                review=needs_review(track["raw"][a:end])
                if seg.get("identity_review_required",False) is not review:
                    raise ValueError("Changed curve identity review requirement")
            for keyframe in keys:
                rel=keyframe["source_frame"]-first
                if not a<=rel<=b or rel>=len(rows):
                    raise ValueError("Invalid interior key")
                source=track["raw"][rel]
                if (source["pts"]!=keyframe["pts"] or source["value"]!=keyframe["value"] or
                        source["unavailable_reason"] or source["anchor_frame"]!=seg["anchor_frame"]
                        or rel>a and source["break_before"]):
                    raise ValueError("Keyframe does not identify a usable source sample")
            for j in range(a,b):
                raw=track["raw"][j]
                if (statuses[j]!="unknown" or raw["unavailable_reason"] or
                    (j>a and raw["break_before"]) or raw["anchor_frame"]!=seg["anchor_frame"]):
                    raise ValueError("Curve crosses a gap or anchor")
                statuses[j]="raw_fallback" if seg["kind"]=="raw" else seg["fit_status"]
        for j,(row,pt,value) in enumerate(zip(rows,track["raw"],replay(track),strict=True)):
            if (pt["source_frame"]!=first+j or any(pt[k]!=row[k] for k in
                    ("pts","effective_pts","timestamp_source","anchor_frame"))
                    or any(pt.get(k)!=row[k] for k in ("identity_level","seed_basis"))):
                raise ValueError("Frame identity mismatch")
            if (value is None)!=(pt["unavailable_reason"] is not None):
                raise ValueError("Unexpected interpolation or omitted measurement")
            if value is not None and not math.isfinite(value):
                raise ValueError("Non-finite replay")
            state=statuses[j]
            if value is not None and ((key=="opacity" and not 0<=value<=1)
                    or (key in ("width","height","scale_x","scale_y") and value<=0)):
                value,state=pt["value"],"raw_fallback"
            row["values"][key]=value
            row["status"][key]=state
            row["basis"][key]=pt["measurement_basis"] or pt["unavailable_reason"] or pt["region_status"]
    return rows
