import { describe, expect, spyOn, test } from "bun:test";
import {
    audioCapabilityForConfig,
    audioParameterValuesForConfig,
    audioVoiceLabelForConfig,
    audioVoiceRequest,
    doubaoAudioVoiceOptions,
    isDoubaoAudioConfig,
    normalizeAudioFormatForConfig,
    normalizeAudioSpeedValue,
    normalizeAudioVoiceForConfig,
    normalizeAudioVoiceValue,
} from "../src/lib/audio-generation";
import { audioParameterIssue, type AudioCapabilityConfig } from "../src/lib/audio-parameters";
import type { VoiceLine } from "../src/lib/drama/voice-room";
import { voicePlan, voiceQuote } from "../src/services/drama-voice";
import { http } from "../src/services/api/request";
import * as taskApi from "../src/services/api/task-center";
import * as assetSync from "../src/services/project-asset-sync";
import { finishMusicTask, musicModels, musicPlan, prepareMusicTask, quoteMusic } from "../src/services/music-generation";
import { prepareEcommerceVoiceTask, quoteTts, ttsModels, ttsPlan, ttsVoiceOptions } from "../src/services/voice-generation";
import { createModelChannel, defaultConfig } from "../src/stores/use-config-store";

const declaredAudio: AudioCapabilityConfig = {
    output: "audio",
    promptRequired: false,
    references: { maxAudios: 2 },
    parameters: [
        { name: "duration", label: "时长", type: "number", min: 0.5, default: 0.5 },
        { name: "loop", label: "循环", type: "boolean", default: true },
        { name: "seed", label: "种子", type: "integer", min: 0 },
        { name: "voice", label: "音色", type: "string", default: "Nova" },
        { name: "source_task_id", label: "来源", type: "string", required: true },
        { name: "other", label: "另一型号", type: "string", models: ["other"] },
    ],
};
const declaredConfig = {
    ...defaultConfig,
    model: "audio::music",
    audioModel: "audio::music",
    channels: [
        createModelChannel({
            id: "audio",
            models: ["music"],
            interfaceType: "custom-audio",
            modelCosts: [{ model: "music", capability: "audio", protocol: "custom-audio", billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig: { version: 1, audio: declaredAudio } }],
        }),
    ],
};

