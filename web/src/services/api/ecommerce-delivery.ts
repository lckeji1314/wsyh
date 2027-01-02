import { http } from "./request";

export type EcommerceDeliveryLayout = {
    copy: string;
    position: "top" | "bottom";
    font: "sans" | "serif";
    size: number;
    anchor?: { x: number; y: number; line: number };
};

export type EcommerceDeliveryTarget = { roundId: string; imageId: string; taskId: string; outputIndex: number };

export type EcommerceDeliverable = {
    roundId?: string;
    imageId?: string;
    outputIndex?: number;
    selectionRevision?: number;
    operationId?: string;
    id: string;
    projectId: string;
    taskId: string;
    sourceResourceId: string;
    resourceId: string;
    assetId: string;
    layout: EcommerceDeliveryLayout;
    version: number;
    adopted: boolean;
    createdAt: string;
};

type DeliverySelection = EcommerceDeliveryTarget & {
    expectedSelectionRevision: number;
    projectRevision?: number;
    expectedVersion: number;
    /** 原图以空字符串表示。采用历史成品不增加版本号，需同时校验当前选择。 */
    previousDeliverableId: string;
};

const deliveryPath = (projectId: string) => `/ecommerce/projects/${encodeURIComponent(projectId)}/deliverables`;

// A failed lookup must never become an empty selection and export the original by mistake.
export async function listEcommerceDeliverables(projectId: string, signal?: AbortSignal): Promise<EcommerceDeliverable[]> {
    const result: EcommerceDeliverable[] = [];
    let cursor = "";
    do {
        const suffix: string = cursor ? `?before=${encodeURIComponent(cursor)}` : "";
        const items: EcommerceDeliverable[] = await http.get<EcommerceDeliverable[]>(deliveryPath(projectId) + suffix, { signal });
        if (!Array.isArray(items)) throw new Error("商品成品列表格式错误，请刷新后重试");
        result.push(...items);
        const next: string = items.length === 100 ? (items.at(-1)?.id ?? "") : "";
        if (next && cursor && next >= cursor) throw new Error("商品成品列表已变化，请重新加载");
        cursor = next;
    } while (cursor);
    return result.sort((a, b) => b.version - a.version);
}

export function saveEcommerceDeliverable(projectId: string, request: DeliverySelection & { operationId: string } & Pick<EcommerceDeliverable, "sourceResourceId" | "resourceId" | "assetId" | "layout">, signal?: AbortSignal) {
    return http.post<EcommerceDeliverable>(deliveryPath(projectId), request, { signal });
}

export function adoptEcommerceDeliverable(projectId: string, request: DeliverySelection & { deliverableId: string; sourceResourceId?: string }, signal?: AbortSignal) {
    return http.post<EcommerceDeliverable | null>(`${deliveryPath(projectId)}/adopt`, request, { signal });
}

export type EcommerceDeliveryCheck = EcommerceDeliveryTarget & {
    deliverableId: string;
    expectedSelectionRevision: number;
    sourceResourceId: string;
};
export async function verifyEcommerceDeliverySelection(projectId: string, items: EcommerceDeliveryCheck[], signal?: AbortSignal): Promise<void> {
    if (!projectId.trim() || !items.length) throw new Error("请选择已保存的商品作品");
    const result = await http.post<{ valid: boolean }>(deliveryPath(projectId) + "/verify", { items }, { signal });
    if (result?.valid !== true) throw new Error("无法确认成品选择，请刷新后核对");
}
