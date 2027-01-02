import { describe, expect, test } from "bun:test";
import { checkSegmentPrice, fittingAudioTier, measuredAudioClock, pricingLimit, requireDisplayedPrice, segmentPrice, summarizePrice } from "@/pages/digital-human/pricing";

function price(index: number, durationMs: number, decodedMs: number) {
    const audio = { durationMs, sampleRate: 16000, totalSamples: decodedMs * 16, fingerprint: "original", silent: false };
    const clock = measuredAudioClock(audio, "配音");
    const quantity = fittingAudioTier(clock.ms, [5, 10, 15])!;
    return segmentPrice(
        index,
        { modelKey: "local", intent: { capability: "video", referenceAudioDurationsMs: [clock.ms] } },
        { amountMicrocredits: quantity * 1_000_000, billingMode: "per_second", quantity },
        { requestedSeconds: String(quantity), fingerprint: clock.fingerprint },
    );
}

describe("数字人逐段报价", () => {
    test("4999ms 与 5010ms 跨档时，以解码值为准；显示后再变档必须重新确认", () => {
        const long = price(0, 4999, 5010);
        expect(long.quantity).toBe(10);
        expect(long.request.intent.referenceAudioDurationsMs).toEqual([5010]);
        expect(price(0, 5010, 4999).quantity).toBe(5);
        expect(() => checkSegmentPrice(long, price(0, 4999, 4999))).toThrow();
        expect(() => checkSegmentPrice(long, price(0, 5010, 5010))).not.toThrow();
    });
    test("无声、采样数异常、未核价或仅显示起步价时禁止提交", () => {
        const audio = { sampleRate: 16000, totalSamples: 16000, silent: true, fingerprint: "a" };
        expect(() => measuredAudioClock(audio, "配音")).toThrow();
        expect(() => measuredAudioClock({ ...audio, silent: false, sampleRate: 0 }, "配音")).toThrow();
        expect(() => requireDisplayedPrice({ amountCredits: null, unitLabel: "积分" }, [0])).toThrow();
        expect(() => requireDisplayedPrice(summarizePrice([price(0, 5000, 5000)], false, "积分/段起"), [0])).toThrow();
    });
    test("逐段比较，整批总额相同也不能换单、换角色素材或错用重试价格", () => {
        const first = price(0, 5000, 5000),
            second = price(2, 6000, 6000);
        const batch = summarizePrice([first, second], false);
        expect(batch.amountCredits).toBe(15);
        expect(() => requireDisplayedPrice(batch, [2])).toThrow();
        expect(() => requireDisplayedPrice(batch, [2, 0])).toThrow();
        expect(requireDisplayedPrice(summarizePrice([second], false), [2])).toEqual([second]);
        for (const patch of [{ quoteAmount: first.quoteAmount + 1 }, { index: 1 }, { quantity: 6 }, { billingMode: "fixed_request" }, { fingerprint: "another" }, { request: second.request }])
            expect(() => checkSegmentPrice(first, { ...first, ...patch })).toThrow();
        expect(() => checkSegmentPrice(first, price(0, 5000, 6000))).toThrow();
    });
    test("按秒配音只校验费率，视频明确限制本次金额并保留零积分", () => {
        const line = price(0, 5000, 5000);
        expect(pricingLimit(line, true)).toEqual({ metadata: { digitalHumanRateMicrocredits: 5_000_000, digitalHumanRateSeconds: 5 } });
        expect(pricingLimit(line, false)).toEqual({ maxChargeMicrocredits: 5_000_000, metadata: { digitalHumanBillingMode: "per_second", digitalHumanQuantity: 5 } });
        expect(pricingLimit({ ...line, quoteAmount: 0 }, false).maxChargeMicrocredits).toBe(0);
        expect(() => segmentPrice(0, line.request, { amountMicrocredits: 0, billingMode: "per_second", quantity: 0 })).toThrow();
    });
});
