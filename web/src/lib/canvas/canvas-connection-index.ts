import { BATCH_CELL_PREFIX } from "@/lib/canvas/canvas-batch-references";
import { BATCH_REFERENCE_HANDLE_GAP, BATCH_REFERENCE_HANDLE_TOP, MAX_BATCH_REFERENCE_COLUMNS } from "@/lib/canvas/canvas-batch-table";
import { STORYBOARD_HEADER_HEIGHT, STORYBOARD_ROW_HEIGHT } from "@/lib/canvas/canvas-storyboard-layout";
import { isFrameNode } from "@/lib/canvas/canvas-frame";
import { buildCanvasSpatialIndex, canvasNodeLookup, type CanvasSpatialIndexEntry } from "@/lib/canvas/canvas-spatial-index";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

export type CanvasIndexedConnection = { connection: CanvasConnection; fromId: string; toId: string };

const LAST_BATCH_PIN_Y = BATCH_REFERENCE_HANDLE_TOP + (MAX_BATCH_REFERENCE_COLUMNS - 1) * BATCH_REFERENCE_HANDLE_GAP;

function endpointBottom(node: CanvasNodeData) {
    // 旧表格和小尺寸分镜的端口可能低于卡片。覆盖所有正常滚动位置，不把滚动量写入几何快照。
    const minHeight = node.type === "batch-table" ? LAST_BATCH_PIN_Y : node.type === "script" ? STORYBOARD_HEADER_HEIGHT + STORYBOARD_ROW_HEIGHT : 0;
    return node.position.y + Math.max(node.height, minHeight);
}

export function canvasConnectionCandidateBounds(connection: CanvasConnection, from: CanvasNodeData, to: CanvasNodeData) {
    // 与 canvas-connection-path 的最小控制点偏移一致。长边控制点位于两端之间，短边可能回弯越界。
    const minOffset = 50;
    const cell = connection.fromHandleId?.startsWith(BATCH_CELL_PREFIX) || connection.toHandleId?.startsWith(BATCH_CELL_PREFIX);
    const overhang = cell ? minOffset : Math.max(0, minOffset - Math.abs(from.position.x + from.width - to.position.x));
    return {
        left: Math.min(from.position.x, to.position.x) - overhang,
        top: Math.min(from.position.y, to.position.y),
        right: Math.max(from.position.x + from.width, to.position.x + to.width) + overhang,
        bottom: Math.max(endpointBottom(from), endpointBottom(to)),
    };
}

/** Store endpoint IDs so text/task updates can use live nodes without rebuilding geometry. */
export function buildCanvasConnectionIndex(nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const { byId: nodeById } = canvasNodeLookup(nodes);
    const entries: CanvasSpatialIndexEntry<CanvasIndexedConnection>[] = [];
    const connectionIdsByNodeId = new Map<string, Set<string>>();
    const collapsedBatchChild = (node: CanvasNodeData) => {
        const root = node.metadata?.batchRootId ? nodeById.get(node.metadata.batchRootId) : undefined;
        return root && !root.metadata?.imageBatchExpanded;
    };
    const endpoint = (node: CanvasNodeData) => {
        const parent = node.parentId ? nodeById.get(node.parentId) : undefined;
        return parent && isFrameNode(parent) && parent.metadata?.frame?.collapsed ? parent : node;
    };
    for (const connection of connections) {
        const source = nodeById.get(connection.fromNodeId);
        const target = nodeById.get(connection.toNodeId);
        if (!source || !target || collapsedBatchChild(source) || collapsedBatchChild(target)) continue;
        const from = endpoint(source),
            to = endpoint(target);
        if (from.id === to.id) continue;
        const value = { connection, fromId: from.id, toId: to.id };
        entries.push({
            id: connection.id,
            bounds: canvasConnectionCandidateBounds(connection, from, to),
            value,
        });
        for (const nodeId of new Set([source.id, target.id, from.id, to.id])) {
            const ids = connectionIdsByNodeId.get(nodeId) || new Set<string>();
            ids.add(connection.id);
            connectionIdsByNodeId.set(nodeId, ids);
        }
    }
    return { index: buildCanvasSpatialIndex(entries), connectionIdsByNodeId, entriesById: new Map(entries.map((entry) => [entry.id, entry.value])) };
}
