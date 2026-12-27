import { compactApiParams, http } from "./request";

export type MCPWorkStatus = "pending" | "executing" | "submitted" | "completed" | "rejected" | "failed" | "expired" | "revoked" | "awaiting_web";
export type MCPWorkDecision = "approve" | "reject";

export interface MCPWork {
    id: string;
    workId: string;
    sourceType: "mcp" | "bridge";
    sourceName: string;
    toolName: string;
    targetId: string;
    status: MCPWorkStatus;
    fingerprint: string;
    summary: {
        title: string;
        summary: string;
        details?: Record<string, unknown>;
        amountMicrocredits: number;
        capMicrocredits: number;
        estimate: boolean;
        personConsent: boolean;
        direct?: boolean;
    };
    result?: unknown;
    error?: string;
    createdAt: string;
    updatedAt: string;
    expiresAt: string;
    approvalUrl: string;
}

export interface MCPWorkPage {
    items: MCPWork[];
    total: number;
    page: number;
    pageSize: number;
}

export function listMCPWorks(page: number, status?: MCPWorkStatus, signal?: AbortSignal) {
    return http.get<MCPWorkPage>("/mcp-access/works", { params: compactApiParams({ page, status }), signal, timeout: 15_000 });
}

function workPath(id: string) {
    if (!id.trim() || id === "." || id === "..") throw new Error("工作单编号无效。");
    return `/mcp-access/works/${encodeURIComponent(id)}`;
}

export function getMCPWork(id: string, signal?: AbortSignal) {
    return http.get<MCPWork>(workPath(id), { signal, timeout: 15_000 });
}

export function decideMCPWork(work: MCPWork, decision: MCPWorkDecision, personConsent: boolean) {
    const { amountMicrocredits, capMicrocredits } = work.summary;
    return http.post<MCPWork>(`${workPath(work.id)}/decision`, { decision, fingerprint: work.fingerprint, amountMicrocredits, capMicrocredits, personConsent }, { timeout: 120_000 });
}

export function finishMCPWork(id: string, receipt: Record<string, unknown>, cancel?: boolean) {
    return http.post<MCPWork>(`${workPath(id)}/finish`, { receipt, cancel }, { timeout: 30_000 });
}
