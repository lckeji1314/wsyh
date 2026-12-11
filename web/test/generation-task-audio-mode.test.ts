import { describe, expect, test } from "bun:test";
import { prepareBackendGenerationTask, runBackendGenerationTask, type GenerationTaskDependencies } from "../src/services/api/generation-task";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";
import type { CreateTaskInput } from "../src/services/api/task-center";
import { buildGenerationConfig, buildAudioGenerationMetadata } from "../src/lib/canvas/canvas-project-generation";
import { CanvasNodeType } from "../src/types/canvas";
import { canvasAudioTaskInput } from "../src/pages/canvas/canvas-media-generation-executors";
import { modelCompatibilityError } from "../src/lib/model-selection";

describe("audio mode reference delivery", () => {
    test("declared audio operations retain source media, parameters and upstream identifiers without a prompt", async () => {
        const channel = createModelChannel({ id: "declared-audio", name: "Audio", baseUrl: "https://example.test", apiKey: "key", interfaceType: "audio-tools", models: ["extend"] });
        channel.modelCosts = [
            {
                model: "extend",
                capability: "audio",
                protocol: "audio-tools",
                billingMode: "fixed_request",
                unitPriceMicrocredits: 0,
                capabilityConfig: {
                    version: 1,
                    audio: {
                        output: "audio",
                        promptRequired: false,
                        references: { minAudios: 1, maxAudios: 2, maxImages: 1, maxVideos: 1 },
                        parameters: [
                            { name: "source_task_id", label: "源任务", type: "string" },
                            { name: "source_audio_id", label: "源音轨", type: "string" },
                            { name: "duration", label: "时长", type: "integer" },
                        ],
                    },
                },
            },
        ];
        const config = { ...defaultConfig, channels: [channel], model: encodeChannelModel(channel.id, "extend"), audioMode: "tts", audioParameters: JSON.stringify({ duration: 20 }) };
        const metadata = { channelId: channel.id, protocol: "song-generation", job_id: "upstream-job", providerRequestId: "other-upstream-request", audio_id: "upstream-track" };
        const source = { id: "sample", name: "sample.mp3", type: "audio/mpeg", url: "", storageKey: "resource:sample", metadata };
        const input = canvasAudioTaskInput(config, "", { referenceImages: [], referenceAudios: [source], referenceVideos: [{ id: "video", name: "video.mp4", type: "video/mp4", url: "https://example.test/video.mp4" }] });
        const task = await prepareBackendGenerationTask({ mode: "audio", config, ...input });
        expect(task.prompt).toBe("");
        expect(task.input).toMatchObject({
            referenceAudios: [{ metadata }],
            referenceVideos: [{ url: "https://example.test/video.mp4" }],
            config: { audioParameters: { duration: 20, source_task_id: "upstream-job", source_audio_id: "upstream-track" } },
            metadata: { providerOptions: { "audio-tools": { source_task_id: "upstream-job" } } },
        });
        expect(modelCompatibilityError(config, config.model, { capability: "audio", input: { textCount: 0, imageCount: 1, videoCount: 1, audioCount: 2, characterCount: 3 } })).toBe("");
        const other = await prepareBackendGenerationTask({ mode: "audio", config, prompt: "", referenceAudios: [{ ...source, metadata: { ...metadata, channelId: "other" } }] });
        expect((other.input as { config: { audioParameters: object } }).config.audioParameters).toEqual({ duration: 20 });
    });
    test("canvas execution honors node tts override and persists it on the output", async () => {
        const channel = createModelChannel({ id: "audio-test", name: "Audio", baseUrl: "https://example.com", apiKey: "test-key", interfaceType: "doubao-streaming-tts", models: ["jimeng-audio-seedaudio-1.0"] });
        const model = encodeChannelModel(channel.id, "jimeng-audio-seedaudio-1.0");
        const config = buildGenerationConfig(
            { ...defaultConfig, channels: [channel], model, audioModel: model, audioMode: "auto" },
            { id: "target", type: CanvasNodeType.Audio, title: "Audio", position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { model, audioMode: "tts" } },
            "audio",
        );
        expect(config.audioMode).toBe("tts");
        expect(buildAudioGenerationMetadata(config).audioMode).toBe("tts");
        const task = await prepareBackendGenerationTask({ mode: "audio", prompt: "朗读验收", config, referenceAudios: [{ id: "sample", name: "sample.mp3", type: "audio/mpeg", storageKey: "resource:sample" }] });
        expect((task.input as { referenceAudios: unknown[] }).referenceAudios).toHaveLength(0);
    });
    for (const audioMode of ["auto", "unified_edit", "tts"]) {
        test(`${audioMode} delivers the same references through preparation and execution`, async () => {
            const channel = createModelChannel({ id: "audio-test", name: "Audio", baseUrl: "https://example.com", apiKey: "test-key", interfaceType: "doubao-streaming-tts", models: ["jimeng-audio-seedaudio-1.0"] });
            const options = {
                mode: "audio" as const,
                prompt: "参考声音朗读台词",
                config: { ...defaultConfig, channels: [channel], model: encodeChannelModel(channel.id, "jimeng-audio-seedaudio-1.0"), audioMode },
                referenceAudios: [{ id: "sample", name: "sample.mp3", type: "audio/mpeg", storageKey: "resource:sample" }],
            };
            const expectedCount = audioMode === "tts" ? 0 : 1;
            const audioInput = canvasAudioTaskInput(options.config, options.prompt, { referenceImages: [], referenceAudios: options.referenceAudios });
            const prepared = await prepareBackendGenerationTask({ ...options, ...audioInput });
            expect(prepared.prompt).toBe(audioMode === "tts" ? options.prompt : `@Audio1 ${options.prompt}`);
            expect((prepared.input as { referenceAudios: unknown[] }).referenceAudios).toHaveLength(expectedCount);
            let submitted: CreateTaskInput | undefined;
            const dependencies = {
                createTask: async (input: CreateTaskInput) => {
                    submitted = input;
                    throw new Error("captured submission");
                },
            } as unknown as GenerationTaskDependencies;
            await expect(runBackendGenerationTask(options, dependencies)).rejects.toThrow("captured submission");
            expect((submitted!.input as { referenceAudios: unknown[] }).referenceAudios).toHaveLength(expectedCount);
        });
    }
    test("explicit unified_edit without an audio reference is rejected before submission", async () => {
        const channel = createModelChannel({ id: "audio-test", name: "Audio", baseUrl: "https://example.com", apiKey: "test-key", interfaceType: "doubao-streaming-tts", models: ["jimeng-audio-seedaudio-1.0"] });
        await expect(
            prepareBackendGenerationTask({
                mode: "audio",
                prompt: "台词",
                config: { ...defaultConfig, channels: [channel], model: encodeChannelModel(channel.id, "jimeng-audio-seedaudio-1.0"), audioMode: "unified_edit" },
            }),
        ).rejects.toThrow("全能配音需要连接参考音频");
    });
});

