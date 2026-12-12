import { describe, expect, test } from "bun:test";
import type { WorkbenchRunStep } from "@/services/api/workbench-runs";
import { defaultModelCapabilityConfig } from "../src/lib/model-capabilities";
import { editShotImages, shotDirectionIssue, shotNarrationHint, shotSourceRange, shotVideoIssue, workbenchRunProgress } from "../src/pages/workbench/workbench-run-progress";

import { filterWorkbenchTools, workbenchTaskSnapshot } from "../src/pages/workbench/image-workbench-page";
import type { GenerationTask } from "@/services/api/task-center";
import type { WorkbenchTool } from "@/services/api/workbench";
import { compileWorkbenchTemplate, mergeWorkbenchTemplateValues, validateWorkbenchTemplateDefinition } from "../src/lib/workbench-template";
import type { WorkbenchTemplateField } from "@/services/api/workbench";
import { matchingWorkbenchSlot, readWorkbenchHandoff, workbenchHandoffPath, workbenchMediaConfig, workbenchMediaParameters, workbenchToolModelIssue } from "../src/pages/workbench/workbench-media-contract";
import { createModelChannel, defaultConfig } from "../src/stores/use-config-store";
import { ECOMMERCE_INSPIRATIONS, WORKBENCH_INSPIRATIONS, workbenchQuickTools, workbenchRatioUsage } from "../src/pages/workbench/workbench-presets";

const tools: WorkbenchTool[] = [
    { id: "face", kind: "image", categoryId: "people", name: "脸部三视图", subtitle: "生成正脸、侧脸", description: "角色参考", sortOrder: 0, enabled: true, supportedModes: ["image"], presets: [] },
    { id: "product", kind: "image", categoryId: "product", name: "商品白底图", subtitle: "生成商品图", description: "电商产品", sortOrder: 1, enabled: true, supportedModes: ["image"], presets: [] },
];

