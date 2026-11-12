import { describe, expect, test } from "bun:test";

import { filterWorkbenchTools, workbenchTaskSnapshot } from "../src/pages/workbench/image-workbench-page";
import type { GenerationTask } from "@/services/api/task-center";
import type { WorkbenchTool } from "@/services/api/workbench";
import { parsePrecisionPlan, precisionImagePrompt, type PrecisionImagePlan, type PrecisionInput } from "@/services/ecommerce-precision";

const tools: WorkbenchTool[] = [
    { id: "face", kind: "image", categoryId: "people", name: "脸部三视图", subtitle: "生成正脸、侧脸", description: "角色参考", sortOrder: 0, enabled: true, supportedModes: ["image"], presets: [] },
    { id: "product", kind: "image", categoryId: "product", name: "商品白底图", subtitle: "生成商品图", description: "电商产品", sortOrder: 1, enabled: true, supportedModes: ["image"], presets: [] },
];

describe("workbenchTaskSnapshot", () => {
    test("restores video settings and reference identity from safe task details", () => {
        const task = {
            inputJson: JSON.stringify({
                metadata: {
                    source: "workbench",
                    workbenchKind: "video",
                    workbenchToolId: "tool-video",
                    workbenchPresetId: "preset-video",
                    workbench: {
                        kind: "video",
                        parameters: { seconds: 8, ratio: "16:9", resolution: "1080p", generateAudio: true, watermark: false },
                        references: [{ resourceId: "resource-1", kind: "image", role: "first_frame", slotKey: "subject" }],
                    },
                },
            }),
        } as GenerationTask;

        expect(workbenchTaskSnapshot(task)).toEqual({
            kind: "video",
            toolId: "tool-video",
            presetId: "preset-video",
            parameters: { seconds: 8, ratio: "16:9", resolution: "1080p", generateAudio: true, watermark: false },
            references: [{ resourceId: "resource-1", kind: "image", role: "first_frame", slotKey: "subject" }],
        });
    });

    test("does not treat a task-list summary as loaded restore data", () => {
        expect(workbenchTaskSnapshot({ id: "summary" } as GenerationTask)).toBeNull();
    });
});

describe("filterWorkbenchTools", () => {
    test("combines category and case-insensitive text search", () => {
        expect(filterWorkbenchTools(tools, "people", "侧脸").map((tool) => tool.id)).toEqual(["face"]);
        expect(filterWorkbenchTools(tools, "people", "商品")).toEqual([]);
    });

    test("searches tool description and returns all tools for blank query", () => {
        expect(filterWorkbenchTools(tools, "all", "电商").map((tool) => tool.id)).toEqual(["product"]);
        expect(filterWorkbenchTools(tools, "all", "  ")).toHaveLength(2);
    });
});

describe("precision planning result boundary", () => {
    const input: PrecisionInput = {
        toolId: "product",
        prompt: "两张商品图",
        count: 2,
        parameters: {},
        skillRefs: [],
        references: [
            { resourceId: "front", kind: "image", slotKey: "product" },
            { resourceId: "detail", kind: "image", slotKey: "detail" },
        ],
    };
    const plans: PrecisionImagePlan[] = [
        { index: 1, intent: "商品主视觉", prompt: "保留正面标签的商品全貌", composition: "右侧商品，左侧留白", copy: "清新每一天", references: [input.references[0]] },
        { index: 2, intent: "材质细节", prompt: "微距呈现瓶身真实材质", composition: "中心局部特写", copy: "", references: [input.references[1]] },
    ];
    const taskFor = (images: unknown): GenerationTask => ({
        id: "plan",
        type: "text",
        status: "succeeded",
        prompt: input.prompt,
        attempts: 0,
        createdAt: "2026-11-12T00:00:00Z",
        updatedAt: "2026-11-12T00:00:00Z",
        resultJson: JSON.stringify({ text: JSON.stringify({ images }) }),
    });

    test("preserves each image's composition, copy and allowed references", () => {
        const images = parsePrecisionPlan(taskFor(plans), input);
        expect(images).toEqual(plans);
        expect(precisionImagePrompt(images[0])).toBe("保留正面标签的商品全貌\n\n构图：右侧商品，左侧留白\n\n画面文案：清新每一天");
        expect(precisionImagePrompt(images[1])).toContain("画面不添加文案");
    });

    test("rejects missing images instead of submitting an incomplete batch", () => {
        expect(() => parsePrecisionPlan(taskFor(plans.slice(0, 1)), input)).toThrow("逐张方案数量不完整");
    });

    test("rejects duplicated prompts even when whitespace differs", () => {
        const repeated = [
            { ...plans[0], prompt: "product  front" },
            { ...plans[1], prompt: " product\nfront " },
        ];
        expect(() => parsePrecisionPlan(taskFor(repeated), input)).toThrow("缺少独立提示词或构图");
    });

    test.each([
        { resourceId: "unknown", kind: "image", slotKey: "product" },
        { resourceId: "front", kind: "image", slotKey: "detail" },
        { resourceId: "front", kind: "video", slotKey: "product" },
    ])("rejects references not supplied with the same resource, slot and media kind: %j", (reference) => {
        expect(() => parsePrecisionPlan(taskFor([{ ...plans[0], references: [reference] }, plans[1]]), input)).toThrow("引用了未提供的素材");
    });

    test("rejects missing composition and invalid image sequence", () => {
        expect(() => parsePrecisionPlan(taskFor([{ ...plans[0], composition: " " }, plans[1]]), input)).toThrow("缺少独立提示词或构图");
        expect(() => parsePrecisionPlan(taskFor([plans[0], { ...plans[1], index: 1 }]), input)).toThrow("缺少独立提示词或构图");
    });
});
