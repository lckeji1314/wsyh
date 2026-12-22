import { describe, expect, test } from "bun:test";
import {
    audioCapabilityForConfig,
    audioParameterValuesForConfig,
    doubaoAudioVoiceOptions,
    isDoubaoAudioConfig,
    normalizeAudioFormatForConfig,
    normalizeAudioSpeedValue,
    normalizeAudioVoiceForConfig,
    normalizeAudioVoiceValue,
} from "../src/lib/audio-generation";
import { audioParameterIssue, type AudioCapabilityConfig } from "../src/lib/audio-parameters";
import type { VoiceLine } from "../src/lib/drama/voice-room";
import { voicePlan } from "../src/services/drama-voice";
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
