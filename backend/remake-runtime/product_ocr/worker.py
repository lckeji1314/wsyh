"""Host adapter for the separate F51 extension, run by the shared supervisor only."""
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path
import os
import re
import sys
import threading

import cv2
import numpy as np

import f51
import guard
import screen09
from engine.common.errors import EngineError, check_cancel
from engine.common.serialization import digest
from f09_product.appearance import pixel_id
from product_ocr import host_reader

ROOT = Path.cwd()
FONT = "Noto Sans SC"


def cancelled():
    return (ROOT / "cancel").exists()


@contextmanager
def held_media(*, timeout, cancel, minimum=(1024, 2048, 1024)):
    """F42's slot is already held on this exact thread by the host guard."""
    f51.require(guard.active and threading.current_thread() is threading.main_thread(), "NO_MEDIA_GUARD")
    check_cancel(cancel, "product_ocr")
    if any(a < b for a, b in zip(guard.free(), minimum)):
        raise TimeoutError("MEDIA_BUDGET")
    yield
    check_cancel(cancel, "product_ocr_done")


def read_pixels(photos):
    images = {}
    for i, row in enumerate(photos):
        check_cancel(cancelled, "photo")
        path = ROOT / f"input-{i}.bin"
        f51.require(path.resolve() == path and 0 < path.stat().st_size <= 10 << 20, "INVALID_IMAGE")
        raw = path.read_bytes()
        f51.require(sha256(raw).hexdigest() == row["sha256"], "SOURCE_DRIFT")
        im = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_UNCHANGED)
        f51.require(im is not None and im.ndim == 3 and im.dtype == np.uint8 and
                    min(im.shape[:2]) >= 24 and im.size <= 10000000, "UNSUPPORTED_IMAGE")
        if im.shape[2] == 4:
            f51.require(bool(np.all(im[:, :, 3] == 255)), "TRANSPARENT_IMAGE")
            im = im[:, :, :3].copy()
        f51.require(im.shape[2] == 3 and row["resourceId"] not in images, "IMAGE_BINDING")
        im.flags.writeable = False
        images[row["resourceId"]] = im
    return images


def inspect_product(req, images):
    obs, primary, sku, *others = req["photos"]
    f51.require([obs["role"], primary["role"], sku["role"]] == ["observation", "primary", "sku"],
                "MISSING_SKU")
    # This is the single-display-image API. shots-v2 is not an E/01 receipt.
    # Do not fabricate an E adoption, tracker mask or a 5.1 camera packet.
    sample = images[obs["resourceId"]]
    chosen = sku["resourceId"]
    positive = {chosen: images[chosen]}
    negative = {}
    for key, role, pool in (("side", "sku", positive), ("alternate", "alternate", negative)):
        rows = [p for p in others if p["role"] == key]
        if not rows:
            continue
        expected = sha256((req["scope"] + ":" + key).encode()).hexdigest()
        f51.require(all(p.get("acquired") == expected for p in rows), "STALE_SUPPORT")
        selected = {p["resourceId"]: images[p["resourceId"]] for p in rows}
        # The Go host already verified independent resource versions and pinned
        # the actual file bytes. Bind the decoded pixels to that same inventory.
        registry = {p["resourceId"]: pixel_id(images[p["resourceId"]]) for p in rows}
        usable, blocked = screen09.select(selected, approved=registry, role=role,
                                           expected_scope=expected, asset_scope=rows[0]["acquired"])
        f51.require(not blocked, "INVALID_SUPPORT")
        pool.update(usable)
    with f51.api("09") as api:
        finding = api.inspect_product(sample, positive, alternatives=negative)
        # The primary is a separate cross-check, never a substitute SKU.
        main = api.inspect_product(sample, {primary["resourceId"]: images[primary["resourceId"]]},
                                   roi_xywh=finding.get("roi_xywh"))
    result = dict(identity="unknown", referenceId=chosen, sides=len(positive)-1,
                  alternatives=len(negative), reason="没有足够清晰的款式细节，请人工核对。")
    roi = finding.get("roi_xywh")
    if roi:
        x, y, w, h = roi
        result["roi"] = [x, y, x+w, y+h]
    shape = finding.get("evidence", {}).get("geometry", {})
    if finding["state"] == "occluded":
        result["reason"] = "商品可能被遮挡，无法确认款式。"
    elif finding["state"] == "present" and roi and shape.get("observable_pixels") == w*h:
        verdict = finding["identity"]
        if verdict in ("wrong_color", "wrong_variant"):
            result.update(identity=verdict, reason="请对照专图检查颜色、包装和局部印字。")
        elif verdict == "consistent" and main["state"] == "present" and main["identity"] == "consistent":
            result.update(identity=verdict, reason="所选区域与主图及专图外观相符，仍需核对规格。")
        elif verdict == "consistent":
            result["reason"] = "专图与主图的证据不完整，无法确认款式。"
    return result


