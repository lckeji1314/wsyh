import { modelRequestOptions, resolveVideoOperation, type ModelRequirements } from "@/lib/model-selection";
import { mediaSettingIssues, resolvedMediaConfig } from "@/lib/media-settings";
import { videoResolutionComparisonKey } from "@/lib/video-generation-options";
import { imagePriceSelector, normalizeImagePriceSelector } from "@/lib/image-pricing";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { MODEL_GENERATION_OPERATIONS, modelParameterLabel, modelParameterValueLabel, modelParameterValues } from "@/lib/model-generation";
import { audioCapabilityForConfig, audioParameterValuesForConfig } from "@/lib/audio-generation";
import { audioBillingOptions, audioBillingUnit, audioUsageLabel } from "@/lib/audio-parameters";
import type { LogicalModelQuote, ModelQuoteRequest, ModelRequestIntent } from "@/services/api/logical-models";
import { modelOptionName, resolveModelChannel, type AiConfig, type ModelCapability } from "@/stores/use-config-store";

export type ModelPriceTier = NonNullable<NonNullable<AiConfig["channels"][number]["modelCosts"]>[number]["logicalPriceTiers"]>[number];

export const MODEL_PRICE_OPTIONS: Record<string, string[]> = {
    texture: ["true", "false"],
    texture_quality: ["fast", "standard", "detailed", "extreme"],
    pbr: ["true", "false"],
    geometry_quality: ["standard", "detailed"],
    quad: ["true", "false"],
    smart_low_poly: ["true", "false"],
    texture_size: ["512", "1024", "2048"],
};

export function modelPriceOptionNames(providerModelKey: string): string[] {
    const model = providerModelKey.trim().toLowerCase();
    if (model === "trellis") return ["texture_size"];
    const tripo = /^(tp1-)?tripo3d-(v3\.1|p1|p2)$/.exec(model);
    const official = /^(v3\.1|p1|p2)-\d{8}$/.exec(model);
    if (!tripo && !official) return Object.keys(MODEL_PRICE_OPTIONS);
    const series = tripo?.[2] || official?.[1];
    const names = ["texture", "texture_quality", "pbr"];
    if (series === "v3.1") names.push("geometry_quality", ...(official ? ["smart_low_poly"] : []));
    if (tripo?.[1] && series !== "p1") names.push("quad");
    return names;
}

export function modelPriceSpecLabel(selector: Record<string, string>) {
    const operation = MODEL_GENERATION_OPERATIONS.find((item) => item.value === selector.operation);
    const options = Object.keys(MODEL_PRICE_OPTIONS)
        .filter((name) => selector[name] && selector[name] !== "*")
        .map((name) => `${modelParameterLabel(name)}：${modelParameterValueLabel(name, selector[name])}`);
    return [operation?.label, ...options].filter(Boolean).join(" / ");
}

// 上游型号可能由所选价格档覆盖。默认值和最终计价统一由后端按实际线路确定。
export function hasModelSpecPricing(tiers: ModelPriceTier[] = []) {
    return tiers.some((tier) => Object.keys(tier.selector || {}).some((name) => Object.hasOwn(MODEL_PRICE_OPTIONS, name)));
}

export function modelPriceOptions(config: AiConfig, defaults?: Record<string, unknown>) {
    const parameters = { ...defaults, ...modelParameterValues(config) };
    return Object.fromEntries(
        Object.keys(MODEL_PRICE_OPTIONS)
            .filter((name) => parameters[name] != null && parameters[name] !== "" && !(parameters.texture === false && (name === "pbr" || name === "texture_quality")))
            .map((name) => [name, parameters[name]]),
    );
}

type ModelCreditCost = {
    model: string;
    pricePolicy?: "channel" | "unified";
    billingMode: ModelPriceTier["billingMode"];
    unitPriceMicrocredits: number;
    promptOptimizationPriceMicrocredits?: number;
    logicalPriceTiers?: ModelPriceTier[];
};

