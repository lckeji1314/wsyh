import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { AudioSettingsPanel } from "../src/components/audio-settings-panel";
import { ModelSettingsPanel } from "../src/components/model-settings-panel";
import { i18n, i18nReady } from "../src/i18n";
import { audioConfigPatch, buildNodeConfig } from "../src/components/canvas/canvas-node-prompt-config";
import { canvasThemes } from "../src/lib/canvas-theme";
import { createModelChannel, defaultConfig } from "../src/stores/use-config-store";
import { readNodeGenerationSpec, specFromConfig, synchronizeGenerationSpec } from "../src/lib/canvas/generation-contract";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import { canvasAudioSource } from "../src/lib/audio-generation";
import type { AudioCapabilityConfig } from "../src/lib/audio-parameters";

const theme = Object.values(canvasThemes)[0];
const config = {
    ...defaultConfig,
    interfaceType: "doubao-streaming-tts",
    model: "seed-audio-1.0",
    audioModel: "seed-audio-1.0",
    channels: [createModelChannel({ id: "doubao", models: ["seed-audio-1.0"], interfaceType: "doubao-streaming-tts" })],
    audioVoice: "",
    audioSpeed: "",
};

test("3D controls localize protocol fields, choices and hints while preserving custom descriptions", async () => {
    await i18nReady;
    const previous = i18n.language;
    const client = new QueryClient();
    const provider = "custom-3d";
    const parameters = [
        { name: "texture_size", type: "string", values: ["512", "1024"] },
        { name: "mesh_simplify", type: "number" },
        { name: "ss_guidance_strength", type: "number" },
        { name: "slat_sampling_steps", type: "integer" },
        { name: "geometry_quality", type: "string", values: ["standard", "detailed"] },
        { name: "vendor_field", type: "string", description: "自定义模型说明" },
    ];
    client.setQueryData(["model-generation-protocols", ""], [{ value: provider, parameters }]);
    const channel = createModelChannel({ id: "custom", interfaceType: provider, models: ["shape"] });
    const settings = { ...defaultConfig, channels: [channel], model: "custom::shape", modelParameters: JSON.stringify({ texture_size: "1024", mesh_simplify: 0.95, geometry_quality: "detailed" }) };
    const render = () =>
        renderToStaticMarkup(
            <QueryClientProvider client={client}>
                <ModelSettingsPanel config={settings} onChange={() => {}} />
            </QueryClientProvider>,
        );
    try {
        await i18n.changeLanguage("zh-CN");
        const html = render();
        for (const value of ["贴图尺寸", "1024 × 1024", "网格简化程度", "0.9–0.98", "0.95", "结构引导强度", "细节采样步数", "几何精度", "精细", "自定义模型说明"]) expect(html).toContain(value);
        expect(html).not.toContain(">mesh_simplify<");
        await i18n.changeLanguage("en-US");
        const english = render();
        expect(english).toContain("Mesh simplification");
        expect(english).toContain("Detailed");
    } finally {
        client.clear();
        await i18n.changeLanguage(previous);
    }
});

