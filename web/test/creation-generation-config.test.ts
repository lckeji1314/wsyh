import { expect, test } from "bun:test";
import { defaultModelCapabilityConfig } from "../src/lib/model-capabilities";
import { modelQuoteRequest } from "../src/lib/model-pricing";
import { creationAudioSettings, creationInputIssue, creationVideoConfig, creationVideoSettings } from "../src/pages/create/creation-generation-config";
import { normalizeCreationComposerPreferences } from "../src/stores/use-creation-preferences-store";
import { prepareBackendGenerationTask } from "../src/services/api/generation-task";
import { defaultConfig, type AiConfig } from "../src/stores/use-config-store";
import { canvasAudioSource } from "../src/lib/audio-generation";

test("默认音频参数快照恢复会清除后来的修改，并保留自动模式", async () => {
    const config: AiConfig = {
        ...defaultConfig,
        model: "audio::speech",
        audioMode: undefined,
        audioParameters: undefined,
        channels: [
            {
                id: "audio",
                name: "音频",
                apiKey: "",
                apiFormat: "openai",
                baseUrl: "/api",
                scope: "system",
                models: ["speech"],
                modelCosts: [
                    {
                        model: "speech",
                        capability: "audio",
                        billingMode: "fixed_request",
                        unitPriceMicrocredits: 1,
                        capabilityConfig: { ...defaultModelCapabilityConfig(), audio: { output: "audio", references: {}, parameters: [{ name: "temperature", label: "随机性", type: "number", default: 0.5 }] } },
                    },
                ],
            },
        ],
    };
    const first = await prepareBackendGenerationTask({ mode: "audio", prompt: "你好", config });
    const snapshot = JSON.parse(JSON.stringify(creationAudioSettings(config)));
    expect(JSON.parse(snapshot.audioParameters)).toEqual({ temperature: 0.5 });
    config.channels[0].modelCosts![0].capabilityConfig!.audio!.parameters![0].default = 0.8;
    const restored = { ...config, audioMode: "unified_edit", audioParameters: '{"temperature":1}', ...snapshot };
    const retry = await prepareBackendGenerationTask({ mode: "audio", prompt: "你好", config: restored, retryOf: "first-task" });
    expect(retry.input.config.audioParameters).toEqual(first.input.config.audioParameters);
    expect(retry.input.config.audioParameters).toEqual({ temperature: 0.5 });
    expect(restored.audioMode).toBe("");
    for (const labels of [[], ["参考音轨"]]) expect(canvasAudioSource({ ...defaultConfig, audioMode: restored.audioMode }, labels).mode).toBe(canvasAudioSource({ ...defaultConfig, audioMode: undefined }, labels).mode);
});

test("首页空提示词按音频合同与3D生成方式校验", () => {
    const config: AiConfig = {
        ...defaultConfig,
        model: "audio::transcribe",
        channels: [
            {
                id: "audio",
                name: "音频",
                apiKey: "private",
                apiFormat: "openai",
                baseUrl: "/api",
                models: ["transcribe"],
                modelCosts: [
                    {
                        model: "transcribe",
                        capability: "audio",
                        billingMode: "fixed_request",
                        unitPriceMicrocredits: 1,
                        capabilityConfig: { ...defaultModelCapabilityConfig(), audio: { output: "text", promptRequired: false, references: { minAudios: 1, maxAudios: 1 } } },
                    },
                ],
            },
        ],
    };
    const audio = { id: "source", name: "source.wav", type: "audio/wav", url: "/source.wav", previewUrl: "/source.wav", storageKey: "resource:source" };
    expect(creationInputIssue("audio", config, "", [])).toContain("参考音频");
    expect(creationInputIssue("audio", config, "", [audio])).toBe("");
    config.channels[0].modelCosts![0].capabilityConfig!.audio!.parameters = [{ name: "source_task_id", label: "来源任务", type: "string", required: true }];
    expect(creationInputIssue("audio", config, "", [{ ...audio, metadata: { channelId: "audio", job_id: "source-job" } }])).toBe("");
    expect(creationInputIssue("audio", config, "", [{ ...audio, metadata: { channelId: "other", job_id: "source-job" } }])).toContain("来源任务");
    expect(creationInputIssue("model", { ...defaultConfig, modelOperation: "text_to_model" }, "", [])).toContain("模型描述");
    const image = { id: "image", name: "front.png", type: "image/png", dataUrl: "/front.png", previewUrl: "/front.png" };
    expect(creationInputIssue("model", { ...defaultConfig, modelOperation: "image_to_model" }, "", [image])).toBe("");
    expect(creationInputIssue("model", { ...defaultConfig, modelOperation: "multiview_to_model" }, "", [image])).toContain("2–4");
    expect(creationAudioSettings({ ...config, audioVoice: "voice-1", audioParameters: '{"source_task_id":"job-1"}' })).toMatchObject({ audioVoice: "voice-1", audioParameters: '{"source_task_id":"job-1"}' });
    expect(creationAudioSettings(config)).not.toHaveProperty("channels");
    expect(normalizeCreationComposerPreferences({ mode: "audio", models: { audio: "audio::transcribe", model: "tripo::v3" } })).toMatchObject({ mode: "audio", models: { audio: "audio::transcribe", model: "tripo::v3" } });
});