export function requestCreditCost(options: { channelMode: string; modelCosts?: ModelCreditCost[]; model: string; count?: string | number; seconds?: string | number; capability?: ModelCapability; config?: AiConfig; requirements?: ModelRequirements }) {
    if (options.channelMode !== "remote") return null;
    const cost = options.modelCosts?.find((item) => item.model === options.model) || null;
    if (!cost) return null;
    const promptOptimizationEnabled =
        options.capability === "video" && options.config ? modelRequestOptions(requestPricingConfig(options.config, options.config.model || options.config.videoModel, "video", options.requirements), "video").videoPromptOptimization === true : false;
    const optimizationFee = (price: number | undefined) => (promptOptimizationEnabled ? (price || 0) / 1_000_000 : 0);
    if (cost.pricePolicy === "channel") {
        if (!options.config) return null;
        if (options.capability === "model" && hasModelSpecPricing(cost.logicalPriceTiers)) return null;
        const tiers = priceTiersForCurrentSelection(cost.logicalPriceTiers || [], options.capability, options.config, options.requirements);
        if (!tiers.length) return null;
        const first = tiers[0];
        if (!first || (first.billingMode !== "fixed_request" && first.billingMode !== "per_second")) return null;
        // 分时按次价格由服务端报价，不能把目录基础价当作本次实际价格。
        if (hasFixedRequestTimePricing(tiers)) return null;
        // 同一精确规格可能来自多个逻辑路由；只有价格一致时才可在客户端安全展示。
        if (
            tiers.some(
                (tier) => tier.billingMode !== first.billingMode || tier.unitPriceMicrocredits !== first.unitPriceMicrocredits || optimizationFee(tier.promptOptimizationPriceMicrocredits) !== optimizationFee(first.promptOptimizationPriceMicrocredits),
            )
        )
            return null;
        return creditAmount(first.billingMode, first.unitPriceMicrocredits, options.count, options.seconds) + optimizationFee(first.promptOptimizationPriceMicrocredits);
    }
    // Token 订单由服务端按请求体预授权并在 usage 返回后结算，前端不展示无依据的固定价格。
    if (cost.billingMode !== "fixed_request" && cost.billingMode !== "per_second") return null;
    return creditAmount(cost.billingMode, cost.unitPriceMicrocredits, options.count, options.seconds) + optimizationFee(cost.promptOptimizationPriceMicrocredits);
}

export function priceTiersForCurrentSelection(tiers: ModelPriceTier[], capability: ModelCapability | undefined, config: AiConfig, requirements?: ModelRequirements) {
    const requested = priceSelectorForRequest(capability, config, requirements);
    let bestScore = -1;
    let matched: ModelPriceTier[] = [];
    for (const tier of tiers) {
        const selector = priceSelectorForTier(tier, capability === "audio" || Boolean(modelCapabilityConfigFor(config, config.model || config.imageModel).image?.parameters));
        const conditions = Object.entries(selector).filter(([, value]) => value && value !== "*");
        if (conditions.some(([key, value]) => requested[key] !== value)) continue;
        const score = conditions.length;
        if (score > bestScore) {
            bestScore = score;
            matched = [tier];
        } else if (score === bestScore) {
            matched.push(tier);
        }
    }
    return matched;
}

export function priceTierSummaryLabel(tiers: ModelPriceTier[], capability?: ModelCapability, compactTokenUnit = false) {
    if (tiers.some((tier) => tier.billingMode === "image_usage")) return "按图片输入张数及实际输出像素计费";
    const unitPrices = (billingMode: ModelPriceTier["billingMode"]) =>
        tiers
            .filter((tier) => tier.billingMode === billingMode)
            .flatMap((tier) => [tier.unitPriceMicrocredits, ...(billingMode === "fixed_request" ? (tier.tokenPriceRules || []).filter((rule) => rule.enabled).map((rule) => rule.unitPriceMicrocredits) : [])])
            .filter((value): value is number => typeof value === "number")
            .map((value) => value / 1_000_000)
            .filter((value) => Number.isFinite(value) && value >= 0);
    const fixedRequestValues = unitPrices("fixed_request");
    const perSecondValues = unitPrices("per_second");
    // 分时与上下文规则也计入输出价区间，用户看到的是可能被收取的全部输出单价。
    const tokenTiers = tiers.filter((tier) => tier.billingMode === "token");
    const tokenValues = tokenTiers
        .flatMap((tier) => [tier.outputTokenPriceMicrocredits, ...(tier.tokenPriceRules || []).filter((rule) => rule.enabled).map((rule) => rule.outputTokenPriceMicrocredits)])
        .map((value) => value / 1_000_000)
        .filter((value) => Number.isFinite(value) && value >= 0);
    const timeBased = tokenTiers.some((tier) => tier.tokenPriceRules?.some((rule) => rule.enabled));
    const fixedTimeBased = hasFixedRequestTimePricing(tiers);
    return (
        [
            fixedRequestValues.length ? `${formatPriceRange(fixedRequestValues, fixedTimeBased ? "积分/次" : "积分")}${fixedTimeBased ? " · 分时" : ""}` : "",
            perSecondValues.length ? formatPriceRange(perSecondValues, "积分/秒") : "",
            ...audioBillingOptions.map(({ value, unit }) => {
                const prices = unitPrices(value);
                return prices.length ? formatPriceRange(prices, "积分/" + unit) : "";
            }),
            tokenValues.length ? `${capability === "video" ? "" : "输出 "}${formatPriceRange(tokenValues, compactTokenUnit ? "/M Token" : capability === "video" ? "积分/百万视频 Token" : "积分/百万 Token")}${timeBased ? " · 分时" : ""}` : "",
        ]
            .filter(Boolean)
            .join(" · ") || "未配置"
    );
}

