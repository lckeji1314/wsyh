import { describe, expect, test } from "bun:test";

import {
    defaultPriceTier,
    defaultTokenPriceRule,
    priceTierPayloadFromForm,
    priceTierResolutionFromForm,
    priceTierToForm,
    priceTierVideoSecondsFromForm,
    skuSelectorFromForm,
    tokenRulesMatchingNow,
} from "../src/pages/admin/components/channel-model-price-tier-form";
import type { ChannelModelPriceTier } from "../src/services/api/admin-pricing";
import { validateChannelModelPrices, validateTokenPriceRules } from "../src/pages/admin/components/channel-model-editor-form";

describe("channel model price tier defaults", () => {
    test("提示词优化费独立保留精度、显式零和每次价格", () => {
        expect(defaultPriceTier().promptOptimizationPrice).toBe(0);
        for (const billingMode of ["fixed_request", "per_second", "token"] as const) {
            const tier = { ...defaultPriceTier(), billingMode, unitPrice: 1, outputTokenPrice: 2, promptOptimizationPrice: 0.512345, videoSeconds: 10 };
            const payload = priceTierPayloadFromForm("video", tier, "MiniMax-H3");
            expect(payload.promptOptimizationPriceMicrocredits).toBe(512_345);
            expect(payload.unitPriceMicrocredits).toBe(1_000_000);
            expect(payload.outputTokenPriceMicrocredits).toBe(2_000_000);
            expect(priceTierToForm(payload as ChannelModelPriceTier).promptOptimizationPrice).toBe(0.512345);
            expect(priceTierPayloadFromForm("video", { ...tier, promptOptimizationPrice: 0 }, "MiniMax-H3").promptOptimizationPriceMicrocredits).toBe(0);
        }
        for (const promptOptimizationPrice of [null, NaN, Infinity, -1, 1_000_001]) {
            const tier = { ...defaultPriceTier(), promptOptimizationPrice };
            expect(() => validateChannelModelPrices({ capability: "video", protocol: "minimax-video", priceTiers: [tier] })).toThrow();
            expect(() => priceTierPayloadFromForm("video", tier, "MiniMax-H3")).toThrow();
        }
        expect(priceTierPayloadFromForm("image", { ...defaultPriceTier(), promptOptimizationPrice: 1 }, "image").promptOptimizationPriceMicrocredits).toBe(0);
    });

    test("按次分时价格保留免费及微积分精度，切换计费方式不提交隐藏字段", () => {
        const rule = { ...defaultTokenPriceRule(), start: "20:00", end: "24:00", unitPrice: 6.123456, minInputTokens: 100, maxInputTokens: 500, inputTokenPrice: 2 };
        const tier = { ...defaultPriceTier(), unitPrice: 10, tokenRulesEnabled: true, tokenRules: [rule] };
        for (const capability of ["text", "image", "video", "audio"] as const) {
            const payload = priceTierPayloadFromForm(capability, tier, "model");
            expect(payload.tokenPriceRulesEnabled).toBe(true);
            expect(payload.tokenPriceRules[0]).toMatchObject({ unitPriceMicrocredits: 6_123_456, minInputTokens: 0, maxInputTokens: 0, inputTokenPriceMicrocredits: 0 });
            expect(priceTierToForm(payload as ChannelModelPriceTier).tokenRules[0].unitPrice).toBe(6.123456);
            expect(() => validateChannelModelPrices({ capability, priceTiers: [tier] })).not.toThrow();
        }
        const free = priceTierPayloadFromForm("image", { ...tier, tokenRules: [{ ...rule, unitPrice: 0 }] }, "model");
        expect(free.tokenPriceRules[0].unitPriceMicrocredits).toBe(0);
        expect(priceTierToForm(free as ChannelModelPriceTier).tokenRules[0].unitPrice).toBe(0);
        const text = priceTierPayloadFromForm("text", { ...tier, billingMode: "token", tokenRules: [{ ...rule, unitPrice: null }] }, "model");
        expect(text.tokenPriceRules[0]).not.toHaveProperty("unitPriceMicrocredits");
        expect(text.tokenPriceRules[0]).toMatchObject({ minInputTokens: 100, maxInputTokens: 500, inputTokenPriceMicrocredits: 2_000_000 });
        for (const billingMode of ["per_second", "token"] as const) {
            expect(priceTierPayloadFromForm("video", { ...tier, billingMode }, "model")).toMatchObject({ tokenPriceRulesEnabled: false, tokenPriceRules: [] });
        }
    });

    test("按次分时拒绝空金额、非法价格和时段，全天全周及零价格可保存", () => {
        const tier = { ...defaultPriceTier(), tokenRulesEnabled: true };
        const rule = { ...defaultTokenPriceRule(), unitPrice: 0 };
        expect(() => validateTokenPriceRules(tier, [rule])).not.toThrow();
        expect(() => validateTokenPriceRules(tier, [])).toThrow("至少添加");
        expect(() =>
            validateTokenPriceRules(
                tier,
                Array.from({ length: 49 }, () => rule),
            ),
        ).toThrow("48");
        for (const unitPrice of [null, undefined, NaN, Infinity, -1, 1_000_001]) {
            expect(() => validateTokenPriceRules(tier, [{ ...rule, unitPrice }])).toThrow("每次价格");
            expect(() => priceTierPayloadFromForm("image", { ...tier, tokenRules: [{ ...rule, unitPrice }] }, "model")).toThrow("每次价格");
        }
        for (const weekdays of [[], [0], [8], [1.5]]) expect(() => validateTokenPriceRules(tier, [{ ...rule, weekdays }])).toThrow();
        for (const [start, end] of [
            ["24:00", "24:00"],
            ["08:00", "08:00"],
            ["20:00", "08:00"],
            ["8:00", "09:00"],
        ]) {
            expect(() => validateTokenPriceRules(tier, [{ ...rule, start, end }])).toThrow();
        }
    });

    test("分时时段按上海时间左闭右开，跨午夜由相邻两条规则覆盖", () => {
        const rules = [
            { ...defaultTokenPriceRule(), weekdays: [1], start: "20:00", end: "24:00", unitPrice: 6 },
            { ...defaultTokenPriceRule(), weekdays: [2], start: "00:00", end: "08:00", unitPrice: 6 },
        ];
        expect(tokenRulesMatchingNow(rules, new Date("2026-11-16T11:59:00Z"))).toEqual([]);
        expect(tokenRulesMatchingNow(rules, new Date("2026-11-16T12:00:00Z"))).toEqual([0]);
        expect(tokenRulesMatchingNow(rules, new Date("2026-11-16T16:00:00Z"))).toEqual([1]);
        expect(tokenRulesMatchingNow(rules, new Date("2026-11-17T00:00:00Z"))).toEqual([]);
        expect(tokenRulesMatchingNow([{ ...rules[0], enabled: false }], new Date("2026-11-16T12:00:00Z"))).toEqual([]);
    });

    test("cost edit payload preserves independent sale and cost prices including explicit zero", () => {
        const tier = { ...defaultPriceTier(), unitPrice: 0.09, costConfigured: true, costUnitPrice: 0.035678 };
        const payload = priceTierPayloadFromForm("video", tier, "MiniMax-H3");
        expect(payload.unitPriceMicrocredits).toBe(90_000);
        expect(payload.costPricing).toMatchObject({ configured: true, unitPriceMicrocredits: 35_678 });
        expect(priceTierToForm(payload as ChannelModelPriceTier)).toMatchObject({ unitPrice: 0.09, costConfigured: true, costUnitPrice: 0.035678 });
        expect(priceTierPayloadFromForm("video", { ...tier, costUnitPrice: 0 }, "MiniMax-H3").costPricing).toMatchObject({ configured: true, unitPriceMicrocredits: 0 });
        expect(defaultPriceTier().costConfigured).toBe(false);
        for (const costUnitPrice of [-1, NaN, Infinity, 1_000_001]) {
            expect(() => validateChannelModelPrices({ capability: "video", protocol: "minimax-video", priceTiers: [{ ...tier, costUnitPrice }] })).toThrow("积分成本价");
        }
    });

    test("video Token cost uses only output price while text cost keeps separate token rates", () => {
        const tier = { ...defaultPriceTier(), billingMode: "token" as const, costConfigured: true, costInputTokenPrice: 1.5, costOutputTokenPrice: 3, costCachedTokenPrice: 0.1 };
        expect(priceTierPayloadFromForm("video", tier, "video").costPricing).toMatchObject({ configured: true, inputTokenPriceMicrocredits: 0, outputTokenPriceMicrocredits: 3_000_000, cachedTokenPriceMicrocredits: 0 });
        expect(priceTierPayloadFromForm("text", tier, "text").costPricing).toMatchObject({ inputTokenPriceMicrocredits: 1_500_000, outputTokenPriceMicrocredits: 3_000_000, cachedTokenPriceMicrocredits: 100_000 });
    });
    test("creates a usable all-spec fallback price by default", () => {
        const tier = defaultPriceTier();

        expect(tier.matchMode).toBe("default");
        expect(tier.priceConfigured).toBe(true);
        expect(tier.enabled).toBe(true);
        expect(skuSelectorFromForm("image", { ...tier, quality: "2k", size: "1:1" })).toEqual({});
    });

    test("keeps explicit image specification pricing when advanced mode is selected", () => {
        const tier = defaultPriceTier("advanced");

        expect(skuSelectorFromForm("image", { ...tier, quality: "2k", size: "1:1" })).toEqual({ quality: "2k", size: "1:1" });
    });

    test("drops stale video selectors after switching back to the default price", () => {
        const tier = { ...defaultPriceTier("advanced"), resolution: "1080p", videoSeconds: 10, videoGenerateAudio: "false", imageCount: 2 };
        const defaultTier = { ...tier, matchMode: "default" as const };

        expect(skuSelectorFromForm("video", defaultTier)).toEqual({});
        expect(priceTierResolutionFromForm("video", defaultTier)).toBe("*");
        expect(priceTierVideoSecondsFromForm("video", defaultTier)).toBe(0);
    });

    test("restores existing specific tiers in advanced mode and wildcard tiers as defaults", () => {
        const base: ChannelModelPriceTier = {
            id: "tier-1",
            channelModelId: "model-1",
            selector: {},
            selectorKey: "{}",
            resolution: "*",
            videoSeconds: 0,
            providerModelKey: "gpt-image-2",
            billingMode: "fixed_request" as const,
            unitPriceMicrocredits: 4_000_000,
            inputTokenPriceMicrocredits: 0,
            outputTokenPriceMicrocredits: 0,
            cachedTokenPriceMicrocredits: 0,
            priceConfigured: true,
            enabled: true,
            priceVersion: 1,
            createdAt: "2026-08-29T00:00:00Z",
            updatedAt: "2026-08-29T00:00:00Z",
        };

        expect(priceTierToForm(base).matchMode).toBe("default");
        expect(priceTierToForm({ ...base, selector: { quality: "2k" } }).matchMode).toBe("advanced");
        expect(priceTierToForm({ ...base, selector: { videoGenerateAudio: "false" } })).toMatchObject({ matchMode: "default", videoGenerateAudio: "false" });
    });

    test("keeps video matching limited to operation and resolution", () => {
        for (const videoGenerateAudio of ["true", "false"]) {
            const tier = { ...defaultPriceTier("advanced"), operation: "image_to_video", resolution: "1080p", videoSeconds: 10, videoGenerateAudio, imageCount: 2 };
            expect(skuSelectorFromForm("video", tier)).toEqual({ operation: "image_to_video", vquality: "1080p" });
            expect(priceTierVideoSecondsFromForm("video", tier)).toBe(0);
            expect(skuSelectorFromForm("image", { ...defaultPriceTier("advanced"), videoSeconds: 10, videoGenerateAudio, imageCount: 2 })).toEqual({});
        }
        expect(skuSelectorFromForm("video", defaultPriceTier("advanced"))).toEqual({});
    });

    test("video Token writes discard hidden text prices without changing the configured video rate", () => {
        const tier = { ...defaultPriceTier("advanced"), billingMode: "token" as const, videoGenerateAudio: "false", inputTokenPrice: 10, outputTokenPrice: 0.25, cachedTokenPrice: 5 };
        expect(priceTierPayloadFromForm("video", tier, "seedance")).toMatchObject({ selector: {}, videoSeconds: 0, providerModelKey: "seedance", inputTokenPriceMicrocredits: 0, outputTokenPriceMicrocredits: 250_000, cachedTokenPriceMicrocredits: 0 });
        expect(priceTierPayloadFromForm("text", tier, "text-model")).toMatchObject({ inputTokenPriceMicrocredits: 10_000_000, outputTokenPriceMicrocredits: 250_000, cachedTokenPriceMicrocredits: 5_000_000 });
        expect(priceTierPayloadFromForm("video", { ...tier, outputTokenPrice: 0 }, "seedance").outputTokenPriceMicrocredits).toBe(0);
    });
});
