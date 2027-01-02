import type { EcommerceDeliverable } from "./ecommerce-delivery";
import { compactApiParams, http } from "./request";

// A completed turn identifies both the workspace and the branch. Neither is
// supplied independently by the client.
export type AgentMemoryScope = { runId: string; level: "canvas" | "project" };
export type AgentMemorySubject = "project" | "character" | "product" | "scene" | "shot";
export type AgentMemoryFacet = "appearance" | "clothing" | "hair" | "voice" | "packaging" | "material" | "layout" | "continuity" | "description" | "reference";
export type AgentMemorySource = {
    type: "manual" | "asset" | "shot" | "canvas" | "drama" | "previs" | "persona" | "ecommerce" | "remake";
    id?: string;
    subId?: string;
    variantId?: string;
    resourceId?: string;
    version?: string;
    timeMs?: number;
    outputIndex?: number;
    roundId?: string;
    taskId?: string;
    sourceResourceId?: string;
    deliverableId?: string;
    selectionRevision?: number;
    routeRun?: number;
    deliverableVersion?: number;
};

export type AgentVisionTarget = { shotIndex: number } | { startMs: number; endMs: number; anomalyId?: string };
export type AgentVisionCoverage = {
    durationMs: number;
    startMs: number;
    endMs: number;
    shotIndex?: number;
    anomalyId?: string;
    sampledTimesMs: number[];
    unverifiedRanges: { startMs: number; endMs: number }[];
};

// Match ecommerceQualityMedia.id. An arbitrary URL is never a resource ID.
export function commerceOutputResourceID(image?: { storageKey?: string; resourceId?: string }) {
    const id = image?.resourceId?.trim() ?? "";
    const storage = image?.storageKey?.startsWith("resource:") ? image.storageKey.slice("resource:".length) : undefined;
    if (id && storage !== undefined && storage !== id) throw new Error("商品图片与原图资源编号不一致，请核对输出。");
    const resource = storage?.trim() ?? id;
    if (/[/?#\\@]/.test(resource)) throw new Error("请选择已保存的商品图片资源。");
    return resource;
}

// Preserve the provider's zero-based index even when another output is not ready.
export function agentCommerceOutputs(slot: { projectId: string; roundId: string; imageId: string; taskId: string; skuId?: string }, resourceIds: string[], records: EcommerceDeliverable[]) {
    if (!slot.projectId || !slot.imageId || !slot.taskId || !resourceIds.length || records.some((r) => r.projectId !== slot.projectId)) throw new Error("商品图位或交付记录不完整，请重新选择。");
    const current = records.filter((r) => r.imageId === slot.imageId && r.taskId === slot.taskId && (r.roundId ?? "") === slot.roundId);
    if (current.some((r) => r.adopted && (r.outputIndex == null || !Number.isSafeInteger(r.outputIndex) || !resourceIds[r.outputIndex]))) throw new Error("已采用成品的输出序号无法核对，请重新选择。");
    return resourceIds.flatMap((sourceResourceId, outputIndex) => {
        if (!sourceResourceId) return [];
        const rows = current.filter((r) => r.outputIndex === outputIndex);
        const revision = rows.length ? rows[0].selectionRevision : 0;
        const chosen = rows.filter((r) => r.adopted);
        if (chosen.length > 1 || revision == null || !Number.isSafeInteger(revision) || revision < 0 || rows.some((r) => r.selectionRevision !== revision)) throw new Error("交付版本存在冲突，请重新读取成品。");
        const selected = chosen[0];
        if (selected && (selected.sourceResourceId !== sourceResourceId || !selected.id || !selected.resourceId || !Number.isSafeInteger(selected.version) || selected.version < 1)) {
            throw new Error("所选排版成品与原图或版本不一致。");
        }
        return [
            {
                type: "ecommerce" as const,
                id: slot.projectId,
                subId: slot.skuId || undefined,
                variantId: slot.imageId,
                roundId: slot.roundId,
                taskId: slot.taskId,
                outputIndex,
                sourceResourceId,
                resourceId: selected?.resourceId ?? sourceResourceId,
                deliverableId: selected?.id ?? "",
                selectionRevision: revision,
                deliverableVersion: selected?.version,
            },
        ];
    });
}

export type AgentMemoryRevision = {
    id: string;
    revision: number;
    action: string;
    value?: string;
    source?: AgentMemorySource;
    evidence: "user" | "metadata" | "observed" | "inferred";
    inference?: string;
    mediaKind?: string;
    durationMs?: number;
    coverage?: AgentVisionCoverage;
    adopted?: boolean;
    valid: boolean;
    createdAt: string;
};

export type AgentMemoryItem = {
    id: string;
    subjectKind: AgentMemorySubject;
    subjectId: string;
    facet: AgentMemoryFacet;
    revision: number;
    state: "active" | "candidate" | "invalid" | "deleted";
    confirmedRevisionId?: string;
    confirmed?: AgentMemoryRevision;
    latest?: AgentMemoryRevision;
};

export type AgentMemoryProposal = {
    action: "propose";
    id?: string;
    subjectKind: AgentMemorySubject;
    subjectId: string;
    facet: AgentMemoryFacet;
    value?: string;
    source: AgentMemorySource;
};

export type AgentMemoryChange = AgentMemoryScope & { expectedRevision: number; idempotencyKey: string } & (
        AgentMemoryProposal | { action: "confirm"; id: string; targetRevisionId: string } | { action: "inspect"; id: string; targetRevisionId: string; maxCredits: number; target?: AgentVisionTarget } | { action: "undo" | "delete"; id: string }
    );

const endpoint = "/agent/project-memories";

// Keep the original light-check identity unchanged. A different shot, interval
// or authorization cannot be replayed as part of the earlier request.
export function inspectionIdentity(input: Extract<AgentMemoryChange, { action: "inspect" }>) {
    const { target } = input;
    const scope = [input.runId, input.level, input.id, input.targetRevisionId, input.maxCredits];
    if (!target) return JSON.stringify(scope);
    const selection = "shotIndex" in target ? ["shot", target.shotIndex] : ["range", target.startMs, target.endMs, target.anomalyId ?? ""];
    return JSON.stringify([...scope, input.expectedRevision, ...selection]);
}

function scopeParams({ runId, level }: AgentMemoryScope) {
    return compactApiParams({ runId, level });
}

export function listAgentProjectMemories(scope: AgentMemoryScope, signal: AbortSignal) {
    return http.get<{ items: AgentMemoryItem[] }>(endpoint, { params: scopeParams(scope), signal, timeout: 15_000 });
}

export function listAgentProjectMemoryRevisions(scope: AgentMemoryScope, id: string, signal: AbortSignal) {
    return http.get<{ items: AgentMemoryRevision[] }>(`${endpoint}/${encodeURIComponent(id)}/revisions`, { params: scopeParams(scope), signal, timeout: 15_000 });
}

export function changeAgentProjectMemory(change: AgentMemoryChange, signal: AbortSignal) {
    return http.post<{ item?: AgentMemoryItem; status?: "pending" | "observed"; taskId?: string; coverage?: AgentVisionCoverage }>(endpoint, change, { signal, timeout: change.action === "inspect" ? 60_000 : 30_000 });
}
