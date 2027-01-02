"""CPU comparisons on tight upright product crops. No detector, segmentation model or OCR."""
from dataclasses import dataclass
import hashlib

import cv2
import numpy as np

from .contracts import require

EDGE = 96
GRID = 6
KERNEL = np.ones((3,3),np.uint8)


@dataclass(frozen=True)
class View:
    edges: np.ndarray
    expanded: np.ndarray
    tone: np.ndarray
    chroma: np.ndarray
    usable: bool


def validate(image):
    require(isinstance(image,np.ndarray) and image.dtype == np.uint8 and image.ndim == 3
            and image.shape[2] == 3 and min(image.shape[:2]) > 0, "INVALID_BGR")


def pixel_id(image):
    validate(image)
    buf = np.ascontiguousarray(image)
    h = hashlib.sha256(str(buf.shape).encode("ascii") + b":")
    h.update(memoryview(buf).cast("B"))
    return h.hexdigest()


def describe(image):
    validate(image)
    shape = cv2.resize(image,(EDGE,EDGE),interpolation=cv2.INTER_AREA)
    # Lab encodes a,b relative to 128 in OpenCV's uint8 representation.
    lab = cv2.cvtColor(shape, cv2.COLOR_BGR2LAB)
    gray = cv2.cvtColor(shape, cv2.COLOR_BGR2GRAY)
    edge = cv2.Canny(gray,40,95) > 0
    tone = gray.astype(np.float32)
    tone = (tone-tone.mean()) / max(12.,float(tone.std()))
    return View(edge, cv2.dilate(edge.astype(np.uint8), KERNEL, iterations=2)>0, tone,
                lab[:,:,1:].astype(np.float32)-128,
                min(image.shape[:2]) >= 24 and int(edge.sum()) >= 64 and gray.std() >= 8)


def alignment(ref, obs):
    # Bidirectional edge support avoids a perfect score for a small shared mark.
    recall = float(obs.expanded[ref.edges].mean())
    precision = float(ref.expanded[obs.edges].mean())
    return (2*precision*recall / max(1.e-8,precision+recall),recall,precision)


def select_view(views, observed):
    # Geometric similarity is primary. Colour never selects an unrelated SKU.
    results = [(alignment(view, observed),record,view) for record,view in views if view.usable]
    return max(results, key=lambda item:item[0][0], default=None)


def evidence(observed, positive, negative):
    if not observed.usable:
        return {"appearance":"unknown","reason":"insufficient_detail"}
    match = select_view(positive,observed)
    if match is None:
        return {"appearance":"unknown","reason":"unusable_reference"}
    (score, recall, precision), record, ref = match
    result = {"reference_id":record["resource_id"], "reference_view":record["view"],
              "edge_support":round(score,5),"reference_edge_recall":round(recall,5),
              "observed_edge_precision":round(precision,5)}
    alt = select_view(negative, observed)
    if alt:
        result.update(alternate_id=alt[1]["resource_id"], alternate_support=round(alt[0][0],5))
        if alt[0][0] >= .81 and abs(score-alt[0][0]) <= .08:
            return dict(result,appearance="unknown",reason="ambiguous_reference_geometry")
        if alt[0][0] >= .86 and score < .64 and alt[0][0]-score >= .25:
            return dict(result, appearance="wrong_variant",reason="alternate_geometry_match")

    # Group residuals in normalised tiles. A connected local disruption is
    # ambiguous (occlusion, damage, foreign object); do not infer a missing part.
    ab = np.linalg.norm(ref.chroma-observed.chroma,axis=2)
    local = (np.abs(ref.tone-observed.tone)>1.05) | (ab>24)
    tiles = local.reshape(GRID,EDGE//GRID,GRID,EDGE//GRID).mean(axis=(1,3))
    cells = tiles > .46
    result["changed_area"] = round(float(local.mean()),5)
    if cells.any() and cells.sum() <= GRID*GRID//2:
        yy,xx = np.nonzero(cells)
        result["affected_grid_xyxy"] = [int(xx.min()), int(yy.min()),int(xx.max()+1),int(yy.max()+1)]
    target_color = np.linalg.norm(ref.chroma,axis=2)>15
    observed_color = np.linalg.norm(observed.chroma,axis=2)>15
    shared = target_color & observed_color
    if shared.mean() >= .10:
        delta = ab[shared]
        result["ab_distance"] = round(float(np.median(delta)),4)
        result["color_support"] = round(float(shared.mean()),4)
        if score >= .81 and (delta > 28).mean() >= .78 and shared.sum() >= .68*target_color.sum():
            return dict(result, appearance="wrong_color",reason="aligned_chroma_shift")
    if .045 <= local.mean() <= .46 and "affected_grid_xyxy" in result and score >= .47:
        return dict(result, appearance="occlusion_risk",reason="localized_change")
    if score < .48:
        return dict(result,appearance="unknown", reason="unmatched_geometry")
    if score < .81 or local.mean() > .08:
        return dict(result,appearance="unknown",reason="weak_alignment")
    if "ab_distance" not in result or result["ab_distance"] > 15:
        return dict(result,appearance="unknown",reason="color_unresolved")
    return dict(result,appearance="consistent",reason="aligned_shape_and_color")


def localize(result, roi):
    if "affected_grid_xyxy" not in result:
        return None
    x,y,w,h=roi
    a,b,c,d=result["affected_grid_xyxy"]
    return [x+a*w//GRID, y+b*h//GRID, x+(c*w+GRID-1)//GRID, y+(d*h+GRID-1)//GRID]
