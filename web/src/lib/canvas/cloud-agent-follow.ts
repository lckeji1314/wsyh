import type { AgentRun } from "@/services/api/agent";
import { agentScopeKey } from "@/lib/agent-scope";
import { cloudAgentConversationServerId, type CloudAgentConversation } from "@/services/cloud-agent-conversations";

export function cloudAgentRunIsActive(run: AgentRun | null | undefined) {
    return Boolean(run?.cleanupPending || (run && ["queued", "running", "waiting_approval"].includes(run.status)));
}

export function canvasCloudAgentConversation(conversations: CloudAgentConversation[], canvasId: string, leaseRunId?: string, novelProjectId?: string) {
    if (!canvasId && !novelProjectId) return undefined;
    const scope = agentScopeKey({ canvasId, novelProjectId });
    const matching = conversations.filter((item) => cloudAgentConversationServerId(item) && (agentScopeKey(item.run) === scope || item.runs?.some((run) => agentScopeKey(run) === scope)));
    return matching.find((item) => item.run?.id === leaseRunId) || matching.find((item) => cloudAgentRunIsActive(item.run)) || [...matching].sort((a, b) => (b.run?.updatedAt || b.updatedAt).localeCompare(a.run?.updatedAt || a.updatedAt))[0];
}

export function cloudAgentFollowDecision(input: { current: CloudAgentConversation; candidate: CloudAgentConversation | undefined; canvasId: string; novelProjectId?: string; blocked: boolean }): "none" | "current" | "switch" | "offer" {
    const { current, candidate, blocked } = input;
    if (!candidate) return "none";
    const identity = cloudAgentConversationServerId(current);
    if (current.id === candidate.id || (identity && identity === cloudAgentConversationServerId(candidate))) return blocked ? "none" : "current";
    if (blocked || current.draft?.trim() || cloudAgentRunIsActive(current.run) || current.localNewCanvasId || current.localSelectedCanvasId || current.localNewNovelProjectId || current.localSelectedNovelProjectId) return "offer";
    if ((!current.run && !current.messages.length) || agentScopeKey(current.run) === agentScopeKey(input)) return "switch";
    return "offer";
}
