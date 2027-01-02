import { http } from "./request";

export type CommerceArchivePart = {
    part: number;
    files: number;
    bytes: number;
    version: string;
    itemIds: string[];
};

export type CommerceArchivePreview = {
    parts: CommerceArchivePart[];
    skipped: { itemId: string; name: string; reason: string }[];
};

function deliveryPath(batchId: string) {
    if (!batchId.trim()) throw new Error("请先选择生产批次");
    return "/ecommerce/batches/" + encodeURIComponent(batchId) + "/delivery";
}

export function previewCommerceArchive(batchId: string, approvedOnly: boolean, itemIds: string[] | undefined, signal: AbortSignal) {
    if (itemIds && !itemIds.length) throw new Error("请先勾选交付项");
    return http.post<CommerceArchivePreview>(deliveryPath(batchId) + "/preview", { itemIds, approvedOnly }, { signal, timeout: 120000 });
}

// The native attachment endpoint rechecks the exact selection and report revision before streaming.
export function commerceArchiveDownload(batchId: string, approvedOnly: boolean, part: CommerceArchivePart) {
    if (!part.version || !part.itemIds?.length || part.part < 1) throw new Error("分卷清单不完整，请重新核对");
    const fields: [string, string][] = [["version", part.version], ["part", String(part.part)], ["approvedOnly", String(approvedOnly)], ...part.itemIds.map((id): [string, string] => ["itemId", id])];
    return { endpoint: deliveryPath(batchId) + "/download", fields };
}
