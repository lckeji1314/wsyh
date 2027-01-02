"""On-demand, read-only F consumers. Assets are local, opt-in and individually hashed."""
from hashlib import sha256
from pathlib import Path
import json
import sys

from engine.common.errors import EngineError

ROOT = Path(__file__).resolve().parents[1]
MISSING = {"09": "PRODUCT_REFERENCE_AND_OBSERVATION_REQUIRED",
           "10": "PAGE_IMAGES_REQUIRED", "11": "LAYER_MOTION_REQUIRED"}


class ContractError(ValueError):
    pass


def check(condition, code):
    if not condition:
        raise ContractError(code)


def save(path, value):
    data = json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2).encode() + b"\n"
    with path.open("xb") as f:
        f.write(data)
    return sha256(data).hexdigest()


def data_for(row, limit):
    check(isinstance(row, dict) and row.get("authorized") is True, "UNAUTHORIZED_INPUT")
    raw = row["path"]
    check(isinstance(raw, str) and raw and "\\" not in raw and ":" not in raw
          and not raw.startswith("/") and ".." not in Path(raw).parts, "ASSET_PATH")
    p = ROOT / raw
    check(p.resolve() == p and p.is_file() and p.stat().st_nlink == 1, "ASSET_PATH")
    check(0 < p.stat().st_size <= limit, "ASSET_SIZE")
    with p.open("rb") as f:
        data = f.read(limit + 1)
    check(len(data) <= limit and sha256(data).hexdigest() == row["sha256"], "ASSET_CHANGED")
    return data


def png(row):
    import cv2
    import numpy as np
    data = data_for(row, 10 << 20)
    check(data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR", "PNG_REQUIRED")
    w, h = (int.from_bytes(data[n:n+4], "big") for n in (16, 20))
    check(0 < w*h <= 2_500_000 and max(w, h) <= 8000, "PNG_SIZE")
    try:
        im = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_UNCHANGED)
    except cv2.error as exc:
        raise ContractError("INVALID_PNG") from exc
    check(im is not None and im.shape == (h, w, 3) and im.dtype == np.uint8, "BGR8_REQUIRED")
    im.flags.writeable = False
    return im


def compare(spec):
    """A crop-level diagnostic. With no independent identity, colour flags request review."""
    from f09_bridge.visibility import estimate
    from f09_product.appearance import describe, evidence, pixel_id
    from f09_product import ALGORITHM
    ref = png(spec["reference"])
    frame = png(spec["observation"])
    roi = spec.get("roi_xywh")
    key = spec["reference"]["sha256"]
    vis = estimate(frame, {key: ref}, roi_xywh=roi)
    box = roi or vis.get("roi_xywh")
    appearance = {"appearance": "unknown", "reason": "unlocalized"}
    if box:
        x, y, w, h = box
        appearance = evidence(describe(frame[y:y+h, x:x+w]),
                              [({"resource_id": key, "view": "given"}, describe(ref))], [])
    state, code = "unknown", "INSUFFICIENT_VISIBILITY_OR_DETAIL"
    if appearance["appearance"] == "wrong_color":
        state, code = "review", "COLOR_CONFLICT_REQUIRES_CONFIRMATION"
    elif (vis["state"] == "present" and vis["visible_fraction"] >= .60
          and appearance["appearance"] == "consistent"):
        state, code = "measured", None
    return dict(status=state, code=code, version=ALGORITHM,
                source_id=spec["observation"]["sha256"], reference_id=key,
                evidence="independent_still_roi", visibility=vis, appearance=appearance,
                observation_pixels=pixel_id(frame), reference_pixels=pixel_id(ref),
                confirmed_identity=None, human_visibility=None, included_in_score=False)


def layout(spec):
    from f10_layout.pages import analyze_pages
    pages = spec["pages"]
    check(type(pages) is list and 1 <= len(pages) <= 32, "PAGE_COUNT")
    results = analyze_pages(dict(name=p["page_id"], im=png(p), source_sha256=p["sha256"])
                            for p in pages)
    check(len(results["pages"]) == len(pages), "PAGE_MISSING")
    return results


