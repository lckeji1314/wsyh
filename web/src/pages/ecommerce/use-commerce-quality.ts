import { QueryClient, QueryClientContext, useQueries } from "@tanstack/react-query";
import { useContext, useMemo } from "react";
import { getActiveUserScope } from "@/lib/user-scope";
import type { EcommercePlanImage } from "@/services/api/ecommerce";
import type { GenerationTask } from "@/services/api/task-center";
import { getRemoteAsset } from "@/services/api/user-data";
import { imageResultAsset } from "./flow";
import { commerceVersionTasks } from "./image-versions";
import { commerceSlotKey } from "./continuation";
import { commerceFileInfo, commerceInspectionRatio, inspectCommerceImageAsset } from "./quality";

type QualityOptions = {
    scope: string;
    projectId?: string;
    platform?: string;
    region?: string;
    images: EcommercePlanImage[];
    tasks: Record<string, GenerationTask>;
    enabled?: boolean;
    deliverableFor?: (image: EcommercePlanImage) => { assetId: string; id: string } | undefined;
};

type FileCheck = {
    status: "checking" | "unavailable" | "checked";
    issues: string[];
    expectedRatio?: string;
    retry?: () => void;
};

export type CommerceQualityLookup = (image: EcommercePlanImage, deliveryRatio?: string) => FileCheck | undefined;

// Archived rounds can contain many versions. Yield a slot to the next reader even after failure.
function createFileReader() {
    const waiting: Array<() => void> = [];
    let active = 0;
    return async (scope: string, assetId: string, signal: AbortSignal) => {
        if (active < 3) active++;
        else await new Promise<void>((resolve) => waiting.push(resolve));
        try {
            signal.throwIfAborted();
            if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
            const { asset } = await getRemoteAsset(assetId);
            signal.throwIfAborted();
            if (getActiveUserScope() !== scope || asset?.id !== assetId) throw new Error("无法确认作品素材");
            return commerceFileInfo(asset);
        } finally {
            const next = waiting.shift();
            if (next) next();
            else active--;
        }
    };
}

/** Cache only file metadata. Each lookup rechecks the selected version and delivery target.
 * Product, SKU and reference evidence belong to the separate, explicitly requested visual review.
 */
export function useCommerceQuality({ scope, projectId, platform, region, images, tasks, enabled = true, deliverableFor }: QualityOptions): CommerceQualityLookup {
    const inherited = useContext(QueryClientContext);
    const client = useMemo(() => inherited ?? new QueryClient(), [inherited]);
    const read = useMemo(createFileReader, []);
    const targets = new Map<string, number>();
    const files = new Map<string, { assetId: string; versionId?: string; index: number }>();
    if (enabled && scope && scope !== "guest" && projectId && scope === getActiveUserScope()) {
        for (const image of images)
            for (const id of commerceVersionTasks([image])) {
                const task = tasks[id];
                if (task?.status !== "succeeded" || (task.projectId && task.projectId !== projectId)) continue;
                const candidate = id === image.taskId ? image : { ...image, taskId: id };
                const version = deliverableFor?.(candidate);
                const assetId = version ? version.assetId : imageResultAsset(task);
                if (!assetId) continue;
                const key = JSON.stringify([assetId, version?.id]);
                const index = files.get(key)?.index ?? files.size;
                files.set(key, { assetId, versionId: version?.id, index });
                targets.set(commerceSlotKey(candidate), index);
            }
    }
    const results = useQueries(
        {
            queries: Array.from(files.values(), ({ assetId, versionId }) => ({
                queryKey: ["ecommerce-file-info", scope, projectId, assetId, versionId],
                queryFn: ({ signal }: { signal: AbortSignal }) => read(scope, assetId, signal),
                staleTime: Infinity,
                gcTime: 0,
                retry: false,
                refetchOnWindowFocus: false,
            })),
        },
        client,
    );
    return (image, deliveryRatio) => {
        if (!image.taskId) return;
        const index = targets.get(commerceSlotKey(image));
        if (index === undefined) return;
        const result = results[index];
        if (result.isError) return { status: "unavailable", issues: ["文件技术检查暂不可用"], retry: () => void result.refetch({ cancelRefetch: false }) };
        if (!result.isSuccess) return { status: "checking", issues: [] };
        const expectedRatio = commerceInspectionRatio(image.ratio, tasks[image.taskId].inputJson, deliveryRatio);
        const destination = image.sourceDraft ?? (image.roundId ? undefined : { platform: platform ?? "", region });
        const target = destination && { platform: destination.platform, region: destination.region, imageType: image.imageType };
        return { status: "checked", expectedRatio, issues: inspectCommerceImageAsset(result.data, expectedRatio, target) };
    };
}
