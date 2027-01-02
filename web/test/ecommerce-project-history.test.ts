import { describe, expect, test } from "bun:test";
import { emptyEcommerceDraft, projectDraft, projectPlan, type EcommerceProject } from "../src/services/api/ecommerce";
import { ecommerceHistoryCovers } from "../src/pages/ecommerce/project-history";
import type { GenerationTask } from "../src/services/api/task-center";

const project: EcommerceProject = {
    id: "project",
    name: "头戴式耳机",
    status: "completed",
    revision: 1,
    createdAt: "2026-10-25",
    updatedAt: "2026-10-25",
    draftJson: JSON.stringify({
        ...emptyEcommerceDraft(),
        references: [
            { resourceId: "style-template", role: "style" },
            { resourceId: "product-photo", role: "primary" },
        ],
    }),
    planJson: JSON.stringify({
        images: [
            { id: "failed-image", taskId: "failed" },
            { id: "success-image", taskId: "success" },
        ],
    }),
};
const task = (id: string, status: GenerationTask["status"]): GenerationTask => ({
    id,
    type: "image",
    status,
    prompt: "",
    attempts: 1,
    createdAt: "2026-10-25",
    updatedAt: "2026-10-25",
    previewUrl: `/preview-${id}.png`,
    resultJson: JSON.stringify({ images: [{ storageKey: `resource:${id}` }] }),
});

describe("电商历史项目封面", () => {
    test("成功成图优先，失败任务预览不能冒充完成图片，商品照片作为回退", () => {
        const covers = ecommerceHistoryCovers(project, { failed: task("failed", "failed"), success: task("success", "succeeded") });
        expect(covers).toHaveLength(2);
        expect(covers[0]).toContain("/resources/success/file");
        expect(covers[1]).toContain("/resources/product-photo/file");
        expect(covers.join(" ")).not.toContain("failed");
        expect(covers.join(" ")).not.toContain("style-template");
    });
    test("未加载任务的旧项目显示真实商品图片，不请求历史任务或使用风格模板", () => {
        expect(ecommerceHistoryCovers(project, {})).toEqual([expect.stringContaining("/resources/product-photo/file")]);
        const onlyStyle = { ...project, draftJson: JSON.stringify({ ...emptyEcommerceDraft(), references: [{ role: "style", resourceId: "template" }] }) };
        expect(ecommerceHistoryCovers(onlyStyle, {})).toEqual([]);
    });
    test("历史方案损坏仍可显示商品封面，缺失资料提供空封面", () => {
        expect(ecommerceHistoryCovers({ ...project, planJson: "broken" }, {})).toHaveLength(1);
        expect(ecommerceHistoryCovers({ ...project, draftJson: "broken", planJson: "broken" }, {})).toEqual([]);
    });
});

describe("电商项目恢复", () => {
    test("新建项目没有方案，无法解析的草稿不当成新草稿", () => {
        expect(projectDraft({ ...project, draftJson: "{}" }, "restore")).toEqual(emptyEcommerceDraft());
        for (const planJson of ["{}", "null", JSON.stringify({ images: null }), JSON.stringify({ images: null, previousImages: [] })]) expect(projectPlan({ ...project, planJson }, "restore")).toBeNull();
        for (const draftJson of ["broken", "null", "true", "[]"]) expect(() => projectDraft({ ...project, draftJson }, "restore")).toThrow("商品草稿");
        expect(() => projectPlan({ ...project, planJson: "broken" }, "restore")).toThrow("商品方案");
        expect(projectPlan(project, "restore")?.images.map((image) => image.id)).toEqual(["failed-image", "success-image"]);
    });

    test("Go 空事实列表的旧作品可查看，但不沿用已确认的生成签名", () => {
        const plan = { images: [{ id: "first", taskId: "saved" }], confirmedFacts: null, uncertainFacts: null, qualityChecks: null, inputSignature: "old-authorized" };
        const saved = projectPlan({ ...project, planJson: JSON.stringify(plan) }, "restore")!;
        expect(saved.images[0].taskId).toBe("saved");
        expect(saved.confirmedFacts).toEqual([]);
        expect(saved.uncertainFacts).toEqual([]);
        expect(saved.qualityChecks.join("")).toContain("重新策划");
        expect(saved.inputSignature).toBe("");
        const complete = { ...plan, confirmedFacts: [], uncertainFacts: [], qualityChecks: [] };
        expect(projectPlan({ ...project, planJson: JSON.stringify(complete) }, "restore")?.inputSignature).toBe("old-authorized");
    });

    test("损坏的图片不能进入工作区，历史卡片仍可使用商品封面", () => {
        for (const invalid of [null, false, [], {}, { id: " " }, { id: "slot", versions: [null] }]) {
            for (const plan of [{ images: [invalid] }, { images: [], previousImages: [invalid] }, { images: null, previousImages: [invalid] }]) {
                const damaged = { ...project, planJson: JSON.stringify(plan) };
                expect(() => projectPlan(damaged, "restore")).toThrow("商品方案");
                expect(ecommerceHistoryCovers(damaged, {})).toEqual([expect.stringContaining("/resources/product-photo/file")]);
            }
        }
    });
});