describe("canvas audio settings", () => {
    test("declared audio renders its controls and editable dialogue without legacy TTS controls", () => {
        const audio: AudioCapabilityConfig = {
            output: "audio",
            references: {},
            parameters: [
                { name: "dialogue", label: "对白", type: "dialogue", required: true, max: 50 },
                { name: "loop", label: "循环", type: "boolean" },
                { name: "lyrics", label: "歌词", type: "string", multiline: true },
                { name: "stability", label: "稳定度", type: "number", min: 0, max: 1, advanced: true },
            ],
        };
        const declared = {
            ...defaultConfig,
            model: "custom::dialogue",
            channels: [
                createModelChannel({
                    id: "custom",
                    models: ["dialogue"],
                    interfaceType: "custom-dialogue",
                    modelCosts: [{ model: "dialogue", capability: "audio", protocol: "custom-dialogue", billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig: { version: 1, audio } }],
                }),
            ],
            audioParameters: JSON.stringify({ dialogue: [{ text: "请进", voice: "Rachel" }], loop: false }),
        };
        const html = renderToStaticMarkup(<AudioSettingsPanel config={declared} theme={theme} onConfigChange={() => {}} />);
        expect(html).toContain("添加台词");
        expect(html).toContain('class="media-settings-panel-title"');
        expect(html).toContain('<legend class="image-param-title">');
        expect(html).toMatch(/class="image-param-header media-switch-row"><label[^>]*>[^<]+<\/label><button[^>]*role="switch"[^>]*aria-checked="false"/);
        expect(html).toContain('class="audio-settings-more"');
        expect(html).toContain('aria-label="第 1 句音色 ID"');
        expect(html).toContain("Rachel");
        expect(html).toContain("更多参数");
        expect(html).toMatch(/<textarea[^>]*aria-label="歌词"/);
        expect(html).not.toContain('aria-label="常用音色"');
        expect(html).not.toContain('aria-label="音频生成模式"');
        const invalid = renderToStaticMarkup(<AudioSettingsPanel config={{ ...declared, audioParameters: "{" }} theme={theme} onConfigChange={() => {}} />);
        expect(invalid).toContain("JSON 格式不正确");
        expect(invalid).toContain("修正音频参数 JSON");
        expect(invalid).toMatch(/<button[^>]*role="switch"[^>]*disabled/);
        const embedded = renderToStaticMarkup(<AudioSettingsPanel config={declared} theme={theme} showTitle={false} onConfigChange={() => {}} />);
        expect(embedded).not.toContain("media-settings-panel-title");
        expect(embedded).toContain('class="image-param-title"');
    });
    test("stale voice bindings remain recoverable without crashing", () => {
        const html = renderToStaticMarkup(
            <AudioSettingsPanel
                config={{ ...config, audioMode: "unified_edit", audioVoiceBindings: [{ characterNodeId: "c", audioNodeId: "removed" }] }}
                referenceAudioLabels={["音频1"]}
                references={[
                    { id: "c", nodeId: "c", kind: "character", title: "角色", label: "角色1", active: true },
                    { id: "a", nodeId: "a", kind: "audio", title: "声音", label: "音频1", active: true },
                ]}
                onBindingsChange={() => {}}
                theme={theme}
                onConfigChange={() => {}}
            />,
        );
        expect(html).toContain("引用已失效");
        expect(html).not.toContain("试听 removed");
    });
    test("summarizes the effective mode and reference voice source", () => {
        expect(canvasAudioSource({ ...config, audioMode: "auto" }, ["音频1"]).label).toBe("参考音色：音频1");
        expect(canvasAudioSource({ ...config, audioMode: "unified_edit" }, ["音频1", "音频2"]).label).toBe("参考音色：2 段");
        expect(canvasAudioSource({ ...config, audioMode: "tts" }, ["音频1"]).label).toBe("文本朗读");
        expect(canvasAudioSource({ ...config, audioMode: "unified_edit" }, []).label).toBe("配音待选音色");
    });
    test("reference voice mode explains the source and hides unused voice and speed inputs", () => {
        const html = renderToStaticMarkup(<AudioSettingsPanel config={{ ...config, audioMode: "unified_edit" }} referenceAudioLabels={["音频1"]} theme={theme} onConfigChange={() => {}} />);
        expect(html).toContain("当前使用参考音色");
        expect(html).toContain("音频1");
        expect(html).not.toContain('aria-label="豆包音色 ID"');
        expect(html).not.toContain('aria-label="自定义语速"');
        expect(html).toContain('aria-label="音频格式"');
    });
    test("renders Doubao voice input and prompt guidance without unsupported controls", () => {
        const html = renderToStaticMarkup(<AudioSettingsPanel config={config} theme={theme} onConfigChange={() => {}} />);
        expect(html).toContain('aria-label="豆包音色 ID"');
        expect(html).toContain("豆包提示词写法");
        expect(html.match(/<legend class="image-param-title">/g)).toHaveLength(3);
        expect(html).toContain("@Audio1");
        expect(html).toContain("1x 为正常语速");
        expect(html).not.toContain('aria-label="声音指令"');
    });

    test("keeps explicit empty node voice instead of inheriting global voice", () => {
        const global = { ...config, audioVoice: "global-speaker" };
        const node = { id: "audio", type: CanvasNodeType.Audio, metadata: { audioVoice: "" } } as CanvasNodeData;
        expect(buildNodeConfig(global, node, "audio", { capability: "audio" }).audioVoice).toBe("");
        expect(buildNodeConfig(global, { ...node, metadata: {} }, "audio", { capability: "audio" }).audioVoice).toBe("global-speaker");
        const edited = synchronizeGenerationSpec({ ...node, metadata: { audioVoice: "old-speaker" } }, { audioVoice: "" });
        expect(readNodeGenerationSpec(edited)?.options.audioVoice).toBe("");
        expect(buildNodeConfig(global, edited, "audio", { capability: "audio" }).audioVoice).toBe("");
        expect(specFromConfig("audio", "你好", config).options.audioVoice).toBe("");
    });
    test("restores structured audio node parameters after saving and reopening", () => {
        const global = { ...config, audioParameters: '{"voice":"global"}' };
        const parameters = '{"voice":"Nova","loop":false,"duration":0.5,"dialogue":[{"text":"你好","voice":"Rachel"}]}';
        const node = { id: "audio", type: CanvasNodeType.Audio, metadata: {} } as CanvasNodeData;
        const edited = synchronizeGenerationSpec(node, audioConfigPatch("audioParameters", parameters));
        expect(readNodeGenerationSpec(edited)?.options.audioParameters).toBe(parameters);
        expect(buildNodeConfig(global, edited, "audio", { capability: "audio" }).audioParameters).toBe(parameters);
        const cleared = synchronizeGenerationSpec(edited, audioConfigPatch("audioParameters", "{}"));
        expect(buildNodeConfig(global, cleared, "audio", { capability: "audio" }).audioParameters).toBe("{}");
    });
});
