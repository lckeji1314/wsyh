import assert from "node:assert/strict";
import { test } from "node:test";
import type { RetakeDraft, RetakeItem, RetakeQuote } from "@/services/api/drama-retakes";
import { replaceReferenceImage, retakeInputIssue, retakeMatchesSource, retakeQuoteIssue, retakeShotRanges } from "./retake";

const source = { episodeId: "episode", segmentId: "segment", sourceResourceId: "origin", expectedRevision: 4 };
const draft: RetakeDraft = { ...source, fromMs: 3200, toMs: 4600, patchResourceId: "patch", patchFromMs: 0 };
const quote: RetakeQuote = { sourceDurationMs: 8000, fromMs: 3200, toMs: 4600, sourceFps: 30, outputFps: 30, generateSeconds: 0, patchFromMs: 0, keepAudio: true, costMicrocredits: 0, quoteRevision: "verified" };

test("局部返工按实际长度缩放镜头定位，取整后切点仍相接", () => {
    const shots = [1, 2, 3].map((n) => ({ id: String(n), durationMs: 2000, position: n }));
    assert.deepEqual(
        retakeShotRanges(shots, 8000).map((shot) => shot.range),
        [
            [0, 2667],
            [2667, 5333],
            [5333, 8000],
        ],
    );
    assert.deepEqual(retakeShotRanges([], 8000), []);
});

test("补片来源、提示和时间范围必须完整，缺失的上传素材不能变成 AI 订单", () => {
    assert.equal(retakeInputIssue(draft, 8000), "");
    assert.equal(retakeInputIssue({ ...source, fromMs: 0, toMs: 7000, prompt: "接续抬手" }, 8000), "");
    assert.ok(retakeInputIssue({ ...draft, fromMs: 0, toMs: 8000 }, 8000));
    for (const change of [{ fromMs: -1 }, { toMs: 8100 }, { fromMs: 4600 }, { toMs: NaN }, { patchFromMs: -1 }, { patchResourceId: "" }, { patchResourceId: "origin" }, { patchResourceId: undefined, prompt: " " }]) {
        assert.ok(retakeInputIssue({ ...draft, ...change }, 8000));
    }
});

test("区分免费、缺失、越界及阻塞报价", () => {
    assert.equal(retakeQuoteIssue(quote), "");
    for (const change of [{ costMicrocredits: -1 }, { costMicrocredits: NaN }, { quoteRevision: "" }, { toMs: 0 }, { blocked: "需要审批" }]) {
        assert.ok(retakeQuoteIssue({ ...quote, ...change }));
    }
});

test("采用候选必须对应同一段、同一资源和同一输入修订", () => {
    const item: RetakeItem = { id: "candidate", operationId: "op", costMicrocredits: 0, segmentId: "segment", sourceResourceId: "origin", revision: 4, fromMs: 3200, toMs: 4600, status: "ready", resourceId: "result", createdAt: "2026-01-01" };
    assert.equal(retakeMatchesSource(item, source), true);
    for (const change of [{ segmentId: "other" }, { expectedRevision: 5 }, { sourceResourceId: "changed" }]) {
        assert.equal(retakeMatchesSource(item, { ...source, ...change }), false);
    }
});

test("单图替换保留原顺序、名称和源数组，失效目标或重复图片禁止覆盖", () => {
    const refs = [
        { resourceId: "first", name: "走廊" },
        { resourceId: "second", name: "台灯" },
    ];
    assert.deepEqual(replaceReferenceImage(refs, "first", "fixed"), [{ resourceId: "fixed", name: "走廊" }, refs[1]]);
    assert.equal(refs[0].resourceId, "first");
    assert.throws(() => replaceReferenceImage(refs, "lost", "fixed"));
    assert.throws(() => replaceReferenceImage(refs, "first", "second"));
});
