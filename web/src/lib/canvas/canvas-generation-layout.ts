import { CanvasNodeType, type CanvasNodeData, type Position } from "@/types/canvas";
import type { CanvasBounds } from "./canvas-viewport";

type Size = {
    width: number;
    height: number;
};

const BATCH_CHILD_OFFSET_X = 120;
const BATCH_CHILD_GAP = 36;
export const NODE_CLEARANCE = 36;

export function canGenerateImageInPlace(sourceNode: CanvasNodeData | undefined, outputCount = 1) {
    return canGenerateMediaInPlace(sourceNode, CanvasNodeType.Image, outputCount);
}

export function canGenerateMediaInPlace(sourceNode: CanvasNodeData | undefined, mediaType: typeof CanvasNodeType.Image | typeof CanvasNodeType.Video | typeof CanvasNodeType.Audio | typeof CanvasNodeType.Model, outputCount = 1) {
    if (sourceNode?.type !== mediaType) return false;
    if (sourceNode.metadata?.generationResultPlacement) return sourceNode.metadata.generationResultPlacement === "replace-node";
    if (!sourceNode.metadata?.content && !sourceNode.metadata?.storageKey) return true;
    // 兼容显式落点字段引入前创建的复制节点和版本节点。
    if (sourceNode.metadata?.copiedFromNodeId || sourceNode.metadata?.versionOfNodeId) return true;
    // 单张重新生成已有生成结果时原位产出新版本，旧结果进入节点版本历史；多张输出仍新建结果组。
    return outputCount <= 1 && isGeneratedMediaResult(sourceNode);
}

function isGeneratedMediaResult(node: CanvasNodeData) {
    const metadata = node.metadata;
    if (metadata?.fileUpload || metadata?.isBatchRoot || metadata?.batchRootId || metadata?.imageLayerGroup || metadata?.imageLayer) return false;
    return Boolean(metadata?.taskId || metadata?.generationType || metadata?.producedModel || metadata?.mediaVersions?.some((version) => version.source === "generate"));
}

export function imageGenerationGroupSize(rootSize: Size, imageSize: Size, childCount: number): Size {
    if (childCount <= 0) return rootSize;
    const columns = Math.min(childCount, 2);
    const rows = Math.ceil(childCount / 2);
    return {
        width: rootSize.width + BATCH_CHILD_OFFSET_X + columns * imageSize.width + (columns - 1) * BATCH_CHILD_GAP,
        height: Math.max(rootSize.height, rows * imageSize.height + (rows - 1) * BATCH_CHILD_GAP),
    };
}

export function imageGenerationChildPosition(rootPosition: Position, rootWidth: number, imageSize: Size, index: number): Position {
    return {
        x: rootPosition.x + rootWidth + BATCH_CHILD_OFFSET_X + (index % 2) * (imageSize.width + BATCH_CHILD_GAP),
        y: rootPosition.y + Math.floor(index / 2) * (imageSize.height + BATCH_CHILD_GAP),
    };
}

export function findAvailableGenerationGroupPosition(nodes: CanvasNodeData[], preferred: Position, groupSize: Size): Position {
    if (!nodes.some((node) => rectanglesOverlap(preferred, groupSize, node.position, node))) return { ...preferred };
    const y = resolveCollisions(nodes, preferred, groupSize, "y");
    const x = resolveCollisions(nodes, preferred, groupSize, "x");
    return y - preferred.y <= x - preferred.x ? { ...preferred, y } : { ...preferred, x };
}

