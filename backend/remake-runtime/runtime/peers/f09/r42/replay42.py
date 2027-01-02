"""F11.4.2, bounded display-space replay on top of the signed R4.1 player.

Callers own the 01 clock, release audit, clip linkage and reviewed 10 assets.
No local fixture, source frame, executable effect or implicit visibility in playback.
"""
from copy import deepcopy
import math

import numpy as np

import motion41 as _prior
from easing05 import VERSION as CURVE_VERSION
from engine.common.serialization import digest, file_digest, wire_tick
from f09_bridge.exchange import inside
from f09_product.appearance import pixel_id
from f09_product.contracts import integer, tick
from r4.composite import need, over, straight

SCHEMA = "f11.replay.v42"
VERSION = "11.4.2"
MAX_PIXELS = 24_000_000


def _implementation():
    from f09_bridge import exchange
    from f09_product import appearance, contracts
    return digest([_prior._implementation(), CURVE_VERSION, np.__version__,
                   *(file_digest(path) for path in
                     (__file__, exchange.__file__, appearance.__file__, contracts.__file__))])


def source_key(receipt, motion, packet, entries, *, background):
    """Compute on receipt of trusted inputs. Keep this key separate from a cached project."""
    return digest([SCHEMA, VERSION, _implementation(), receipt, motion, packet, entries,
                   None if background is None else pixel_id(background)])


def _validate(result, refs, receipt, motion, packet, entries, proof04):
    a, audit = packet["report"], packet["audit"]
    from transitions41.contracts import ALGO, implementation
    if packet["schema_version"] == "a02.reconcile.4.2":
        from plan02 import VERSION as ALGO, implementation
    need(packet["schema_version"] in ("a02.reconcile.4.1", "a02.reconcile.4.2")
         and a["algorithm_version"] == ALGO and a["implementation_sha256"] == implementation()
         and audit["eligible_for_joint_motion"] is True and audit["status"] == "measured"
         and not audit["reasons"] and not audit["unresolved_conflicts"]
         and not audit["projection_conflicts"] and not audit["missing_slots"]
         and not audit["duplicate_slots"] and audit["frames_read"] == len(refs)
         and audit["confirmed_breaks"] == a["break_frames"] == result["cuts"]
         and audit["source_binding"] == receipt
         and audit["implementation_sha256"] == a["implementation_sha256"]
         and audit["report_digest"] == digest(a)
         and audit["observation_digest"] == digest(packet["observations"])
         and audit["projection_digest"] == digest(packet["projections"]), "A02_NOT_BOUND")
    need(a["display_size_wh"] == a["analysis_size_wh"] == motion["display_size"]
         == motion.get("analysis_size", motion["display_size"]), "DISPLAY_PIXELS_REQUIRED")
    need(all(e["bundle"]["algorithm_version"] == CURVE_VERSION for e in entries),
         "WRONG_05_VERSION")
    # Synthetic numbers stay synthetic. Only a separately verified C04 handoff
    # can claim real tracked coordinates. No synthetic-to-bound conversion.
    if motion["evidence_status"] == "synthetic_numeric":
        proof = [receipt, motion["frames"]]
        if "transition_digest" in motion:
            need(motion["transition_digest"] == audit["report_digest"], "NUMERIC_A02")
            proof.append(motion["transition_digest"])
        need(proof04 is None and result.get("synthetic") is True
             and motion["binding_digest"] == digest(proof), "NUMERIC_BINDING")
    else:
        need(motion["evidence_status"] == "bound" and "segment" not in motion
             and motion["coordinate_space"] == "display_xywh"
             and motion["axes"] == "x_right_y_down_clockwise_positive"
             and motion["upstream_versions"]["transitions"] == a["algorithm_version"]
             and isinstance(proof04, dict) and proof04.get("schema_version") == "c04-binding-1"
             and proof04["producer_files"] and not proof04["caller_bound_only"]
             and proof04["binding_digest"] == motion["binding_digest"]
             == digest({k:v for k,v in proof04.items() if k != "binding_digest"})
             and proof04["transitions_digest"] == audit["report_digest"]
             and proof04["cuts"] == result["cuts"]
             and all(proof04[k] == motion[k] for k in (*receipt, "source_id", "stream_index",
                     "selection", "display_size", "source_versions", "time_base")), "C04_NOT_BOUND")
    previous = None
    for ref, frame in zip(refs, motion["frames"], strict=True):
        pts, effective = tick(ref["pts"]), tick(ref["effective_pts"])
        need(effective is not None and ref["pts"] == wire_tick(pts)
             and ref["effective_pts"] == wire_tick(effective)
             and (previous is None or effective >= previous)
             and type(frame["repeated_time"]) is bool
             and (previous is None or frame["repeated_time"] == (previous == effective))
             and type(frame["frame_excluded"]) is bool
             and frame["pair_status"] in {"eligible", "excluded", "not_applicable"},
             "CLOCK_OR_PAIR")
        previous = effective