describe("workbench run progress", () => {
    const shots = [{ id: "a", title: "片头", durationSeconds: 5, visualPrompt: "开场", narration: "读白", referenceResourceIds: [] }];
    const now = Date.now();
    const step: WorkbenchRunStep = {
        id: "1",
        runId: "r",
        kind: "video",
        shotId: "a",
        planVersion: 1,
        status: "succeeded",
        model: "test",
        applicable: true,
        reusable: true,
        adopted: true,
        result: { durationMs: 5000 },
        createdAt: "",
        updatedAt: "",
        expiresAt: new Date(now + 1000).toISOString(),
        quote: { amountMicrocredits: 3000000, billingMode: "fixed_request", estimated: false, expiresAt: "" },
    };
    test("keeps source milliseconds separate from the output duration, including zero and missing timestamps", () => {
        const source = { ...shots[0], sourceResourceId: "original", sourceEndMs: 1800, keyframeMs: 0 };
        expect(shotSourceRange(source)).toEqual({ id: "original", start: 0, end: 1.8, keyframe: 0 });
        expect(shotSourceRange({ ...source, sourceStartMs: 1250 })).toEqual({ id: "original", start: 1.25, end: 1.8, keyframe: undefined });
        expect(shotSourceRange({ ...source, sourceStartMs: 1800 })).toBeNull();
        expect(shotSourceRange({ ...source, sourceStartMs: -1 })).toBeNull();
        expect(shotSourceRange(shots[0])).toBeNull();
    });
    test("validates image slots and continuity against the actual preceding shot, not its position", () => {
        const first = { ...shots[0], visualPrompt: "@图片1 的旅人", referenceResourceIds: ["photo"], continuityOut: "旅人站在门边" };
        const next = { ...shots[0], id: "b", continuityFromShotId: first.id, narration: "@视频1 是口播内容" };
        expect(shotDirectionIssue(next, first)).toBe("");
        expect(shotDirectionIssue(next)).toContain("取消承接");
        expect(shotDirectionIssue(next, { ...first, id: "other" })).toContain("上一镜");
        expect(shotDirectionIssue(next, { ...first, continuityOut: "" })).toContain("主体名称");
        expect(shotDirectionIssue({ ...first, imageGenerationPrompt: "@图片2 的侧脸" })).toContain("@图片2");
        expect(shotDirectionIssue({ ...first, videoMotionPrompt: "@视频1 向右移动" })).toContain("@视频1");
        expect(shotDirectionIssue({ ...first, camera: "朝 @图片01 移动" })).toContain("@图片01");
        expect(shotDirectionIssue({ ...first, visualPrompt: "  " })).toContain("画面描述");
        expect(shotDirectionIssue({ ...first, durationSeconds: 1.2 })).toContain("整数");
    });
    test("only explicit frames use image-to-video capability, role and ratio limits", () => {
        const model = "test::movie";
        const configFor = (maxImages: number, inputRoles?: string[]) => {
            const capabilityConfig = defaultModelCapabilityConfig("newapi-channel-2");
            capabilityConfig.video!.operations = ["image_to_video"];
            capabilityConfig.video!.modeLimits = { image_to_video: { maxImages, ratios: ["16:9"], inputRoles } };
            return {
                ...defaultConfig,
                model,
                channels: [createModelChannel({ id: "test", models: ["movie"], modelCosts: [{ model: "movie", capability: "video", protocol: "newapi-channel-2", billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig }] })],
            };
        };
        const photo = { ...shots[0], referenceResourceIds: ["start"] };
        const first = { ...photo, videoReferenceMode: "frames" as const };
        const both = { ...first, referenceResourceIds: ["start", "end"] };
        expect(shotDirectionIssue({ ...first, referenceResourceIds: [] })).toContain("首帧");
        expect(shotDirectionIssue({ ...first, referenceResourceIds: ["start", "end", "third"] })).toContain("尾帧");
        expect(shotVideoIssue(configFor(1), model, photo)).not.toBe("");
        expect(shotVideoIssue(configFor(1), model, first)).toBe("");
        expect(shotVideoIssue(configFor(1), model, both)).toContain("最多支持 1 张");
        expect(shotVideoIssue(configFor(2, ["first_frame"]), model, both)).toContain("不支持尾帧");
        expect(shotVideoIssue(configFor(2), model, both, "9:16")).toContain("画幅");
        expect(shotVideoIssue(configFor(2, ["first_frame", "last_frame"]), model, both, "16:9")).toBe("");
    });
    test("keeps the original observation outside generation and treats speaking time as an estimate", () => {
        const source = { ...shots[0], sourceObservation: "原片里出现 @视频1 的字样" };
        expect(shotDirectionIssue(source)).toContain("原片");
        const shot = { ...source, sourceResourceId: "source", sourceEndMs: 2300, keyframeMs: 0, narration: "清晨的雨刚刚停下来。", durationSeconds: 1 };
        expect(shotDirectionIssue(shot)).toBe("");
        expect(shotDirectionIssue({ ...shot, keyframeMs: 2301 })).toContain("关键帧");
        expect(shotNarrationHint(shot)).toContain("2 秒");
        expect(shotNarrationHint({ ...shot, durationSeconds: 3 })).toBe("");
    });
    test("replaces an image in place and rejects duplicate, missing, stale or excessive inputs", () => {
        const current = ["one", "two", "three"];
        expect(editShotImages(current, ["new"], "two")).toEqual(["one", "new", "three"]);
        expect(editShotImages(current, ["four", "five"])).toEqual([...current, "four", "five"]);
        expect(() => editShotImages(current, ["four", "five"], "one")).toThrow();
        expect(() => editShotImages(current, ["two"])).toThrow();
        expect(() => editShotImages(current, ["one"], "two")).toThrow();
        expect(() => editShotImages(current, ["new"], "gone")).toThrow();
        expect(() => editShotImages(current, [" "])).toThrow();
        expect(() => editShotImages(current, ["4", "5", "6", "7", "8", "9"])).toThrow();
        expect(current).toEqual(["one", "two", "three"]);
    });
    test("a pending reference image has its own price and does not count as the final shot", () => {
        const quote = { ...step, kind: "image", status: "prepared" as const, adopted: false, reusable: false };
        const progress = workbenchRunProgress(shots, [quote], now, false);
        expect(progress.pendingCost).toBe(quote.quote.amountMicrocredits);
        expect(progress.rows[0].image.quoted).toBe(true);
        expect(progress.rows[0].video.quoted).toBe(false);
        expect(progress.blockers).toEqual(["缺 1 个视频镜头"]);
    });
    test("checks adopted media lengths, not failed remakes or unused versions", () => {
        const attempted = { ...step, id: "2", status: "failed" as const, reusable: false, adopted: false };
        expect(workbenchRunProgress(shots, [step, attempted], now, false).blockers).toEqual([]);
        expect(workbenchRunProgress(shots, [step, attempted], now, true).blockers).toEqual(["缺 1 段旁白"]);
        expect(workbenchRunProgress(shots, [step, { ...step, id: "3", kind: "audio", result: { durationMs: 5001 } }], now, true).blockers[0]).toContain("旁白过长");
        expect(workbenchRunProgress(shots, [{ ...step, result: { durationMs: 4899 } }], now, false).blockers[0]).toContain("视频时长不足");
    });
    test("excludes expired quotes and Agent budgets, and never re-generates in place of recovery", () => {
        const quote = { ...step, status: "prepared" as const, reusable: false, adopted: false };
        const progress = workbenchRunProgress(
            shots,
            [quote, { ...quote, id: "2", expiresAt: new Date(now).toISOString() }, { ...quote, id: "3", kind: "agent" }, { ...quote, id: "4", status: "save_failed", kind: "audio" }, { ...quote, id: "5", status: "failed", settledMicrocredits: 1000000 }],
            now,
            true,
        );
        expect(progress.pendingCost).toBe(3000000);
        expect(progress.settledCost).toBe(1000000);
        expect(progress.rows[0].audio.canPrepare).toBe(false);
    });
});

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
    test("restores audio and model operation snapshots without losing view roles", () => {
        for (const kind of ["audio", "model"] as const) {
            const parameters = kind === "audio" ? { audioMode: "tts", audioParameters: { seed: 0, loop: false } } : { modelOperation: "multiview_to_model", modelParameters: { texture: false } };
            const task = { inputJson: JSON.stringify({ metadata: { source: "workbench", workbench: { kind, parameters, references: [{ resourceId: "front-image", kind: "image", role: "front", slotKey: "front" }] } } }) } as GenerationTask;
            expect(workbenchTaskSnapshot(task)).toMatchObject({ kind, parameters, references: [{ resourceId: "front-image", kind: "image", role: "front", slotKey: "front" }] });
        }
    });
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

