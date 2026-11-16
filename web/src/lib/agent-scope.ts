export type AgentScope = { canvasId?: string };

export function agentScopeKey(scope: AgentScope | null | undefined) {
    return scope?.canvasId ? `canvas:${scope.canvasId}` : "global";
}