describe("3D generation task delivery", () => {
    for (const operation of ["text_to_model", "image_to_model", "multiview_to_model"] as const) {
        test(`${operation} uses the shared task contract and provider options`, async () => {
            const channel = createModelChannel({
                id: "model-test",
                name: "Model",
                baseUrl: "https://example.com",
                apiKey: "test-key",
                interfaceType: "tripo-official",
                models: ["v3.1-20260211"],
                modelCosts: [{ model: "v3.1-20260211", capability: "model", protocol: "tripo-official", billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
            });
            const referenceImages =
                operation === "text_to_model"
                    ? []
                    : [
                          { id: "front", name: "front.png", type: "image/png", dataUrl: "", storageKey: "resource:model-front", role: "front" as const },
                          ...(operation === "multiview_to_model" ? [{ id: "back", name: "back.png", type: "image/png", dataUrl: "", storageKey: "resource:model-back", role: "back" as const }] : []),
                      ];
            const options = {
                mode: "model" as const,
                operation,
                textHistory: [],
                prompt: operation === "text_to_model" ? "A gray cube" : "",
                config: { ...defaultConfig, channels: [channel], model: encodeChannelModel(channel.id, "v3.1-20260211") },
                referenceImages,
                metadata: { providerOptions: { "tripo-official": { texture: false, face_limit: 10000 } } },
            };
            const prepared = await prepareBackendGenerationTask(options);
            expect(prepared).toMatchObject({ type: "canvas_model", operation, prompt: options.prompt, input: { mode: "model", operation, metadata: options.metadata } });
            expect((prepared.input as { referenceImages: unknown[] }).referenceImages).toHaveLength(referenceImages.length);
            if (referenceImages.length) expect((prepared.input as { referenceImages: Array<{ role: string; storageKey: string }> }).referenceImages[0]).toMatchObject({ role: "front", storageKey: "resource:model-front" });
            let submitted: CreateTaskInput | undefined;
            const dependencies = {
                createTask: async (input: CreateTaskInput) => {
                    submitted = input;
                    throw new Error("captured model submission");
                },
            } as unknown as GenerationTaskDependencies;
            await expect(runBackendGenerationTask(options, dependencies)).rejects.toThrow("captured model submission");
            expect(submitted).toEqual(prepared);
        });
    }
});
