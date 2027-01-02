"""Sample-only compositor with separate layer and exact visible-picture evidence.

The compiler checks source pixels but retains only hashes and residual summaries.
Missing poses never acquire keys. A source-equal stack may be replayed even when
one layer is unobserved. An edit invalidates this fallback wherever pixels change.
"""
from copy import deepcopy

import numpy as np

from engine.common.serialization import digest, file_digest
from f09_bridge.exchange import inside, blocked
from f09_product.appearance import pixel_id
from f09_product.contracts import integer
from r4 import composite as v4
from r4.composite import bind_inputs, need, over, straight

SCHEMA = "f11.composite.v41"
VERSION = "11.4.1"


def _implementation():
    """Fingerprint the loaded numerical and compositor sources, not the install path."""
    from easing05 import fit, models, multichannel
    from f11_motion import program
    from vendor11 import openmotion
    return digest([file_digest(p) for p in (
        __file__, v4.__file__, program.__file__, openmotion.__file__,
        fit.__file__, models.__file__, multichannel.__file__)])


def _catalog(scene):
    out = {}
    tracks = set()
    for layer in scene["layers"]:
        asset = layer["clip"]["layer"]
        slot = layer["slot"]
        track = asset["track_id"]
        need(slot not in out and track not in tracks, "DUPLICATE_LAYER_IDENTITY")
        tracks.add(track)
        out[slot] = dict(z=layer["z"], asset=deepcopy(asset), curve_digest=layer["curve_digest"])
    return out


def _declarations(scene, catalog, hidden):
    """Only an explicit, source-bound author decision can assert hidden intent."""
    slots = {}
    lo, hi = (scene["selection"][k] for k in ("start_frame", "end_frame"))
    for command in hidden:
        slot = command["slot"]
        a, b = command["start_frame"], command["end_frame_exclusive"]
        need(command.get("origin") in ("author", "operator")
             and command.get("source_id") == scene["source_id"]
             and command.get("index_digest") == scene["receipt"]["index_digest"]
             and command.get("stream_index") == scene["stream_index"]
             and slot in catalog and command.get("asset") == catalog[slot]["asset"],
             "HIDDEN_BINDING")
        need(integer(a) and integer(b) and lo <= a < b <= hi
             and (a+1 == b or not blocked(a, b-1, scene["exclude_pair_end_frames"])),
             "HIDDEN_INTERVAL")
        for i in range(a, b):
            need(not inside(i, scene["exclude_frames"]) and (slot, i) not in slots,
                 "HIDDEN_OVERLAP")
            slots[slot, i] = command["origin"]
    return slots


def _stack(player, raw):
    canvas = player.blank.copy()
    for row in raw["layers"]:
        if row["slot"] in raw["patches"]:
            canvas = over(canvas, raw["patches"][row["slot"]])
    return straight(canvas)


def _stats(source, prediction):
    diff = np.any(source != prediction, axis=2)
    y, x = np.nonzero(diff)
    return dict(prediction_digest=pixel_id(prediction), changed_pixels=len(x),
                changed_xywh=None if not len(x) else
                [int(x.min()), int(y.min()), int(x.max()-x.min()+1), int(y.max()-y.min()+1)])


def _inspect(player, report, bgr, catalog, declarations):
    i, pts = report["source_frame"], report["pts"]
    witness = dict(source_frame=i, pts=pts, source_digest=pixel_id(bgr),
                   missing={}, visible_stack="not_applicable")
    if pts is None or report["timestamp_source"] != "pts" or report["frame_excluded"]:
        witness["visible_stack"] = "time_or_transition_excluded"
        return witness
    raw = player.at(i, pts)
    observations = {obs["track_id"]: obs for obs in report["observations"]}
    missing = set(raw["missing"])
    possible = bool(raw["patches"]) and raw["timing_status"] == "measured" and player.has_background
    for slot, identity in catalog.items():
        obs = observations.get(identity["asset"]["track_id"])
        if (slot, i) in declarations:
            need(slot in missing and obs is None, "HIDDEN_OBSERVATION_CONFLICT")
            reason = "declared_hidden"
        elif slot not in missing:
            continue
        elif obs is None:
            reason = "unobserved"
        elif obs.get("state") in ("lost", "occluded"):
            reason = "tracking_" + obs["state"]
        else:
            reason = "incomplete_parameters"
        witness["missing"][slot] = reason
        possible &= reason in ("declared_hidden", "unobserved")
    if not missing:
        return witness
    if not possible:
        witness["visible_stack"] = "insufficient_evidence"
        return witness
    # Equality is tested on every channel at every display pixel. No truth, mask
    # inferred from a missing layer, transition interpolation or MAE tolerance.
    witness.update(_stats(bgr, _stack(player, raw)[:, :, :3]))
    witness["visible_stack"] = "exact" if not witness["changed_pixels"] else "unexplained_residual"
    return witness


def _package(project, evidence):
    scene = deepcopy(project)
    scene.update(schema_version=SCHEMA, algorithm_version=VERSION,
                 parent_v4_digest=project["program_digest"], evidence41=deepcopy(evidence))
    scene["program_digest"] = v4.stamp(scene)
    return scene


