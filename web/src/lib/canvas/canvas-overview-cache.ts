import type { CanvasNodeData } from "@/types/canvas";
import type { CanvasSpatialBounds, CanvasSpatialIndex } from "./canvas-spatial-index";

// 整层只有一张位图。以下区域均为它的整数设备像素坐标，不为每个节点分配画布。
export type OverviewRaster = {
    left: number;
    top: number;
    zoom: number;
    dpr: number;
    width: number;
    height: number;
    theme: object;
    scene: ReturnType<typeof overviewScene>;
};

export function overviewScene(nodes: CanvasNodeData[]) {
    const byId = new Map<string, CanvasNodeData>();
    const rank = new Map<CanvasNodeData, number>();
    const bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const node of nodes) {
        rank.set(node, byId.size);
        byId.set(node.id, node);
        bounds.left = Math.min(bounds.left, node.position.x);
        bounds.top = Math.min(bounds.top, node.position.y);
        bounds.right = Math.max(bounds.right, node.position.x + node.width);
        bounds.bottom = Math.max(bounds.bottom, node.position.y + node.height);
    }
    return { byId, bounds, rank };
}

export function overviewCovers(raster: OverviewRaster, bounds: CanvasSpatialBounds) {
    const units = raster.zoom * raster.dpr;
    return bounds.left >= raster.left && bounds.top >= raster.top && bounds.right <= raster.left + raster.width / units && bounds.bottom <= raster.top + raster.height / units;
}

type Damage = { dx: number; dy: number; regions: CanvasSpatialBounds[] };

export function overviewDamage(before: OverviewRaster | null, next: OverviewRaster, dirty: Set<CanvasNodeData>): Damage | null {
    const { left, top, zoom, dpr, width, height, theme, scene } = next;
    if (!before || before.theme !== theme || before.dpr !== dpr || before.width !== width || before.height !== height || before.zoom !== zoom) return null;
    const units = zoom * dpr;
    const x = (before.left - left) * units;
    const y = (before.top - top) * units;
    const dx = Math.round(x);
    const dy = Math.round(y);
    // 小数平移不能直接搬移设备像素，否则一再插值会模糊图文。大跳转、过大快照也直接重画。
    if (Math.abs(dx - x) > 1e-5 || Math.abs(dy - y) > 1e-5 || ((dx || dy) && width * height > 8 * 1024 * 1024)) return null;
    if (Math.abs(dx) >= width || Math.abs(dy) >= height || (width - Math.abs(dx)) * (height - Math.abs(dy)) < (width * height) / 3) return null;
    const regions: CanvasSpatialBounds[] = [];
    // 两条互斥的露出区域，第二条只覆盖第一条未触及的列。
    if (dx) regions.push({ left: dx > 0 ? 0 : width + dx, right: dx > 0 ? dx : width, top: 0, bottom: height });
    if (dy) regions.push({ left: Math.max(0, dx), right: Math.min(width, width + dx), top: dy > 0 ? 0 : height + dy, bottom: dy > 0 ? dy : height });
    if (before.scene !== scene) {
        for (const [id, node] of before.scene.byId) if (scene.byId.get(id) !== node) dirty.add(node);
        for (const [id, node] of scene.byId) if (before.scene.byId.get(id) !== node) dirty.add(node);
    }
    // 图文互不相交，但取整后的边缘像素可能相交。小批量按原外框补绘，大批量只回放碰到的 256px 块。
    const blocks = new Set<number>();
    const side = 256;
    const columns = Math.ceil(width / side);
    for (const node of dirty) {
        const x0 = Math.max(0, Math.floor((node.position.x - left) * units) - 1);
        const y0 = Math.max(0, Math.floor((node.position.y - top) * units) - 1);
        const x1 = Math.min(width, Math.ceil((node.position.x + node.width - left) * units) + 1);
        const y1 = Math.min(height, Math.ceil((node.position.y + node.height - top) * units) + 1);
        if (x0 >= x1 || y0 >= y1) continue;
        if (dirty.size <= 64) {
            regions.push({ left: x0, top: y0, right: x1, bottom: y1 });
            continue;
        }
        for (let row = Math.floor(y0 / side); row * side < y1; row++) {
            for (let col = Math.floor(x0 / side); col * side < x1; col++) blocks.add(row * columns + col);
        }
    }
    if (blocks.size * side * side > width * height * 0.75) return null;
    for (const block of blocks) {
        const x0 = (block % columns) * side;
        const y0 = Math.floor(block / columns) * side;
        regions.push({ left: x0, top: y0, right: Math.min(width, x0 + side), bottom: Math.min(height, y0 + side) });
    }
    return { dx, dy, regions };
}

/** 裁剪区取并集，各对象只绘制一次。即使旧图或邻居占用同一像素，也不会重复叠加透明度。 */
export function repaintOverview(ctx: CanvasRenderingContext2D, raster: OverviewRaster, damage: Damage | null, index: CanvasSpatialIndex<string> | null, paint: (node: CanvasNodeData) => void) {
    const { width, height, zoom, dpr, left, top, scene } = raster;
    if (damage && !damage.regions.length) return;
    ctx.save();
    try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        let targets: Iterable<CanvasNodeData> = scene.byId.values();
        if (damage && index) {
            const { dx, dy, regions } = damage;
            if (dx || dy) {
                // 自拷贝只发生在同档同倍率，copy 连同透明像素一起替换，避免旧位置残影。
                ctx.globalCompositeOperation = "copy";
                ctx.drawImage(ctx.canvas, dx, dy);
                ctx.globalCompositeOperation = "source-over";
            }
            ctx.beginPath();
            const hits = new Set<CanvasNodeData>();
            const units = zoom * dpr;
            for (const r of regions) {
                ctx.clearRect(r.left, r.top, r.right - r.left, r.bottom - r.top);
                ctx.rect(r.left, r.top, r.right - r.left, r.bottom - r.top);
                const ids = index.query({ left: left + (r.left - 1) / units, top: top + (r.top - 1) / units, right: left + (r.right + 1) / units, bottom: top + (r.bottom + 1) / units });
                for (const id of ids) {
                    const node = scene.byId.get(id);
                    if (node) hits.add(node);
                }
            }
            ctx.clip();
            // 每次网格查询都保序，合并多个区域时按原图层的全局顺序恢复边缘叠色。
            targets = regions.length === 1 ? hits : [...hits].sort((a, b) => scene.rank.get(a)! - scene.rank.get(b)!);
        } else {
            ctx.clearRect(0, 0, width, height);
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.textBaseline = "middle";
        for (const node of targets) paint(node);
    } finally {
        ctx.restore();
    }
}