export function hasFixedRequestTimePricing(tiers: ModelPriceTier[] | undefined) {
    return tiers?.some((tier) => tier.billingMode === "fixed_request" && tier.tokenPriceRules?.some((rule) => rule.enabled)) ?? false;
}

const WEEKDAY_LABELS = ["", "一", "二", "三", "四", "五", "六", "日"];

/** 一条分时与上下文规则的用户可读说明，例如「周一至周五 00:30–08:30 · 输入 ≥ 32,000 Token：输入 1 / 输出 2 积分/百万 Token」。 */
export function tokenPriceRuleDescription(rule: NonNullable<ModelPriceTier["tokenPriceRules"]>[number], billingMode: ModelPriceTier["billingMode"] = "token") {
    const days = [...(rule.weekdays || [])].sort((a, b) => a - b);
    const contiguous = days.length > 2 && days.every((day, index) => index === 0 || day === days[index - 1] + 1);
    const dayLabel = days.length === 7 ? "每天" : contiguous ? `周${WEEKDAY_LABELS[days[0]]}至周${WEEKDAY_LABELS[days[days.length - 1]]}` : days.map((day) => `周${WEEKDAY_LABELS[day]}`).join("、");
    const format = (value: number) => value.toLocaleString("zh-CN");
    const context = rule.maxInputTokens > 0 ? `输入 ${format(rule.minInputTokens)}–${format(rule.maxInputTokens)} Token` : rule.minInputTokens > 0 ? `输入 ≥ ${format(rule.minInputTokens)} Token` : "";
    const price = (value: number) => (value / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 });
    if (billingMode === "fixed_request") return `${dayLabel} ${rule.start}–${rule.end}：${typeof rule.unitPriceMicrocredits === "number" ? price(rule.unitPriceMicrocredits) : "未配置"} 积分/次`;
    return `${[`${dayLabel} ${rule.start}–${rule.end}`, context].filter(Boolean).join(" · ")}：输入 ${price(rule.inputTokenPriceMicrocredits)} / 输出 ${price(rule.outputTokenPriceMicrocredits)} / 缓存读取 ${price(rule.cachedTokenPriceMicrocredits)} 积分/百万 Token`;
}

export function formatPriceRange(values: number[], suffix: string) {
    const unique = Array.from(new Set(values)).sort((left, right) => left - right);
    const format = (value: number) => value.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
    return unique.length === 1 ? `${format(unique[0])} ${suffix}` : `${format(unique[0])}-${format(unique[unique.length - 1])} ${suffix}`;
}

