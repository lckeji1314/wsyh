import type { PrevisObject, PrevisVec3 } from "../../../types/previs";
import { resolvePrevisPropSize } from "@/lib/canvas/previs/previs-prop-catalog";

export type PrevisFootprint = { width: number; depth: number };
export type PrevisPlacementCandidate = { footprint: PrevisFootprint; position: PrevisVec3 };

/** 摆放最小间隙，保证新对象与既有对象之间肉眼可分。 */
export const PREVIS_PLACEMENT_MARGIN = 0.25;
export const PREVIS_ADD_RADIUS = 3;
const SEARCH_STEP = 0.75;
const MAX_RINGS = 24;
const SAMPLES_PER_RING = 12;
// 非目录模型尚未读取实际尺寸时按常规导入尺寸保守占位。
const MODEL_FOOTPRINT = 2;

type PlacementObject = Pick<PrevisObject, "kind" | "primitive" | "transform" | "propId" | "params" | "modelSize" | "modelScene">;

function baseFootprint(object: PlacementObject): PrevisFootprint {
    if (object.kind === "actor" || object.primitive === "character") return { width: 0.8, depth: 0.8 };
    if (object.kind === "prop") {
        const size = resolvePrevisPropSize(object.propId, object.params);
        if (size) return { width: size[0], depth: size[2] };
    }
    if (object.kind === "model") return { width: MODEL_FOOTPRINT, depth: MODEL_FOOTPRINT };
    if (object.kind === "billboard" || object.primitive === "plane") return { width: 1.6, depth: 0.3 };
    if (object.primitive === "sphere") return { width: 1.2, depth: 1.2 };
    if (object.primitive === "cylinder") return { width: 1, depth: 1 };
    return { width: 1, depth: 1 };
}

/** 外部模型以米制底面参与放置、取景和吸附，旋转后按 XZ 轴包围范围计算。 */
export function previsModelFootprint(size: PrevisVec3, transform: PrevisObject["transform"]): PrevisFootprint {
    const width = size[0] * Math.abs(transform.scale[0]);
    const depth = size[2] * Math.abs(transform.scale[2]);
    const cos = Math.abs(Math.cos(transform.rotation[1]));
    const sin = Math.abs(Math.sin(transform.rotation[1]));
    return { width: width * cos + depth * sin, depth: depth * cos + width * sin };
}

/** XZ 平面占位不参与 Y 判断。 */
export function previsObjectFootprint(object: PlacementObject): PrevisFootprint {
    if (object.kind === "model" && object.modelSize) return previsModelFootprint(object.modelSize, object.transform);
    const base = baseFootprint(object);
    const scaleX = Math.abs(object.transform?.scale?.[0] ?? 1);
    const scaleZ = Math.abs(object.transform?.scale?.[2] ?? 1);
    return {
        width: Math.max(0.05, base.width * (Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1)),
        depth: Math.max(0.05, base.depth * (Number.isFinite(scaleZ) && scaleZ > 0 ? scaleZ : 1)),
    };
}

function overlapDepth(a: PrevisPlacementCandidate, b: PrevisPlacementCandidate, margin: number) {
    const halfX = (a.footprint.width + b.footprint.width) / 2 + margin;
    const halfZ = (a.footprint.depth + b.footprint.depth) / 2 + margin;
    return Math.max(0, Math.min(halfX - Math.abs(a.position[0] - b.position[0]), halfZ - Math.abs(a.position[2] - b.position[2])));
}

/** 确定性 ring 采样：先原位，再逐环外扩；索引顺序固定，便于测试与复现。 */
function candidateOffsets(nearby: boolean) {
    const offsets: Array<[number, number]> = [[0, 0]];
    const step = nearby ? 0.25 : SEARCH_STEP;
    const rings = nearby ? PREVIS_ADD_RADIUS / step : MAX_RINGS;
    for (let ring = 1; ring <= rings; ring += 1) {
        const radius = ring * step;
        for (let sample = 0; sample < SAMPLES_PER_RING; sample += 1) {
            const angle = (sample / SAMPLES_PER_RING) * Math.PI * 2;
            offsets.push([radius * Math.cos(angle), radius * Math.sin(angle)]);
        }
    }
    return offsets;
}

