import type { AgentTargetScope } from "@/services/api/agent";
import type { AgentMemorySource } from "@/services/api/agent-project-memories";
import type { AgentCanvasContext } from "@/stores/use-global-agent-store";

export const AGENT_TARGET_LIMIT = 100;

function validRect(rect: AgentTargetScope["rect"]) {
    if (!rect || typeof rect !== "object") return false;
    const { x, y, width, height } = rect;
    return [x, y, width, height, x + width, y + height].every(Number.isFinite) && x + width > x && y + height > y;
}

export function isAgentTargetScope(raw: unknown): raw is AgentTargetScope {
    if (!raw || typeof raw !== "object") return false;
    const target = raw as Partial<AgentTargetScope>;
    const ids = target.nodeIds;
    return (
        (target.mode === "analyze" || target.mode === "edit") &&
        Number.isSafeInteger(target.canvasRevision) &&
        Number(target.canvasRevision) > 0 &&
        Array.isArray(ids) &&
        ids.length > 0 &&
        ids.length <= AGENT_TARGET_LIMIT &&
        ids.every((id) => typeof id === "string" && id.trim() !== "" && id.trim() === id) &&
        new Set(ids).size === ids.length &&
        (target.kind === "nodes" ? target.rect === undefined : target.kind === "region" && validRect(target.rect))
    );
}

export function isProfessionalSources(raw: unknown): raw is AgentMemorySource[] {
    return (
        Array.isArray(raw) &&
        raw.length <= 8 &&
        raw.every(
            (source: AgentMemorySource) =>
                source &&
                ["persona", "ecommerce", "remake"].includes(source.type) &&
                typeof source.id === "string" &&
                source.id.trim() !== "" &&
                [source.subId, source.variantId, source.resourceId, source.version, source.roundId, source.taskId, source.sourceResourceId, source.deliverableId].every((value) => value === undefined || typeof value === "string") &&
                [source.timeMs, source.outputIndex, source.selectionRevision, source.routeRun, source.deliverableVersion].every((value) => value === undefined || (Number.isSafeInteger(value) && value >= 0)),
        )
    );
}

export function selectionForAgent(canvas: Pick<AgentCanvasContext, "selectedNodeIds" | "selectedRect" | "canvasNodes">, mode: AgentTargetScope["mode"], canvasRevision: number): AgentTargetScope {
    const nodeIds = [...new Set(canvas.selectedNodeIds)];
    if (!nodeIds.length || nodeIds.length > AGENT_TARGET_LIMIT) throw new Error("请明确选择 1 至 100 个节点，较大的选区请分批处理");
    const selected = new Set(nodeIds);
    const nodes = canvas.canvasNodes?.filter((node) => selected.has(node.id));
    if (!nodes || nodes.length !== nodeIds.length) throw new Error("所选节点已变化，请重新选择");
    if (mode === "edit" && nodes.some((node) => node.metadata?.locked)) throw new Error("选区包含锁定节点，请调整选区或先解锁");
    const box = canvas.selectedRect;
    // A frame can be selected by an overflowing child. Keep the exact IDs in
    // that case rather than expanding the rectangle into unrelated nodes.
    const region = box && validRect(box) && nodes.every((node) => node.position.x < box.x + box.width && node.position.x + node.width > box.x && node.position.y < box.y + box.height && node.position.y + node.height > box.y);
    const target: AgentTargetScope = { mode, canvasRevision, nodeIds, ...(region ? { kind: "region", rect: { ...box } } : { kind: "nodes" }) };
    if (!isAgentTargetScope(target)) throw new Error("画布尚未同步，请保存后重新锁定范围");
    return target;
}

export function assertAgentTargetCurrent(target: AgentTargetScope, canvas: AgentCanvasContext | null, canvasId: string, revision: number) {
    if (!isAgentTargetScope(target) || canvas?.canvasId !== canvasId || !canvasId || revision !== target.canvasRevision) throw new Error("锁定后画布版本已变化，请核对并重新锁定范围");
    const existing = new Set(canvas.canvasNodes?.map((node) => node.id));
    if (target.nodeIds.some((id) => !existing.has(id))) throw new Error("锁定的节点已移除，请重新选择");
}