export function modelQuoteDescription(quote: LogicalModelQuote) {
    const amount = (quote.amountMicrocredits / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 });
    if (quote.billingMode === "image_usage") return `最多冻结 ${amount} 积分；输入 ${quote.imageUsage?.inputImages ?? 0} 张，最多输出 ${quote.imageUsage?.maxOutputImages ?? quote.quantity} 张（含底图）；完成后按实际输入张数及每张输出像素结算，退回差额`;
    const descriptions = [`${quote.estimated ? "预计" : "本次"}消耗 ${amount} 积分`];
    const audioUsage = audioUsageLabel(quote.billingMode, quote.quantity);
    if (audioUsage) descriptions.push(audioUsage);
    const breakdown = referenceVideoQuoteBreakdown(quote.referenceVideo);
    if (breakdown) descriptions.push(breakdown);
    const estimate = quote.videoTokenEstimate;
    if (estimate) {
        descriptions.push(`公式预估 ${estimate.formulaTokens.toLocaleString("zh-CN")} 视频 Token，平台额外预留 ${estimate.reservationMarginPercent}%（共 ${estimate.reservedTokens.toLocaleString("zh-CN")} Token）`);
        if (estimate.referenceDurationEstimated && !breakdown) descriptions.push("未知的参考视频时长按 15 秒估算");
        if (estimate.dimensionsEstimated) descriptions.push("实际画幅尚未确定，尺寸按当前参数估算");
    }
    if (quote.billingMode === "token")
        descriptions.push(estimate ? "预估金额并非费用上限，成功任务优先按有效的实际用量结算；未返回用量时按火山引擎公式结算，额外预留不计入公式结算，可能补扣或退回差额" : "预估金额并非费用上限，最终以成功任务返回的实际用量结算，可能补扣或退回差额");
    if (quote.timeBased) descriptions.push("按询价时的北京时间、星期与时段预估，实际价格在任务创建时锁定");
    return descriptions.join("；");
}

/**
 * 逻辑模型、视频、音频用量或规格档、3D 规格档和按次分时价格使用服务端报价；
 * 其余直连文本 / 图片模型沿用前端价格档展示。
 */
export function modelQuoteRequest(config: AiConfig, value: string, capability?: ModelCapability, requirements?: ModelRequirements): ModelQuoteRequest | undefined {
    if (!capability || !value) return undefined;
    const channel = resolveModelChannel(config, value);
    const cost = channel.modelCosts?.find((item) => item.model === modelOptionName(value));
    if (
        channel.scope === "system" &&
        cost &&
        !cost.logicalModelId &&
        capability !== "video" &&
        !(capability === "model" && hasModelSpecPricing(cost.logicalPriceTiers)) &&
        !(capability === "audio" && (audioBillingUnit(cost.billingMode) || cost.logicalPriceTiers?.some((tier) => audioBillingUnit(tier.billingMode) || Object.keys(tier.selector || {}).length > 0))) &&
        cost.billingMode !== "image_usage" &&
        !cost.logicalPriceTiers?.some((tier) => tier.billingMode === "image_usage") &&
        !hasFixedRequestTimePricing(cost.logicalPriceTiers)
    )
        return undefined;
    return systemModelQuoteRequest(config, value, capability, requirements);
}

/**
 * 任意系统模型（逻辑模型或直连渠道模型、任意能力）的服务端报价请求。
 * 必须先拿到服务端报价才允许提交的流程（例如电商 Agent 的分析与整套出图）用这个入口。
 */
