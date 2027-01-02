import { useEffect, useRef, useState } from "react";
import { captureUserSession } from "@/lib/user-scope";
import type { AiConfig } from "@/stores/use-config-store";
import { estimateBatchPrice, type PerformanceData, type Production } from "./production";
import { summarizePrice, type BatchPriceEstimate } from "./pricing";

export type PriceDisplay = { price: BatchPriceEstimate; refresh: () => void };
export type GeneratePerformance = (data: PerformanceData, indices: number[], displayed: PriceDisplay, current?: Production) => void;
const unavailable: BatchPriceEstimate = { amountCredits: null, unitLabel: "积分" };

// 报价和获取它的参数一起保留，防止切换档案、模型或镜头后短暂显示并提交上一次价格。
export function useBatchPrice(config: AiConfig, data: PerformanceData, indices: number[], enabled: boolean) {
    const [revision, setRevision] = useState(0);
    const [result, setResult] = useState<{ config: AiConfig; key: string; price: BatchPriceEstimate; signal: AbortSignal }>();
    const input = useRef({ data, indices });
    input.current = { data, indices };
    const key = JSON.stringify([revision, data, indices]);
    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            void (async () => {
                const { data, indices } = input.current;
                try {
                    const session = captureUserSession();
                    const signal = AbortSignal.any([session.signal, controller.signal]);
                    const price = await estimateBatchPrice(config, data, indices, signal);
                    if (!signal.aborted) setResult({ key, config, price, signal });
                } catch (error) {
                    if (!controller.signal.aborted) setResult({ key, config, price: { ...unavailable, note: indices.length && error instanceof Error ? error.message : undefined }, signal: controller.signal });
                }
            })();
        }, 180);
        return () => {
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [config, enabled, key]);
    const current = enabled && result?.key === key && result.config === config && !result.signal.aborted ? result.price : undefined;
    const refresh = () => setRevision((value) => value + 1);
    const price = current ?? unavailable;
    const display = price.lines?.length && price.amountCredits !== null ? { price, refresh } : undefined;
    function single(index: number) {
        const line = display?.price.lines?.find((x) => x.index === index);
        return line ? { price: summarizePrice([line], data.format === "audio"), refresh } : undefined;
    }
    return { price, display, single, refresh, quoting: enabled && !current };
}

export function priceText(display?: PriceDisplay) {
    if (!display) return "";
    const { amountCredits, unitLabel, note } = display.price;
    return [amountCredits + " " + unitLabel, note].filter(Boolean).join(" · ");
}