def _project(scene):
    need(scene.get("schema_version") == SCHEMA and scene.get("algorithm_version") == VERSION
         and scene.get("program_digest") == v4.stamp(scene), "STALE_PROJECT")
    evidence = scene["evidence41"]
    need(evidence["catalog"] == _catalog(scene), "LAYER_LOST_OR_REBOUND")
    need(evidence["implementation_sha256"] == _implementation(), "CHANGED_IMPLEMENTATION")
    project = deepcopy(scene)
    project.pop("evidence41")
    project.update(schema_version=v4.SCHEMA, algorithm_version=v4.VERSION,
                   program_digest=project.pop("parent_v4_digest"))
    need(v4.stamp(project) == project["program_digest"], "MODIFIED_SOURCE_PROJECT")
    return project


def compile_scene(result, refs, receipt, motion, transitions, entries, *,
                  pixels, assets, background=None, hidden=()):
    """Compile a bounded display-space scene. `pixels` is the same indexed BGR sequence as 05.

    `assets` is the caller's complete slot -> (10 page, BGR) map. Each entry binds
    one track to a crop, an explicit z and its real C05 screen bundle. Author
    declarations are separate from analytical observations and are optional.
    """
    need(bind_inputs(result, refs, pixels) == receipt, "SOURCE_PIXELS_CHANGED")
    need(transitions.get("selection") == result["selection"]
         and transitions.get("display_size_wh") == motion["display_size"], "TRANSITION_SELECTION")
    need(set(assets) == {entry["slot"] for entry in entries}, "LAYER_LOST_OR_REBOUND")
    project = v4.compile_scene(result, refs, receipt, motion, transitions, entries,
                               background=background)
    catalog = _catalog(project)
    hidden = list(hidden)
    commands = _declarations(project, catalog, hidden)
    player = v4.Player(project, assets, background)
    rows = [_inspect(player, obs, bgr, catalog, commands)
            for obs, (_, bgr) in zip(motion["frames"], pixels, strict=True)]
    evidence = dict(implementation_sha256=_implementation(), catalog=catalog,
                    source_project_digest=project["program_digest"], hidden=hidden,
                    rows=rows, edits=[], coordinates="display_xywh_right_down_clockwise")
    return _package(project, evidence)


def edit(scene, slot, axis, frame, value):
    project = _project(scene)
    changed = v4.edit(project, slot, axis, frame, value)
    evidence = deepcopy(scene["evidence41"])
    evidence["edits"].append(dict(parent=scene["program_digest"], slot=slot, axis=axis,
                                  source_frame=frame, value=value))
    return _package(changed, evidence)


def _annotate(raw, witness, catalog):
    # Report geometric coverage separately from opacity. A translucent occluder
    # leaves a positive contribution from layers beneath it.
    transmission = None
    for row in reversed(raw["layers"]):
        slot = row["slot"]
        row.update(catalog[slot])
        row["visibility_scope"] = "known_stack_only" if raw["missing"] else "rendered_stack"
        if slot not in raw["patches"]:
            row.update(visibility=witness["missing"].get(slot, "unknown"), visible_pixels=None,
                       support_pixels=None, hidden_by_opaque_pixels=None)
            continue
        alpha = raw["patches"][slot][:, :, 3]
        positive = alpha > 0
        n = int(positive.sum())
        visible = n if transmission is None else int(np.count_nonzero(positive & (transmission > 0)))
        if row["values"]["opacity"] == 0:
            state = "transparent"
        elif n == 0:
            state = "no_raster_support"
        elif visible == 0:
            state = "fully_occluded"
        elif visible < n:
            state = "partly_occluded"
        else:
            state = "visible"
        row.update(visibility=state, visible_pixels=visible, support_pixels=n,
                   hidden_by_opaque_pixels=n-visible)
        transmission = 1-alpha if transmission is None else transmission*(1-alpha)


class Player:
    """Read-only playback. Unknown poses remain missing even on pixel-verified frames."""

    def __init__(self, scene, assets, background=None, *, expected_receipt=None):
        project = _project(scene)
        if expected_receipt is not None:
            need(expected_receipt == project["receipt"], "INPUT_DIGEST")
        self.evidence = deepcopy(scene["evidence41"])
        need(set(assets) == set(self.evidence["catalog"]), "LAYER_LOST_OR_REBOUND")
        self.player = v4.Player(project, assets, background)
        need(len(self.evidence["rows"]) == len(self.player.clock), "CLOCK_COUNT")
        self.identity = {k: deepcopy(scene[k]) for k in ("source_id", "stream_index", "time_base",
                         "selection", "display_size_wh", "input_digest", "program_digest")}

    def at(self, source_frame, pts):
        raw = self.player.at(source_frame, pts)
        witness = self.evidence["rows"][source_frame-self.player.start]
        need(witness["source_frame"] == source_frame and witness["pts"] == pts, "CLOCK_BINDING")
        _annotate(raw, witness, deepcopy(self.evidence["catalog"]))
        raw["identity"] = deepcopy(self.identity)
        raw["source_evidence"] = deepcopy(witness)
        raw["measured_layers"] = len(raw["patches"])
        raw["picture_basis"] = "known_layers" if raw["bgra"] is not None else "unknown"
        if not self.player.has_background:
            if raw["bgra"] is not None:
                raw.update(status="foreground_only", picture_basis="foreground_only")
            return raw
        if witness["visible_stack"] == "exact":
            # This produces a new raster strictly from layers, never from source pixels.
            canvas = _stack(self.player, raw)
            if pixel_id(canvas[:, :, :3]) == witness["source_digest"]:
                raw.update(bgra=canvas, status="pixel_verified", picture_basis="visible_stack_exact")
            else:
                raw["picture_basis"] = "edit_invalidated_witness"
        return raw
