import {
    applyCanvasConnectionPromptSync,
    buildCanvasNodeMentionReferenceMap,
    buildCanvasResourceReferences,
    canvasNodeMentionToken,
    isEmptyVideoRemakeSlot,
    replaceCanvasReferenceMentions,
    type CanvasResourceKind,
    type CanvasResourceReference,
} from "./canvas-resource-references";
import { canRemakeCanvasImage } from "./canvas-image-remake";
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
    if (target.metadata?.videoRemake && isEmptyVideoRemakeSlot(sourceNode)) return { error: "请先为复刻参考图添加图片" };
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
    const linked = connections.some((edge) => edge.fromNodeId === sourceId && edge.toNodeId === receiverId);
    const addition = { id: connectionId, fromNodeId: sourceId, toNodeId: receiverId };
    if (!linked && resolved.target.metadata?.videoRemake) {
        const replacement = fillVideoRemakeSlot(nodes, connections, [addition]);
        if (replacement) {
            if ("error" in replacement) throw new Error(replacement.error);
            return replacement;
        }
    }
    const nextConnections = linked ? connections : [...connections, addition];
    const nextNodes = applyCanvasConnectionPromptSync(nodes, connections, nodes, nextConnections);
    const reference = buildCanvasNodeMentionReferenceMap(nextNodes, nextConnections)
        .get(targetId)
        ?.find((item) => item.nodeId === sourceId);
    if (!reference) throw new Error("素材引用未建立");
    return { nodes: nextNodes, connections: nextConnections, reference };
}

/** 真实图片优先，随后是已有形象的角色和普通待生成图片。另一个复刻空位不能填入。 */
function remakeVisualPriority(node?: CanvasNodeData) {
    const metadata = node?.metadata;
    if (metadata?.workflowKind === "character" && (metadata.characterAssetId || metadata.officialAssetId)) {
        const ready = metadata.characterVisualStatus === "ready" || (!metadata.characterVisualStatus && (metadata.characterCoverUrl || metadata.officialCharacterSnapshot?.representations?.some((item) => item.resourceId)));
        return ready ? 2 : 0;
    }
    if (node?.type !== CanvasNodeType.Image) return 0;
    return canRemakeCanvasImage(node) ? 3 : metadata?.videoRemakePlaceholder ? 0 : 1;
}

export function preferredVideoRemakeSource(nodes: CanvasNodeData[], connections: CanvasConnection[], targetId: string, sourceIds: string[]) {
    const target = nodes.find((node) => node.id === targetId);
    if (!target?.metadata?.videoRemake || target.metadata.videoReferenceMode !== "all") return;
    const inputs = connections.filter((edge) => edge.toNodeId === targetId);
    const slot = inputs.find((edge) => !edge.relation && !edge.storyboardRowId && isEmptyVideoRemakeSlot(nodes.find((node) => node.id === edge.fromNodeId)));
    if (!slot) return;
    let best = 0;
    let preferred: string | undefined;
    for (const id of sourceIds) {
        if (inputs.some((edge) => edge.fromNodeId === id)) continue;
        const priority = remakeVisualPriority(nodes.find((node) => node.id === id));
        if (priority > best) {
            best = priority;
            preferred = id;
            if (best === 3) break;
        }
    }
    return preferred ? { slot, sourceId: preferred } : undefined;
}

/** 点选、@ 和拖线共用。原位改接一条边，其余输入仍按选择顺序追加。 */
export function fillVideoRemakeSlot(nodes: CanvasNodeData[], connections: CanvasConnection[], additions: CanvasConnection[]) {
    const targetId = additions[0]?.toNodeId;
    if (!targetId) return;
    const preferred = preferredVideoRemakeSource(
        nodes,
        connections,
        targetId,
        additions.map((edge) => edge.fromNodeId),
    );
    if (!preferred) return;
    const { slot, sourceId } = preferred;
    const visual = additions.find((edge) => edge.toNodeId === targetId && edge.fromNodeId === sourceId);
    if (!visual) return;
    const replacement = replaceCanvasResourceMention(nodes, connections, targetId, slot.fromNodeId, sourceId);
    if ("error" in replacement) return replacement;
    const rewired = replacement.connections.map((edge) => (edge.id === slot.id ? { ...edge, ...visual, id: slot.id } : edge));
    return { ...replacement, connections: [...rewired, ...additions.filter((edge) => edge !== visual)] };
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
    const slot = target.metadata?.videoRemake && nodes.find((node) => node.id === oldSourceId);
    if (slot && isEmptyVideoRemakeSlot(slot)) {
        if (!remakeVisualPriority(nodes.find((node) => node.id === sourceId))) return { error: "请连接图片或已有形象的角色卡" };
        // 图片与角色共享编号。只替换空位对应的标记，保留用户编辑过的分段和空格。
        const updated = replaceCanvasReferenceMentions(prompt, oldReference, `@${reference.label}`);
        let next = updated === prompt ? nodes : nodes.map((node) => (node.id === target.id ? writeCanvasNodePrompt(node, updated) : node));
        const untouched = slot.title === "复刻参考图" && !slot.parentId && slot.createdAt === slot.updatedAt && Object.keys(slot.metadata || {}).every((key) => ["content", "status", "videoRemakePlaceholder"].includes(key));
        if (untouched && !nextConnections.some((edge) => edge.fromNodeId === slot.id || edge.toNodeId === slot.id)) next = next.filter((node) => node.id !== slot.id);
        return { nodes: next, connections: nextConnections, reference };
    }
    const replaced = replaceCanvasReferenceMentions(prompt, oldReference, canvasNodeMentionToken(sourceId), nodes.find((node) => node.id === sourceId)?.title);
    const prepared = prompt === replaced ? nodes : nodes.map((node) => (node.id === targetId ? writeCanvasNodePrompt(node, replaced) : node));
    return { nodes: applyCanvasConnectionPromptSync(nodes, connections, prepared, nextConnections), connections: nextConnections, reference };
}