def _raster(patch, size, *, x, y, width, height, rotation_deg, opacity):
    """Pixel centres in display space -> half-open texel cells in crop space.

    Keep the inverse transform in float64 up to the cell decision. The previous
    warpAffine nearest path can choose the adjacent cell at quantized edges.
    Work only in the projected bounds. Output matches R4's premultiplied BGRA.
    """
    out = np.zeros((size[1], size[0], 4), np.float32)
    theta = math.radians(rotation_deg)
    c, s = math.cos(theta), math.sin(theta)
    rx = (abs(c)*width + abs(s)*height) / 2
    ry = (abs(s)*width + abs(c)*height) / 2
    l, r = max(0, math.floor(x-rx)), min(size[0], math.ceil(x+rx))
    t, b = max(0, math.floor(y-ry)), min(size[1], math.ceil(y+ry))
    if l >= r or t >= b or not opacity:
        return out
    h, w = patch.shape[:2]
    yy, xx = np.ogrid[t:b, l:r]
    dx, dy = xx + 0.5 - x, yy + 0.5 - y
    col = np.floor((dx*c + dy*s)*(w/width) + w/2)
    row = np.floor((dy*c - dx*s)*(h/height) + h/2)
    valid = (col >= 0) & (col < w) & (row >= 0) & (row < h)
    view = out[t:b, l:r]
    view[valid, :3] = patch[row[valid].astype(int), col[valid].astype(int)] * opacity
    view[valid, 3] = opacity
    return out


def _render(player, i, pts):
    # R4.1 still owns the crop, curve, declarations, gap and exact PTS checks.
    row = player.at(i, pts)
    row["bgra"] = None
    row["patches"].clear()
    canvas = player.player.blank.copy()
    for layer, (slot, patch, _, _) in zip(row["layers"], player.player.layers, strict=True):
        need(layer["slot"] == slot, "LAYER_ORDER")
        if "values" in layer:
            raster = _raster(patch, player.player.size, **layer["values"])
            row["patches"][slot] = raster
            canvas = over(canvas, raster)
    _prior._annotate(row, row["source_evidence"], deepcopy(player.evidence["catalog"]))
    return row, straight(canvas) if row["patches"] else None


def _seal(project):
    project["program_digest"] = digest({k:v for k,v in project.items() if k != "program_digest"})
    return project


def _verify(project, key, expected_program_digest=None):
    need(project["schema_version"] == SCHEMA and project["algorithm_version"] == VERSION
         and key == project["source_key"] and project["implementation_sha256"] == _implementation()
         and project["program_digest"] == digest({k:v for k,v in project.items()
                                                  if k != "program_digest"}), "STALE_REPLAY")
    # The input key deliberately survives edits. A separately held project
    # digest is the only evidence that this is the expected edited revision.
    if expected_program_digest is not None:
        need(expected_program_digest == project["program_digest"], "STALE_EDIT_REVISION")


def compile_scene(result, refs, receipt, motion, packet, entries, *,
                  pixels, assets, background, expected_key, proof04=None):
    """Use A41/A42 reconcile and C05 screen bundles on one complete bounded selection."""
    need(0 < len(refs) == len(pixels) == len(motion["frames"]) <= 192
         and 1 <= len(entries) <= 8 and result["media"]["width"]*result["media"]["height"]
         * len(refs) <= MAX_PIXELS, "SAMPLE_LIMIT")
    need(source_key(receipt, motion, packet, entries, background=background) == expected_key,
         "WRONG_REPLAY_INPUT")
    _validate(result, refs, receipt, motion, packet, entries, proof04)
    scene = _prior.compile_scene(result, refs, receipt, motion, packet["report"], entries,
                                 pixels=pixels, assets=assets, background=background)
    player = _prior.Player(scene, assets, background, expected_receipt=receipt)
    evidence = []
    for frame, (_, target), witness in zip(motion["frames"], pixels,
                                          player.evidence["rows"], strict=True):
        info = {o["track_id"]: {k:o.get(k) for k in
                ("identity_status", "identity_level", "seed_basis", "state", "association_status",
                 "association_break", "opacity_status")}
                for o in frame["observations"]}
        item = dict(observations=info, gap_basis="not_applicable",
                    repeated_time=frame["repeated_time"], excluded=frame["frame_excluded"])
        missing = witness["missing"]
        if missing:
            item["gap_basis"] = "insufficient_evidence"
            if (background is not None and all(v == "unobserved" for v in missing.values())
                    and not frame["repeated_time"] and not frame.get("review_required")
                    and not frame.get("geometry_candidates")):
                row, picture = _render(player, witness["source_frame"], witness["pts"])
                if row["timing_status"] == "measured" and picture is not None:
                    item.update(_prior._stats(target, picture[:, :, :3]))
                    item["gap_basis"] = ("unexplained_residual" if item["changed_pixels"]
                                         else "exact_visible_stack")
        evidence.append(item)
    program = dict(schema_version=SCHEMA, algorithm_version=VERSION,
                   implementation_sha256=_implementation(), source_key=expected_key,
                   a02_packet_digest=digest(packet), analysis_size_wh=packet["report"]["analysis_size_wh"],
                   curve_version=CURVE_VERSION, scene=scene, evidence=evidence)
    return _seal(program)


