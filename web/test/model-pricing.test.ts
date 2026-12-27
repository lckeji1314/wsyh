import { describe, expect, test } from "bun:test";

import { modelQuoteDescription, modelQuoteRequest, systemModelQuoteRequest, normalizeTierResolution, priceTierSummaryLabel, priceTiersForCurrentSelection, requestCreditCost, tokenPriceRuleDescription } from "../src/lib/model-pricing";
import type { TokenPriceRule } from "../src/services/api/admin-pricing";
import { defaultModelCapabilityConfig } from "../src/lib/model-capabilities";
import type { ModelRequirements } from "../src/lib/model-selection";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot, resolveModelChannel, type AiConfig } from "../src/stores/use-config-store";
import { buildNodeConfig } from "../src/components/canvas/canvas-node-prompt-panel";
import { buildGenerationConfig } from "../src/lib/canvas/canvas-project-generation";
import { modelRequestOptions } from "../src/lib/model-selection";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import { dramaSegmentVideoRequirements } from "../src/pages/projects/studio/segment-quote";
import type { DramaSegmentRequest } from "../src/services/api/drama";

function systemConfig(input: {
    capability?: "image" | "video" | "model";
    logicalModelId?: string;
    tiers: Array<{ selector: Record<string, string>; billingMode: "fixed_request" | "per_second" | "token" | "image_usage"; unitPriceMicrocredits: number; outputTokenPriceMicrocredits?: number }>;
}) {
    const capability = input.capability || "video";
    const model = capability === "video" ? "agnes-video-2.5" : capability === "model" ? "tp1-tripo3d-p2" : "image-model";
    const channel = createModelChannel({
        id: "system-channel",
        name: "系统渠道",
        scope: "system",
        baseUrl: "/api/system-channel",
        apiKey: "system",
        apiFormat: "openai",
        models: [model],
        modelCosts: [
            {
                model,
                capability,
                pricePolicy: "channel",
                billingMode: input.tiers[0]?.billingMode || "fixed_request",
                unitPriceMicrocredits: input.tiers[0]?.unitPriceMicrocredits || 0,
                logicalModelId: input.logicalModelId,
                logicalPriceTiers: input.tiers.map((tier) => ({
                    ...tier,
                    resolution: tier.selector.vquality || "*",
                    videoSeconds: Number(tier.selector.videoSeconds || 0),
                    inputTokenPriceMicrocredits: 0,
                    outputTokenPriceMicrocredits: tier.outputTokenPriceMicrocredits ?? 0,
                    cachedTokenPriceMicrocredits: 0,
                })),
            },
        ],
    });
    return normalizeConfigSnapshot({
        config: {
            ...defaultConfig,
            channels: [channel],
            model: `${channel.id}::${model}`,
            imageModel: capability === "image" ? `${channel.id}::${model}` : defaultConfig.imageModel,
            videoModel: capability === "video" ? `${channel.id}::${model}` : defaultConfig.videoModel,
            quality: "high",
            size: "16:9",
            vquality: "720P",
            videoSeconds: "5",
            videoGenerateAudio: "false",
            count: "3",
        },
    }).config;
}

const textVideoRequirements: ModelRequirements = {
    capability: "video",
    input: { textCount: 1, imageCount: 0, videoCount: 0, audioCount: 0, characterCount: 0 },
    videoSeconds: "5",
    options: { size: "16:9", vquality: "720", videoSeconds: 5 },
};

