import { nanoid } from "nanoid";

import { batchCellConnectionError, parseBatchCellHandle } from "@/lib/canvas/canvas-batch-references";
import type { CanvasConnectionDropTarget } from "@/lib/canvas/canvas-connection-hit";
import { canvasConnectionError } from "@/lib/canvas/canvas-connection-policy";
import { preferredVideoRemakeSource } from "@/lib/canvas/canvas-resource-mention";
import { normalizeConnection } from "@/lib/canvas/canvas-project-domain";
import { canvasNodeLookup } from "@/lib/canvas/canvas-spatial-index";
import type { AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type ConnectionHandle, type Position } from "@/types/canvas";

export type CanvasBatchConnectionPreview = {
    sourceNodeIds: string[];
    targetNodeId: string | null;
    targetHandleId?: string;
    targetAnchorRatio?: number;
    mouseWorld: Position;
    status: "idle" | "valid" | "partial" | "invalid";
};

export type BatchConnectionPlanOptions = {
    sourceNodeIds: string[];
    targetNodeId: string;
    targetHandleId?: string;
    targetAnchorRatio?: number;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    config: AiConfig;
    // 创建聚合节点时保留完整图结构；生成提交阶段再按模型能力截取参考素材。
    allowCapacityOverflow?: boolean;
};

export type BatchConnectionSkip = {
    nodeId: string;
    reason: string;
};

export type BatchConnectionPlan = {
    connected: string[];
    duplicates: string[];
    skipped: BatchConnectionSkip[];
    connections: CanvasConnection[];
};

export type BatchConnectionCreateRequest = {
    batchSourceNodeIds: string[];
    connection: ConnectionHandle;
    position: Position;
};

export function buildBatchConnectionCreateRequest(sourceNodeIds: string[], nodes: CanvasNodeData[], position: Position): BatchConnectionCreateRequest | null {
    const eligibleSourceNodeIds = batchSourceIds(sourceNodeIds, nodes, false);
    const firstSourceNodeId = eligibleSourceNodeIds[0];
    if (!firstSourceNodeId) return null;
    return {
        batchSourceNodeIds: eligibleSourceNodeIds,
        connection: { nodeId: firstSourceNodeId, handleType: "source" },
        position,
    };
}

export function hasBatchConnectionCandidate(sourceNodeIds: string[], targetNodeId: string, nodes: CanvasNodeData[]) {
    const { findNode } = canvasNodeLookup(nodes);
    const target = findNode(targetNodeId);
    if (!target) return false;
    return sourceNodeIds.some((sourceNodeId) => {
        const source = findNode(sourceNodeId);
        return Boolean(source && !batchSourceRestriction(source) && normalizeConnection(source.id, targetNodeId, [source, target], "source"));
    });
}

export function planBatchConnections({ sourceNodeIds, targetNodeId, targetHandleId, targetAnchorRatio, nodes, connections, config, allowCapacityOverflow = false }: BatchConnectionPlanOptions): BatchConnectionPlan {
    const connected: string[] = [];
    const duplicates: string[] = [];
    const skipped: BatchConnectionSkip[] = [];
    const nextConnections: CanvasConnection[] = [];
    // 批量连线从 source 端发起，所有候选的目标相同。校验只依赖该目标的入边和对应来源。
    // 保留原入边顺序，后续每通过一条就追加，让下一条按已占用的容量继续校验。
    const { findNode } = canvasNodeLookup(nodes);
    const workingConnections = connections.filter((edge) => edge.toNodeId === targetNodeId);
    const participantIds = new Set([targetNodeId, ...sourceNodeIds]);
    for (const edge of workingConnections) participantIds.add(edge.fromNodeId);
    const participants = Array.from(participantIds, findNode).filter((node): node is CanvasNodeData => Boolean(node));
    const seenSourceIds = new Set<string>();

    // 模型仅有一个图片名额时，也要先校验真正接替复刻空位的素材。
    const preferred = sourceNodeIds.length > 1 && preferredVideoRemakeSource(participants, workingConnections, targetNodeId, sourceNodeIds);
    const ordered = preferred ? [preferred.sourceId, ...sourceNodeIds] : sourceNodeIds;
    ordered.forEach((sourceNodeId) => {
        if (seenSourceIds.has(sourceNodeId)) return;
        seenSourceIds.add(sourceNodeId);

        const source = findNode(sourceNodeId);
        if (!source) {
            skipped.push({ nodeId: sourceNodeId, reason: "找不到连接源节点" });
            return;
        }
        const sourceRestriction = batchSourceRestriction(source);
        if (sourceRestriction) {
            skipped.push({ nodeId: source.id, reason: sourceRestriction });
            return;
        }
        if (source.id === targetNodeId) {
            skipped.push({ nodeId: source.id, reason: "目标节点不能连接到自身" });
            return;
        }

        const normalized = normalizeConnection(source.id, targetNodeId, participants, "source");
        if (!normalized) {
            skipped.push({ nodeId: source.id, reason: "节点之间不能连接" });
            return;
        }

        const fromHandleId = normalized.fromNodeId === source.id ? undefined : targetHandleId;
        const toHandleId = normalized.toNodeId === targetNodeId ? targetHandleId : undefined;
        const duplicate = workingConnections.some((connection) => connection.fromNodeId === normalized.fromNodeId && connection.toNodeId === normalized.toNodeId && connection.fromHandleId === fromHandleId && connection.toHandleId === toHandleId);
        if (duplicate) {
            duplicates.push(source.id);
            return;
        }

        const policyError = canvasConnectionError(config, participants, workingConnections, normalized, { ignoreCapacity: allowCapacityOverflow });
        if (policyError) {
            skipped.push({ nodeId: source.id, reason: policyError });
            return;
        }

        const connection: CanvasConnection = {
            id: nanoid(),
            ...normalized,
            fromHandleId,
            toHandleId,
            fromAnchorRatio: normalized.fromNodeId === source.id ? 0.5 : targetAnchorRatio,
            toAnchorRatio: normalized.toNodeId === targetNodeId ? targetAnchorRatio : 0.5,
        };
        workingConnections.push(connection);
        nextConnections.push(connection);
        connected.push(source.id);
    });

    return { connected, duplicates, skipped, connections: nextConnections };
}

