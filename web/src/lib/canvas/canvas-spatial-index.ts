import type { CanvasNodeData } from "@/types/canvas";

export type CanvasSpatialBounds = {
    left: number;
    top: number;
    right: number;
    bottom: number;
};

export type CanvasSpatialIndexEntry<T> = {
    id: string;
    bounds: CanvasSpatialBounds;
    value: T;
};

type Bucket = number[];

export type CanvasSpatialIndex<T> = {
    query: (bounds: CanvasSpatialBounds, limit?: number) => T[];
};

const DEFAULT_CELL_SIZE = 1024;
const MAX_BUCKET_COVERAGE = 256;

/**
 * A uniform grid keeps viewport queries proportional to nearby content. The
 * original entry order is restored after bucket de-duplication so stacking
 * behavior remains deterministic.
 */
export function buildCanvasSpatialIndex<T>(entries: CanvasSpatialIndexEntry<T>[], cellSize = DEFAULT_CELL_SIZE): CanvasSpatialIndex<T> {
    const normalizedCellSize = Number.isFinite(cellSize) && cellSize > 0 ? cellSize : DEFAULT_CELL_SIZE;
    const buckets = new Map<string, Bucket>();
    const largeEntryIndexes: number[] = [];
    const validEntries: CanvasSpatialIndexEntry<T>[] = [];
    const extent = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };

    entries.forEach((entry) => {
        const bounds = normalizeBounds(entry.bounds);
        if (!bounds || !entry.id) return;
        const index = validEntries.push({ ...entry, bounds }) - 1;
        extent.left = Math.min(extent.left, bounds.left);
        extent.top = Math.min(extent.top, bounds.top);
        extent.right = Math.max(extent.right, bounds.right);
        extent.bottom = Math.max(extent.bottom, bounds.bottom);
        const minColumn = Math.floor(bounds.left / normalizedCellSize);
        const maxColumn = Math.floor((bounds.right - Number.EPSILON) / normalizedCellSize);
        const minRow = Math.floor(bounds.top / normalizedCellSize);
        const maxRow = Math.floor((bounds.bottom - Number.EPSILON) / normalizedCellSize);
        if ((maxColumn - minColumn + 1) * (maxRow - minRow + 1) > MAX_BUCKET_COVERAGE) {
            largeEntryIndexes.push(index);
            return;
        }
        for (let row = minRow; row <= maxRow; row += 1) {
            for (let column = minColumn; column <= maxColumn; column += 1) {
                const key = `${column}:${row}`;
                const bucket = buckets.get(key);
                if (bucket) bucket.push(index);
                else buckets.set(key, [index]);
            }
        }
    });

    // 查询只读内部条目，同步完成。每轮用不同标记去重，避免为每个命中区域分配 Set。
    const visited = new Uint32Array(validEntries.length);
    let generation = 0;
    return {
        query(bounds, limit) {
            const normalizedBounds = normalizeBounds(bounds);
            if (!normalizedBounds || !validEntries.length || !intersects(extent, normalizedBounds)) return [];
            const resultLimit = Number.isFinite(limit) && (limit || 0) > 0 ? Math.floor(limit as number) : null;
            const minColumn = Math.floor(normalizedBounds.left / normalizedCellSize);
            const maxColumn = Math.floor((normalizedBounds.right - Number.EPSILON) / normalizedCellSize);
            const minRow = Math.floor(normalizedBounds.top / normalizedCellSize);
            const maxRow = Math.floor((normalizedBounds.bottom - Number.EPSILON) / normalizedCellSize);
            // 大范围查询直接按原始顺序输出；有限查询保留原有按格取满再排序的语义。
            if (!resultLimit || resultLimit >= validEntries.length) {
                if (normalizedBounds.left <= extent.left && normalizedBounds.top <= extent.top && normalizedBounds.right >= extent.right && normalizedBounds.bottom >= extent.bottom) {
                    return validEntries.map((entry) => entry.value);
                }
                if ((maxColumn - minColumn + 1) * (maxRow - minRow + 1) >= Math.max(8, validEntries.length)) {
                    const visible: T[] = [];
                    for (const entry of validEntries) if (intersects(entry.bounds, normalizedBounds)) visible.push(entry.value);
                    return visible;
                }
            }

            if (++generation > 0xffffffff) {
                visited.fill(0);
                generation = 1;
            }
            const hits: number[] = [];
            const add = (bucket: Bucket) => {
                for (const index of bucket) {
                    if (visited[index] === generation) continue;
                    visited[index] = generation;
                    if (!intersects(validEntries[index].bounds, normalizedBounds)) continue;
                    hits.push(index);
                    if (resultLimit && hits.length >= resultLimit) return true;
                }
                return false;
            };
            for (let row = minRow; row <= maxRow; row += 1) {
                for (let column = minColumn; column <= maxColumn; column += 1) {
                    const bucket = buckets.get(`${column}:${row}`);
                    if (bucket && add(bucket)) return hits.sort((a, b) => a - b).map((i) => validEntries[i].value);
                }
            }
            add(largeEntryIndexes);
            return hits.sort((a, b) => a - b).map((i) => validEntries[i].value);
        },
    };
}

type CanvasNodeLookup = {
    byId: Map<string, CanvasNodeData>;
    findNode: (id: string) => CanvasNodeData | undefined;
    canQueryPorts: boolean;
    index: CanvasSpatialIndex<string>;
};
const lookups = new WeakMap<CanvasNodeData[], CanvasNodeLookup>();

/** 同一不可变节点快照的渲染和命中查询共用索引。只有几何相同的快照可以共用网格，不共享节点内容。 */
export function canvasNodeLookup(nodes: CanvasNodeData[], layoutNodes = nodes): CanvasNodeLookup {
    const existing = lookups.get(nodes);
    if (existing) return existing;
    let index: CanvasSpatialIndex<string> | undefined;
    const byId = new Map<string, CanvasNodeData>();
    let canQueryPorts = true;
    for (const node of nodes) {
        byId.set(node.id, node);
        // 旧快照中的零尺寸节点和超出边界的脚本端口无法通过节点矩形可靠定位。
        if (!node.id || !(node.width > 0 && node.height > 0) || (node.type === "script" && (node.metadata?.storyboardComposerHeight ?? 104) > node.height)) canQueryPorts = false;
    }
    const unique = byId.size === nodes.length;
    const lookup = {
        byId,
        canQueryPorts: unique && canQueryPorts,
        // 保留旧查找的首项语义。渲染用的 byId 仍与原先的 Map 一样采用末项。
        findNode: (id: string) => (unique ? byId.get(id) : nodes.find((node) => node.id === id)),
        get index() {
            if (!index) {
                index = layoutNodes === nodes ? buildCanvasSpatialIndex(nodes.map((node) => ({ id: node.id, bounds: canvasNodeBounds(node), value: node.id }))) : canvasNodeLookup(layoutNodes).index;
            }
            return index;
        },
    };
    lookups.set(nodes, lookup);
    return lookup;
}

export function canvasNodeBounds(node: { position: { x: number; y: number }; width: number; height: number }): CanvasSpatialBounds {
    return { left: node.position.x, top: node.position.y, right: node.position.x + node.width, bottom: node.position.y + node.height };
}

function normalizeBounds(bounds: CanvasSpatialBounds | undefined): CanvasSpatialBounds | null {
    if (!bounds) return null;
    const { left, top, right, bottom } = bounds;
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return null;
    return { left, top, right, bottom };
}

function intersects(left: CanvasSpatialBounds, right: CanvasSpatialBounds) {
    return left.right > right.left && left.left < right.right && left.bottom > right.top && left.top < right.bottom;
}