function videoConfig(generateAudio: { supported: boolean; default: boolean }): AiConfig {
    const capabilityConfig = defaultModelCapabilityConfig();
    capabilityConfig.video!.generateAudio = generateAudio;
    capabilityConfig.video!.watermark = { supported: false, default: false };
    return {
        ...defaultConfig,
        model: "gravity::minimax-h3-a",
        videoModel: "gravity::minimax-h3-a",
        videoGenerateAudio: "true",
        videoWatermark: "true",
        channels: [
            {
                id: "gravity",
                name: "万有引力",
                baseUrl: "/api",
                apiKey: "",
                apiFormat: "openai",
                scope: "system",
                models: ["minimax-h3-a"],
                modelCosts: [{ model: "minimax-h3-a", capability: "video", billingMode: "per_second", unitPriceMicrocredits: 1, capabilityConfig }],
            },
        ],
    };
}

test("视频任务在准备素材前校验参考视频段数和总时长", async () => {
    const config = videoConfig({ supported: false, default: false });
    const profile = config.channels[0].modelCosts![0].capabilityConfig!.video!;
    profile.references.maxVideos = 2;
    profile.references.maxTotalVideoDurationSeconds = 15;
    const prepare = (durations: number[]) =>
        prepareBackendGenerationTask({
            mode: "video",
            prompt: "根据参考视频生成",
            config,
            referenceVideos: durations.map((durationMs, index) => ({ id: String(index), name: `clip-${index}.mp4`, type: "video/mp4", url: `https://example.com/clip-${index}.mp4`, durationMs })),
        });

    await expect(prepare([7000, 8000])).resolves.toMatchObject({ input: { referenceVideos: [{ durationMs: 7000 }, { durationMs: 8000 }] } });
    await expect(prepare([8064, 8064])).rejects.toThrow("参考视频总时长不能超过 15 秒");
    await expect(prepare([15000])).resolves.toMatchObject({ input: { referenceVideos: [{ durationMs: 15000 }] } });
    await expect(prepare([16021])).rejects.toThrow("参考视频总时长不能超过 15 秒");
    await expect(prepare([3000, 3000, 3000])).rejects.toThrow("参考视频最多支持 2 段");
    profile.references.maxTotalVideoDurationSeconds = 0;
    await expect(prepare([8064, 8064])).resolves.toMatchObject({ input: { referenceVideos: [{ durationMs: 8064 }, { durationMs: 8064 }] } });
});

test("视频任务独立校验参考音频的段数和总时长", async () => {
    const config = videoConfig({ supported: false, default: false });
    const profile = config.channels[0].modelCosts![0].capabilityConfig!.video!;
    Object.assign(profile.references, { maxVideos: 1, maxTotalVideoDurationSeconds: 15, maxAudios: 2, maxTotalAudioDurationSeconds: 15 });
    const prepare = (durations: number[]) =>
        prepareBackendGenerationTask({
            mode: "video",
            prompt: "根据参考视频和声音生成",
            config,
            referenceVideos: [{ id: "video", name: "video.mp4", type: "video/mp4", url: "https://example.com/video.mp4", durationMs: 15000 }],
            referenceAudios: durations.map((durationMs, index) => ({ id: String(index), name: `audio-${index}.wav`, type: "audio/wav", url: `https://example.com/audio-${index}.wav`, durationMs })),
        });

    await expect(prepare([7000, 8000])).resolves.toMatchObject({ input: { referenceAudios: [{ durationMs: 7000 }, { durationMs: 8000 }] } });
    await expect(prepare([8064, 8064])).rejects.toThrow("参考音频总时长不能超过 15 秒");
    await expect(prepare([3000, 3000, 3000])).rejects.toThrow("参考音频最多支持 2 段");
});