const ttsProtocols = ["openai-audio", "doubao-streaming-tts", "minimax-speech", "evolink-qwen-audio-tts"] as const;
const ttsChannels = ttsProtocols.map((protocol, index) =>
    createModelChannel({
        id: "tts" + index,
        scope: "system",
        models: ["voice"],
        interfaceType: protocol,
        modelCosts: [{ model: "voice", capability: "audio", protocol, billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
    }),
);
const ttsConfig = { ...defaultConfig, channels: ttsChannels };

describe("电商 TTS 语音服务", () => {
    test("只选择受支持的系统 TTS 模型", () => {
        const user = createModelChannel({
            id: "user",
            models: ["voice"],
            interfaceType: "openai-audio",
            modelCosts: [{ model: "voice", capability: "audio", protocol: "openai-audio", billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
        });
        const other = createModelChannel({
            id: "other",
            scope: "system",
            models: ["music"],
            interfaceType: "custom-audio",
            modelCosts: [{ model: "music", capability: "audio", protocol: "custom-audio", billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
        });
        const declared = createModelChannel({
            id: "declared",
            scope: "system",
            models: ["voice"],
            interfaceType: "openai-audio",
            modelCosts: [{ model: "voice", capability: "audio", protocol: "openai-audio", billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig: { version: 1, audio: declaredAudio } }],
        });
        const required = createModelChannel({
            id: "required",
            scope: "system",
            models: ["voice"],
            interfaceType: "openai-audio",
            modelCosts: [{ model: "voice", capability: "audio", protocol: "openai-audio", billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig: { version: 1, audio: { output: "audio", references: { minAudios: 1, maxAudios: 1 } } } }],
        });
        expect(ttsModels({ ...ttsConfig, channels: [...ttsChannels, user, other, declared, required] })).toEqual(ttsChannels.map((channel) => channel.id + "::voice"));
    });

    test("使用各协议默认音色，保留明确选择的音色和语速", () => {
        const defaults = ["alloy", doubaoAudioVoiceOptions[0].value, "male-qn-qingse", "longanhuan_v3.1"];
        for (const [index, channel] of ttsChannels.entries()) {
            const model = channel.id + "::voice";
            const plan = ttsPlan(ttsConfig, "  欢迎光临  ", { audioModel: model });
            expect(plan.issue).toBe("");
            expect(plan.prompt).toBe("欢迎光临");
            expect(plan.config.audioVoice).toBe(defaults[index]);
            expect(plan.config.audioSpeed).toBe("1");
            const voice = ttsVoiceOptions(ttsConfig, model)[1].value;
            const selected = ttsPlan(ttsConfig, "欢迎光临", { audioModel: model, audioVoice: voice, audioSpeed: "1.25" });
            expect(selected.issue).toBe("");
            expect(selected.config.audioVoice).toBe(voice);
            expect(selected.config.audioSpeed).toBe("1.25");
        }
        expect(ttsPlan(ttsConfig, " ", { audioModel: "tts0::voice" }).issue).toContain("文案为空");
        expect(ttsPlan(ttsConfig, "你好", { audioModel: "unknown" }).issue).toContain("系统 TTS 模型");
        expect(ttsPlan(ttsConfig, "你好", { audioModel: "tts1::voice", audioSpeed: "2.5" }).issue).toContain("语速");
    });

    test("配音找回请求不随图片、视频和全局提示词变化", async () => {
        const signal = new AbortController().signal;
        const prepare = (base: typeof ttsConfig) => prepareEcommerceVoiceTask(ttsPlan(base, "欢迎光临", { audioModel: "tts0::voice", audioVoice: "nova", audioSpeed: "1.25" }), "product", "shot", "operation", signal);
        const original = await prepare(ttsConfig);
        const retry = await prepare({ ...ttsConfig, size: "1024x1024", videoSeconds: "15", systemPrompt: "与配音无关" });
        expect(retry).toEqual(original);
        expect(original).toMatchObject({ projectId: "product", operation: "audio", type: "canvas_audio", idempotencyKey: "operation" });
        expect(original.input.config).toMatchObject({ channelId: "tts0", audioMode: "tts", audioVoice: "nova", audioSpeed: "1.25" });
        expect(original.input.config).not.toHaveProperty("apiKey");
        expect(original.input).toMatchObject({ metadata: { source: "ecommerce-agent", ecommerceProjectId: "product", shotId: "shot", stage: "video-voice", clientOperationId: "operation" } });
    });

    test("电商报价缺失时阻止确认，短剧报价保留原有提示", async () => {
        const signal = new AbortController().signal;
        await expect(quoteTts([], signal)).rejects.toThrow("没有可报价的配音");
        const unknown = ttsPlan({ ...defaultConfig, channels: [] }, "你好", { audioModel: "missing" });
        await expect(quoteTts([unknown], signal)).rejects.toThrow("未取得配音报价");
        const line = { text: "你好" } as VoiceLine & { text: string };
        expect(await voiceQuote([voicePlan({ ...defaultConfig, channels: [] }, line, "missing")], signal)).toBe("1 句未取得报价，费用按实际渠道结算");
    });

    test("多条固定价格累计，部分报价缺失时不返回总价", async () => {
        const signal = new AbortController().signal;
        const post = spyOn(http, "post").mockResolvedValue({ quote: { billingMode: "fixed_request", amountMicrocredits: 1_000_000, quantity: 1 } } as never);
        try {
            const first = ttsPlan(ttsConfig, "你好", { audioModel: "tts0::voice" });
            const second = ttsPlan(ttsConfig, "欢迎", { audioModel: "tts0::voice" });
            expect(await quoteTts([first, second], signal)).toBe("2 条预估 2 积分");
            const unknown = ttsPlan({ ...defaultConfig, channels: [] }, "再见", { audioModel: "missing" });
            await expect(quoteTts([first, unknown], signal)).rejects.toThrow("未取得配音报价");
        } finally {
            post.mockRestore();
        }
    });
});

describe("电商背景音乐", () => {
    const music: AudioCapabilityConfig = {
        output: "audio",
        references: {},
        parameters: [
            { name: "task_type", label: "创作方式", type: "string", values: ["lyrics_to_music", "text_to_music"], default: "lyrics_to_music", pricing: true },
            { name: "instrumental", label: "纯音乐", type: "boolean", default: false },
            { name: "style_text", label: "曲风", type: "string" },
            { name: "suno_preview", label: "预览", type: "boolean", default: false },
            { name: "duration", label: "时长", type: "integer", min: 10, max: 60, step: 5 },
        ],
    };
    const channel = (id: string, audio: AudioCapabilityConfig, protocol = "music") =>
        createModelChannel({
            id,
            scope: "system",
            models: ["track"],
            interfaceType: protocol,
            modelCosts: [{ model: "track", capability: "audio", protocol, billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig: { version: 1, audio } }],
        });
    const instrumental = channel("pure", {
        ...music,
        parameters: [
            { name: "instrumental", label: "纯音乐", type: "boolean" },
            { name: "lyria_duration", label: "时长", type: "integer", values: [15, 30, 60] },
        ],
    });
    const base = { ...defaultConfig, channels: [channel("song", music), instrumental] };
    const signal = new AbortController().signal;

    test("按声明筛选作曲模型，排除朗读、音效、翻唱、必填歌词、必传参考和个人渠道", () => {
        const channels = [
            ...base.channels,
            ...ttsChannels,
            channel("tts", music, "openai-audio"),
            channel("effects", declaredAudio),
            channel("cover", {
                ...music,
                parameters: [
                    { name: "task_type", label: "创作方式", type: "string", values: ["upload_cover"] },
                    { name: "instrumental", label: "纯音乐", type: "boolean" },
                ],
            }),
            channel("lyrics", { ...music, parameters: [...music.parameters!, { name: "lyrics", label: "歌词", type: "string", required: true }] }),
            channel("reference", { ...music, references: { minAudios: 1 } }),
            channel("text", { ...music, output: "text" }),
            { ...channel("private", music), scope: "user" as const },
        ];
        expect(musicModels({ ...base, channels })).toEqual(["song::track", "pure::track"]);
        expect(musicPlan(base, "song::track", "  ", 15000).issue).toContain("音乐描述");
        expect(musicPlan(base, "song::track", "轻快", 0).issue).toContain("视频时长");
        expect(musicPlan(base, "unknown", "轻快", 15000).issue).toContain("音乐模型");
    });

    test("时长按模型步长和枚举向上选，超过模型限制时采用最大时长", () => {
        expect(musicPlan(base, "song::track", "动感", 5000).durationSeconds).toBe(10);
        expect(musicPlan(base, "song::track", "动感", 15800).durationSeconds).toBe(20);
        expect(musicPlan(base, "song::track", "动感", 90000).durationSeconds).toBe(60);
        const plan = musicPlan(base, "pure::track", "轻快", 15500);
        expect(plan.issue).toBe("");
        expect(audioParameterValuesForConfig(plan.config)).toEqual({ instrumental: true, lyria_duration: 30 });
    });

    test("计价和提交使用相同的音乐规格，找回请求不带入无关视频参数、配音设置或密钥", async () => {
        const plan = musicPlan(base, "song::track", "  轻快  ", 12100);
        expect(plan.issue).toBe("");
        const post = spyOn(http, "post").mockResolvedValue({ quote: { billingMode: "fixed_request", amountMicrocredits: 1500000, quantity: 1 } } as never);
        try {
            expect(await quoteMusic(plan, signal)).toContain("1.5 积分");
            const task = await prepareMusicTask(plan, "product", "operation", signal);
            const params = { task_type: "text_to_music", instrumental: true, style_text: "轻快", duration: 15, suno_preview: true };
            expect(post.mock.calls[0][1]).toMatchObject({ intent: { audioParameters: params } });
            expect(task).toMatchObject({ prompt: "轻快", type: "canvas_audio", operation: "audio", projectId: "product", idempotencyKey: "operation" });
            expect(task.input?.config).toEqual({ channelId: "song", model: "track", count: "1", audioMode: "auto", audioParameters: params });
            expect(task.input?.metadata).toEqual({ source: "ecommerce-agent", stage: "video-music", ecommerceProjectId: "product", clientOperationId: "operation" });
            const changed = musicPlan({ ...base, videoSeconds: "30", systemPrompt: "全局", audioVoice: "nova", audioParameters: '{"lyrics":"旧歌词"}' }, "song::track", "轻快", 12100);
            expect(changed.signature).toBe(plan.signature);
            expect(await prepareMusicTask(changed, "product", "operation", signal)).toEqual(task);
            post.mockResolvedValue({ quote: { billingMode: "per_second", amountMicrocredits: 2000000, quantity: 10 } } as never);
            expect(await quoteMusic(plan, signal)).toContain("0.2 积分/秒");
            post.mockRejectedValue(new Error("网络错误"));
            await expect(quoteMusic(plan, signal)).rejects.toThrow("未取得背景音乐报价");
        } finally {
            post.mockRestore();
        }
    });

    test("确认任务对应商品与操作号后才写入素材库，多首曲目按原顺序返回", async () => {
        const task = {
            id: "task",
            projectId: "product",
            type: "canvas_audio",
            status: "succeeded" as const,
            prompt: "轻快",
            attempts: 1,
            createdAt: "",
            updatedAt: "",
            inputJson: JSON.stringify({ metadata: { source: "ecommerce-agent", stage: "video-music", ecommerceProjectId: "product", clientOperationId: "operation" } }),
            resultJson: JSON.stringify({
                audios: [
                    { storageKey: "resource:first", durationMs: 14500 },
                    { storageKey: "resource:second", durationMs: 15600 },
                ],
            }),
        };
        const wait = spyOn(taskApi, "waitForGenerationTask").mockResolvedValue(task);
        const save = spyOn(assetSync, "materializeGenerationTaskAssets").mockImplementation(async (value) => assetSync.projectGenerationTaskResult(value));
        try {
            await expect(finishMusicTask("task", "another", "operation", signal)).rejects.toThrow("当前商品不符");
            await expect(finishMusicTask("task", "product", "wrong", signal)).rejects.toThrow("当前商品不符");
            expect(save).not.toHaveBeenCalled();
            expect(await finishMusicTask("task", "product", "operation", signal)).toEqual([
                { storageKey: "resource:first", durationMs: 14500 },
                { storageKey: "resource:second", durationMs: 15600 },
            ]);
            expect(save).toHaveBeenCalledTimes(1);
        } finally {
            save.mockRestore();
            wait.mockRestore();
        }
    });
});

describe("declared audio parameters", () => {
    test("preserves explicit false, zero, fractions and voice spelling", () => {
        expect(audioParameterValuesForConfig({ ...declaredConfig, audioParameters: '{"loop":false,"seed":0}' })).toEqual({ duration: 0.5, loop: false, seed: 0, voice: "Nova" });
        expect(audioCapabilityForConfig(declaredConfig)?.promptRequired).toBe(false);
        expect(normalizeAudioVoiceForConfig(declaredConfig, "Nova")).toBe("Nova");
        expect(normalizeAudioFormatForConfig(declaredConfig, "mp3_hq")).toBe("mp3_hq");
    });
    test("reports invalid data without blocking source metadata prefill", () => {
        expect(() => audioParameterValuesForConfig({ ...declaredConfig, audioParameters: "{" })).toThrow("JSON");
        expect(() => audioParameterValuesForConfig({ ...declaredConfig, audioParameters: '{"loop":"false"}' })).toThrow("循环");
        expect(() => audioParameterValuesForConfig(declaredConfig)).not.toThrow();
        expect(audioParameterValuesForConfig({ ...declaredConfig, audioParameters: '{"other":"hidden"}' })).not.toHaveProperty("other");
    });
    test("checks structured dialogue and JSON at the parameter boundary", () => {
        const field = { name: "dialogue", label: "对白", type: "dialogue" as const, required: true, min: 1, max: 50 };
        expect(audioParameterIssue(field, [{ text: "你好", voice: "Rachel" }])).toBe("");
        expect(audioParameterIssue(field, [{ text: "你好", voice: "" }])).toContain("第 1 句");
        expect(audioParameterIssue({ name: "effects", label: "音效", type: "json" }, "{")).toContain("JSON");
        expect(audioParameterIssue({ name: "effects", label: "音效", type: "json" }, { pitch: 0 })).toBe("");
    });
});

const config = (protocol: string) =>
    ({
        provider: "custom",
        model: "models/index-tts",
        audioModel: "models/index-tts",
        apiKey: "",
        baseUrl: "",
        channels: [{ models: ["index-tts"], modelCosts: [], interfaceType: protocol, baseUrl: "", apiKey: "" }],
    }) as any;

describe("audio speed normalization", () => {
    test("uses normal speed for missing or blank values", () => {
        for (const value of ["", "   ", undefined, null, "invalid"]) {
            expect(normalizeAudioSpeedValue(value as any)).toBe("1");
        }
    });

    test("preserves explicit speeds and clamps numeric limits", () => {
        expect(normalizeAudioSpeedValue("0.8")).toBe("0.8");
        expect(normalizeAudioSpeedValue("1")).toBe("1");
        expect(normalizeAudioSpeedValue("1.25")).toBe("1.25");
        expect(normalizeAudioSpeedValue("0")).toBe("0.25");
        expect(normalizeAudioSpeedValue("5")).toBe("4");
    });
});

describe("audio voice protocol handling", () => {
    test("短剧 Seed Audio 支持纯文本和可选样音，声明必需样音的模型仍会校验", () => {
        const line = { text: "出发吧。" } as VoiceLine & { text: string };
        const model = "doubao-seed-audio-1-0";
        const channel = createModelChannel({
            id: "seed",
            models: [model],
            interfaceType: "evolink-seed-audio",
            modelCosts: [{ model, capability: "audio", protocol: "evolink-seed-audio", billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
        });
        const base = { ...defaultConfig, channels: [channel] };
        const plain = voicePlan(base, line, "seed::" + model);
        expect(plain.issue).toBe("");
        expect(plain.config.audioMode).toBe("tts");
        expect(plain.prompt).toBe(line.text);
        const referenced = voicePlan(base, { ...line, sample: "sample" }, "seed::" + model);
        expect(referenced.sample).toBe("sample");
        expect(referenced.prompt).toContain("@audio1");
        const required = { ...channel, modelCosts: channel.modelCosts!.map((cost) => ({ ...cost, capabilityConfig: { version: 1 as const, audio: { output: "audio" as const, references: { minAudios: 1, maxAudios: 1 } } } })) };
        expect(voicePlan({ ...base, channels: [required] }, line, "seed::" + model).issue).toContain("需要参考音频");
    });

    test("keeps local profile references separate from provider voice IDs and reference audio", () => {
        const saved = { ...config("minimax-speech"), audioVoice: "profile:mine", audioMode: "tts" };
        expect(audioVoiceLabelForConfig(saved, saved.audioVoice)).toBe("已保存音色");
        expect(audioVoiceRequest(saved)).toEqual({ voiceProfileId: "mine" });
        expect(audioVoiceRequest({ ...saved, audioMode: "unified_edit" })).toEqual({});
        expect(audioVoiceRequest({ ...declaredConfig, audioVoice: saved.audioVoice })).toEqual({});
        expect(audioVoiceRequest({ ...saved, audioVoice: "male-qn-qingse" })).toEqual({ audioVoice: "male-qn-qingse" });
    });

    test("keeps custom voice identifiers for non-OpenAI channels", () => {
        expect(normalizeAudioVoiceValue("voice_001")).toBe("voice_001");
    });

    test("uses provider-specific Doubao defaults instead of OpenAI alloy", () => {
        const doubao = { ...config("doubao-streaming-tts"), model: "seed-audio-1.0", audioModel: "seed-audio-1.0" } as any;
        expect(isDoubaoAudioConfig(doubao)).toBe(true);
        expect(normalizeAudioVoiceForConfig(doubao, "alloy")).toBe("");
    });

    test("lists every official Doubao 1.0 voice in Chinese", () => {
        const values = doubaoAudioVoiceOptions.map((item) => item.value);
        expect(doubaoAudioVoiceOptions).toHaveLength(103);
        expect(new Set(values).size).toBe(values.length);
        expect(values).toContain("zh_female_shuangkuaisisi_moon_bigtts");
        expect(values).toContain("zh_female_yueyunv_mars_bigtts");
        expect(values).toContain("zh_male_qingcang_mars_bigtts");
        expect(values).not.toContain("zh_female_vv_uranus_bigtts");
        expect(values).not.toContain("zh_female_xiaohe_uranus_bigtts");
        expect(doubaoAudioVoiceOptions.every((item) => /[\u4e00-\u9fff]/.test(item.label) && /[\u4e00-\u9fff]/.test(item.scene))).toBe(true);
    });

    test("preserves manually entered official Doubao speaker IDs", () => {
        const doubao = { ...config("doubao-streaming-tts"), model: "seed-audio-1.0", audioModel: "seed-audio-1.0" } as any;
        expect(normalizeAudioVoiceForConfig(doubao, "zh_male_custom_official_speaker")).toBe("zh_male_custom_official_speaker");
    });
});