describe("model request pricing", () => {
    test("3D 规格价按当前操作询价，只提交影响价格的选项，关闭贴图不沿用之前的精细档", () => {
        const config = systemConfig({
            capability: "model",
            tiers: [
                { selector: { operation: "image_to_model" }, billingMode: "fixed_request", unitPriceMicrocredits: 1_000_000 },
                { selector: { operation: "image_to_model", texture_quality: "detailed" }, billingMode: "fixed_request", unitPriceMicrocredits: 3_000_000 },
            ],
        });
        config.modelOperation = "image_to_model";
        const req: ModelRequirements = { capability: "model", input: { imageCount: 1, textCount: 0, videoCount: 0, audioCount: 0, characterCount: 0 } };
        const tiers = resolveModelChannel(config, config.model).modelCosts![0].logicalPriceTiers!;
        config.modelParameters = JSON.stringify({ texture_quality: "detailed", quad: false, negative_prompt: "private", face_limit: 5000 });
        const quote = modelQuoteRequest(config, config.model, "model", req);
        expect(quote?.intent.operation).toBe("image_to_model");
        expect(quote?.intent.options).toEqual({ texture_quality: "detailed", quad: false });
        expect(priceTiersForCurrentSelection(tiers, "model", config, req)).toEqual([tiers[1]]);
        config.modelParameters = JSON.stringify({ texture: false, texture_quality: "detailed", pbr: true });
        expect(modelQuoteRequest(config, config.model, "model", req)?.intent.options).toEqual({ texture: false });
        expect(priceTiersForCurrentSelection(tiers, "model", config, req)).toEqual([tiers[0]]);
    });

    test("旧 3D 按次档保持本地报价，逻辑模型报价保留单图贴图尺寸", () => {
        const tier = { selector: { operation: "image_to_model" }, billingMode: "fixed_request" as const, unitPriceMicrocredits: 350_000 };
        const config = systemConfig({ capability: "model", tiers: [tier] });
        config.modelOperation = "image_to_model";
        expect(modelQuoteRequest(config, config.model, "model")).toBeUndefined();
        const cost = resolveModelChannel(config, config.model).modelCosts![0];
        expect(requestCreditCost({ channelMode: "remote", modelCosts: [cost], model: cost.model, capability: "model", config })).toBe(0.35);
        cost.logicalModelId = "3d";
        config.modelParameters = JSON.stringify({ texture_size: "2048", seed: 0 });
        expect(modelQuoteRequest(config, config.model, "model")).toMatchObject({ logicalModelID: "3d", intent: { operation: "image_to_model", options: { texture_size: "2048" } } });
    });
    test("image usage uses the server quote and never displays a zero fixed price", () => {
        const config = systemConfig({ capability: "image", tiers: [{ selector: {}, billingMode: "image_usage", unitPriceMicrocredits: 0 }] });
        const quote = modelQuoteRequest(config, config.imageModel, "image", { capability: "image", input: { textCount: 1, imageCount: 3, videoCount: 0, audioCount: 0, characterCount: 0 } });
        expect(quote?.channelId).toBe("system-channel");
        expect(quote?.intent.inputs?.image).toBe(3);
        expect(requestCreditCost({ channelMode: "remote", modelCosts: config.channels[0].modelCosts, model: "image-model", capability: "image", config })).toBeNull();
    });
    test("explains that a scheduled quote locks its price only when the task is created", () => {
        const quote = { logicalModelId: "", billingMode: "fixed_request" as const, quantity: 1, amountMicrocredits: 6_000_000, estimated: true, timeBased: true };
        expect(modelQuoteDescription(quote)).toBe("预计消耗 6 积分；按询价时的北京时间、星期与时段预估，实际价格在任务创建时锁定");
        expect(modelQuoteDescription({ ...quote, estimated: false, timeBased: false })).toBe("本次消耗 6 积分");
    });

    const weekdayRule: TokenPriceRule = {
        enabled: true,
        weekdays: [1, 2, 3, 4, 5],
        start: "00:00",
        end: "08:00",
        minInputTokens: 0,
        maxInputTokens: 0,
        inputTokenPriceMicrocredits: 0,
        outputTokenPriceMicrocredits: 0,
        cachedTokenPriceMicrocredits: 0,
        cacheWriteTokenPriceMicrocredits: 0,
        unitPriceMicrocredits: 6_000_000,
    };

    test("includes weekday, weekend and free request rates without presenting Token conditions", () => {
        const config = systemConfig({ capability: "image", tiers: [{ selector: {}, billingMode: "fixed_request", unitPriceMicrocredits: 10_000_000 }] });
        const tier = resolveModelChannel(config, config.model).modelCosts![0].logicalPriceTiers![0];
        const weekendRule = { ...weekdayRule, weekdays: [6, 7], end: "24:00", unitPriceMicrocredits: 5_000_000 };
        tier.tokenPriceRules = [weekdayRule, weekendRule, { ...weekdayRule, unitPriceMicrocredits: 0 }, { ...weekdayRule, enabled: false, unitPriceMicrocredits: 100_000_000 }];
        expect(priceTierSummaryLabel([tier], "image")).toBe("0-10 积分/次 · 分时");
        expect(tokenPriceRuleDescription(weekdayRule, "fixed_request")).toBe("周一至周五 00:00–08:00：6 积分/次");
        expect(tokenPriceRuleDescription(weekendRule, "fixed_request")).toBe("周六、周日 00:00–24:00：5 积分/次");
        expect(tokenPriceRuleDescription({ ...weekdayRule, unitPriceMicrocredits: 0 }, "fixed_request")).toContain("0 积分/次");
    });

    test("uses server quotes for scheduled direct image pricing instead of a stale base price", () => {
        const config = systemConfig({ capability: "image", tiers: [{ selector: {}, billingMode: "fixed_request", unitPriceMicrocredits: 10_000_000 }] });
        const cost = resolveModelChannel(config, config.model).modelCosts![0];
        const priceOptions = { channelMode: "remote", modelCosts: [cost], model: "image-model", capability: "image" as const, config, count: 3 };
        expect(modelQuoteRequest(config, config.model, "image")).toBeUndefined();
        cost.logicalPriceTiers![0].tokenPriceRules = [weekdayRule];
        expect(requestCreditCost(priceOptions)).toBeNull();
        expect(modelQuoteRequest(config, config.model, "image")).toMatchObject({ channelId: "system-channel", modelKey: "image-model", intent: { capability: "image", options: { count: 1 } } });
        cost.logicalPriceTiers![0].tokenPriceRules = [{ ...weekdayRule, enabled: false }];
        expect(requestCreditCost(priceOptions)).toBe(30);
        expect(modelQuoteRequest(config, config.model, "image")).toBeUndefined();
        expect(priceTierSummaryLabel(cost.logicalPriceTiers!, "image")).toBe("10 积分");
    });

    test("keeps unrelated specifications and unified prices independent from channel schedules", () => {
        const config = systemConfig({
            capability: "image",
            tiers: [
                { selector: {}, billingMode: "fixed_request", unitPriceMicrocredits: 10_000_000 },
                { selector: { operation: "image_to_image" }, billingMode: "fixed_request", unitPriceMicrocredits: 8_000_000 },
            ],
        });
        const cost = resolveModelChannel(config, config.model).modelCosts![0];
        cost.logicalPriceTiers![1].tokenPriceRules = [weekdayRule];
        const priceOptions = { channelMode: "remote", modelCosts: [cost], model: "image-model", capability: "image" as const, config, count: 1 };
        expect(requestCreditCost(priceOptions)).toBe(10);
        expect(requestCreditCost({ ...priceOptions, requirements: { capability: "image", input: { textCount: 1, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 } } })).toBeNull();
        cost.pricePolicy = "unified";
        expect(requestCreditCost(priceOptions)).toBe(10);
    });

    test("quotes a drama segment with its own duration, screen and audio instead of canvas defaults", () => {
        const config = systemConfig({
            tiers: [{ selector: { videoSeconds: "12", vquality: "768p", videoGenerateAudio: "true" }, billingMode: "per_second", unitPriceMicrocredits: 2_000_000 }],
        });
        const request: DramaSegmentRequest = {
            operation: "image_to_video",
            seconds: 12,
            maxVideoSeconds: 15,
            aspectRatio: "9:16",
            size: "9:16",
            resolution: "768P",
            generateAudio: true,
            firstFramePending: true,
            references: [],
            referenceCapacity: 4,
            modelMaxImages: 5,
            header: "",
        };
        const requirements = dramaSegmentVideoRequirements(request, undefined, false);
        expect(
            dramaSegmentVideoRequirements(request, { choice: { channelId: "system-channel", modelKey: "video" }, capability: "video", label: "视频", priceLabel: "", videoResolutions: ["720p"], defaultVideoResolution: "720p", generateAudio: true }, true),
        ).toBeUndefined();
        const cost = resolveModelChannel(config, config.model).modelCosts![0];
        const capabilityConfig = defaultModelCapabilityConfig("agnes-video", "agnes-video-2.5");
        Object.assign(capabilityConfig.video!, { resolutions: ["720p", "768p"], defaultResolution: "720p", duration: { selection: "range", min: 5, max: 15, step: 1, default: 5 }, generateAudio: { supported: true, default: false } });
        cost.capabilityConfig = capabilityConfig;
        expect(priceTiersForCurrentSelection(cost.logicalPriceTiers!, "video", config)).toHaveLength(0);
        expect(priceTiersForCurrentSelection(cost.logicalPriceTiers!, "video", config, requirements)).toHaveLength(1);
        const quote = modelQuoteRequest(config, config.model, "video", requirements);
        expect(quote?.intent.options).toMatchObject({ videoSeconds: 12, size: "9:16", vquality: "768p", videoGenerateAudio: true });
        expect(quote?.intent.inputs?.image).toBe(1);
        expect(priceTiersForCurrentSelection(cost.logicalPriceTiers!, "video", config, { ...requirements, videoSeconds: "13" })).toHaveLength(0);
    });

    test("keeps the panel quote and generation options aligned without selecting a price tier as quality", () => {
        const config = systemConfig({
            capability: "image",
            tiers: [
                { selector: { quality: "1k" }, billingMode: "fixed_request", unitPriceMicrocredits: 1_000_000 },
                { selector: { quality: "2k" }, billingMode: "fixed_request", unitPriceMicrocredits: 2_000_000 },
                { selector: { quality: "4k" }, billingMode: "fixed_request", unitPriceMicrocredits: 4_000_000 },
            ],
        });
        for (const size of ["auto", "1024x1024", "2048x2048"]) {
            const node: CanvasNodeData = { id: "image-1", type: CanvasNodeType.Image, title: "Image", position: { x: 0, y: 0 }, width: 400, height: 400, metadata: { model: config.model, quality: "auto", size } };
            const requirements: ModelRequirements = { capability: "image", options: { quality: "auto", size } };
            const panel = buildNodeConfig(config, node, "image", requirements);
            const generation = buildGenerationConfig(config, node, "image", requirements);
            expect(modelRequestOptions(panel, "image")).toEqual(modelRequestOptions(generation, "image"));
            expect(panel.quality).toBe("auto");
        }
    });

    test("uses image dimensions to match resolution pricing when quality is automatic", () => {
        const config = systemConfig({
            capability: "image",
            tiers: [
                { selector: { quality: "1k" }, billingMode: "fixed_request", unitPriceMicrocredits: 2_000_000 },
                { selector: { quality: "2k" }, billingMode: "fixed_request", unitPriceMicrocredits: 3_000_000 },
                { selector: { quality: "4k" }, billingMode: "fixed_request", unitPriceMicrocredits: 5_000_000 },
            ],
        });
        for (const [size, price] of [
            ["1024x1024", 2],
            ["2048x2048", 3],
            ["2880x2880", 5],
        ] as const) {
            expect(
                requestCreditCost({
                    channelMode: "remote",
                    modelCosts: resolveModelChannel(config, config.model).modelCosts,
                    model: "image-model",
                    capability: "image",
                    config: { ...config, quality: "auto", size },
                    requirements: { capability: "image", options: { quality: "auto", size } },
                    count: 1,
                }),
            ).toBe(price);
        }
    });

    test("matches each image resolution and generation operation for quotes and displayed costs", () => {
        const qualities = ["1k", "2k", "4k"];
        const config = systemConfig({
            capability: "image",
            logicalModelId: "logical-image",
            tiers: ["text_to_image", "image_to_image"].flatMap((operation, operationIndex) =>
                qualities.map((quality, index) => ({
                    selector: { operation, quality },
                    billingMode: "fixed_request" as const,
                    unitPriceMicrocredits: (index + 1 + operationIndex * 3) * 1_000_000,
                })),
            ),
        });
        const channel = resolveModelChannel(config, config.model);
        const capabilityConfig = defaultModelCapabilityConfig();
        capabilityConfig.image!.quality = { supported: true, values: qualities, default: "1k" };
        channel.modelCosts![0].capabilityConfig = capabilityConfig;
        for (const imageCount of [0, 1]) {
            for (const [index, quality] of qualities.entries()) {
                const requirements: ModelRequirements = {
                    capability: "image",
                    input: { textCount: 1, imageCount, characterCount: 0, videoCount: 0, audioCount: 0 },
                    options: { quality: quality.toUpperCase(), size: "16:9" },
                };
                expect(requestCreditCost({ channelMode: "remote", modelCosts: channel.modelCosts, model: "image-model", capability: "image", config, requirements, count: 1 })).toBe(index + 1 + imageCount * 3);
                expect(systemModelQuoteRequest(config, config.model, "image", requirements)?.intent).toMatchObject({
                    operation: imageCount ? "image_to_image" : "text_to_image",
                    inputs: { image: imageCount },
                    options: { quality },
                });
            }
        }
        const characterRequirements: ModelRequirements = { capability: "image", input: { textCount: 1, imageCount: 0, characterCount: 1, videoCount: 0, audioCount: 0 }, options: { quality: "2k" } };
        expect(systemModelQuoteRequest(config, config.model, "image", characterRequirements)?.intent).toMatchObject({ operation: "image_to_image", inputs: { image: 1 } });
        expect(requestCreditCost({ channelMode: "remote", modelCosts: channel.modelCosts, model: "image-model", capability: "image", config, requirements: characterRequirements, count: 1 })).toBe(5);
        expect(priceTiersForCurrentSelection(channel.modelCosts![0]!.logicalPriceTiers!, "image", { ...config, quality: "8k" })[0]?.unitPriceMicrocredits).toBe(1_000_000);
    });

    test("prefers a matching image specification over the uniform fallback", () => {
        const config = systemConfig({
            capability: "image",
            tiers: [
                { selector: {}, billingMode: "fixed_request", unitPriceMicrocredits: 1_000_000 },
                { selector: { operation: "text_to_image", quality: "2k" }, billingMode: "fixed_request", unitPriceMicrocredits: 2_000_000 },
            ],
        });
        const capabilityConfig = defaultModelCapabilityConfig();
        capabilityConfig.image!.quality = { supported: true, values: ["2k", "4k"], default: "2k" };
        resolveModelChannel(config, config.model).modelCosts![0].capabilityConfig = capabilityConfig;
        const tiers = resolveModelChannel(config, config.model).modelCosts![0]!.logicalPriceTiers!;
        expect(priceTiersForCurrentSelection(tiers, "image", { ...config, quality: "2k" })[0]?.unitPriceMicrocredits).toBe(2_000_000);
        expect(priceTiersForCurrentSelection(tiers, "image", { ...config, quality: "4k" })[0]?.unitPriceMicrocredits).toBe(1_000_000);
    });

    test("匹配独立图片画质与像素分辨率，并兼容存量 2K 价格档", () => {
        const config = systemConfig({
            capability: "image",
            tiers: [
                { selector: { quality: "2k" }, billingMode: "fixed_request", unitPriceMicrocredits: 2_000_000 },
                { selector: { quality: "medium", resolution: "2k" }, billingMode: "fixed_request", unitPriceMicrocredits: 3_000_000 },
            ],
        });
        const requirements: ModelRequirements = { capability: "image", options: { quality: "medium", size: "2048x2048" } };
        expect(requestCreditCost({ channelMode: "remote", modelCosts: resolveModelChannel(config, config.model).modelCosts, model: "image-model", capability: "image", config, requirements, count: 1 })).toBe(3);
        expect(priceTiersForCurrentSelection(resolveModelChannel(config, config.model).modelCosts![0]!.logicalPriceTiers!, "image", config, requirements)[0]?.unitPriceMicrocredits).toBe(3_000_000);
    });
    test("preserves provider-specific resolution enums when matching price tiers", () => {
        expect(normalizeTierResolution("768P竖")).toBe("768p竖");
        expect(normalizeTierResolution("HD_Portrait")).toBe("hd_portrait");
    });

    test("matches the current Agnes resolution and duration tier and totals per-second credits", () => {
        const config = systemConfig({
            tiers: [
                { selector: { operation: "text_to_video", vquality: "720p", videoSeconds: "5" }, billingMode: "per_second", unitPriceMicrocredits: 25_000 },
                { selector: { operation: "text_to_video", vquality: "960p", videoSeconds: "5" }, billingMode: "per_second", unitPriceMicrocredits: 40_000 },
                { selector: { operation: "image_to_video", vquality: "720p", videoSeconds: "5", imageCount: "1" }, billingMode: "per_second", unitPriceMicrocredits: 30_000 },
            ],
        });
        const channel = resolveModelChannel(config, config.model);

        expect(
            requestCreditCost({
                channelMode: "remote",
                modelCosts: channel.modelCosts,
                model: "agnes-video-2.5",
                capability: "video",
                config,
                requirements: textVideoRequirements,
                seconds: "5",
            }),
        ).toBe(0.125);
    });

    test("displays zero-price system tiers as configured free pricing", () => {
        const fixedConfig = systemConfig({
            capability: "image",
            tiers: [{ selector: {}, billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
        });
        const perSecondConfig = systemConfig({
            tiers: [{ selector: {}, billingMode: "per_second", unitPriceMicrocredits: 0 }],
        });

        expect(priceTierSummaryLabel(resolveModelChannel(fixedConfig, fixedConfig.model).modelCosts![0]!.logicalPriceTiers!)).toBe("0 积分");
        expect(priceTierSummaryLabel(resolveModelChannel(perSecondConfig, perSecondConfig.model).modelCosts![0]!.logicalPriceTiers!)).toBe("0 积分/秒");
    });

    test("uses reference count and operation to avoid a text-video price tier", () => {
        const config = systemConfig({
            tiers: [
                { selector: { operation: "text_to_video", vquality: "720p", videoSeconds: "5" }, billingMode: "per_second", unitPriceMicrocredits: 25_000 },
                { selector: { operation: "image_to_video", vquality: "720p", videoSeconds: "5", imageCount: "1" }, billingMode: "per_second", unitPriceMicrocredits: 30_000 },
            ],
        });
        const requirements: ModelRequirements = {
            ...textVideoRequirements,
            input: { ...textVideoRequirements.input!, imageCount: 1 },
        };
        const matched = priceTiersForCurrentSelection(resolveModelChannel(config, config.model).modelCosts![0]!.logicalPriceTiers!, "video", config, requirements);

        expect(matched).toHaveLength(1);
        expect(matched[0]?.unitPriceMicrocredits).toBe(30_000);
    });

    test("multiplies fixed image request pricing by output count", () => {
        const config = systemConfig({
            capability: "image",
            tiers: [{ selector: { quality: "high", size: "16:9" }, billingMode: "fixed_request", unitPriceMicrocredits: 10_000 }],
        });
        const channel = resolveModelChannel(config, config.model);

        expect(
            requestCreditCost({
                channelMode: "remote",
                modelCosts: channel.modelCosts,
                model: "image-model",
                capability: "image",
                config,
                requirements: { capability: "image" },
                count: 3,
            }),
        ).toBe(0.03);
    });

    test("builds a logical-model quote using the normalized current request", () => {
        const config = systemConfig({
            logicalModelId: "logical-video-1",
            tiers: [{ selector: {}, billingMode: "per_second", unitPriceMicrocredits: 25_000 }],
        });
        const quote = modelQuoteRequest(config, config.model, "video", textVideoRequirements);

        expect(quote).toMatchObject({
            logicalModelID: "logical-video-1",
            intent: {
                capability: "video",
                operation: "text_to_video",
                inputs: { image: 0, video: 0, audio: 0 },
                options: { vquality: "720p", videoSeconds: 5 },
            },
        });
    });

    test("matches video audio, resolution and duration from actual request overrides", () => {
        const config = systemConfig({
            tiers: [
                { selector: {}, billingMode: "token", unitPriceMicrocredits: 0, outputTokenPriceMicrocredits: 1_000_000 },
                { selector: { vquality: "1080p", videoSeconds: "10", videoGenerateAudio: "false" }, billingMode: "token", unitPriceMicrocredits: 0, outputTokenPriceMicrocredits: 2_000_000 },
                { selector: { vquality: "1080p", videoSeconds: "10", videoGenerateAudio: "true" }, billingMode: "token", unitPriceMicrocredits: 0, outputTokenPriceMicrocredits: 3_000_000 },
            ],
        });
        const capabilityConfig = defaultModelCapabilityConfig("agnes-video", "agnes-video-2.5");
        capabilityConfig.video!.generateAudio = { supported: true, default: false };
        capabilityConfig.video!.resolutions = ["720P", "1080P"];
        config.channels[0].modelCosts![0].capabilityConfig = capabilityConfig;
        const tiers = resolveModelChannel(config, config.model).modelCosts![0]!.logicalPriceTiers!;
        for (const videoGenerateAudio of [false, "false", true, "true"]) {
            const requirements = { ...textVideoRequirements, videoSeconds: "10", options: { vquality: "1080P", videoSeconds: 5, videoGenerateAudio } };
            const matched = priceTiersForCurrentSelection(tiers, "video", config, requirements);
            expect(matched).toHaveLength(1);
            expect(matched[0]?.outputTokenPriceMicrocredits).toBe(videoGenerateAudio === true || videoGenerateAudio === "true" ? 3_000_000 : 2_000_000);
            expect(requestCreditCost({ channelMode: "remote", modelCosts: resolveModelChannel(config, config.model).modelCosts, model: "agnes-video-2.5", capability: "video", config, requirements })).toBeNull();
        }
    });

    test("shows the configured video Token rate including free and fractional rates", () => {
        const config = systemConfig({
            tiers: [
                { selector: { videoGenerateAudio: "false" }, billingMode: "token", unitPriceMicrocredits: 0, outputTokenPriceMicrocredits: 0 },
                { selector: { videoGenerateAudio: "true" }, billingMode: "token", unitPriceMicrocredits: 0, outputTokenPriceMicrocredits: 1 },
            ],
        });
        const tiers = resolveModelChannel(config, config.model).modelCosts![0]!.logicalPriceTiers!;
        expect(priceTierSummaryLabel(tiers, "video")).toBe("0-0.000001 积分/百万视频 Token");
        expect(priceTierSummaryLabel(tiers.slice(0, 1), "video")).toBe("0 积分/百万视频 Token");
    });

    test("builds a direct system-video quote without inventing a logical model ID", () => {
        const config = systemConfig({ tiers: [{ selector: {}, billingMode: "token", unitPriceMicrocredits: 0 }] });
        const requirements = { ...textVideoRequirements, options: { videoGenerateAudio: false, vquality: "1080p" } };
        expect(modelQuoteRequest(config, config.model, "video", requirements)).toMatchObject({ channelId: "system-channel", modelKey: "agnes-video-2.5", intent: { options: { vquality: "1080p" } } });
        expect(modelQuoteRequest(config, config.model, "video", requirements)?.intent.options).not.toHaveProperty("videoGenerateAudio");
        expect(modelQuoteRequest(config, config.model, "video", requirements)?.logicalModelID).toBeUndefined();
        expect(modelQuoteRequest(config, config.model, "image", requirements)).toBeUndefined();
    });
});

test("视频提示词优化在基础秒价之上按任务加收，并随显式开关重新询价", () => {
    const config = systemConfig({ tiers: [{ selector: {}, billingMode: "per_second", unitPriceMicrocredits: 1_000_000 }] });
    const cost = config.channels[0].modelCosts![0];
    cost.protocol = "minimax-video";
    cost.capabilityConfig = defaultModelCapabilityConfig();
    cost.capabilityConfig.video!.promptOptimization = { supported: true, default: true };
    cost.logicalPriceTiers![0].promptOptimizationPriceMicrocredits = 500_000;
    const options = { channelMode: "remote", modelCosts: [cost], model: cost.model, count: 1, seconds: 5, capability: "video" as const, config };
    expect(requestCreditCost(options)).toBe(5.5);
    expect(requestCreditCost({ ...options, seconds: 10 })).toBe(10.5);
    const disabled = { ...textVideoRequirements, options: { ...textVideoRequirements.options, videoPromptOptimization: false } };
    expect(requestCreditCost({ ...options, requirements: disabled })).toBe(5);
    expect(modelQuoteRequest(config, config.model, "video", disabled)?.intent.options?.videoPromptOptimization).toBe(false);
    expect(modelQuoteRequest(config, config.model, "video")?.intent.options?.videoPromptOptimization).toBe(true);
    cost.logicalPriceTiers!.push({ ...cost.logicalPriceTiers![0], promptOptimizationPriceMicrocredits: 750_000 });
    expect(requestCreditCost(options)).toBeNull();
    expect(requestCreditCost({ ...options, requirements: disabled })).toBe(5);
});