test("创作台自动关闭不适用音轨与水印，报价、提交与重试一致省略", async () => {
    const config = videoConfig({ supported: false, default: false });
    const requestConfig = creationVideoConfig(config, config.videoModel, { ratio: "16:9", seconds: "6", videoQuality: "480" });
    const quote = modelQuoteRequest(requestConfig, requestConfig.model, "video");
    expect(quote).toBeDefined();
    expect(quote?.intent.options).not.toHaveProperty("videoGenerateAudio");
    expect(quote?.intent.options).not.toHaveProperty("videoWatermark");
    expect(requestConfig.videoGenerateAudio).toBe("false");
    expect(requestConfig.videoWatermark).toBe("false");

    for (const retryOf of [undefined, "failed-task"]) {
        const task = await prepareBackendGenerationTask({ mode: "video", prompt: "小猫在流泪", config: requestConfig, retryOf });
        expect(task.input.config).toMatchObject({ videoGenerateAudio: undefined, videoWatermark: undefined });
    }
    expect(config.videoGenerateAudio).toBe("true");
    expect(config.videoWatermark).toBe("true");
});

test.each([false, true])("创作台支持同步音频时保留已有开关，不被默认值 %s 覆盖", (audioDefault) => {
    const config = videoConfig({ supported: true, default: audioDefault });
    config.videoGenerateAudio = String(!audioDefault);
    config.videoWatermark = "false";
    const requestConfig = creationVideoConfig(config, config.videoModel, { ratio: "16:9", seconds: "6", videoQuality: "480" });
    expect(requestConfig.videoGenerateAudio).toBe(String(!audioDefault));
    expect(modelQuoteRequest(requestConfig, requestConfig.model, "video")?.intent.options?.videoGenerateAudio).toBe(!audioDefault);
});

for (const protocol of ["newapi", "openai-video", "newapi-channel-2", "volcengine-ark-video"]) {
    for (const protocolSource of ["model", "channel"]) {
        test(`创作页旧消息 auto 经偏好重开、模型切换、报价和提交在 ${protocolSource}/${protocol} 下保持一致`, async () => {
            const config = videoConfig({ supported: false, default: false });
            const channel = config.channels[0];
            const cost = channel.modelCosts![0];
            channel.interfaceType = protocolSource === "channel" ? protocol : "minimax-video";
            if (protocolSource === "model") cost.protocol = protocol;
            cost.capabilityConfig!.video!.resolutions = ["720p", "1080p"];
            cost.capabilityConfig!.video!.defaultResolution = "1080p";
            // 模拟切换/恢复到目标模型：全局旧选择不能代替传入模型的协议。
            const target = config.videoModel;
            config.model = "other::previous";
            const oldMessageSettings = { ratio: "16:9", seconds: "6", videoQuality: "auto", quality: "auto", count: "1" };
            const saved = normalizeCreationComposerPreferences(JSON.parse(JSON.stringify({ video: oldMessageSettings }))).video;
            const restored = creationVideoSettings(config, target, saved);
            const expected = protocol === "volcengine-ark-video" ? "1080" : "auto";
            expect(restored).toMatchObject({ ratio: "16:9", seconds: "6", videoQuality: expected });
            expect(creationVideoSettings(config, target, restored)).toEqual(restored);
            // 直接使用旧消息提交与先恢复偏好再提交，必须落到同一结果。
            const direct = creationVideoConfig(config, target, oldMessageSettings);
            const requestConfig = creationVideoConfig(config, target, restored);
            expect(direct).toEqual(requestConfig);
            expect(requestConfig.vquality).toBe(expected);
            const requirements = { capability: "video" as const, options: { size: oldMessageSettings.ratio, videoSeconds: Number(oldMessageSettings.seconds), vquality: oldMessageSettings.videoQuality } };
            const quote = modelQuoteRequest(requestConfig, target, "video", requirements)!;
            expect(quote).toBeDefined();
            for (const retryOf of [undefined, "failed-video"]) {
                const task = await prepareBackendGenerationTask({ mode: "video", prompt: "历史视频提示词", config: requestConfig, retryOf });
                expect(task.input.config.interfaceType).toBe(protocol);
                expect(task.input.config.vquality).toBe(quote.intent.options?.vquality);
                expect(task.input.config.vquality).toBe(protocol === "volcengine-ark-video" ? "1080p" : "auto");
                expect(task.input.config.videoSeconds).toBe(String(quote.intent.options?.videoSeconds));
                expect(task.input.config.size).toBe(quote.intent.options?.size);
            }
            // auto 与真正缺省分开：未保存分辨率时仍采用目标模型默认。
            expect(creationVideoSettings(config, target, { ratio: "16:9", seconds: "6" }).videoQuality).toBe("1080");
            expect(oldMessageSettings.videoQuality).toBe("auto");
        });
    }
}

