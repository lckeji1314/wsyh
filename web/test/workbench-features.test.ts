import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { defaultFeatureAvailability } from "../src/stores/use-user-store";
import { firstEnabledWorkbenchKind } from "../src/lib/workspace-route-modules";
import type { WorkbenchPromptPreset, WorkbenchReferenceSlot } from "../src/services/api/workbench";

test("new workbench entries stay closed until the backend explicitly opens them", () => {
    expect(defaultFeatureAvailability.imageWorkbenchEnabled).toBe(false);
    expect(defaultFeatureAvailability.videoWorkbenchEnabled).toBe(false);
    expect(defaultFeatureAvailability.audioWorkbenchEnabled).toBe(false);
    expect(defaultFeatureAvailability.modelWorkbenchEnabled).toBe(false);
    expect(defaultFeatureAvailability.teamsEnabled).toBe(false);
});

test("creation tools enter the first available medium without opening a disabled one", () => {
    expect(firstEnabledWorkbenchKind(defaultFeatureAvailability)).toBeUndefined();
    expect(firstEnabledWorkbenchKind({ ...defaultFeatureAvailability, modelWorkbenchEnabled: true })).toBe("model");
    expect(firstEnabledWorkbenchKind({ ...defaultFeatureAvailability, audioWorkbenchEnabled: true, modelWorkbenchEnabled: true })).toBe("audio");
    expect(firstEnabledWorkbenchKind({ ...defaultFeatureAvailability, videoWorkbenchEnabled: true, audioWorkbenchEnabled: true })).toBe("video");
    expect(firstEnabledWorkbenchKind({ ...defaultFeatureAvailability, imageWorkbenchEnabled: true, videoWorkbenchEnabled: true })).toBe("image");
});

test("administrator template editor renders every field kind and compiles media-bound preview", async () => {
    const { WorkbenchPresetEditor } = await import("../src/pages/admin/workbench-tools/workbench-preset-editor");
    const slots: WorkbenchReferenceSlot[] = [{ key: "person", name: "人物照片", mediaTypes: ["image"], maxCount: 2, minCount: 1, required: true }];
    const preset: WorkbenchPromptPreset = {
        id: "spoken-video",
        name: "口播",
        promptTemplate: "{{主体}}\n{{台词}}\n{{语气}}\n{{动作}}\n{{次数}}\n{{字幕}}\n{{人物图}}",
        fields: [
            { key: "主体", label: "人物描述", type: "text", defaultValue: "讲解员" },
            { key: "台词", label: "口播台词", type: "textarea", defaultValue: "欢迎了解这款产品。" },
            { key: "语气", label: "表达语气", type: "select", defaultValue: "friendly", options: [{ label: "亲切", value: "friendly" }] },
            {
                key: "动作",
                label: "动作选择",
                type: "multiselect",
                defaultValue: ["点头", "微笑"],
                options: [
                    { label: "点头", value: "点头" },
                    { label: "微笑", value: "微笑" },
                ],
            },
            { key: "次数", label: "动作次数", type: "number", defaultValue: 0, min: 0, max: 5 },
            { key: "字幕", label: "是否显示字幕", type: "boolean", defaultValue: false, trueText: "显示字幕", falseText: "不显示字幕" },
            { key: "人物图", label: "人物图引用", type: "media", slotKey: "person", required: true },
        ],
    };
    const html = renderToStaticMarkup(createElement(WorkbenchPresetEditor, { preset, index: 0, slots, disabled: false, removable: true, onChange: () => {}, onRemove: () => {} }));
    for (const label of ["人物描述", "口播台词", "表达语气", "动作选择", "动作次数", "是否显示字幕", "人物图引用", "绑定素材槽位", "模拟素材数量", "最终提示词"]) expect(html).toContain(label);
    expect(html).toContain("讲解员\n欢迎了解这款产品。\nfriendly\n点头、微笑\n0\n不显示字幕\n@图片1");
    expect(html).not.toContain("保存前需要处理");
    expect(html).toContain("试填只用于检查此模板");
});

test("administrator template editor identifies removed slots and literal placeholders without a schema", async () => {
    const { WorkbenchPresetEditor } = await import("../src/pages/admin/workbench-tools/workbench-preset-editor");
    const render = (preset: WorkbenchPromptPreset) => renderToStaticMarkup(createElement(WorkbenchPresetEditor, { preset, index: 0, slots: [], disabled: false, removable: false, onChange: () => {}, onRemove: () => {} }));
    const missingSlot = render({ id: "invalid", name: "素材缺失", promptTemplate: "使用{{人物图}}", fields: [{ key: "人物图", label: "人物图", type: "media", slotKey: "removed" }] });
    expect(missingSlot).toContain("保存前需要处理");
    expect(missingSlot).toContain("需要绑定有效素材槽位");
    const plain = render({ id: "plain", name: "普通提示词", promptTemplate: "保留 {{示例}} 原文", fields: [] });
    expect(plain).toContain("双花括号将作为普通文字提交");
    expect(plain).toContain("保留 {{示例}} 原文");
    expect(plain).not.toContain("保存前需要处理");
});
