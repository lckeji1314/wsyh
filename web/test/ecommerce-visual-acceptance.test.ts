import { expect, test } from "bun:test";
import { crc32, inflateSync } from "node:zlib";
import type { QualityVerdict, QualityView } from "../src/services/api/ecommerce-quality";
import { qualityCheckLabels } from "../src/pages/ecommerce/quality-review";
import { visualCases, visualInput, scoreVisualRun, photoRequests, estimateVisualRun, validatePhotoManifest, overlap, type PhotoCase, type VisualObservation } from "./fixtures/ecommerce-visual-acceptance";

function decode(base64: string) {
    const png = Buffer.from(base64, "base64");
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([384, 384]);
    const length = png.readUInt32BE(33);
    expect(png.readUInt32BE(41 + length)).toBe(crc32(png.subarray(37, 41 + length)));
    const rows = inflateSync(png.subarray(41, 41 + length));
    expect(rows.length).toBe(384 * (384 * 3 + 1));
    return rows;
}

test("12 类各十组，商品族隔离，盲测输入无真值，差异框内存在真实像素变化", () => {
    expect(visualCases.length).toBe(120);
    expect(new Set(visualCases.map((item) => item.id)).size).toBe(120);
    const calibration = new Set(visualCases.filter((item) => item.split === "calibration").map((item) => item.family));
    expect(calibration.size).toBe(4);
    const classes = new Set(visualCases.map((item) => item.change));
    expect(classes.size).toBe(12);
    for (const change of classes) {
        const group = visualCases.filter((item) => item.change === change);
        expect(new Set(group.map((item) => item.family)).size).toBe(10);
        expect(group.filter((item) => item.split === "blind")).toHaveLength(6);
    }
    const statuses = new Set<QualityVerdict>();
    const originals = new Map<number, Buffer>();
    for (const item of visualCases) {
        if (item.split === "blind") expect(calibration.has(item.family)).toBe(false);
        statuses.add(item.expected);
        const request = visualInput(item);
        expect(Object.keys(request).sort()).toEqual(["facts", "id", "inputHash", "inputs"]);
        expect(request.inputs.map((input) => input.role)).toEqual(["result", "primary", "detail", "sku", "style"]);
        expect(new Set(request.inputs.map((input) => input.pngBase64)).size).toBe(5);
        const [output, primary, detail, sku, style] = request.inputs;
        if (!originals.has(item.family)) {
            originals.set(item.family, decode(primary.pngBase64));
            decode(detail.pngBase64);
            decode(style.pngBase64);
            decode(sku.pngBase64);
        }
        const original = originals.get(item.family)!;
        const result = decode(output.pngBase64);
        // For unchanged packages compare the common product region, excluding the background and shadow.
        const [x, y, w, h] = item.box?.map((v) => Math.round(384 * v)) ?? [112, 104, 136, 208];
        expect(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 384 && y + h <= 384).toBe(true);
        let changed = false;
        for (let row = y; row < y + h; row++) {
            const offset = row * (384 * 3 + 1) + 1 + x * 3;
            if (!original.subarray(offset, offset + w * 3).equals(result.subarray(offset, offset + w * 3))) {
                changed = true;
                break;
            }
        }
        expect(changed).toBe(item.expected !== "pass");
    }
    expect([...statuses].sort()).toEqual(["mismatch", "pass", "risk", "unknown"]);
}, 30000);

// These receipts deliberately control both inputs and outcomes. No provider is called.
function response(expected: QualityVerdict, verdict: QualityVerdict, offset = 0): VisualObservation {
    const item = visualCases.filter((v) => v.split === "blind" && v.expected === expected)[offset];
    const { id, inputHash, inputs: images } = visualInput(item);
    const media = images.map(({ role, sha256 }) => ({ role, sha256, resourceId: id + "-" + role }));
    const inputs = media.map(({ resourceId, role }) => ({ resourceId, role, label: role }));
    const checks = Object.keys(qualityCheckLabels).map((code) => ({
        code,
        verdict: code === (item.code ?? "logo") ? verdict : ("pass" as const),
        description: "对照该项",
        evidence: inputs.map(({ label }, index) => ({ input: index + 1, description: label, box: !index && code === item.code ? item.box : undefined })),
    }));
    const reviewId = "review-" + id,
        taskId = "task-" + id;
    const view: QualityView = { status: "succeeded", model: "controlled-only", actualMicrocredits: 20, elapsedMs: 50, inputs, reviewId, taskId, report: { verdict, summary: "计量替身", checks } };
    return { id, inputHash, media, view, elapsedMs: 100, cacheHit: false, ledger: { taskId, reviewId, calls: 1, status: "settled", orderId: "order-" + id, actualMicrocredits: 20, inputTokens: 10, outputTokens: 15 } };
}

