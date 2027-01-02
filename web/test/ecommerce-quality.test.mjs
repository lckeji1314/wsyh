import test from "node:test";
import assert from "node:assert/strict";
import { commerceFileInfo, commerceInspectionRatio, inspectCommerceImageAsset } from "../src/pages/ecommerce/quality.ts";

test("checks a materialized image without claiming visual compliance", () => {
    const valid = { kind: "image", data: { width: 900, height: 1600, bytes: 420000, mimeType: "image/png" } };
    assert.deepEqual(inspectCommerceImageAsset(valid, "9:16"), []);
    assert.deepEqual(inspectCommerceImageAsset(valid, "1:1"), ["比例与设定 1:1 不符"]);
    assert.deepEqual(inspectCommerceImageAsset({ ...valid, data: { ...valid.data, width: 0 } }, "9:16"), ["图片尺寸不可读取"]);
    assert.deepEqual(inspectCommerceImageAsset({ kind: "video" }, "9:16"), ["生成资产不是图片"]);
});

test("uses submitted auto dimensions and an explicit delivery target without retaining media", () => {
    const data = { width: 900, height: 1600, bytes: 420000, mimeType: "image/png" };
    const info = commerceFileInfo({ kind: "image", data: { ...data, dataUrl: "large payload", storageKey: "resource:source" } });
    assert.deepEqual(info, { kind: "image", data });
    const submitted = JSON.stringify({ config: { size: "1024x1024" } });
    assert.deepEqual(inspectCommerceImageAsset(info, commerceInspectionRatio("auto", submitted)), ["比例与设定 1024x1024 不符"]);
    assert.deepEqual(inspectCommerceImageAsset(info, commerceInspectionRatio("auto", submitted, "9:16")), []);
    for (const size of ["900×1600", "900X1600", "9:16"]) assert.deepEqual(inspectCommerceImageAsset(info, commerceInspectionRatio(size, submitted)), []);
    for (const snapshot of [undefined, "invalid", "null", '{"config":{"size":"auto"}}', '{"config":{"size":"1:0"}}', '{"config":{"size":42}}']) {
        assert.deepEqual(inspectCommerceImageAsset(info, commerceInspectionRatio("auto", snapshot)), ["目标比例未知，未核对画幅"]);
    }
});
