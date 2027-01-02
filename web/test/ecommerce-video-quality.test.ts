import { describe, expect, test } from "bun:test";
import { apiClient } from "../src/services/api/request";
import { videoQualityRequest, type EcommerceVideoQualityTarget } from "../src/services/api/ecommerce-video-quality";
import { requiredVideoQualityPhotos, parseVideoQuality, videoQualityFacts, videoQualityPrompt, videoQualityReferences, type VideoQualityInput } from "../src/pages/ecommerce/video-quality";
import { emptyEcommerceDraft } from "../src/services/api/ecommerce";

function input(): VideoQualityInput {
    const draft = emptyEcommerceDraft();
    draft.brand = "水杉";
    draft.claims = "双层杯盖";
    draft.references = [{ role: "primary", resourceId: "product-photo" }];
    const frame = (timeMs: number) => ({ resourceId: "frame-" + timeMs, timeMs });
    return {
        draft,
        imageCount: 1,
        media: {
            resourceId: "final",
            durationMs: 5000,
            width: 720,
            height: 1280,
            fps: 25,
            hasAudio: true,
            silences: [{ startMs: 0, endMs: 300 }],
            shots: [
                { index: 1, startMs: 0, endMs: 2000, first: frame(0), middle: frame(1000), last: frame(1960), samples: [frame(440)] },
                { index: 2, startMs: 2000, endMs: 5000, first: frame(2000), middle: frame(3500), last: frame(4960) },
            ],
        },
    };
}

const seen = (startMs: number, endMs: number, note = "杯盖可见") => ({ startMs, endMs, note, observed: true });
const pass = (...evidence: object[]) => ({ status: "pass", reason: "符合资料", evidence });
const audio = { ...seen(500, 1500), heard: true, caption: "双层杯盖。", voiceover: "双层杯盖" };
const checks = {
    product: pass(seen(3000, 4500), seen(0, 1000), seen(500, 1200), seen(600, 700)),
    brand: pass(seen(400, 490, "可见水杉标识")),
    hook: pass(seen(0, 150)),
    closeup: pass(seen(410, 430)),
    sellingPoints: pass(seen(1000, 1300)),
    speech: pass(audio),
    cta: pass(seen(4000, 5000, "提示查看商品")),
    continuity: pass(seen(0, 1000), seen(3100, 4600)),
};
test("成片检查优先保留主图与当前款专图，缺失证据或容量不足时拒绝付费", () => {
    const { draft } = input();
    draft.skus = [{ id: "blue", name: "蓝色", color: "蓝", spec: "500ml", packaging: "", claims: "", price: "", count: 8, resourceId: "blue" }];
    draft.references.push({ role: "primary", resourceId: "more" }, { role: "sku", resourceId: "blue" }, { role: "detail", resourceId: "detail" }, { role: "logo", resourceId: "logo" });
    expect(requiredVideoQualityPhotos(draft, "blue", 2).map((row) => row.resourceId)).toEqual(["product-photo", "blue"]);
    expect(requiredVideoQualityPhotos(draft, "blue", 8)).toHaveLength(4);
    expect(() => requiredVideoQualityPhotos(draft, "blue", 1)).toThrow();
    expect(() => requiredVideoQualityPhotos(draft, "wrong", 2)).toThrow();
    draft.references = draft.references.filter((row) => row.role !== "sku");
    expect(() => requiredVideoQualityPhotos(draft, "blue", 3)).toThrow();
    expect(() => requiredVideoQualityPhotos({ ...draft, skus: [], references: [] }, undefined, 3)).toThrow();
});

test("成片核价与提交只使用电商检查入口，检查回执须能绑定到同一版本", async () => {
    const adapter = apiClient.defaults.adapter;
    const target: EcommerceVideoQualityTarget = { resourceId: "video", roundId: "round", skuId: "blue", projectRevision: 2, policyVersion: "commerce-video-v1", request: { projectId: "shop", type: "canvas_text", operation: "text", prompt: "" } };
    const requests: { url?: string; body: Record<string, unknown> }[] = [];
    let view: Record<string, unknown> = { status: "quoted", reviewId: "review", quoteKey: "q", amountMicrocredits: 100, estimated: true, expiresAt: "2039-12-30T00:00:00Z" };
    try {
        apiClient.defaults.adapter = async (config) => {
            requests.push({ url: config.url, body: JSON.parse(config.data) });
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, msg: "", data: view } };
        };
        await videoQualityRequest("shop", target, { action: "quote" });
        view = { status: "queued", reviewId: "review", taskId: "task" };
        await videoQualityRequest("shop", target, { action: "submit", quoteKey: "q", maxChargeMicrocredits: 100 });
        expect(requests[1].body).toEqual({ ...target, quoteKey: "q", maxChargeMicrocredits: 100 });
        await videoQualityRequest("shop", target, { action: "status" });
        view = { status: "succeeded", reviewId: "other", taskId: "task", reviewedAt: 120 };
        await expect(videoQualityRequest("shop", target, { action: "decision", reviewId: "review" })).rejects.toThrow();
        view = { status: "quoted", reviewId: "review", quoteKey: "stale" };
        await expect(videoQualityRequest("shop", target, { action: "quote" })).rejects.toThrow();
        await expect(videoQualityRequest("shop", target, { action: "submit", quoteKey: "q", maxChargeMicrocredits: -1 })).rejects.toThrow();
        await expect(videoQualityRequest("different", target, { action: "status" })).rejects.toThrow();
        expect(requests.map((row) => row.url)).toEqual(["quote", "submit", "status", "decision", "quote"].map((action) => "/ecommerce/projects/shop/video-quality/" + action));
    } finally {
        apiClient.defaults.adapter = adapter;
    }
});

