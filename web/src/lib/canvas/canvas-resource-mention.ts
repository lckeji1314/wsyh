import {
    applyCanvasConnectionPromptSync,
    buildCanvasNodeMentionReferenceMap,
    buildCanvasResourceReferences,
    canvasNodeMentionToken,
    replaceCanvasReferenceMentions,
    type CanvasResourceKind,
    type CanvasResourceReference,
} from "./canvas-resource-references";
import { writeCanvasNodePrompt } from "./canvas-node-prompt";
import { nodeGenerationPrompt } from "./generation-contract";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeTypeId } from "@/types/canvas";

export function getDisallowedCanvasReferenceTypes(targetType: CanvasNodeTypeId) {
    switch (targetType) {
        case CanvasNodeType.Image:
            return [CanvasNodeType.Video, CanvasNodeType.Audio];
        case CanvasNodeType.Audio:
            return [CanvasNodeType.Image, CanvasNodeType.Video];
        default:
            return [];
    }
}

export function isCanvasReferenceTypeAllowed(disallowedTypes: readonly CanvasNodeTypeId[], kind: CanvasResourceKind) {
    return !disallowedTypes.some((type) => type === kind);
}

export function canvasResourceMentionConfigId(nodes: CanvasNodeData[], connections: CanvasConnection[], targetId: string) {
    return connections.find((edge) => edge.fromNodeId === targetId && nodes.find((node) => node.id === edge.toNodeId)?.type === CanvasNodeType.Config)?.toNodeId;
}

export function canvasResourceMentionReceiverId(nodes: CanvasNodeData[], connections: CanvasConnection[], targetId: string) {
    const configId = canvasResourceMentionConfigId(nodes, connections, targetId);
    if (!configId) return targetId;
    const configNode = nodes.find((node) => node.id === configId);
    const configReferences = configNode && buildCanvasNodeMentionReferenceMap(nodes, connections, [configNode]).get(configId);
    return configReferences?.some((reference) => reference.nodeId !== targetId) ? configId : targetId;
}

export function canvasReferenceCycleNodeIds(connections: CanvasConnection[], receiverId: string) {
    const outgoing = new Map<string, string[]>();
    for (const { fromNodeId, toNodeId } of connections) {
        const targets = outgoing.get(fromNodeId);
        if (targets) targets.push(toNodeId);
        else outgoing.set(fromNodeId, [toNodeId]);
    }
    const pending = [receiverId];
    const visited = new Set<string>();
    while (pending.length) {
        const id = pending.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        for (const targetId of outgoing.get(id) ?? []) pending.push(targetId);
    }
    return visited;
}

function resolveCanvasResourceMention(nodes: CanvasNodeData[], connections: CanvasConnection[], targetId: string, sourceId: string): { error: string } | { target: CanvasNodeData; receiverId: string; source: CanvasResourceReference } {
    const target = nodes.find((node) => node.id === targetId);
    const sourceNode = nodes.find((node) => node.id === sourceId);
    const source = sourceNode && buildCanvasResourceReferences(nodes, connections, undefined, [sourceNode])[0];
    if (!target || !source || sourceId === targetId || target.metadata?.locked) return { error: "无法引用该素材节点" };
    if (!isCanvasReferenceTypeAllowed(getDisallowedCanvasReferenceTypes(target.type), source.kind)) return { error: "当前节点类型不支持该参考素材" };
    const receiverId = canvasResourceMentionReceiverId(nodes, connections, targetId);
    if (nodes.find((node) => node.id === receiverId)?.metadata?.locked) return { error: "无法修改锁定节点的引用" };
    if (canvasReferenceCycleNodeIds(connections, receiverId).has(sourceId)) return { error: "该引用会形成循环连线" };
    return { target, receiverId, source };
}

