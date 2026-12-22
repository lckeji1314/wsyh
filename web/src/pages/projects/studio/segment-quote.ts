// 剧情段视频的报价检查：与 ModelPicker「当前规格无报价」同一判断（priceTiersForCurrentSelection），
// 只是把规格换成本段实际发送的时长、分辨率、声音与参考图，而不是创作端的全局参数。
import { dramaChoiceKey, dramaChoiceToModel, dramaVideoResolutionValue } from "@/lib/drama/model-choice";
import { priceTiersForCurrentSelection, systemModelQuoteRequest } from "@/lib/model-pricing";
import type { ModelRequirements } from "@/lib/model-selection";
import type { DramaCast, DramaModelCatalog, DramaModelChoice, DramaModelOption, DramaSegment, DramaSegmentRequest, DramaSettings } from "@/services/api/drama";
import { quoteModel, type ModelQuoteRequest } from "@/services/api/logical-models";
import { videoResolutionComparisonKey } from "@/lib/video-generation-options";
import { modelOptionName, resolveModelChannel, type AiConfig } from "@/stores/use-config-store";

export const SEGMENT_NO_QUOTE_HINT = "当前规格无报价，请调整时长、分辨率或更换模型";
const PLAIN_RESOLUTION = /^\d+p$/;

/**
 * 本段视频的计价规格；规格还不完整（时长、生成方式、分辨率或声音未知）时返回 undefined，
 * 不在前端拦截，交给服务端准入。changed 表示本段换了模型：request 里的画面与声音参数是按原模型算的，改用新模型的目录信息。
 */
export function dramaSegmentVideoRequirements(request: DramaSegmentRequest, option: DramaModelOption | undefined, changed: boolean, videoResolution?: string): ModelRequirements | undefined {
    if (!request.operation || request.seconds <= 0) return undefined;
    const hasTail = Boolean(request.firstFrameResourceId || request.firstFramePending);
    // 换模型后，尾帧角色和请求模式由新协议决定。旧预演的模式不能拦截新模型。
    if (changed && hasTail) return undefined;
    // 换了模型时服务端会按新模型重新换算分辨率；用横竖标签（如 768p竖）表达画幅的模型前端算不准，不判定。
    const resolutions = option?.videoResolutions || [];
    if (changed && !(resolutions.length && resolutions.every((value) => PLAIN_RESOLUTION.test(videoResolutionComparisonKey(value))))) return undefined;
    // 新模型给不出作品分辨率时按模型默认提交，报价也用同一个默认档，不能用旧分辨率的价格档。
    const supported = dramaVideoResolutionValue(option, videoResolution);
    const resolution = changed ? supported || option?.defaultVideoResolution || "" : request.resolution || supported || option?.defaultVideoResolution || "";
    const generateAudio = changed ? option?.generateAudio : request.generateAudio;
    if (!resolution || generateAudio === undefined) return undefined;
    // 首帧与随请求发送的参考图都按图片输入计价，口径与服务端一致。
    const count = (!changed ? request.plannedImageCount : undefined) ?? request.references.filter((reference) => reference.sent).length;
    const imageCount = count + (hasTail ? 1 : 0);
    return {
        capability: "video",
        input: { textCount: 1, imageCount, videoCount: 0, audioCount: 0, characterCount: 0 },
        videoOperation: count && request.operation === "text_to_video" ? "reference_to_video" : request.operation,
        videoSeconds: String(request.seconds),
        options: { size: request.size || request.aspectRatio, vquality: resolution, videoGenerateAudio: generateAudio },
    };
}

/** 模型按渠道档位计价、配置了档位，但没有一档对得上本段规格时返回 true；没有报价信息或规格不完整时不判定。 */
export function dramaSegmentQuoteMissing(config: AiConfig, choice: DramaModelChoice, requirements: ModelRequirements | undefined) {
    if (!requirements) return false;
    const model = dramaChoiceToModel(config, "video", choice);
    if (!model) return false;
    const cost = resolveModelChannel(config, model).modelCosts?.find((item) => item.model === modelOptionName(model));
    const tiers = cost?.pricePolicy === "channel" ? cost.logicalPriceTiers || [] : [];
    if (!tiers.length) return false;
    return priceTiersForCurrentSelection(tiers, "video", config, requirements).length === 0;
}

/** 目录里与当前选择对应的视频模型选项。 */
export function dramaVideoOptionFor(options: DramaModelOption[] | undefined, choice: DramaModelChoice) {
    const key = dramaChoiceKey(choice);
    return key ? options?.find((option) => dramaChoiceKey(option.choice) === key) : undefined;
}

/** 恢复后按各段实际模型、时长和后端预计补图范围报价。同一张设定图只补一次。 */
export function historyMediaPlan(config: AiConfig, settings: DramaSettings, catalog: DramaModelCatalog | undefined, cast: DramaCast[], segments: DramaSegment[]) {
    const requests: (ModelQuoteRequest | undefined)[] = [];
    const images = new Set<string>();
    let references = 0;
    for (const segment of segments) {
        const { request } = segment;
        for (const id of request.pendingImageCastIds || []) images.add(id);
        const count = request.plannedImageCount ?? request.references.filter((ref) => ref.sent).length;
        references += count;
        const choice = dramaChoiceKey(segment.videoModel) ? segment.videoModel : settings.models.video;
        const spec = dramaSegmentVideoRequirements(request, dramaVideoOptionFor(catalog?.options.video, choice), false, settings.videoResolution);
        if (spec?.input) {
            spec.input.audioCount = request.audioReferences?.filter((ref) => ref.sent).length || 0;
        }
        requests.push(spec && systemModelQuoteRequest(config, dramaChoiceToModel(config, "video", choice), "video", spec));
    }
    const byId = new Map(cast.map((item) => [item.id, item]));
    for (const id of images) {
        const item = byId.get(id);
        if (!item) {
            requests.push(undefined);
            continue;
        }
        const override = settings.models[`${item.kind}Image` as const];
        const choice = dramaChoiceKey(override) ? override : settings.models.image;
        const { assets } = settings;
        const size = item.kind === "character" ? assets.characterRatio : "16:9";
        const chosen = item.kind === "character" ? assets.resolution : item.kind === "prop" ? assets.propResolution : assets.sceneResolution;
        const imageResolution = chosen || catalog?.options.image.find((opt) => dramaChoiceKey(opt.choice) === dramaChoiceKey(choice))?.defaultImageResolution;
        requests.push(
            systemModelQuoteRequest(config, dramaChoiceToModel(config, "image", choice), "image", {
                imageSize: size,
                input: { textCount: 1, imageCount: item.parentId ? 1 : 0, videoCount: 0, audioCount: 0, characterCount: 0 },
                options: { imageResolution, count: 1 },
            }),
        );
    }
    return { requests, references, newImages: images.size };
}

export async function historyMediaQuote(requests: (ModelQuoteRequest | undefined)[], signal: AbortSignal) {
    const bySpec = new Map<string, ReturnType<typeof quoteModel>>();
    let total = 0,
        missing = 0;
    for (const request of requests) {
        signal.throwIfAborted();
        if (!request) {
            missing++;
            continue;
        }
        const key = JSON.stringify(request);
        try {
            if (!bySpec.has(key)) bySpec.set(key, quoteModel(request, signal));
            const { quote } = await bySpec.get(key)!;
            if (Number.isSafeInteger(quote.amountMicrocredits) && quote.amountMicrocredits >= 0) total += quote.amountMicrocredits;
            else missing++;
        } catch {
            signal.throwIfAborted();
            missing++;
        }
    }
    return { total, missing };
}
