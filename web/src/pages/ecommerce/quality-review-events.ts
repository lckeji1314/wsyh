import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getActiveUserScope } from "@/lib/user-scope";
import { requestCommerceQuality, type QualityTarget, type QualityView } from "@/services/api/ecommerce-quality";

export const qualityQueryKey = (scope: string, projectId: string, target: QualityTarget, revision?: number, assetId?: string) => ["ecommerce-quality", scope, projectId, target, revision, assetId] as const;

// A delayed read from the gallery must not replace a newer submission or human decision.
export function useQualityPublisher(revision?: number) {
    const client = useQueryClient();
    const scope = getActiveUserScope();
    return useCallback(
        (projectId: string, target: QualityTarget, view: QualityView, assetId?: string) => {
            if (getActiveUserScope() !== scope) return;
            const queryKey = qualityQueryKey(scope, projectId, target, revision, assetId);
            if (!assetId) {
                void client.invalidateQueries({ queryKey: queryKey.slice(0, -1) });
                return;
            }
            void client.cancelQueries({ queryKey, exact: true }, { silent: true });
            client.setQueryData(queryKey, view);
        },
        [client, revision, scope],
    );
}

// Only visible cards enter the queue. Interactive submissions never wait behind gallery reads.
const waiting = new Set<() => void>();
let active = 0;

export async function readQualityStatus(scope: string, projectId: string, target: QualityTarget, signal: AbortSignal) {
    signal.throwIfAborted();
    if (active >= 2) {
        await new Promise<void>((resolve, reject) => {
            const cancel = () => {
                waiting.delete(start);
                reject(signal.reason);
            };
            const start = () => {
                waiting.delete(start);
                signal.removeEventListener("abort", cancel);
                resolve();
            };
            signal.addEventListener("abort", cancel, { once: true });
            waiting.add(start);
        });
    } else active++;
    try {
        signal.throwIfAborted();
        if (scope !== getActiveUserScope()) throw new DOMException("账号已切换", "AbortError");
        return await requestCommerceQuality(projectId, target, { action: "status" }, signal);
    } finally {
        const next = waiting.values().next().value;
        if (next) next();
        else active--;
    }
}