FIELDS = {
    "容量": re.compile(r"\d+(?:[.．]\d+)?\s*(?:毫升|升|ml|l)\b", re.I),
    "价格": re.compile(r"(?:[￥¥$]\s*\d|(?:价格|售价|到手价)\s*[:：]?\s*\d|\d\s*元)"),
    "规格": re.compile(r"(?:规格|型号|净含量|尺寸)|\d\s*(?:克|斤|千克|公斤|kg|g|cm|mm|厘米|毫米|件|包|瓶|片)\b", re.I),
}


def differences(doc):
    observed, sku = doc["layout"]["pages"]
    if observed["source_id"] == sku["source_id"]:
        return []
    pairs = []
    for name, pattern in FIELDS.items():
        sides = [[line for line in doc["bindings"] if line["page_id"] == page["page_id"]
                  and pattern.search(line["text"])] for page in (sku, observed)]
        if any(len(lines) != 1 for lines in sides):
            continue
        before, after = (lines[0] for lines in sides)
        if before["text"] == after["text"] or any(p["box"] == after["box_xyxy"] for p in pairs):
            continue
        proof = f51.compare_field(doc, expected_digest=doc["digest"], reference=sku["source_id"],
                                  observation=observed["source_id"],
                                  boxes=(before["box_xyxy"], after["box_xyxy"]))
        if proof["status"] == "text_difference":
            pairs.append(dict(field=name, before=before["text"], after=after["text"],
                              referenceBox=before["box_xyxy"], box=after["box_xyxy"]))
    return pairs


def extract(text, rows, assets):
    if assets is None:
        return text.extract(rows, cancel=cancelled)
    with host_reader.reader(text, held_media):
        doc = text.extract(rows, assets=assets, timeout=10, cancel=cancelled)
    text.validate(doc, expected_digest=doc["digest"])
    if doc["ocr"]["status"] != "unavailable":
        f51.require(doc["inventory"]["status"] == "verified" and doc["inventory"] == text.inventory(assets)
                    and doc["ocr"]["provider"] == "CPUExecutionProvider"
                    and doc["ocr"]["embedded_keys_verified"], "UNTRUSTED_READER")
    return doc


