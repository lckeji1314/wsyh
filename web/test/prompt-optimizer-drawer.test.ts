import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { promptOptimizationContext, promptOptimizerPlugin } from "@/lib/plugins/builtin/prompt-optimizer";
import type { PluginTextRequest, PromptOptimizationInput } from "@/lib/plugins/plugin-types";

const source = readFileSync(resolve(import.meta.dir, "../src/components/canvas/canvas-prompt-optimizer-drawer.tsx"), "utf8");

function image(id: string): CanvasResourceReference {
    return { id, nodeId: id, title: id, label: id, kind: "image", active: true, previewUrl: `https://example.invalid/${id}.png` };
}

async function optimize(input: PromptOptimizationInput) {
    let request: PluginTextRequest | undefined;
    const provider = promptOptimizerPlugin.createPromptOptimizer!({
        manifest: promptOptimizerPlugin.manifest,
        config: {},
        permissions: new Set(["ai.text"]),
        storage: { get: async () => null, set: async () => {}, remove: async () => {} },
        services: {
            ai: {
                text: {
                    requestToolResponse: async (args) => {
                        request = args;
                        return { content: "", toolCalls: [{ name: "optimize_prompt", arguments: JSON.stringify({ optimizedPrompt: "结果" }) }] };
                    },
                },
            },
        },
    });
    const result = await provider.optimize(input);
    expect(result.optimizedPrompt).toBe("结果");
    expect(request?.toolChoice).toEqual({ type: "function", name: "optimize_prompt" });
    const parts = request?.messages[1].content;
    if (!Array.isArray(parts) || parts[0]?.type !== "text") throw new Error("missing optimizer text");
    return { system: request?.messages[0].content, prompt: parts[0].text, attachments: parts.slice(1) };
}

test("video optimization uses the selected frame bindings, not attachment order or model defaults", async () => {
    const context = promptOptimizationContext(
        "video",
        [image("end"), { ...image("omitted"), active: false }, image("start"), { ...image("actor"), kind: "character" }],
        { size: "9:16", videoSeconds: 5, vquality: "720p", videoGenerateAudio: false, extra: "private-option" },
        "image_to_video",
        { start: "start", end: "end" },
    );
    const { prompt, system, attachments } = await optimize({ generationMode: "video", mode: "model-adapt", targetModel: "veo", prompt: "她抬头", context });
    for (const part of ["9:16", "720p", "5 秒", "同步音频关闭", "image_to_video", "附图1（尾帧", "附图2（首帧", "附图3（角色身份"]) expect(prompt).toContain(part);
    expect(system).toContain("不按图片顺序猜首尾帧");
    expect(JSON.stringify(context)).not.toContain("private-option");
    expect(prompt).not.toContain("omitted");
    expect(attachments.map((part) => part.type === "image_url" && part.image_url.url)).toEqual(["end", "start", "actor"].map((name) => image(name).previewUrl));
});

test("only the visible subset is described, with no invented frame role or audio setting", async () => {
    const context = promptOptimizationContext("video", [image("detail"), { ...image("unavailable"), previewUrl: "blob:local" }], { videoSeconds: NaN }, "reference_to_video", { start: "not-selected" });
    const { prompt, attachments } = await optimize({ generationMode: "video", mode: "reference", prompt: "只参考颜色", context });
    expect(attachments).toHaveLength(1);
    expect(prompt).toContain("普通参考");
    for (const token of ["unavailable", "not-selected", "首帧：", "尾帧：", "同步音频", "NaN"]) expect(prompt).not.toContain(token);
});

test("image optimization protects the product and does not inherit video settings", async () => {
    const context = promptOptimizationContext("image", [image("cup")], { size: "1:1", imageResolution: "2K", videoSeconds: 15, videoGenerateAudio: true }, "text_to_video", { start: "cup" });
    const { prompt, system } = await optimize({ generationMode: "image", mode: "refine", prompt: "只换背景", context });
    expect(prompt).toContain("1:1");
    expect(prompt).toContain("2K");
    expect(system).toContain("标识位置和已确认文字");
    expect(prompt).not.toContain("视频输入模式");
    expect(prompt).not.toContain("首帧：");
    expect(prompt).not.toContain("同步音频");
});

describe("prompt optimizer drawer instance isolation", () => {
    test("resolves the popover from the current drawer content instead of the first global match", () => {
        expect(source).toContain("const contentRef = useRef<HTMLDivElement | null>(null);");
        expect(source).toContain('contentRef.current?.closest<HTMLElement>(".canvas-prompt-optimizer-popover")');
        expect(source).toContain("<div ref={contentRef} className={`canvas-prompt-optimizer-panel");
        expect(source).not.toContain('document.querySelector<HTMLElement>(".canvas-prompt-optimizer-popover")');
    });
});