/** 新增与复制只移动新内容。preferred 和返回值都是整组左上角的画布坐标。 */
export function findAvailableCanvasPosition(nodes: CanvasNodeData[], preferred: Position, size: Size, view?: CanvasBounds): Position {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const visible = nodes.filter((node) => {
        if (node.parentId && byId.get(node.parentId)?.metadata?.frame?.collapsed) return false;
        const root = node.metadata?.batchRootId ? byId.get(node.metadata.batchRootId) : undefined;
        return !root || root.metadata?.imageBatchExpanded;
    });
    if (!view) return findAvailableGenerationGroupPosition(visible, preferred, size);

    // 如果整组比视口大，保留落点，不把它强行推到视口的某一角。
    const right = view.right - size.width;
    const bottom = view.bottom - size.height;
    const x = right < view.left ? preferred.x : Math.max(view.left, Math.min(right, preferred.x));
    const y = bottom < view.top ? preferred.y : Math.max(view.top, Math.min(bottom, preferred.y));
    const start = { x, y };
    if (!visible.some((node) => rectanglesOverlap(start, size, node.position, node))) return start;
    if (right < view.left || bottom < view.top) return findAvailableGenerationGroupPosition(visible, start, size);

    // 在每个障碍上、下沿查找空隙。只需按横坐标排序一次，无需按像素扫描整屏。
    const nearby = visible.filter((node) => rectanglesOverlap({ x: view.left, y: view.top }, { width: view.right - view.left, height: view.bottom - view.top }, node.position, node)).sort((a, b) => a.position.x - b.position.x);
    const rows = new Set([y]);
    for (const node of nearby) {
        rows.add(node.position.y + node.height + NODE_CLEARANCE);
        rows.add(node.position.y - size.height - NODE_CLEARANCE);
    }
    let best: Position | undefined;
    let distance = Infinity;
    for (const top of [...rows].sort((a, b) => Math.abs(a - y) - Math.abs(b - y))) {
        if (Math.abs(top - y) >= distance) break;
        if (top < view.top || top > bottom) continue;
        let left = view.left;
        const tryGap = (end: number) => {
            if (end < left) return;
            const candidate = Math.max(left, Math.min(end, x));
            const delta = Math.hypot(candidate - x, top - y);
            if (delta <= distance) {
                best = { x: candidate, y: top };
                distance = delta;
            }
        };
        for (const node of nearby) {
            if (top >= node.position.y + node.height + NODE_CLEARANCE || top <= node.position.y - size.height - NODE_CLEARANCE) continue;
            tryGap(Math.min(right, node.position.x - size.width - NODE_CLEARANCE));
            left = Math.max(left, node.position.x + node.width + NODE_CLEARANCE);
            if (left > right) break;
        }
        tryGap(right);
    }
    return best ?? findAvailableGenerationGroupPosition(visible, start, size);
}

/** 按实际尺寸和文件顺序换行。素材库显式指定了首项位置时保留该位置，其余情况以整个批次避让。 */
export function layoutCanvasFileBatch(nodes: CanvasNodeData[], files: CanvasNodeData[], center: Position | "keep-first", columns: number, view?: CanvasBounds): CanvasNodeData[] {
    if (!files.length) return [];
    const availableWidth = view ? view.right - view.left : Infinity;
    let width = 0;
    let rowWidth = 0;
    let rowHeight = 0;
    let y = 0;
    let column = 0;
    const offsets = files.map((node) => {
        if (column && (column >= columns || rowWidth + NODE_CLEARANCE + node.width > availableWidth)) {
            y += rowHeight + NODE_CLEARANCE;
            column = rowWidth = rowHeight = 0;
        }
        const x = column ? rowWidth + NODE_CLEARANCE : 0;
        column++;
        rowWidth = x + node.width;
        rowHeight = Math.max(rowHeight, node.height);
        width = Math.max(width, rowWidth);
        return { x, y };
    });
    const height = y + rowHeight;
    const origin = center === "keep-first" ? files[0].position : findAvailableCanvasPosition(nodes, { x: center.x - width / 2, y: center.y - files[0].height / 2 }, { width, height }, view);
    return files.map((node, index) => ({ ...node, position: { x: origin.x + offsets[index].x, y: origin.y + offsets[index].y } }));
}

// 固定另一条轴，沿移动方向合并连续障碍。遇到第一个能放下整组的空隙就停止。
function resolveCollisions(nodes: CanvasNodeData[], preferred: Position, size: Size, axis: "x" | "y") {
    const cross = axis === "x" ? "y" : "x";
    const length = axis === "x" ? "width" : "height";
    const breadth = axis === "x" ? "height" : "width";
    const edge = preferred[cross] + size[breadth] + NODE_CLEARANCE;
    const obstacles = nodes.filter((node) => node.position[cross] < edge && node.position[cross] + node[breadth] + NODE_CLEARANCE > preferred[cross]);
    obstacles.sort((a, b) => a.position[axis] - b.position[axis]);
    let start = preferred[axis];
    for (const node of obstacles) {
        if (start + size[length] + NODE_CLEARANCE <= node.position[axis]) break;
        start = Math.max(start, node.position[axis] + node[length] + NODE_CLEARANCE);
    }
    return start;
}

function rectanglesOverlap(firstPosition: Position, firstSize: Size, secondPosition: Position, secondSize: Size) {
    return !(
        firstPosition.x + firstSize.width + NODE_CLEARANCE <= secondPosition.x ||
        firstPosition.x >= secondPosition.x + secondSize.width + NODE_CLEARANCE ||
        firstPosition.y + firstSize.height + NODE_CLEARANCE <= secondPosition.y ||
        firstPosition.y >= secondPosition.y + secondSize.height + NODE_CLEARANCE
    );
}