def sources(selection):
    """Use paths selected by the isolated launcher. Never add peer roots to sys.path."""
    from importlib.util import find_spec
    deps = set()
    if "09" in selection:
        deps |= {"f09_bridge", "f09_product"}
    if "10" in selection:
        deps |= {"f10_layout", "vendor10", "f09_product"}
    if {"10", "11"} <= selection:
        deps |= {"f11_motion", "vendor11", "easing05"}
    files = {}
    for pkg in sorted(deps):
        spec = find_spec(pkg)
        check(spec is not None, "PEER_PACKAGE_MISSING")
        folder, = map(Path, spec.submodule_search_locations)
        peer = "c04" if pkg == "easing05" else "f09"
        check(folder.name == pkg and folder.parent.name == peer, "PEER_PACKAGE_MISMATCH")
        here = folder.parent
        paths = list(folder.glob("*.py"))
        if pkg == "vendor10":
            paths.extend(here/"licenses"/name for name in (
                "photo.json", "rea.json", "photo.LICENSE", "rea.LICENSE", "rea.NOTICE"))
        if pkg == "vendor11":
            paths.extend(here/"licenses"/name for name in (
                "round3.json", "openmotion.LICENSE", "ui-animation.LICENSE",
                "ui-animation.SOURCES.md", "LICENSE-open-design", "open-design.NOTICE.md"))
        for p in sorted(paths):
            check(p == p.resolve() and p.is_file(), "PEER_FILE_MISSING")
            files[peer + "/" + p.relative_to(here).as_posix()] = sha256(p.read_bytes()).hexdigest()
    if "10" in selection:
        # The v3 excerpts include local changes. Verify the retained copies
        # and the notices associated with each, not just the upstream URL.
        licenses = Path(find_spec("f10_layout").origin).parents[1] / "licenses"
        for family, commit in [("photo","fd0456a2715608c072d327574ff59cd7632fc7f8"),
                               ("rea","fc2879f92e7392311aa312bbba2fe5c1a7c30362")]:
            md = json.loads((licenses/(family+".json")).read_text("utf8"))
            check(md["commit"] == commit and all(files["f09/"+name] == expected
                  for name, expected in md["outputs"].items()), "F10_EXCERPT_OR_NOTICE_CHANGED")
        if "11" in selection:
            md = json.loads((licenses/"round3.json").read_text("utf8"))["openmotion"]
            check(md["commit"] == "7390abc9237e80bf1846d5975f00a532c5c5466c" and
                  md["excerpt_sha256"] == files["f09/vendor11/openmotion.py"], "F11_EXCERPT_CHANGED")
            want = {row["sha256"] for name,row in md["files"].items() if name != md["file"]}
            got = {h for name,h in files.items() if name.startswith("f09/licenses/")}
            check(want <= got, "F11_NOTICE_CHANGED")
    return files


def run(config: dict, out: Path) -> dict:
    """Call only requested consumers. All filenames in summaries are relative to out."""
    out = Path(out).absolute()
    check(out.resolve() == out and out.is_relative_to(ROOT) and out != ROOT, "OUTPUT_PATH")
    out.mkdir(parents=True, exist_ok=True)
    check(not any(out.iterdir()), "OUTPUT_NOT_EMPTY")
    summaries = {key: dict(status="not_applicable", code=why, file=None)
                 for key, why in MISSING.items()}
    todo = {k for k in MISSING if config.get(k) is not None}
    if not todo:
        return summaries
    before = sources(todo)
    initial = json.loads(Path(__file__).with_name("f-baseline.json").read_text(encoding="utf8"))
    pages = None
    for key in sorted(todo):
        spec = config[key]
        name = key + ".json"
        try:
            if key == "09":
                raw = compare(spec)
                summary = {k: raw[k] for k in ("status", "code", "source_id", "reference_id", "version")}
                summary.update(appearance=raw["appearance"]["appearance"], visibility=raw["visibility"]["state"])
            elif key == "10":
                raw = layout(spec)
                summary = dict(status="partial", code="OCR_UNAVAILABLE", version=raw["versions"]["algorithm"],
                               page_count=len(raw["pages"]), ocr=raw["ocr_status"],
                               text_boxes=sum(len(p["candidate_text_boxes_xyxy"]) for p in raw["pages"]),
                               sources=[p["source_id"] for p in raw["pages"]])
            else:
                if pages is None:
                    summaries[key].update(status="unknown", code="LAYOUT_INPUT_REQUIRED")
                    continue
                from .replay import render
                raw = render(spec, config["10"]["pages"], pages, out)
                summary = {k: raw[k] for k in ("status", "code", "version", "source_id", "time_base",
                           "start_frame", "end_frame_exclusive", "layers", "compared", "exact", "different_pixels")}
            summary.update(file=name, sha256=save(out/name, raw))
            if key == "10":
                pages = raw
        except (EngineError, KeyError, ValueError, TypeError, OSError, RuntimeError, AssertionError,
                IndexError, OverflowError, AttributeError, ZeroDivisionError) as exc:
            code = getattr(exc, "code", None) or (str(exc) if isinstance(exc, ContractError) else "INVALID_INPUT")
            summary = dict(status="error", code=code, exception=type(exc).__name__, file=name)
            summary["sha256"] = save(out/name, summary)
        summaries[key] = summary
    check(before == sources(todo), "PEER_CHANGED_DURING_RUN")
    loaded = {}
    for module in tuple(sys.modules.values()):
        path = getattr(module, "__file__", None)
        if path and path.endswith(".py"):
            rel = "/".join(Path(path).parts[-3:])
            if rel in before:
                loaded[rel] = before[rel]
    changed = [k for k, v in before.items() if k.endswith(".py") and initial.get(k) != v]
    save(out/"sources.json", dict(api="exchange_v3", files=before, loaded=loaded, changed_from_initial=changed))
    return summaries
