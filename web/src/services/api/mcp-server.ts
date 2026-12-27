import { compactApiParams, http } from "./request";

export type MCPAccessScope =
    | "read"
    | "write"
    | "generate"
    | "skills"
    | "resources"
    | "projects"
    | "memory"
    | "ecommerce"
    | "account"
    | "drama_read"
    | "drama_write"
    | "remake_read"
    | "remake_write"
    | "digital_human_read"
    | "digital_human_write"
    | "transfer"
    | "team_transfer"
    | "bridge_read"
    | "bridge_run";

export interface MCPAccessToken {
    id: string;
    name: string;
    tokenPrefix: string;
    revision: number;
    needsReinstall: boolean;
    trustMode?: boolean;
    scopes: MCPAccessScope[];
    canvasIds: string[];
    allowedIPs: string[];
    expiresAt: string;
    revokedAt?: string | null;
    createdAt: string;
    lastUsedAt?: string | null;
}

export interface MCPAccessTokenInput {
    trustMode?: boolean;
    name: string;
    scopes: MCPAccessScope[];
    canvasIds: string[];
    allowedIPs: string[];
    expiresInDays: number;
}

export interface MCPAccessTokenUpdateInput {
    name: string;
    scopes: MCPAccessScope[];
    canvasIds: string[];
    allowedIPs: string[];
    expiresAt: string;
    expectedRevision: number;
}

export interface MCPInstallation {
    id: string;
    tokenId: string;
    expiresAt: string;
    status: "pending" | "awaiting_trust" | "claimed" | "connected" | "rejected" | "expired" | "invalidated";
    accessRequestId?: string;
    clientName?: string;
    connectedAt?: string;
}

export interface MCPInstallationCreated extends MCPInstallation {
    prompt: string;
    guideURL: string;
    guideSHA256: string;
}

export interface MCPGenerationPreview {
    nodeId: string;
    title: string;
    mode: string;
    prompt: string;
    logicalModelId?: string;
    channelId?: string;
    channelModelKey?: string;
    sourceNodeId?: string;
    referenceNodeIds: string[];
    size?: string;
    quality?: string;
    imageResolution?: string;
    imageParameters?: string;
    durationSeconds?: number;
    videoGenerateAudio?: boolean | null;
    videoPromptOptimization?: boolean | null;
    videoWatermark?: boolean | null;
    videoArkPrivateAssetUpload?: boolean | null;
    videoStartFrameNodeId?: string;
    videoEndFrameNodeId?: string;
    audioMode?: string;
    audioParameters?: string;
    audioVoiceBindings?: unknown;
    modelOperation?: "text_to_model" | "image_to_model" | "multiview_to_model";
    modelParameters?: string;
    modelReferenceViews?: Record<string, "front" | "left" | "back" | "right">;
}

export interface MCPGenerationQuote {
    id: string;
    amountMicrocredits: number;
    amountCredits: number;
    billingMode: string;
    estimated: boolean;
    expiresAt: string;
}

export interface MCPAccessOperation {
    id: string;
    title?: string;
    archived?: boolean;
    operationId?: string;
    canvasId: string;
    tokenId?: string;
    toolName: string;
    status: string;
    createdAt: string;
    updatedAt?: string;
    expiresAt: string;
    generation?: MCPGenerationPreview;
    modelName?: string;
    references?: Array<{ nodeId: string; title: string; type: string }>;
    quote?: MCPGenerationQuote;
    maxCredits?: number;
    maxChargeMicrocredits?: number;
    taskIds?: string[];
    result?: Record<string, unknown>;
}

export function previewMCPAccess(scopes: MCPAccessScope[], restricted: boolean, signal?: AbortSignal) {
    return http.post<{ items: Array<{ name: string; description: string; readOnly: boolean }> }>("/mcp-access/capabilities/preview", { scopes, restricted }, { signal, timeout: 15_000 });
}

export type MCPHistoryItem = Pick<MCPAccessOperation, "id" | "title" | "canvasId" | "toolName" | "status" | "createdAt" | "updatedAt" | "expiresAt" | "taskIds"> & {
    canvasAvailable: boolean;
    canvasTitle: string;
    source: string;
    detail?: string;
    nodeId?: string;
    taskStatus?: string;
    estimatedMicrocredits?: number;
    settledMicrocredits?: number;
    refunded?: boolean;
};

export function listMCPHistory(filters: { page: number; canvasId?: string; type?: string; status?: string }, signal?: AbortSignal) {
    return http.get<{ items: MCPHistoryItem[]; page: number; hasMore: boolean }>("/mcp-access/operations", { params: compactApiParams({ kind: "history", ...filters }), signal, timeout: 15_000 });
}

export function listMCPAccessTokens(signal?: AbortSignal) {
    return http.get<{ items: MCPAccessToken[] }>("/mcp-access/tokens", { signal, timeout: 15_000 });
}

export function createMCPAccessToken(input: MCPAccessTokenInput) {
    return http.post<{ token: string; accessToken: MCPAccessToken }>("/mcp-access/tokens", input, { timeout: 15_000 });
}

export function revokeMCPAccessToken(id: string) {
    return http.delete<{ revoked: true }>(`/mcp-access/tokens/${encodeURIComponent(id)}`, { timeout: 15_000 });
}

export function updateMCPAccessToken(id: string, input: MCPAccessTokenUpdateInput) {
    return http.patch<MCPAccessToken>(`/mcp-access/tokens/${encodeURIComponent(id)}`, input, { timeout: 15_000 });
}

export function getMCPAccessNetwork(signal?: AbortSignal) {
    return http.get<{ visitorIP: string; recognized: boolean }>("/mcp-access/network", { signal, timeout: 15_000 });
}

export function createMCPInstallation(input: { tokenId: string; expectedRevision: number; endpoint: string }) {
    return http.post<MCPInstallationCreated>("/mcp-access/installations", input, { timeout: 15_000 });
}

export function getMCPInstallation(id: string, signal?: AbortSignal) {
    return http.get<MCPInstallation>(`/mcp-access/installations/${encodeURIComponent(id)}`, { signal, timeout: 15_000 });
}

export interface MCPOperationPage {
    items: MCPAccessOperation[];
    pendingCount: number;
    page: number;
    hasMore: boolean;
}

export function listMCPAccessOperations(page: number, signal?: AbortSignal) {
    return http.get<MCPOperationPage>("/mcp-access/operations", { params: { kind: "generation", page }, signal, timeout: 15_000 });
}

export function getMCPBatchPreview(ids: string, signal?: AbortSignal) {
    return http.get<{ items: MCPAccessOperation[] }>("/mcp-access/operations/batch", { params: { ids }, signal, timeout: 15_000 });
}

export function decideMCPBatch(operationIds: string[], decision: "approve" | "reject", amountMicrocredits?: number) {
    return http.post<{ count: number; decision: string }>("/mcp-access/operations/decision", { operationIds, decision, amountMicrocredits }, { timeout: 15_000 });
}

export function getMCPAccessOperation(id: string, signal?: AbortSignal) {
    return http.get<MCPAccessOperation>(`/mcp-access/operations/${encodeURIComponent(id)}`, { signal, timeout: 15_000 });
}

export function decideMCPAccessOperation(id: string, decision: "approve" | "reject") {
    return http.post<MCPAccessOperation>(`/mcp-access/operations/${encodeURIComponent(id)}/decision`, { decision }, { timeout: 15_000 });
}