function report(changes: Partial<typeof checks> = {}, context = input()) {
    return parseVideoQuality(JSON.stringify({ checks: { ...checks, ...changes } }), context);
}

describe("实际成片时间证据", () => {
    test("曝光按实际可见区间并集累加，保留首帧零值和补帧，短区间不借用附近帧", () => {
        const result = report();
        expect(result).toMatchObject({ status: "pass", firstProductMs: 0, firstBrandMs: 400, exposureMs: 2700 });
        expect(result.checks.find((c) => c.key === "brand")?.evidence[0].frame?.resourceId).toBe("frame-440");
        expect(result.checks.find((c) => c.key === "closeup")?.evidence[0].frame).toBeUndefined();
    });

    test("不把其他商品计入曝光，模型自填资源编号无效，明确矛盾优先保留", () => {
        const product = { status: "mismatch", reason: "第二镜换了品牌", evidence: [seen(0, 200), { ...seen(2100, 4000), observed: false, frame: { resourceId: "foreign" } }] };
        const result = report({ product, brand: pass(), hook: pass(seen(4000, 4500)) });
        expect(result).toMatchObject({ status: "mismatch", firstBrandMs: null, exposureMs: 200 });
        expect(result.checks.find((c) => c.key === "product")?.evidence[1].frame?.resourceId).toBe("frame-3500");
        expect(result.checks.find((c) => c.key === "hook")?.status).toBe("unknown");
    });

    test("不接受越界、反向或不存在的时段，不能仅凭模型总评通过", () => {
        for (const entry of [seen(-1, 50), seen(0, 5001), seen(400, 400), seen(1.1, 7), { ...seen(0, 200), startMs: "0" }, { ...seen(0, 200), observed: false }]) {
            expect(report({ product: pass(entry) })).toMatchObject({ status: "unknown", firstProductMs: null, exposureMs: null });
        }
        expect(parseVideoQuality(JSON.stringify({ status: "pass", checks: { brand: checks.brand } }), input()).status).toBe("unknown");
        for (const bad of ["invalid JSON", "{}", '{"checks":{}}']) expect(() => parseVideoQuality(bad, input())).toThrow();
    });

    test("首镜晚于音轨时保留绝对时间，重叠时段不能证明跨镜连续", () => {
        const context = input();
        context.media.shots[0].startMs = 100;
        context.media.shots[0].first = { resourceId: "first", timeMs: 100 };
        expect(report({}, context).firstProductMs).toBeNull();
        expect(report({ continuity: pass(seen(0, 800), seen(100, 900)) }).status).toBe("unknown");
        expect(report({ continuity: pass(seen(0, 800), seen(900, 1200)) }).status).toBe("unknown");
    });

    test("脚本无法充当声音证据，无音轨、静音、未听清或无字幕都无法确认", () => {
        const context = input();
        context.script = { duration: 30, brief: "", shots: [{ id: "s", goal: "特写", description: "杯盖", camera: "", seconds: 30, voiceover: "双层杯盖" }] };
        for (const sample of [
            { ...audio, heard: false },
            { ...audio, caption: "" },
            { ...audio, voiceover: "" },
            { ...audio, startMs: 20, endMs: 260 },
        ]) {
            expect(report({ speech: pass(sample) }, context).status).toBe("unknown");
        }
        expect(report({}, { ...context, audioSupported: false }).status).toBe("unknown");
        context.media.hasAudio = false;
        expect(report({}, context).status).toBe("unknown");
    });

    test("即使模型通过，实听口播与实见字幕内容不同仍提示风险", () => {
        const result = report({ speech: pass({ ...audio, voiceover: "单层杯盖" }) });
        expect(result.status).toBe("risk");
        expect(result.checks.find((c) => c.key === "speech")?.evidence[0].note).toContain("单层杯盖");
    });

    test("只附当前 SKU 与本品，区分出图数与实际商品信息，未附必要对照图不自动通过", () => {
        const context = input();
        const { draft } = context;
        const blue = { id: "blue", name: "蓝色", color: "蓝", spec: "500ml", packaging: "", claims: "", price: "", count: 23, resourceId: "blue-photo" };
        draft.skus = [blue, { ...blue, id: "red", name: "红色", color: "红", resourceId: "red-photo" }];
        draft.references.unshift(
            { role: "detail", resourceId: "detail" },
            { role: "detail", resourceId: "red-photo" },
            { role: "style", resourceId: "example" },
            { role: "model", resourceId: "person" },
            { role: "sku", resourceId: "blue-photo" },
            { role: "package", resourceId: "detail" },
        );
        expect(report({}, context).status).toBe("unknown");
        context.skuId = "blue";
        expect(report({}, context).status).toBe("unknown");
        expect(videoQualityReferences(draft, context.skuId).map((photo) => photo.resourceId)).toEqual(["product-photo", "blue-photo", "detail"]);
        context.imageCount = 3;
        expect(report({}, context).status).toBe("pass");
        draft.modelNumber = "通用型号";
        draft.expectedQuantity = 4;
        draft.skus[0].modelNumber = "蓝杯-S";
        draft.skus[0].expectedQuantity = 2;
        expect(videoQualityFacts(context)).toMatchObject({ 型号: "蓝杯-S", 实物数量: 2 });
        const prompt = videoQualityPrompt(context);
        expect(prompt).toContain("500ml");
        expect(prompt).not.toContain("红色");
        expect(prompt).not.toContain("product-photo");
        expect(JSON.stringify(videoQualityFacts(context))).not.toContain("23");
        expect(() => videoQualityPrompt({ ...context, imageCount: 4 })).toThrow();
    });
});
