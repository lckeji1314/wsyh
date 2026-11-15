export type AgentScope = { canvasId?: string; novelProjectId?: string };

export function agentScopeKey(scope: AgentScope | null | undefined) {
    if (scope?.novelProjectId) return `novel:${scope.novelProjectId}`;
    return scope?.canvasId ? `canvas:${scope.canvasId}` : "global";
}