test("混淆、覆盖率与扣费分离，缓存与失败不冒充新观测", () => {
    const cache = response("pass", "pass");
    cache.cacheHit = true;
    cache.elapsedMs = 2;
    const failure = response("risk", "risk");
    failure.view.status = "failed";
    failure.elapsedMs = 2000;
    const score = scoreVisualRun("blind", [cache, response("pass", "risk", 1), response("risk", "pass", 1), response("mismatch", "mismatch"), response("unknown", "unknown"), failure]);
    expect(score).toMatchObject({
        source: "synthetic_regression",
        families: 6,
        scored: 4,
        missing: 66,
        failed: 1,
        cacheHits: 1,
        accuracy: null,
        verdictAccuracy: 0.5,
        falsePositiveRate: 1,
        falseNegativeRate: 0.5,
        unknownRate: 0.25,
        unsafeUnknownPasses: 0,
        support: { pass: 12, risk: 3, mismatch: 54, unknown: 3 },
    });
    expect(score.matrix.pass.risk).toBe(1);
    expect(score.matrix.risk.pass).toBe(1);
    expect(score.observed).toMatchObject({ calls: 5, images: 6, totalMicrocredits: 100, perImageMicrocredits: 100 / 6, inputTokens: 50, outputTokens: 75, elapsedMs: { p50: 100, p95: 2000 }, executionMs: { p50: 50, count: 5 } });
    expect(score.cached.elapsedMs.mean).toBe(2);
    expect(score.cold.images).toBe(5);
});

test("缺风险证据降为未知，未结算不计免费，拒绝不同图序、样本和账本", () => {
    const incomplete = response("pass", "pass");
    incomplete.view.report!.checks.find((c) => c.code === "styleContamination")!.evidence.pop();
    incomplete.view.actualMicrocredits = undefined;
    incomplete.ledger!.actualMicrocredits = null;
    incomplete.ledger!.status = "unresolved";
    const score = scoreVisualRun("blind", [incomplete, response("unknown", "pass")]);
    expect(score.unsafeUnknownPasses).toBe(1);
    expect(score.matrix.pass.unknown).toBe(1);
    expect(score.observed.totalMicrocredits).toBeNull();
    expect(score.falseNegativeRate).toBeNull();
    expect(() => scoreVisualRun("blind", [incomplete, incomplete])).toThrow("重复");
    expect(() => scoreVisualRun("calibration", [incomplete])).toThrow("跨数据集");
    expect(() => scoreVisualRun("blind", [{ ...incomplete, inputHash: "other" }])).toThrow("样本");
    expect(() => scoreVisualRun("blind", [{ ...incomplete, media: incomplete.media.slice().reverse() }])).toThrow("图序");
    expect(() => scoreVisualRun("blind", [{ ...incomplete, view: { ...incomplete.view, status: "running" } }])).toThrow("终态");
    expect(() => scoreVisualRun("blind", [{ ...incomplete, view: { ...incomplete.view, taskId: "other" } }])).toThrow("账务");
    expect(() => scoreVisualRun("blind", [{ ...incomplete, view: { ...incomplete.view, actualMicrocredits: 20 } }])).toThrow("实扣");
    expect(scoreVisualRun("blind", []).accuracy).toBeNull();
});

test("不支持、取消与格式异常不为正确未知，全部弃判不给准确率或零漏放率", () => {
    const unsupported = response("unknown", "unknown");
    unsupported.view.status = "unavailable";
    delete unsupported.view.taskId;
    delete unsupported.view.actualMicrocredits;
    delete unsupported.ledger;
    const cancelled = response("pass", "pass");
    cancelled.view.status = "cancelled";
    const invalid = response("unknown", "unknown", 1);
    invalid.view.report!.checks = [];
    const run = scoreVisualRun("blind", [unsupported, cancelled, invalid, response("risk", "unknown")]);
    expect(run).toMatchObject({ scored: 1, correct: 0, failed: 0, cancelled: 1, unavailable: 1, invalid: 1, unknownRate: 1, allUnknown: true, accuracy: null, falseNegativeRate: null, falsePositiveRate: null });
    expect(run.matrix.unknown.unknown).toBe(0);
});

test("总评猜中但错因或定位错误仍不计严格命中，只取待检图的 IoU", () => {
    const wrong = response("mismatch", "mismatch");
    const badRegion = response("mismatch", "mismatch", 1);
    const first = wrong.view.report!.checks.find((c) => c.verdict === "mismatch")!;
    first.verdict = "pass";
    wrong.view.report!.checks.find((c) => c.code !== first.code)!.verdict = "mismatch";
    const region = badRegion.view.report!.checks.find((c) => c.verdict === "mismatch")!.evidence;
    region[1].box = region[0].box;
    region[0].box = [0, 0, 0.01, 0.01];
    const run = scoreVisualRun("blind", [wrong, badRegion, response("mismatch", "mismatch", 2)]);
    expect(run).toMatchObject({ verdictAccuracy: 1, codeAccuracy: 2 / 3, correct: 1, localization: { eligible: 3, hits: 1, rate: 1 / 3 } });
    expect(overlap([0, 0, 0.5, 0.5], [0, 0, 1, 0.5])).toBe(0.5);
    expect(() => overlap([0, 0, 0.5, 0.5], [1, 0, 1, 1])).toThrow();
});

