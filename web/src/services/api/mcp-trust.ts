import type { MCPAccessScope } from "./mcp-server";
import { http } from "./request";

export type MCPTrustDecision = "reject" | "once" | "always";

export interface MCPClientConsent {
    id: string;
    tokenId: string;
    tokenRevision: number;
    credentialId: string;
    clientName: string;
    tokenName: string;
    feature: string;
    title: string;
    description: string;
    toolName: string;
    status: "pending" | "once" | "always";
    expiresAt: string;
    createdAt: string;
    canvasCount: number;
    canvasIds: string[];
    scopes: MCPAccessScope[];
    onceHint: string;
    alwaysHint: string;
}

export interface MCPTrustClient {
    credentialId: string;
    tokenId: string;
    tokenRevision: number;
    clientName: string;
    tokenName: string;
    expiresAt: string;
    createdAt: string;
    lastUsedAt?: string | null;
    trustMode: boolean;
    canvasCount: number;
    grants: MCPClientConsent[];
}

export interface MCPClientTrust {
    pending: MCPClientConsent[];
    clients: MCPTrustClient[];
}

const trustPath = "/mcp-access/trust";

function pathId(id: string) {
    if (!id?.trim() || id === "." || id === "..") throw new Error("连接或请求编号无效，请刷新后重试。");
    return encodeURIComponent(id);
}

export function getMCPClientTrust(signal?: AbortSignal) {
    return http.get<MCPClientTrust>(trustPath, { signal, timeout: 15000 });
}

function writeTrust(path: string, body: { tokenRevision: number; tokenId?: string; decision?: MCPTrustDecision }) {
    if (!Number.isSafeInteger(body.tokenRevision) || body.tokenRevision < 1) throw new Error("授权版本无效，请刷新后重试。");
    return http.post<{ ok: true }>(trustPath + path, body, { timeout: 20000 });
}

export function decideMCPTrust(request: MCPClientConsent, decision: MCPTrustDecision) {
    return writeTrust(`/requests/${pathId(request.id)}/decision`, { tokenRevision: request.tokenRevision, decision });
}

export function revokeMCPTrustGrant(grant: MCPClientConsent) {
    return writeTrust(`/requests/${pathId(grant.id)}/revoke`, { tokenRevision: grant.tokenRevision });
}

export function revokeMCPTrustClient(client: MCPTrustClient) {
    if (!client.tokenId?.trim()) throw new Error("授权编号无效，请刷新后重试。");
    return writeTrust(`/clients/${pathId(client.credentialId)}/revoke`, { tokenId: client.tokenId, tokenRevision: client.tokenRevision });
}
