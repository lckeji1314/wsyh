import { Box3, type Mesh, type Object3D, type Ray } from "three";

import { previsOptimizationEnabled } from "@/lib/canvas/previs/previs-performance";

/** 仅遍历片场实体。批量绘制隐藏的原件保留选取、碰撞和吸附身份，不再查询显示批次。 */
export function traversePrevisMeshes(root: Object3D, visit: (mesh: Mesh) => void) {
    if ((!root.visible && !root.userData.previsBatchedProxy) || root.userData.previsCaptureExclude || root.userData.previsBatchVisual) return;
    if ((root as Mesh).isMesh) visit(root as Mesh);
    for (const child of root.children) traversePrevisMeshes(child, visit);
}

type Bounded = { world: Box3 };
type Partition<T> = { bounds: Box3; items: readonly T[] } | { bounds: Box3; left: Partition<T>; right: Partition<T> };

const LEAF_SIZE = 8;

function partition<T extends Bounded>(items: T[]): Partition<T> {
    const bounds = new Box3();
    for (const item of items) bounds.union(item.world);
    if (items.length <= LEAF_SIZE) return { bounds, items };
    const x = bounds.max.x - bounds.min.x;
    const y = bounds.max.y - bounds.min.y;
    const z = bounds.max.z - bounds.min.z;
    const axis = x >= y && x >= z ? "x" : y >= z ? "y" : "z";
    items.sort((a, b) => a.world.min[axis] + a.world.max[axis] - (b.world.min[axis] + b.world.max[axis]));
    const split = items.length >>> 1;
    return { bounds, left: partition(items.slice(0, split)), right: partition(items.slice(split)) };
}

/**
 * 手势或检测时刻的只读快照，变换后由调用方重建。大集合先分区，小集合直接筛盒。
 * 恢复输入顺序以免等距面、共面网格和并列的候选吸附点随分区顺序改变。
 */
export function createPrevisSpatialIndex<T extends Bounded>(items: readonly T[]) {
    const root = items.length > LEAF_SIZE && previsOptimizationEnabled("spatial") ? partition([...items]) : undefined;
    const order = root ? new Map(items.map((item, index) => [item, index])) : undefined;

    function query(shape: Box3 | Ray, out: T[] = []) {
        out.length = 0;
        function visit(node: Partition<T>) {
            if (!shape.intersectsBox(node.bounds)) return;
            if ("items" in node) {
                for (const item of node.items) if (shape.intersectsBox(item.world)) out.push(item);
            } else {
                visit(node.left);
                visit(node.right);
            }
        }
        if (root && order) {
            visit(root);
            if (out.length > 1) out.sort((a, b) => order.get(a)! - order.get(b)!);
        } else {
            for (const item of items) if (shape.intersectsBox(item.world)) out.push(item);
        }
        return out;
    }

    return { queryRay: (ray: Ray, out?: T[]) => query(ray, out), queryBox: (box: Box3, out?: T[]) => query(box, out) };
}