export function systemModelQuoteRequest(config: AiConfig, value: string, capability?: ModelCapability, requirements?: ModelRequirements): ModelQuoteRequest | undefined {
    if (!capability || !value) return undefined;
    config = requestPricingConfig(config, value, capability, requirements);
    if (mediaSettingIssues(config, capability, value).length) return undefined;
    const channel = resolveModelChannel(config, value);
    if (channel.scope !== "system") return undefined;
    const cost = channel.modelCosts?.find((item) => item.model === modelOptionName(value));
    if (!cost) return undefined;
    const input = requirements?.input;
    const intent: ModelRequestIntent = {
        capability,
        operation: capability === "image" ? imagePriceOperation(requirements) : capability === "video" && input ? resolveVideoOperation(input, requirements?.videoOperation) : requirements?.operation || requirements?.videoOperation,
        inputs: {
            image: (input?.imageCount || 0) + (input?.characterCount || 0),
            video: input?.videoCount || 0,
            audio: input?.audioCount || 0,
        },
        options:
            capability === "model"
                ? {}
                : {
                      ...(capability === "image" || capability === "video" ? {} : requirements?.options || {}),
                      ...modelRequestOptions(config, capability),
                      ...(capability === "image" ? { count: 1 } : {}),
                      ...(capability === "image" && requirements?.options?.layerCount !== undefined ? { layerCount: Number(requirements.options.layerCount) } : {}),
                  },
    };
    if (capability === "model") {
        intent.operation = requirements?.operation || config.modelOperation || "text_to_model";
        try {
            intent.options = modelPriceOptions(config, cost.defaultOptions);
        } catch {
            return undefined;
        }
    }
    const durations = referenceVideoQuoteDurations(input);
    if (capability === "video" && durations) intent.referenceVideoDurationsMs = durations;
    if (capability === "audio") {
        if (audioCapabilityForConfig(config, value)) {
            try {
                intent.audioParameters = audioParameterValuesForConfig(config, value);
            } catch {
                return undefined;
            }
            intent.options = {};
        }
        if ([cost.billingMode, ...(cost.logicalPriceTiers || []).map((tier) => tier.billingMode)].some((mode) => mode === "per_kchar" || mode === "per_kchar_han")) {
            intent.prompt = requirements?.prompt?.trim();
        }
        const times = input?.audioDurationsMs;
        if (times?.length && times.length === input?.audioCount && times.every((ms) => Number.isSafeInteger(ms) && ms > 0)) intent.referenceAudioDurationsMs = times;
    }
    return cost.logicalModelId ? { logicalModelID: cost.logicalModelId, intent } : { channelId: channel.id, modelKey: modelOptionName(value), intent };
}

// The local price label and the signed quote use the same adapted request.
function requestPricingConfig(config: AiConfig, value: string, capability: ModelCapability, requirements?: ModelRequirements) {
    const requestedOptions = Object.fromEntries(
        Object.entries(requirements?.options || {})
            .filter(([key, item]) => ["size", "quality", "imageResolution", "count", "videoSeconds", "vquality", "videoGenerateAudio", "videoWatermark", "videoPromptOptimization", "transparentBackground"].includes(key) && item !== undefined)
            .map(([key, item]) => [key, String(item)]),
    );
    if (capability === "image" && requirements?.options) {
        try {
            const extensions = JSON.parse(config.imageParameters || "{}");
            if (extensions && typeof extensions === "object" && !Array.isArray(extensions)) config = { ...config, imageParameters: JSON.stringify({ ...extensions, ...requirements.options }) };
        } catch {
            // Preserve corrupt state for the shared validation below.
        }
    }
    return resolvedMediaConfig({ ...config, ...requestedOptions, ...(requirements?.imageSize ? { size: requirements.imageSize } : {}), ...(requirements?.videoSeconds ? { videoSeconds: requirements.videoSeconds } : {}) }, capability, value);
}

// 只有全部参考视频时长都已知时才提交给报价接口；任一未知时交给后端按上限预估并标明。
function referenceVideoQuoteDurations(input: ModelRequirements["input"]) {
    const durations = input?.videoDurationsMs;
    if (!input?.videoCount || durations?.length !== input.videoCount) return undefined;
    return durations.every((value) => Number.isSafeInteger(value) && value > 0 && value <= 3_600_000) ? durations : undefined;
}

function formatSeconds(value: number) {
    return value.toLocaleString("zh-CN", { maximumFractionDigits: 1 });
}

/** 报价构成，例如“生成 5 秒 + 参考视频 8 秒（参考视频另计费）”。 */
export function referenceVideoQuoteBreakdown(reference: LogicalModelQuote["referenceVideo"]) {
    if (!reference || reference.count <= 0) return "";
    const seconds = reference.billedSeconds > 0 ? reference.billedSeconds : reference.referenceSeconds;
    const referenceText = seconds > 0 ? `参考视频 ${formatSeconds(seconds)} 秒` : `参考视频 ${reference.count} 个`;
    const status = reference.billed ? (reference.estimated ? "参考视频另计费，时长未知按 15 秒预估" : "参考视频另计费") : "参考视频不计费";
    return `生成 ${formatSeconds(reference.generatedSeconds)} 秒 + ${referenceText}（${status}）`;
}

