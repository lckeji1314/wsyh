import { expect, test } from "bun:test";
import { batchGroupIssue, batchGroupWarning, groupBatchImages, importedProductDraft, type BatchImportGroup } from "@/pages/ecommerce/batch-import-files";
import { batchProductVersions, directBatchPlan, type BatchPlanSettings } from "@/pages/ecommerce/batch-planning-draft";
import { assertCommercePlanCurrent } from "@/pages/ecommerce/planner";
import { commerceImageReferences } from "@/pages/ecommerce/workflow";
import { emptyEcommerceDraft, type EcommerceProject, type EcommerceReference } from "@/services/api/ecommerce";
import { apiClient } from "@/services/api/request";
import { controlCommerceBatch, getCommerceBatch, type CommerceBatch } from "@/services/api/ecommerce-batch";
import { controlCommerceQueue, getCommerceQueue, type CommerceQueue } from "@/services/api/ecommerce-queue";

// Exercise file identity, order and role assignment only. No image decoding or network model is needed here.
function picture(path: string) {
    const file = new File(["test"], path.split("/").at(-1)!, { type: "image/png" });
    Object.defineProperty(file, "webkitRelativePath", { value: path });
    return file;
}

function upload(group: BatchImportGroup) {
    return new Map<string, EcommerceReference>(group.photos.map((photo) => [photo.id, { resourceId: photo.file.name, role: photo.role }]));
}

test("目录按商品归组，保留深层视角，排除隐藏文件及竞品", () => {
    const { groups, skipped } = groupBatchImages(["新品/P10/主图.png", "新品/P2/主图.png", "新品/P2/侧视/背面.png", "新品/P2/竞品/主图.png", "新品/.缓存/主图.png", "新品/单独.png"].map(picture), "directory");
    expect(groups).toHaveLength(3);
    expect(groups.filter((group) => group.name.startsWith("P")).map((group) => group.name)).toEqual(["P2", "P10"]);
    expect(
        groups
            .find((group) => group.name === "P2")
            ?.photos.map((photo) => photo.view)
            .sort(),
    ).toEqual(["back", "front"]);
    expect(skipped).toHaveLength(2);
});

test("疑似混商品、重复素材、重名 SKU 及缺失上传回执都不会默认为已准备", () => {
    const files = ["甲-主图.png", "乙-主图.png"].map(picture);
    const mixed = groupBatchImages(files, "product").groups[0];
    expect(batchGroupWarning(mixed)).toBeTruthy();
    expect(groupBatchImages(files, "separate").groups).toHaveLength(2);
    expect(() => importedProductDraft(mixed, emptyEcommerceDraft(), new Map())).toThrow();
    const refs = upload(mixed);
    for (const ref of refs.values()) ref.resourceId = "same";
    expect(() => importedProductDraft(mixed, emptyEcommerceDraft(), refs)).toThrow();
    const duplicate = groupBatchImages(["新品/P/主图.png", "新品/P/黑色/外观.png", "新品/P/黑色/正面.png"].map(picture), "directory").groups[0];
    expect(batchGroupIssue(duplicate)).toBeTruthy();
});

const settings: BatchPlanSettings = { imageType: "sku", languages: ["zh-CN", "en"], count: 2, platform: "taobao", imageModel: "mock-image", ratio: "1:1", resolution: "1k", instruction: "", noText: true, style: "commercial" };
function source() {
    const product = groupBatchImages(["新品/杯子/主图.png", "新品/杯子/黑色.png", "新品/杯子/白色.png"].map(picture), "directory").groups[0];
    const draft = importedProductDraft(
        product,
        {
            ...emptyEcommerceDraft(),
            brand: "无关品牌",
            claims: "无关卖点",
            planningTaskId: "old-task",
            layoutReferences: [{ role: "style", resourceId: "old-style" }],
        },
        upload(product),
    );
    expect(draft.brand).toBe("");
    expect(draft.claims).toBe("");
    expect(draft.planningTaskId).toBeUndefined();
    expect(draft.layoutReferences ?? []).toEqual([]);
    return { id: "source", name: draft.productName, draftJson: JSON.stringify(draft), revision: 4, planJson: "{}", status: "draft", createdAt: "", updatedAt: "" } satisfies EcommerceProject;
}

