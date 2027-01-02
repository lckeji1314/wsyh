import { http } from "./request";

export type CommerceSpecSource = {
    resourceId: string;
    projectId?: string;
    taskId?: string;
    roundId?: string;
    imageId?: string;
    outputIndex?: number;
    deliverableId?: string;
    selectionRevision?: number;
    sourceResourceId?: string;
    groupId?: string;
    name?: string;
    productCode?: string;
    skuCode?: string;
    language?: string;
};

export type CommerceSpec = {
    platform: string;
    kind: string;
    width: number;
    height: number;
    format: "jpg" | "png";
    fit: "pad" | "crop" | "convert";
    allowUpscale?: boolean;
    maxBytes: number;
    background: string;
    white?: boolean;
    minSide?: number;
    maxSide?: number;
    square?: boolean;
};

export type CommerceSpecRequest = {
    batchId?: string;
    approvedOnly?: boolean;
    itemIds?: string[];
    items?: CommerceSpecSource[];
    specs: CommerceSpec[];
    includeOriginal: boolean;
};

export type CommerceSpecCheck = {
    listingId?: string;
    resourceId: string;
    groupId: string;
    name: string;
    platform: string;
    kind: string;
    width: number;
    height: number;
    bytes: number;
    format: string;
    transparent: boolean;
    warning?: string;
    sourceWidth: number;
    sourceHeight: number;
    sourceBytes: number;
    sourceFormat: string;
    sourceTransparent: boolean;
};

export type CommerceSpecPart = {
    part: number;
    files: number;
    bytes: number;
    version: string;
    entries: string[];
};

export type CommerceSpecPreview = {
    parts: CommerceSpecPart[];
    skipped: { itemId: string; name: string; reason: string }[];
    checks: CommerceSpecCheck[];
};

export async function previewCommerceSpecs(request: CommerceSpecRequest, signal: AbortSignal): Promise<CommerceSpecPreview> {
    if (request.batchId ? request.itemIds?.length === 0 : !request.items?.length) throw new Error("请选择需要交付的商品图片");
    const result = await http.post<CommerceSpecPreview>("/ecommerce/specs/preview", request, { signal, timeout: 0 });
    return { parts: result.parts ?? [], skipped: result.skipped ?? [], checks: result.checks ?? [] };
}

// The server verifies the snapshot and the ordered volume again before streaming the ZIP.
export function commerceSpecDownload(request: CommerceSpecRequest, part: CommerceSpecPart) {
    if (!part.version || !part.entries?.length || part.part < 1) throw new Error("分卷清单不完整，请重新核对");
    const fields: [string, string][] = [["request", JSON.stringify(request)], ["part", String(part.part)], ["version", part.version], ...part.entries.map((id): [string, string] => ["entry", id])];
    return { endpoint: "/ecommerce/specs/download", fields };
}