function creditAmount(billingMode: "fixed_request" | "per_second", unitPriceMicrocredits: number, count?: string | number, seconds?: string | number) {
    const quantity = billingMode === "per_second" ? Math.max(1, Math.floor(Math.abs(Number(seconds)) || 1)) : Math.max(1, Math.floor(Math.abs(Number(count)) || 1));
    return (unitPriceMicrocredits / 1_000_000) * quantity;
}

function priceSelectorForRequest(capability: ModelCapability | undefined, config: AiConfig, requirements?: ModelRequirements) {
    const requested: Record<string, string> = {};
    if (capability === "model") {
        requested.operation = requirements?.operation || config.modelOperation || "text_to_model";
        try {
            for (const [name, value] of Object.entries(modelPriceOptions(config))) requested[name] = String(value);
        } catch {
            // 输入错误由参数面板显示。
        }
        return requested;
    }
    if (capability === "audio") {
        const model = config.model || config.audioModel;
        const audio = audioCapabilityForConfig(config, model);
        if (!audio) return requested;
        if (audio.references.maxVideos) requested.hasReferenceVideo = String(Boolean(requirements?.input?.videoCount));
        try {
            const values = audioParameterValuesForConfig(config, model, false);
            for (const field of audio.parameters || []) {
                if (field.pricing && values[field.name] !== undefined) requested[field.name] = String(values[field.name]);
            }
        } catch {
            // 参数编辑器负责提示尚未填完的 JSON。
        }
        return requested;
    }
    if (capability) config = requestPricingConfig(config, config.model || (capability === "image" ? config.imageModel : config.videoModel), capability, requirements);
    if (capability === "video") {
        const input = requirements?.input;
        if (input) {
            const imageCount = (input.imageCount || 0) + (input.characterCount || 0);
            requested.operation = input.videoCount > 0 ? "video_to_video" : imageCount > 0 ? "image_to_video" : resolveVideoOperation(input, requirements?.videoOperation);
            if (imageCount > 0) requested.imageCount = String(imageCount);
        } else if (requirements?.videoOperation) requested.operation = requirements.videoOperation;
        const options = modelRequestOptions(config, "video");
        const resolution = normalizeTierResolution(String(options.vquality ?? ""));
        if (resolution !== "*") requested.vquality = resolution;
        const seconds = Math.max(0, Math.floor(Number(options.videoSeconds) || 0));
        if (seconds > 0) requested.videoSeconds = String(seconds);
        if (options.videoGenerateAudio === true || options.videoGenerateAudio === "true") requested.videoGenerateAudio = "true";
        if (options.videoGenerateAudio === false || options.videoGenerateAudio === "false") requested.videoGenerateAudio = "false";
    }
    if (capability === "image") {
        requested.operation = imagePriceOperation(requirements);
        const options = modelRequestOptions(config, "image");
        const profile = modelCapabilityConfigFor(config, config.model || config.imageModel)?.image;
        if (profile?.parameters) {
            for (const field of profile.parameters) {
                if (field.enabled !== false && field.pricing && options[field.name] !== undefined) requested[field.name] = String(options[field.name]);
            }
            return requested;
        }
        const imageQuality = String(options.quality ?? "")
            .trim()
            .toLowerCase();
        const imageSize = String(options.size ?? "").trim();
        Object.assign(requested, imagePriceSelector(imageQuality, imageSize, modelCapabilityConfigFor(config, config.model || config.imageModel)?.image));
    }
    return requested;
}

function imagePriceOperation(requirements?: ModelRequirements) {
    if (requirements?.operation === "layered_generation" || requirements?.operation === "layer_decomposition") return requirements.operation;
    const input = requirements?.input;
    return (input?.imageCount || 0) + (input?.characterCount || 0) > 0 ? "image_to_image" : "text_to_image";
}

function priceSelectorForTier(tier: ModelPriceTier, declaredParameters = false) {
    const selector = normalizeImagePriceSelector({ ...(tier.selector || {}) }, declaredParameters);
    if (!Object.keys(selector).length) {
        const resolution = normalizeTierResolution(tier.resolution);
        if (resolution !== "*") selector.vquality = resolution;
        if (tier.videoSeconds > 0) selector.videoSeconds = String(tier.videoSeconds);
    }
    return selector;
}

export function normalizeTierResolution(value: string) {
    const raw = String(value || "").trim();
    if (!raw || raw === "*") return "*";
    return videoResolutionComparisonKey(raw);
}
