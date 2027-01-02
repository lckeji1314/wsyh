import { App } from "antd";
import { useCallback, useEffect, useRef } from "react";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { modelCompatibilityError, modelRequestOptions } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { quoteModel } from "@/services/api/logical-models";
import { modelDisplayName, type AiConfig } from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";

export function useCanvasEditQuote(dialogKey: string, nodes: { current: CanvasNodeData[] }) {
    const { message, modal } = App.useApp();
    const pending = useRef<AbortController | null>(null);
    useEffect(
        () => () => {
            pending.current?.abort();
            pending.current = null;
        },
        [dialogKey],
    );
    return useCallback(
        async (node: CanvasNodeData, config: AiConfig, capability: "text" | "image", imageCount: number, count = 1) => {
            if (pending.current) return false;
            const controller = new AbortController();
            pending.current = controller;
            try {
                const session = captureUserSession();
                const signal = AbortSignal.any([controller.signal, session.signal]);
                const check = () => {
                    signal.throwIfAborted();
                    assertCurrentUserSession(session);
                    const meta = nodes.current.find((item) => item.id === node.id)?.metadata;
                    if (!meta || meta.locked || meta.fileUpload || meta.status === "loading" || meta.status === "error" || (node.metadata?.storageKey ? meta.storageKey !== node.metadata.storageKey : meta.content !== node.metadata?.content))
                        throw new Error("原图已变化，请重新打开编辑工具");
                };
                check();
                const model = config.model;
                const request = { capability, input: { textCount: 1, imageCount, referenceImageCount: imageCount, videoCount: 0, audioCount: 0, characterCount: 0 }, options: modelRequestOptions(config, capability) };
                const issue = modelCompatibilityError(config, model, request);
                if (issue) throw new Error(issue);
                const price = systemModelQuoteRequest(config, model, capability, request);
                if (!price) throw new Error("当前模型无法提供报价，请选择支持报价的系统模型");
                const { quote } = await quoteModel(price, signal);
                check();
                const total = quote.amountMicrocredits * count;
                if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(count) || count < 1) throw new Error("未收到有效报价");
                const dialog = modal.confirm({
                    title: capability === "text" ? "确认 AI 识别文字" : "确认编辑图片",
                    content: modelDisplayName(config, model) + " · " + imageCount + " 张参考图 · " + count + " 次，预计 " + (total / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 }) + " 积分。按实际用量结算。",
                    okText: "确认并提交",
                    cancelText: "取消",
                });
                signal.addEventListener("abort", () => dialog.destroy(), { once: true });
                if (!(await dialog)) return false;
                check();
                const actual = (await quoteModel(price, signal)).quote;
                check();
                if (actual.amountMicrocredits !== quote.amountMicrocredits || actual.billingMode !== quote.billingMode) throw new Error("报价已变化，请重新确认");
                return true;
            } catch (e) {
                if (!controller.signal.aborted) message.error(e instanceof Error ? e.message : "核价失败，请重试");
                return false;
            } finally {
                if (pending.current === controller) pending.current = null;
                controller.abort();
            }
        },
        [modal, message, nodes],
    );
}