def preview(text, edit, doc, image, result, assets):
    if edit["revision"] != result["revision"]:
        result["reason"] = "原图、文字或识别环境已变化，请重新识别。"
        return
    layer = next((b for b in doc["bindings"] if b["layer_id"] == edit["layerId"]
                  and b["page_id"] == "source" and b["orientation"] == "horizontal"), None)
    if not layer or not any(l["layerId"] == edit["layerId"] and l["editable"] for l in result["lines"]):
        result["reason"] = "此区域不支持安全替换，原图已保留。"
        return
    updated = text.change(doc, "source", edit["layerId"], edit["text"], expected_digest=doc["digest"])
    if sys.platform == "linux":
        from product_ocr import portable_font
        rendered, evidence = portable_font.render(text, updated, image, assets)
    else:
        rendered, evidence = text.render(updated, "source", image, family=FONT, expected_digest=updated["digest"])
    if evidence["status"] != "preview" or not evidence["changed_pixels"]:
        result["reason"] = "字形、边缘、底色或可用空间不适合修改，已保留原图。"
        return
    ok, buf = cv2.imencode(".png", rendered)
    f51.require(ok and buf.size <= 10 << 20, "PREVIEW_BUDGET")
    reopened = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    f51.require(np.array_equal(reopened, rendered), "REOPEN_MISMATCH")
    read = extract(text, [dict(name="preview", im=reopened)], assets)
    x, y, u, v = layer["box_xyxy"]
    def overlap(box):
        return x < box[2] and y < box[3] and box[0] < u and box[1] < v
    matches = [r for p in read["ocr"]["pages"] for r in p["regions"] if overlap(r["box_xyxy"])]
    if (len(matches) != 1 or matches[0]["status"] != "measured" or matches[0]["orientation"] != "horizontal"
            or matches[0]["text"] != edit["text"]):
        result["reason"] = "预览回读未能逐字确认修改，无法另存。请调整文字后重试。"
        return
    with (ROOT / "preview.png").open("xb") as stream:
        stream.write(buf)
    result["preview"] = dict(sha256=sha256(buf).hexdigest(), readback=matches[0]["text"])


def inspect_text(req, images, result):
    photos = req["photos"]
    image = images[photos[0]["resourceId"]]
    rows = [dict(name="source", im=image)]
    if len(photos) > 1:
        rows.append(dict(name="sku", im=images[photos[2]["resourceId"]]))
    assets, reason = f51.resolve_ocr()
    with f51.api("10") as text:
        f51.require(text.ASSET_ID == f51.POLICY, "POLICY_DRIFT")
        if assets and not host_reader.supported():
            assets, reason = None, "platform"
        doc = extract(text, rows, assets)
        text.validate(doc, expected_digest=doc["digest"])
        page = doc["raw_layout"]["pages"][0]
        result.update(layout=page["candidate_text_boxes_xyxy"], lines=[],
                      revision=digest([req["scope"], photos, doc["digest"]]))
        if doc["ocr"]["status"] == "unavailable":
            f51.require(not doc["bindings"] and doc["layout"] == doc["raw_layout"], "UNSAFE_FALLBACK")
            if reason in ("no_asset_root", "disabled_by_host"):
                result["reason"] = "主机未启用离线识字，仅显示原图与版式候选。"
            elif reason == "platform":
                result["reason"] = "此主机环境未经识字验证，已保留原图与版式。"
            else:
                result["reason"] = "识字配置、模型、码表、许可或运行库未通过核验，已保留原图与版式。"
            return
        editable = len(photos) == 1 and not req.get("readOnly")
        if editable:
            try:
                if sys.platform == "linux":
                    from product_ocr import portable_font
                    portable_font.inspect_font(assets)
                else:
                    from text42._font import inspect_font
                    inspect_font(FONT)
            except (ValueError, OSError, AttributeError, RuntimeError, EngineError):
                editable = False
                result["reason"] = "预览字体未通过核验，仅可校对文字。"
        for item in doc["bindings"]:
            if item["page_id"] == "source":
                result["lines"].append(dict(layerId=item["layer_id"], text=item["text"],
                                            box=item["box_xyxy"], editable=editable and
                                            item["orientation"] == "horizontal"))
        if not result["lines"]:
            result["reason"] = "未找到可完整读取的文字，请人工校对原图。"
        if req.get("edit"):
            preview(text, req["edit"], doc, image, result, assets)
    if len(photos) > 1:
        result["product"]["differences"] = differences(doc)


def main():
    f51.require(guard.active and os.environ["WSYH_JOB_TMP"] == str(ROOT), "UNSUPERVISED")
    req = guard.load(ROOT / "request.json")
    photos = req["photos"]
    images = read_pixels(photos)
    height, width = images[photos[0]["resourceId"]].shape[:2]
    result = dict(scope=req["scope"], width=width, height=height, status="review")
    if len(photos) > 1:
        result["product"] = inspect_product(req, images)
    inspect_text(req, images, result)
    check_cancel(cancelled, "publish")
    guard.save(ROOT / "result.json", result)


if __name__ == "__main__":
    main()