describe("workbench media handoff and model admission", () => {
    const front = { key: "front", name: "正面", mediaTypes: ["image" as const], role: "front" as const, maxCount: 1, minCount: 1, required: true };
    test("rejects incompatible media, views and full slots before handing resources off", () => {
        expect(matchingWorkbenchSlot([front], [], "image", "front")).toEqual(front);
        expect(matchingWorkbenchSlot([front], [], "audio", "reference")).toBeUndefined();
        expect(matchingWorkbenchSlot([front], [], "image", "back")).toBeUndefined();
        expect(matchingWorkbenchSlot([front], [{ slotKey: "front", role: "front" }], "image", "front")).toBeUndefined();
        expect(matchingWorkbenchSlot([front], [{ slotKey: "another", role: "front" }], "image", "front")).toBeUndefined();
    });
    test("carries stable resource identity without media URLs and rejects invalid roles", () => {
        const path = workbenchHandoffPath("model", "resource_123", "image", "front");
        expect(readWorkbenchHandoff(new URLSearchParams(path.split("?")[1]))).toEqual({ resourceId: "resource_123", kind: "image", role: "front" });
        expect(readWorkbenchHandoff(new URLSearchParams("ref=https://example.com/a.png"))).toBeNull();
        expect(readWorkbenchHandoff(new URLSearchParams("ref=audio-1&refKind=audio&refRole=front"))).toBeNull();
        expect(readWorkbenchHandoff(new URLSearchParams("ref=audio-1&refKind=audio&refRole=reference"))?.kind).toBe("audio");
    });
    test("restores structured parameter values and normalizes the voice shown in the panel", () => {
        expect(workbenchMediaConfig({ audioParameters: { seed: 0, loop: false }, modelParameters: { texture: false }, audioSpeed: 0, url: "https://example.com" })).toEqual({
            audioParameters: '{"seed":0,"loop":false}',
            modelParameters: '{"texture":false}',
            audioSpeed: "0",
        });
        const config = {
            ...defaultConfig,
            model: "speech::voice",
            audioVoice: "alloy",
            audioFormat: "invalid",
            channels: [createModelChannel({ id: "speech", interfaceType: "minimax-speech", models: ["voice"], modelCosts: [{ model: "voice", capability: "audio", protocol: "minimax-speech", billingMode: "fixed_request", unitPriceMicrocredits: 0 }] })],
        };
        expect(workbenchMediaParameters("audio", config)).toMatchObject({ audioVoice: "male-qn-qingse", audioFormat: "mp3" });
    });
    test("audio output and reference acceptance do not imply the required tool operation", () => {
        const config = {
            ...defaultConfig,
            model: "audio::music",
            channels: [
                createModelChannel({
                    id: "audio",
                    interfaceType: "custom-music",
                    models: ["music"],
                    modelCosts: [{ model: "music", capability: "audio", protocol: "custom-music", billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig: { version: 1, audio: { output: "audio", references: { maxAudios: 2 } } } }],
                }),
            ],
        };
        const tool: WorkbenchTool = { ...tools[0], kind: "audio", capabilityRequirements: { operation: "tts", output: "audio", protocolIds: ["openai-audio"] } };
        expect(workbenchToolModelIssue(config, config.model, tool)).toContain("协议");
    });
    test("a model tool matches its declared operation, including the multiview minimum", () => {
        const config = {
            ...defaultConfig,
            model: "model::mesh",
            channels: [
                createModelChannel({
                    id: "model",
                    interfaceType: "custom-model",
                    models: ["mesh"],
                    modelCosts: [
                        {
                            model: "mesh",
                            capability: "model",
                            protocol: "custom-model",
                            billingMode: "fixed_request",
                            unitPriceMicrocredits: 0,
                            logicalCapabilitySpec: { version: 1, capability: "model", operations: ["multiview_to_model"], inputs: { image: { min: 2, max: 4 } } },
                        },
                    ],
                }),
            ],
        };
        const tool: WorkbenchTool = { ...tools[0], kind: "model", capabilityRequirements: { operation: "multiview_to_model" }, inputContract: { promptRequired: false, minTextReferences: 0, slots: [front] } };
        expect(workbenchToolModelIssue(config, config.model, tool)).toBe("");
        expect(
            workbenchToolModelIssue(config, config.model, tool, [
                { value: "custom-model", label: "仅文字建模", capability: "model", create: "/task", contentType: "application/json", media: "model", parameters: [{ name: "operation", type: "string", values: ["text_to_model"] }] },
            ]),
        ).toContain("建模方式");
    });
});

describe("filterWorkbenchTools", () => {
    test("keeps general creative suggestions and ordering separate from commerce", () => {
        expect(WORKBENCH_INSPIRATIONS.video.flatMap((group) => group.phrases).join(" ")).not.toContain("商品");
        expect(ECOMMERCE_INSPIRATIONS.video.flatMap((group) => group.phrases).join(" ")).toContain("商品");
        expect(workbenchRatioUsage("video", "1:1")?.label).toBe("方形");
        expect(workbenchRatioUsage("video", "1:1", true)?.label).toBe("主图视频");
        expect(workbenchQuickTools(tools).map((tool) => tool.id)).toEqual(["face", "product"]);
        expect(workbenchQuickTools(tools, 6, true).map((tool) => tool.id)).toEqual(["product", "face"]);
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
