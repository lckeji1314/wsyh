import type { LogicalModelQuote, ModelQuoteRequest } from "@/services/api/logical-models";
import type { NarrationAnalysis } from "@/lib/digital-human/narration-plan";

// 档位以解码后每声道的采样数确定，绝不采用容器元数据或浏览器估计。
export function measuredAudioClock(analysis: Pick<NarrationAnalysis, "totalSamples" | "sampleRate" | "silent" | "fingerprint">, label: string) {
    const { totalSamples, sampleRate, fingerprint } = analysis;
    if (analysis.silent !== false) throw new Error(label + "未检测到有效声音，请更换配音");
    if (!fingerprint || !Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(totalSamples * 1000) || !Number.isSafeInteger(totalSamples) || totalSamples <= 0) throw new Error(label + "无法核实完整时长，请重新上传");
    return { ms: Math.ceil((totalSamples * 1000) / sampleRate), fingerprint };
}

export function fittingAudioTier(ms: number, sortedSeconds: number[]) {
    return sortedSeconds.find((s) => s * 1000 >= ms);
}

export type SegmentPrice = {
    index: number;
    requestedSeconds?: string;
    fingerprint?: string;
    request: ModelQuoteRequest;
    quoteAmount: number;
    billingMode: string;
    quantity: number;
};

export type BatchPriceEstimate = {
    amountCredits: number | null;
    unitLabel: string;
    note?: string;
    lines?: SegmentPrice[];
};

export function segmentPrice(index: number, request: ModelQuoteRequest, quote: Pick<LogicalModelQuote, "amountMicrocredits" | "billingMode" | "quantity">, drive?: { requestedSeconds?: string; fingerprint: string }): SegmentPrice {
    const { amountMicrocredits: quoteAmount, billingMode, quantity } = quote;
    if (!Number.isSafeInteger(quoteAmount) || quoteAmount < 0 || !billingMode || !Number.isSafeInteger(quantity) || quantity < 0 || (billingMode === "per_second" && !quantity)) throw new Error("第 " + (index + 1) + " 段没有有效报价");
    return { index, request, requestedSeconds: drive?.requestedSeconds, fingerprint: drive?.fingerprint, quoteAmount, billingMode, quantity };
}

// 批量试算也要逐项核对。两段一涨一跌时整批总额可能不变，不能据此替用户同意新报价。
export function requireDisplayedPrice(visible: BatchPriceEstimate, indices: number[]) {
    const lines = visible?.lines;
    if (visible?.amountCredits == null || !indices.length || !lines || lines.length !== indices.length || indices.some((index, i) => lines[i]?.index !== index)) throw new Error("请等待本次片段的积分试算完成");
    return lines;
}

export function checkSegmentPrice(previous: SegmentPrice, current: SegmentPrice) {
    if (
        previous.index !== current.index ||
        previous.quoteAmount !== current.quoteAmount ||
        previous.billingMode !== current.billingMode ||
        previous.quantity !== current.quantity ||
        previous.requestedSeconds !== current.requestedSeconds ||
        previous.fingerprint !== current.fingerprint ||
        JSON.stringify(previous.request) !== JSON.stringify(current.request)
    ) {
        throw new Error("第 " + (current.index + 1) + " 段素材、档位或报价已变化，已停止提交。请核对更新的价格后重新点击生成。");
    }
}

export function pricingLimit(line: SegmentPrice, audio: boolean) {
    // 按实长结算的 TTS 传递试算费率分子和分母，防止将一秒的预估金额当作成品总价。
    return audio && line.billingMode === "per_second"
        ? { metadata: { digitalHumanRateMicrocredits: line.quoteAmount, digitalHumanRateSeconds: line.quantity } }
        : { maxChargeMicrocredits: line.quoteAmount, metadata: { digitalHumanBillingMode: line.billingMode, digitalHumanQuantity: line.quantity } };
}

export function summarizePrice(lines: SegmentPrice[], audio: boolean, previewUnit?: string): BatchPriceEstimate {
    let amount = 0;
    const rates = new Set<number>();
    for (const line of lines) {
        if (audio && line.billingMode === "per_second") rates.add(line.quoteAmount / line.quantity / 1_000_000);
        else amount += line.quoteAmount;
        if (!Number.isSafeInteger(amount)) throw new Error("整批报价超出可计算范围");
    }
    const approval = previewUnit ? undefined : lines;
    if (rates.size) {
        const [first, ...rest] = [...rates];
        const note = [rest.length ? "其他单价 " + rest.join(" / ") + " 积分/秒" : "", amount ? "另计 " + amount / 1_000_000 + " 积分" : "", "按实际时长结算"].filter(Boolean).join("，");
        return { amountCredits: first, unitLabel: "积分/秒", note, lines: approval };
    }
    const seconds = lines[0]?.requestedSeconds;
    return { amountCredits: amount / 1_000_000, unitLabel: previewUnit || "积分", note: lines.length > 1 ? "共 " + lines.length + " 段" : seconds ? seconds + " 秒档" : undefined, lines: approval };
}
