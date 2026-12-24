import { describe, expect, test } from "bun:test";

import { filterWorkbenchTools, workbenchTaskSnapshot } from "../src/pages/workbench/image-workbench-page";
import { workbenchPageCategories, workbenchPageTools, workbenchQuickTools } from "../src/pages/workbench/workbench-presets";
import type { GenerationTask } from "@/services/api/task-center";
import type { WorkbenchTool } from "@/services/api/workbench";
import { compileWorkbenchTemplate, mergeWorkbenchTemplateValues, validateWorkbenchTemplateDefinition } from "../src/lib/workbench-template";
import type { WorkbenchTemplateField } from "@/services/api/workbench";

const tools: WorkbenchTool[] = [
    { id: "face", kind: "image", categoryId: "people", name: "脸部三视图", subtitle: "生成正脸、侧脸", description: "角色参考", sortOrder: 0, enabled: true, supportedModes: ["image"], presets: [] },
    { id: "product", kind: "image", categoryId: "product", name: "商品白底图", subtitle: "生成商品图", description: "电商产品", sortOrder: 1, enabled: true, supportedModes: ["image"], presets: [] },
];

describe("workbench template fields", () => {
    test("renders typed values once and maps media by the actual per-kind reference order", () => {
        const fields: WorkbenchTemplateField[] = [
            { key: "台词", label: "台词", type: "textarea", required: true },
            { key: "人物", label: "人物", type: "media", slotKey: "person", required: true },
            { key: "字幕", label: "字幕", type: "boolean", falseText: "不加字幕" },
            { key: "强度", label: "强度", type: "number", min: 0, max: 10 },
            {
                key: "动作",
                label: "动作",
                type: "multiselect",
                options: [
                    { label: "点头", value: "nod" },
                    { label: "微笑", value: "smile" },
                ],
            },
            { key: "场景", label: "场景", type: "text", prefix: "场景：", suffix: "。" },
        ];
        const result = compileWorkbenchTemplate({
            template: "{{人物}}说{{台词}}；{{字幕}}；{{强度}}；{{动作}}{{场景}}",
            fields,
            values: { 台词: "保留{{字幕}}原文", 字幕: false, 强度: 0, 动作: ["smile", "nod"] },
            references: [
                { kind: "image", slotKey: "product" },
                { kind: "audio", slotKey: "voice" },
                { kind: "image", slotKey: "person" },
            ],
        });
        expect(result.issues).toEqual([]);
        expect(result.prompt).toBe("@图片2说保留{{字幕}}原文；不加字幕；0；smile、nod");
    });

    test("validates missing media, invalid choices and undefined template keys", () => {
        const fields: WorkbenchTemplateField[] = [
            { key: "人物", label: "人物", type: "media", slotKey: "person", required: true },
            { key: "语气", label: "语气", type: "select", options: [{ label: "平静", value: "calm" }] },
        ];
        const result = compileWorkbenchTemplate({ template: "{{人物}}{{语气}}{{未知}}", fields, values: { 语气: "angry" } });
        expect(result.fieldIssues.人物).toContain("人物");
        expect(result.fieldIssues.语气).toContain("语气");
        expect(result.issues.some((issue) => issue.includes("未知"))).toBe(true);
        expect(validateWorkbenchTemplateDefinition("{{人物}}{{语气}}", fields, [])).toContain("字段“人物”需要绑定有效素材槽位");
        expect(validateWorkbenchTemplateDefinition("{{ 人物 }}{{语气}}", fields, [{ key: "person", name: "人物图", mediaTypes: ["image"], maxCount: 1, minCount: 1, required: true }])).toContain("占位符“ 人物 ”没有对应字段");
        expect(compileWorkbenchTemplate({ template: "literal {{free}}", fields: [], values: {} }).prompt).toBe("literal {{free}}");
    });

    test("keeps valid matching field values and uses defaults after a type or option change", () => {
        const before: WorkbenchTemplateField[] = [
            { key: "姓名", label: "姓名", type: "text" },
            { key: "语气", label: "语气", type: "select", options: [{ label: "开心", value: "happy" }] },
            { key: "次数", label: "次数", type: "text" },
        ];
        const after: WorkbenchTemplateField[] = [
            { key: "姓名", label: "称呼", type: "text" },
            { key: "语气", label: "语气", type: "select", options: [{ label: "平静", value: "calm" }], defaultValue: "calm" },
            { key: "次数", label: "次数", type: "number", defaultValue: 1 },
        ];
        expect(mergeWorkbenchTemplateValues(before, { 姓名: "小明", 语气: "happy", 次数: "2" }, after)).toEqual({ 姓名: "小明", 语气: "calm", 次数: 1 });
        expect(compileWorkbenchTemplate({ template: "{{姓名}}", fields: [{ key: "姓名", label: "姓名", type: "text", defaultValue: "默认" }], values: { 姓名: "" } }).prompt).toBe("");
    });

    test("retains template snapshots for history instead of only saving rendered text", () => {
        const template = { templateMode: "template", toolVersion: 3, presetVersion: 2, templateFields: [{ key: "台词", label: "台词", type: "text" }], templateValues: { 台词: "你好" }, templatePrompt: "说{{台词}}", renderedPrompt: "说你好" };
        const task = { inputJson: JSON.stringify({ metadata: { workbench: { kind: "video", toolId: "tool", presetId: "preset", ...template } } }) } as GenerationTask;
        expect(workbenchTaskSnapshot(task)).toEqual({
            kind: "video",
            toolId: "tool",
            presetId: "preset",
            toolVersion: 3,
            presetVersion: 2,
            templateMode: "template",
            templateFields: [{ key: "台词", label: "台词", type: "text" }],
            templateValues: { 台词: "你好" },
            templatePrompt: "说{{台词}}",
            renderedPrompt: "说你好",
            parameters: {},
            references: [],
        });
    });
});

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
    test("prioritizes product tools and keeps other recommended tools searchable for both media types", () => {
        for (const kind of ["image", "video"] as const) {
            const directory = [
                { ...tools[0], kind, recommended: true, searchKeywords: ["Portrait"] },
                { ...tools[1], kind },
                { ...tools[1], kind, id: "model", name: "模特展示", categoryId: "ecommerce", recommended: true, sortOrder: 2 },
            ];
            const ordered = workbenchPageTools(directory);
            expect(ordered.map((tool) => tool.id)).toEqual(["model", "product", "face"]);
            expect(workbenchQuickTools(directory).map((tool) => tool.id)).toEqual(["model", "product"]);
            expect(workbenchPageCategories(directory).map((item) => item.value)).toEqual(["ecommerce", "recommended", "people"]);
            expect(filterWorkbenchTools(ordered, "ecommerce", "").map((tool) => tool.id)).toEqual(["model", "product"]);
            expect(filterWorkbenchTools(ordered, "all", "portrait").map((tool) => tool.id)).toEqual(["face"]);
            expect(directory[0].id).toBe("face");
        }
    });

    test("combines category and case-insensitive text search", () => {
        expect(filterWorkbenchTools(tools, "people", "侧脸").map((tool) => tool.id)).toEqual(["face"]);
        expect(filterWorkbenchTools(tools, "people", "商品")).toEqual([]);
    });

    test("searches tool description and returns all tools for blank query", () => {
        expect(filterWorkbenchTools(tools, "all", "电商").map((tool) => tool.id)).toEqual(["product"]);
        expect(filterWorkbenchTools(tools, "all", "  ")).toHaveLength(2);
    });
});
