"""Single-pass camera measurement over an existing 01 frame source."""
from __future__ import annotations

from pathlib import Path
from hashlib import sha256
import json

import cv2
import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import digest, wire_tick, file_digest
from . import ALGORITHM, SCHEMA
from .contract import Inputs, require, read_rows
from .geometry import gray, estimate
from .trajectory import annotate_jitter, summarize
from .path_review import AnchorReview, refine
from .vibration import profiles


def implementation():
    here = Path(__file__).resolve().parent
    sources = list(here.glob("*.py"))+list((here/"upstream").glob("*.py"))
    return digest({p.relative_to(here).as_posix():file_digest(p) for p in sources})


def observe(result, index_rows, pixels, transitions=None, *, cancel=None, drift_review=True):
    """pixels yields (absolute display ordinal, display-corrected BGR or grey)."""
    cfg = Inputs(result,transitions)
    cv2.setNumThreads(1)
    cv2.ocl.setUseOpenCL(False)
    rows = []
    raster=sha256()
    index=sha256(b"[")
    current = iter(cfg.shots)
    shot = next(current)
    prev = last_tick = matrix = anchor = shape = None
    guard = AnchorReview(cfg)
    for j,(clock,frame) in enumerate(zip(index_rows,pixels,strict=True)):
        check_cancel(cancel,"camera03")
        i = cfg.start+j
        number,picture = frame
        require(i < cfg.end and type(number) is int and number==i,"Wrong display-frame identity")
        ref,tick = cfg.stamp(clock,i)
        if j:
            index.update(b",")
        index.update(json.dumps(clock,sort_keys=True,separators=(",",":"),
                                ensure_ascii=False,allow_nan=False).encode())
        require(last_tick is None or tick>=last_tick,"Timestamp discontinuity")
        if i==shot["end_frame"]:
            shot=next(current)
        image = gray(picture)
        raster.update(f"{number}:{picture.shape}:{picture.dtype}:".encode())
        raster.update(picture.tobytes())
        if shape is None:
            shape = image.shape
            require(cfg.analysis_size is None or cfg.analysis_size==list(shape[::-1]),
                    "Different analysis size")
            w,h = cfg.size
            require(abs(w*shape[0]-h*shape[1])<=max(w,h),"Wrong display aspect ratio")
        require(image.shape==shape,"Variable frame geometry")
        old = rows[-1] if rows else None
        dt = float((tick-last_tick)*cfg.unit) if old else None
        row = dict(**ref, shot_id=shot["shot_id"],
                   from_frame=i-1 if old else None,from_pts=old["pts"] if old else None,
                   delta_ms=dt*1000 if old else None,
                   clock_status=("not_applicable" if not old else "duplicate" if dt==0 else
                                "estimated" if ref["timestamp_source"]!="pts" or old["timestamp_source"]!="pts"
                                else "measured"),
                   status="not_applicable",reason=None,anchor_frame=None,
                   background_transform=None,inverse_background_transform=None,
                   cumulative_transform=None,inverse_cumulative_transform=None,
                   inverse_available=False,shift_xy_px=None,scale=None,rotation_deg=None,
                   path_xy_px=None,path_scale=None,path_rotation_deg=None,
                   velocity_xy_px_s=None,log_scale_rate_s=None,rotation_rate_deg_s=None,
                   acceleration_xy_px_s2=None,directions=[],confidence=None,evidence={})
        m = None
        excluded = cfg.frames.overlaps(i,i+1)
        if not old:
            row["reason"] = "initial_frame" if not excluded else "excluded_frame"
        elif cfg.blocked(i-1,i):
            row["reason"] = "excluded_frame" if excluded else "boundary_or_excluded_pair"
        else:
            m,reason,info = estimate(prev,image,cfg.size)
            row.update(status="unknown" if m is None else "measured",reason=reason,evidence=info)
        if m is None:
            matrix = anchor = None
            guard.reset()
            if row["status"]=="unknown":
                row["directions"]=["unknown"]
            elif not excluded:
                row.update(anchor_frame=i,cumulative_transform=np.eye(3).tolist(),
                           inverse_cumulative_transform=np.eye(3).tolist())
            row["anchor_status"]=("unobservable" if row["status"]=="unknown" else
                                  "excluded" if excluded else "initial" if not old else "restart")
            row["confirmed_cut"]=i in cfg.cuts
        else:
            if matrix is None:
                anchor = i-1
                matrix = np.eye(3)
            matrix = m @ matrix
            row.update(anchor_frame=anchor,anchor_status="tracked",confirmed_cut=False,
                       anchor_basis=("post_loss" if old["status"]=="unknown" else
                                     "post_cut" if old["confirmed_cut"] else
                                     old.get("anchor_basis",old["anchor_status"])),
                       raw_background_transform=m.tolist(),
                       raw_cumulative_transform=matrix.tolist(),confidence=info["confidence"])
            if drift_review:
                guard.add(anchor,prev,image,row,last_tick,tick,matrix)
        rows.append(row)
        prev,last_tick = image,tick
    require(len(rows)==cfg.end-cfg.start,"Truncated frame stream")
    index.update(b"]")
    inputs=dict(result_digest=digest(result),index_digest=index.hexdigest(),pixel_digest=raster.hexdigest())
    binding=cfg.verify_inputs(inputs)
    check_cancel(cancel,"camera03")
    refine(rows,guard.checks,cfg.size,cancel)
    annotate_jitter(rows)
    return dict(schema_version=SCHEMA,algorithm_version=ALGORITHM,implementation_sha256=implementation(),
                source_id=cfg.source,
                stream_index=cfg.stream,time_base=cfg.base,origin_us=wire_tick(cfg.origin_us),
                source_range=[cfg.start,cfg.end],selection=dict(result["selection"]),
                **inputs,input_binding=binding,
                transition_algorithm_version=transitions.get("algorithm_version") if transitions else None,
                transition_implementation_sha256=transitions.get("implementation_sha256") if transitions else None,
                mask_policy=cfg.mask_policy,mask_warnings=cfg.mask_warnings,
                source_versions=dict(result["versions"]), display_size_wh=list(cfg.size),
                numerical_versions={"numpy":np.__version__,"opencv":cv2.__version__},
                upstream_manifest_sha256=file_digest(Path(__file__).resolve().parents[1]/"licenses/manifest.json"),
                velocity_reference="anchor_center", direction_reference="background",
                analysis_size_wh=list(shape[::-1]),coordinate_system="display_xy_right_down_cw",
                matrix_convention="column_previous_to_current_anchor_to_current",
                segment_domain="pair_end_frame",confidence_type="uncalibrated_support",
                transition_schema=transitions["schema_version"] if transitions is not None else None,
                transition_identity=cfg.mask_identity,transition_digest=digest(transitions),
                excluded_frames=cfg.frames.spans, excluded_pair_end_frames=cfg.tails.spans,
                drift_review=drift_review,drift_checks=guard.checks,
                vibration=profiles(rows,cfg.size,cancel),steps=rows,segments=summarize(rows,cfg.size),
                counts={s:sum(v["status"]==s for v in rows)
                        for s in ("measured","unknown","not_applicable")})


def from_files(result_path,index_path,pixels,transition_path=None,**options):
    """Read sidecars only. A pixel iterator is required, never start a decoder."""
    def load(path):
        return json.loads(Path(path).read_text(encoding="utf-8-sig"))
    return observe(load(result_path),read_rows(index_path),pixels,
                   load(transition_path) if transition_path is not None else None,**options)