export function connectCanvasResourceMention(nodes: CanvasNodeData[], connections: CanvasConnection[], targetId: string, sourceId: string, connectionId: string) {
    const resolved = resolveCanvasResourceMention(nodes, connections, targetId, sourceId);
    if ("error" in resolved) throw new Error(resolved.error);
    const { receiverId } = resolved;
    const nextConnections = connections.some((edge) => edge.fromNodeId === sourceId && edge.toNodeId === receiverId) ? connections : [...connections, { id: connectionId, fromNodeId: sourceId, toNodeId: receiverId }];
    const nextNodes = applyCanvasConnectionPromptSync(nodes, connections, nodes, nextConnections);
    const reference = buildCanvasNodeMentionReferenceMap(nextNodes, nextConnections)
        .get(targetId)
        ?.find((item) => item.nodeId === sourceId);
    if (!reference) throw new Error("素材引用未建立");
    return { nodes: nextNodes, connections: nextConnections, reference };
}

/** 预览和提交共用同一组可改接的输入边。批量子节点继承的参考不能直接改写。 */
export function resolveCanvasReferenceReplacement(nodes: CanvasNodeData[], connections: CanvasConnection[], targetId: string, sourceId: string): { error: string } | { target: CanvasNodeData; receiverId: string; references: CanvasResourceReference[] } {
    const resolved = resolveCanvasResourceMention(nodes, connections, targetId, sourceId);
    if ("error" in resolved) return resolved;
    const { target, receiverId, source } = resolved;
    if (source.kind === "skill" || source.kind === "tool") return { error: "该节点不能替换参考素材" };
    const inputs = connections.filter((edge) => edge.toNodeId === receiverId);
    if (inputs.some((edge) => edge.fromNodeId === sourceId)) return { error: "该素材已连接" };
    const directIds = new Set(inputs.filter((edge) => !edge.relation && !edge.storyboardRowId).map((edge) => edge.fromNodeId));
    const references = buildCanvasNodeMentionReferenceMap(nodes, connections, [target])
        .get(targetId)
        ?.filter((item) => item.kind !== "skill" && item.kind !== "tool" && directIds.has(item.nodeId));
    if (!references?.length) return { error: "原引用已变化，请重新连接" };
    return { target, receiverId, references };
}

export function replaceCanvasResourceMention(
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    targetId: string,
    oldSourceId: string,
    sourceId: string,
): { error: string } | { nodes: CanvasNodeData[]; connections: CanvasConnection[]; reference: CanvasResourceReference } {
    const resolved = resolveCanvasReferenceReplacement(nodes, connections, targetId, sourceId);
    if ("error" in resolved) return resolved;
    const { target, receiverId, references } = resolved;
    const oldReference = references.find((item) => item.nodeId === oldSourceId);
    const inputs = connections.filter((edge) => edge.fromNodeId === oldSourceId && edge.toNodeId === receiverId);
    if (!oldReference || inputs.length !== 1) return { error: "原引用已变化，请重新连接" };
    // 原位改接，保留连线 ID 和输入顺序。先以节点 ID 替换旧标记，再按最新连线统一重排同类编号。
    const nextConnections = connections.map((edge) => (edge === inputs[0] ? { ...edge, fromNodeId: sourceId } : edge));
    const reference = buildCanvasNodeMentionReferenceMap(nodes, nextConnections, [target])
        .get(targetId)
        ?.find((item) => item.nodeId === sourceId);
    if (!reference) return { error: "素材引用未建立" };
    const prompt = nodeGenerationPrompt(target);
    const replaced = replaceCanvasReferenceMentions(prompt, oldReference, canvasNodeMentionToken(sourceId), nodes.find((node) => node.id === sourceId)?.title);
    const prepared = prompt === replaced ? nodes : nodes.map((node) => (node.id === targetId ? writeCanvasNodePrompt(node, replaced) : node));
    return { nodes: applyCanvasConnectionPromptSync(nodes, connections, prepared, nextConnections), connections: nextConnections, reference };
}