function photo(split: "blind" | "calibration", suffix: string): PhotoCase {
    const inputs = ["result", "primary", "sku"].map((role, index) => ({ role, resourceId: suffix + role, sha256: suffix.repeat(63) + index }));
    return {
        id: "sample-" + suffix,
        split,
        category: "测试",
        family: suffix,
        language: "zh-CN",
        skuId: suffix,
        authorized: true,
        projectId: "project-" + suffix,
        target: { roundId: "round", imageId: "image", taskId: "task-" + suffix, outputIndex: 0, mode: "standard" },
        factsHash: suffix.repeat(64),
        inputs,
        annotations: [
            { reviewer: "a", expected: "pass", code: null },
            { reviewer: "b", expected: "pass", code: null },
        ],
    };
}

test("实拍登记同时验证校准和盲测、SKU 专图、第三人仲裁，导出靶标不暴露答案", () => {
    const a = photo("calibration", "a"),
        b = photo("blind", "b");
    const [target] = photoRequests([a, b], "blind");
    expect(Object.keys(target).sort()).toEqual(["id", "inputHash", "projectId", "target"]);
    expect(() => validatePhotoManifest([a, { ...b, family: a.family }])).toThrow("跨数据集");
    expect(() => validatePhotoManifest([a, { ...b, inputs: [b.inputs[0], a.inputs[1], b.inputs[2]] }])).toThrow("跨数据集");
    expect(() => validatePhotoManifest([a, { ...b, inputs: b.inputs.slice(0, 2) }])).toThrow("SKU");
    const row = response("pass", "pass");
    row.id = b.id;
    row.inputHash = target.inputHash;
    row.media = b.inputs;
    row.view.inputs = b.inputs.map((i) => ({ ...i, label: i.role }));
    row.view.report!.checks.forEach((c) => (c.evidence = c.evidence.slice(0, 3)));
    expect(scoreVisualRun("blind", [row], [a, b])).toMatchObject({ source: "declared_photos", accuracy: 1, scored: 1 });
    expect(() => scoreVisualRun("blind", [row], [a, { ...b, language: "en-US" }])).toThrow("样本");
    b.annotations[1] = { reviewer: "b", expected: "risk", code: "shape", box: [0.2, 0.2, 0.2, 0.2] };
    expect(() => validatePhotoManifest([a, b])).toThrow("仲裁");
    b.adjudication = { reviewer: "c", expected: "pass", code: null };
    expect(validatePhotoManifest([a, b])).toHaveLength(2);
});

test("总报错款有 75% 表面命中率，四态 F1 仍会暴露偏差", () => {
    const rows = (["pass", "risk", "mismatch", "unknown"] as const).flatMap((expected) => visualCases.filter((item) => item.split === "blind" && item.expected === expected).map((_, offset) => response(expected, "mismatch", offset)));
    const run = scoreVisualRun("blind", rows);
    expect(run.scored).toBe(72);
    expect(run.verdictAccuracy).toBe(0.75);
    expect(run.macroF1).toBeCloseTo((2 * 54) / (54 + 72) / 4, 6);
    expect(run.balancedVerdictRecall).toBe(0.25);
    expect(run.falsePositiveRate).toBe(1);
    expect(run.perState.find((row) => row.state === "pass")?.precision).toBeNull();
    expect(scoreVisualRun("blind", rows.slice(1)).macroF1).toBeNull();
});

test("实拍成品绑定原图和采用修订，切回原版也须重新核对", () => {
    const a = photo("calibration", "a"),
        b = photo("blind", "b");
    b.target.deliverableId = "layout";
    expect(() => validatePhotoManifest([a, b])).toThrow();
    b.target.selectionRevision = 1;
    b.target.sourceResourceId = "photo";
    const [before] = photoRequests([a, b], "blind");
    b.target.selectionRevision = 3;
    const [after] = photoRequests([a, b], "blind");
    expect(after.inputHash).not.toBe(before.inputHash);
    expect(after.target.selectionRevision).toBe(3);
    expect(after.target.sourceResourceId).toBe("photo");
});

test("预算只给条件估计，零差错同时验证两项要求每组至少 72 个独立样本", () => {
    const budget = estimateVisualRun(240, 5, 1024);
    expect(budget).toMatchObject({ imageTokens: 1229, inputTokens: 1906800, outputTokens: 480000, zeroErrors: { perGroup: 72, total: 144 } });
    expect(budget.estimatedUSD).toBeCloseTo(3.5901, 4);
    expect(estimateVisualRun(72, 5, 384).imageTokens).toBe(173);
    expect(() => estimateVisualRun(120, 4, 2048)).toThrow();
});