def edit(project, slot, axis, frame, value, *, expected_program_digest=None):
    """Existing keys only. Preserve the original evidence and versioned input key."""
    _verify(project, project["source_key"], expected_program_digest)
    revised = deepcopy(project)
    revised["scene"] = _prior.edit(project["scene"], slot, axis, frame, value)
    return _seal(revised)


class Player:
    """For cache reads supply both independently retained source and revision digests."""
    def __init__(self, project, assets, background, *, expected_key, expected_program_digest=None):
        _verify(project, expected_key, expected_program_digest)
        scene = project["scene"]
        self._base = _prior.Player(scene, assets, background, expected_receipt=scene["receipt"])
        self._evidence = deepcopy(project["evidence"])
        self._identity = dict(self._base.identity, source_key=expected_key,
                              program_digest=project["program_digest"],
                              parent_v41_digest=scene["program_digest"],
                              revision_status=("source_key_only" if expected_program_digest is None
                                               else "expected_program_verified"),
                              analysis_size_wh=project["analysis_size_wh"],
                              evidence_status=scene["evidence_status"])
        self._edited = bool(scene["edits"])

    def at(self, source_frame, pts):
        """Return bound evidence and optional BGRA. No source pixels are read here."""
        player = self._base
        need(integer(source_frame) and player.player.start <= source_frame < player.player.stop,
             "OUT_OF_SELECTION")
        j = source_frame - player.player.start
        ref = player.player.clock[j]
        need(type(ref["pts"]) is type(pts) and ref["pts"] == pts, "WRONG_PTS")
        proof = self._evidence[j]
        status = dict(schema_version=SCHEMA, algorithm_version=VERSION,
                      identity=deepcopy(self._identity), ref=dict(ref), status="unreconstructable",
                      edited=self._edited, source_exact=None, missing=[], patches={}, layers=[],
                      measured_layers=0, bgra=None, review_required=True)
        if ref["timestamp_source"] != "pts" or pts is None:
            return dict(status, picture_basis="unmeasured_time")
        if proof["excluded"] or inside(source_frame, player.player.excluded):
            return dict(status, picture_basis="transition_excluded")
        if proof["repeated_time"]:
            return dict(status, picture_basis="repeated_time")
        row, picture = _render(player, source_frame, pts)
        for layer in row["layers"]:
            track = layer["asset"]["track_id"]
            layer["observation"] = deepcopy(proof["observations"].get(track))
        status.update({name:row[name] for name in
                       ("measured_layers", "patches", "missing", "layers", "timing_status")})
        if not player.player.has_background:
            return dict(status, picture_basis="unknown_background")
        if picture is None:
            return dict(status, picture_basis="no_observed_layer")
        if row["timing_status"] != "measured":
            return dict(status, picture_basis="repeated_time")
        witness = row["source_evidence"]
        exact = pixel_id(picture[:, :, :3]) == witness["source_digest"]
        if not row["missing"]:
            return dict(status, status="editable", bgra=picture, source_exact=exact,
                        picture_basis="known_layers")
        if proof["gap_basis"] != "exact_visible_stack":
            return dict(status, picture_basis=proof["gap_basis"])
        if not exact:
            return dict(status, picture_basis=("edit_invalidated_witness" if self._edited
                                              else "changed_witness"))
        return dict(status, status="pixel_fallback", bgra=picture, source_exact=True,
                    picture_basis="exact_visible_stack")