/**
 * 为新对象求不与任何既有对象 XZ 占位相交的位置。
 * 只改 X/Z，保留调用方给定的 Y（actor/model 的地面 y、primitive 的 0.5、billboard 的 1.1）。
 * 编辑器新增时限制在观察中心附近，实在放不下则选重叠最少的位置。
 * 模板和复现场景仍要求严格避让，允许向外寻找空位。
 */
export function resolvePrevisPlacement(input: { object: PlacementObject; existing: PlacementObject[]; margin?: number; nearby?: boolean }): PrevisVec3 {
    const { object } = input;
    // 整片布景铺满地面，不作为避让障碍；否则在城里加任何东西都会被推到城外。
    const existing = input.existing.filter((item) => item.kind !== "layout" && !item.modelScene);
    const margin = input.margin ?? PREVIS_PLACEMENT_MARGIN;
    const desired = object.transform?.position ?? [0, 0, 0];
    const safeY = Number.isFinite(desired[1]) ? desired[1] : 0;
    const originX = Number.isFinite(desired[0]) ? desired[0] : 0;
    const originZ = Number.isFinite(desired[2]) ? desired[2] : 0;
    const footprint = previsObjectFootprint(object);
    const occupied = existing.flatMap((item) => {
        const position = item.transform?.position;
        const x = Number.isFinite(position?.[0]) ? position![0] : 0;
        const z = Number.isFinite(position?.[2]) ? position![2] : 0;
        return [{ footprint: previsObjectFootprint(item), position: [x, safeY, z] as PrevisVec3 }];
    });
    let best: PrevisVec3 = [originX, safeY, originZ];
    let leastOverlap = Infinity;
    for (const [offsetX, offsetZ] of candidateOffsets(Boolean(input.nearby))) {
        const position: PrevisVec3 = [originX + offsetX, safeY, originZ + offsetZ];
        const candidate = { footprint, position };
        let overlap = 0;
        for (const item of occupied) {
            overlap += overlapDepth(candidate, item, margin);
            if (overlap >= leastOverlap) break;
        }
        if (overlap === 0) return position;
        if (overlap < leastOverlap) {
            leastOverlap = overlap;
            best = position;
        }
    }
    if (input.nearby) return best;
    return [clearRightOfAll(occupied, footprint, margin, originX), safeY, originZ];
}

/**
 * 取所有占位的最右边界，再让新对象整体位于其右侧。
 * 因为 |dx| >= halfX + margin 恒成立，overlaps 的 X 条件必然为假，故一定不相交。
 */
function clearRightOfAll(occupied: PrevisPlacementCandidate[], footprint: PrevisFootprint, margin: number, originX: number) {
    const maxRight = occupied.reduce((rightmost, item) => Math.max(rightmost, item.position[0] + item.footprint.width / 2), Number.NEGATIVE_INFINITY);
    if (!Number.isFinite(maxRight)) return originX;
    // 额外加一个 margin 抵消浮点误差，保证严格大于 overlaps 的阈值。
    return maxRight + footprint.width / 2 + margin * 2;
}

/** 地面锚点：只有 XZ，Y 恒由构造器决定，绝不从这里流入。 */
export type PrevisGroundPoint = { x: number; z: number };

/**
 * 归一化任意数值来源为合法地面点：非有限（NaN / ±Infinity）一律判为不可用。
 * 射线与地面平行、相机在平面内、上下文半失效时都会产出这类值，必须在入口挡掉。
 */
export function finitePrevisGroundPoint(x: unknown, z: unknown): PrevisGroundPoint | null {
    if (typeof x !== "number" || typeof z !== "number") return null;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    return { x, z };
}

/** 只取当前观察中心的 XZ，保留对象自身的落地高度。指针经过视口不构成放置指令。 */
export function resolvePrevisPlacementAnchor(input: { target: PrevisGroundPoint | null; fallback: PrevisVec3 }): PrevisVec3 {
    const { target, fallback } = input;
    const point = finitePrevisGroundPoint(target?.x, target?.z) ?? finitePrevisGroundPoint(fallback[0], fallback[2]);
    return [point?.x ?? 0, Number.isFinite(fallback[1]) ? fallback[1] : 0, point?.z ?? 0];
}