/** 批量连接落到参考格时的判定：一个参考格只放一张图片，其余沿用参考格自身的检查。 */
export function batchCellSourcesError(nodes: CanvasNodeData[], sourceNodeIds: string[], tableId: string, handleId?: string) {
    return sourceNodeIds.length !== 1 ? "每个参考格只能连接一张图片" : batchCellConnectionError(nodes, sourceNodeIds[0], tableId, handleId);
}

const NO_BATCH_CONNECTION = "没有可建立的连接";

/**
 * 批量连接落在连不上的节点上时说明原因。只有分镜脚本、批量创作表没对准端口的两句是新写的，
 * 其余沿用参考格判定和 planBatchConnections 的跳过原因。
 */
export function batchConnectionRejectReason({
    sourceNodeIds,
    target,
    nodes,
    connections,
    config,
}: {
    sourceNodeIds: string[];
    target: Pick<CanvasConnectionDropTarget, "handleId" | "rejectedNodeId">;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    config: AiConfig;
}) {
    const rejectedNodeId = target.rejectedNodeId;
    if (!rejectedNodeId) return NO_BATCH_CONNECTION;
    if (parseBatchCellHandle(target.handleId)) return batchCellSourcesError(nodes, sourceNodeIds, rejectedNodeId, target.handleId) || NO_BATCH_CONNECTION;
    const rejected = nodes.find((node) => node.id === rejectedNodeId);
    if (rejected?.type === CanvasNodeType.Script && !target.handleId) return "请对准分镜脚本的某一行";
    if (rejected?.type === CanvasNodeType.BatchTable && !target.handleId) return "请对准批量创作表左侧的参考图连接点";
    const plan = planBatchConnections({ sourceNodeIds, targetNodeId: rejectedNodeId, targetHandleId: target.handleId, nodes, connections, config });
    return plan.skipped[0]?.reason || NO_BATCH_CONNECTION;
}

/**
 * 把当前选择展开成批量连接源：选中的背板用其内部素材代替，背板本身不能作连接源。
 * 保持选择顺序，背板子节点按画布顺序紧随其后，重复的节点只保留一次。
 */
export function expandBatchSourceNodeIds(selectedNodeIds: Iterable<string>, nodes: CanvasNodeData[]) {
    return batchSourceIds(selectedNodeIds, nodes, true);
}

function batchSourceIds(ids: Iterable<string>, nodes: CanvasNodeData[], expandFrames: boolean) {
    const selected = ids instanceof Set ? ids : new Set(ids);
    if (!selected.size) return [];
    // 小选区直接查找，避免为一两个节点扫描整张画布。
    const byId = selected.size >= 4 ? new Map<string, CanvasNodeData>() : undefined;
    if (byId) {
        for (const node of nodes) {
            if (selected.has(node.id) && !byId.has(node.id)) byId.set(node.id, node);
            if (byId.size === selected.size) break;
        }
    }
    const result: string[] = [];
    let expanded = false;
    let children: Map<CanvasNodeData["parentId"], CanvasNodeData[]> | undefined;
    for (const id of selected) {
        const node = byId ? byId.get(id) : nodes.find((item) => item.id === id);
        if (!node) continue;
        if (expandFrames && node.type === CanvasNodeType.Frame) {
            expanded = true;
            // 少量背板直接筛选，批量展开时才为整张画布分组。
            if (selected.size > 8) children ??= Map.groupBy(nodes, (item) => item.parentId);
            const group = children ? children.get(id) || [] : nodes.filter((item) => item.parentId === id);
            for (const child of group) if (!batchSourceRestriction(child)) result.push(child.id);
        } else if (!batchSourceRestriction(node)) result.push(id);
    }
    return expanded ? [...new Set(result)] : result;
}

export function batchSourceRestriction(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Frame) return "背板不能作为连接源";
    if (node.type === CanvasNodeType.Script) return "分镜脚本需要按行连接";
    if (node.type === CanvasNodeType.Config) return "生成配置不能作为聚合连接源";
    return "";
}
