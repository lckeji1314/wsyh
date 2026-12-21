import { useEffect, useState } from "react";
import { quoteModel, type LogicalModelQuote, type ModelQuoteRequest } from "@/services/api/logical-models";
import { useUserStore } from "@/stores/use-user-store";

// 仅展示当前账号、当前输入对应的价格。音频报价含可编辑正文，停止输入后再请求。
export function useModelQuote(request: ModelQuoteRequest | undefined, enabled: boolean) {
    const userId = useUserStore((state) => state.user?.id);
    const key = enabled && userId && request ? JSON.stringify([userId, request]) : "";
    const [result, setResult] = useState<{ key: string; quote: LogicalModelQuote }>();
    useEffect(() => {
        if (!key || !request) return;
        const controller = new AbortController();
        const run = () => {
            quoteModel(request, controller.signal)
                .then(({ quote }) => {
                    if (!controller.signal.aborted) setResult({ key, quote });
                })
                .catch(() => {
                    if (!controller.signal.aborted) setResult(undefined);
                });
        };
        const timer = request.intent.capability === "audio" ? window.setTimeout(run, 250) : undefined;
        if (timer === undefined) run();
        return () => {
            window.clearTimeout(timer);
            controller.abort();
        };
        // 报价依据请求内容，不随每次渲染时新建的对象重复发起。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);
    return key && result?.key === key ? result.quote : undefined;
}
