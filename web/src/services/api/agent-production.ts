import { http } from "@/services/api/request";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";

export type AgentProductionKind = "ad" | "drama" | "previs" | "remake" | "canvas" | "general";
export type AgentProductionInput = {
    id?: string;
    revision?: number;
    kind: AgentProductionKind;
    goal: string;
    maxCredits: number;
    projectId?: string;
};
export type AgentProduction = AgentProductionInput & {
    id: string;
    revision: number;
    rootRunId: string;
    conversationId: string;
    branchId?: string;
    paused: boolean;
    stopped: boolean;
    selectedOutputBindingId?: string;
};
export type AgentProductionBinding = {
    id: string;
    stepId: string;
    domain: string;
    action: string;
    runId: string;
    projectId?: string;
    objectId?: string;
    unitId?: string;
    shotId?: string;
    waiting?: boolean;
    nativeJobId?: string;
    taskId?: string;
    receiptRef?: string;
    analysisMode?: "standard" | "professional";
    analysisStatus?: "ready" | "review" | "fallback";
    authorizedMicrocredits: number;
    approved: boolean;
    pending: boolean;
    revision: number;
    failure?: string;
};
export type AgentProductionBudget = {
    limitMicrocredits: number;
    authorizedMicrocredits: number;
    remainingMicrocredits: number;
    reservedMicrocredits: number;
    uncertainMicrocredits: number;
    settledMicrocredits: number;
    refundedMicrocredits: number;
    unissuedMicrocredits: number;
    authorizationRevision: number;
    paused: boolean;
    stopped: boolean;
    usageKnown: boolean;
    costKnown: boolean;
    inputTokens: number;
    outputTokens: number;
    taskCount: number;
    requiresReview: boolean;
};
export type AgentProductionPage = { production: AgentProduction; items: AgentProductionBinding[]; budget: AgentProductionBudget; nextCursor?: string };
export type ProductionControl = { action: "pause" | "resume" | "stop" | "budget"; revision: number; maxCredits?: number; idempotencyKey: string };

function route(id: string) {
    if (!id || id === "." || id === ".." || /[\s/\\?#%]/u.test(id)) throw new Error("作品标识无效，请刷新列表");
    return "/agent/productions/" + encodeURIComponent(id);
}

export async function listAgentProductions(before?: string, signal?: AbortSignal) {
    const session = captureUserSession();
    const result = await http.get<{ items: AgentProduction[]; nextCursor?: string }>("/agent/productions", { params: { limit: 12, ...(before ? { before } : {}) }, signal, timeout: 15_000 });
    assertCurrentUserSession(session);
    return result;
}

export async function getAgentProduction(id: string, before?: string, signal?: AbortSignal) {
    const session = captureUserSession();
    const result = await http.get<AgentProductionPage>(route(id), { params: { limit: 20, ...(before ? { before } : {}) }, signal, timeout: 15_000 });
    assertCurrentUserSession(session);
    if (result.production?.id !== id) throw new Error("作品已变化，请刷新");
    return result;
}

export async function controlAgentProduction(id: string, input: ProductionControl, signal?: AbortSignal) {
    const session = captureUserSession();
    if (!Number.isSafeInteger(input.revision) || input.revision < 1 || !input.idempotencyKey) throw new Error("请先重新读取作品");
    const result = await http.post<{ production: AgentProduction }>(route(id) + "/control", input, { signal, timeout: 20_000 });
    assertCurrentUserSession(session);
    if (result.production?.id !== id || result.production.revision < input.revision) throw new Error("请核对最新作品状态");
    return result.production;
}