test("商品×语言×SKU 独立生成精准方案并选取各自的实物图", () => {
    const project = source();
    const variants = batchProductVersions(project, settings, false);
    expect(variants).toHaveLength(4);
    expect(new Set(variants.map((item) => item.key)).size).toBe(4);
    for (const variant of variants) {
        const draft = variant.draft;
        expect(draft.skus).toHaveLength(1);
        const sku = draft.skus[0];
        expect(draft.references.filter((ref) => ref.role === "sku").map((ref) => ref.resourceId)).toEqual([sku.resourceId!]);
        const plan = directBatchPlan(variant);
        assertCommercePlanCurrent(plan, draft);
        expect(plan.images).toHaveLength(2);
        for (const [index, image] of plan.images.entries()) {
            expect(image.skuId).toBe(sku.id);
            expect(image.language).toBe(draft.language);
            expect(
                commerceImageReferences(draft, image, index, false)
                    .map((ref) => ref.resourceId)
                    .sort(),
            ).toEqual(["主图.png", sku.resourceId!].sort());
        }
    }
});

test("跨语言精准文案不可继承源语言，SKU 不存在、数量或项目修订不合法时拒绝", () => {
    const project = source();
    expect(() => batchProductVersions(project, { ...settings, imageType: "main", noText: false }, false)).toThrow();
    expect(() => batchProductVersions(project, { ...settings, skuIds: ["missing"] }, false)).toThrow();
    expect(() => batchProductVersions(project, { ...settings, count: 31 }, false)).toThrow();
    expect(() => batchProductVersions({ ...project, revision: 0 }, settings, false)).toThrow();
});

test("批次收费操作传确认时的整批金额及版本，错批回包与无效金额不能继续", async () => {
    const adapter = apiClient.defaults.adapter;
    const batch = { id: "a", version: 8, amountMicrocredits: 2500000, items: [{ id: "a-1" }] } as CommerceBatch;
    const bodies: unknown[] = [];
    try {
        apiClient.defaults.adapter = async (config) => {
            if (config.data) bodies.push(JSON.parse(config.data));
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, msg: "", data: { batch } } };
        };
        for (const action of ["start", "approve", "retry_failed", "pause"] as const) await controlCommerceBatch(batch, action);
        expect(bodies).toEqual([
            { version: 8, action: "start", maxChargeMicrocredits: 2500000 },
            { version: 8, action: "approve", maxChargeMicrocredits: 2500000 },
            { version: 8, action: "retry_failed", maxChargeMicrocredits: 2500000 },
            { version: 8, action: "pause" },
        ]);
        await expect(getCommerceBatch("other")).rejects.toThrow();
        await expect(controlCommerceBatch({ ...batch, amountMicrocredits: -1 }, "start")).rejects.toThrow();
        await expect(controlCommerceBatch({ ...batch, id: "" }, "start")).rejects.toThrow();
        await expect(controlCommerceBatch({ ...batch, version: 0 }, "approve")).rejects.toThrow();
        expect(bodies).toHaveLength(4);
    } finally {
        apiClient.defaults.adapter = adapter;
    }
});

test("策划与质检队列按版本和费用确认，拒绝错项目类型及复用旧单的重做回执", async () => {
    const adapter = apiClient.defaults.adapter;
    const queue = {
        id: "queue-a",
        name: "复核",
        kind: "quality",
        status: "quoted",
        version: 6,
        maxChargeMicrocredits: 1200000,
        usedMicrocredits: 500000,
        expiresAt: "2030-01-01T00:00:00.000Z",
        items: [{ id: "one", projectId: "shop", revision: 2, status: "pending", amountMicrocredits: 700000 }],
    } as CommerceQueue;
    const submitted: unknown[] = [];
    try {
        apiClient.defaults.adapter = async (config) => {
            if (config.data) submitted.push(JSON.parse(config.data));
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, msg: "", data: { queue } } };
        };
        await expect(getCommerceQueue("queue-b", "quality")).rejects.toThrow("队列回执");
        await expect(getCommerceQueue(queue.id, "planning")).rejects.toThrow("队列回执");
        await expect(controlCommerceQueue({ ...queue, status: "paused" }, "approve_remaining")).rejects.toThrow();
        await expect(controlCommerceQueue({ ...queue, version: 0 }, "resume")).rejects.toThrow();
        await expect(controlCommerceQueue({ ...queue, maxChargeMicrocredits: 1 }, "resume")).rejects.toThrow();
        expect(submitted).toHaveLength(0);
        await controlCommerceQueue(queue, "approve_remaining");
        await controlCommerceQueue({ ...queue, status: "running" }, "pause");
        await expect(controlCommerceQueue({ ...queue, status: "partial" }, "retry_failed")).rejects.toThrow("重做报价");
        expect(submitted).toEqual([
            { action: "approve_remaining", version: 6, maxChargeMicrocredits: 1200000 },
            { action: "pause", version: 6 },
            { action: "retry_failed", version: 6 },
        ]);
    } finally {
        apiClient.defaults.adapter = adapter;
    }
});