test.each(["minimax-video", "bby-h3"])("提示词优化在 %s 使用管理员默认值并保留显式关闭和重试设置", async (protocol) => {
    const config = videoConfig({ supported: false, default: false });
    const model = config.channels[0].modelCosts![0];
    model.protocol = protocol;
    model.capabilityConfig!.video!.promptOptimization = { supported: true, default: true };
    const settings = { ratio: "16:9", seconds: "6", videoQuality: "480" };
    const defaultRequest = creationVideoConfig(config, config.videoModel, settings);
    expect(defaultRequest.videoPromptOptimization).toBe("true");
    expect(modelQuoteRequest(defaultRequest, config.videoModel, "video")?.intent.options?.videoPromptOptimization).toBe(true);
    const saved = normalizeCreationComposerPreferences({ video: { ...settings, videoPromptOptimization: "false" } }).video;
    const restored = creationVideoSettings(config, config.videoModel, saved);
    const explicitRequest = creationVideoConfig(config, config.videoModel, restored);
    expect(explicitRequest.videoPromptOptimization).toBe("false");
    expect(modelQuoteRequest(explicitRequest, config.videoModel, "video")?.intent.options?.videoPromptOptimization).toBe(false);
    for (const retryOf of [undefined, "retry-video"]) {
        const task = await prepareBackendGenerationTask({ mode: "video", prompt: "海边漫步", config: explicitRequest, retryOf });
        expect(task.input.config.videoPromptOptimization).toBe("false");
    }
    model.capabilityConfig!.video!.promptOptimization.default = false;
    expect(creationVideoConfig(config, config.videoModel, settings).videoPromptOptimization).toBe("false");
    model.capabilityConfig!.video!.promptOptimization.supported = false;
    expect(creationVideoConfig(config, config.videoModel, { ...settings, videoPromptOptimization: "true" }).videoPromptOptimization).toBeUndefined();
});

test("旧自定义模型缺少提示词优化能力时保持关闭，新插件配置使用各自默认", async () => {
    const config = videoConfig({ supported: false, default: false });
    config.channels[0].scope = "custom";
    const cost = config.channels[0].modelCosts![0];
    cost.protocol = "minimax-video";
    delete cost.capabilityConfig!.video!.promptOptimization;
    const request = creationVideoConfig(config, config.videoModel, { ratio: "16:9", seconds: "6", videoQuality: "480", videoPromptOptimization: "true" });
    expect(request.videoPromptOptimization).toBeUndefined();
    const task = await prepareBackendGenerationTask({ mode: "video", prompt: "海边漫步", config: request });
    expect(task.input.config.videoPromptOptimization).toBeUndefined();
    expect(defaultModelCapabilityConfig("minimax-video").video!.promptOptimization).toEqual({ supported: true, default: true });
    expect(defaultModelCapabilityConfig("bby-h3").video!.promptOptimization).toEqual({ supported: true, default: false });
});
