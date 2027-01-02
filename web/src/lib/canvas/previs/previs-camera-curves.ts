import type { PrevisMotionPath, PrevisPathHandle, PrevisTimeBezier, PrevisVec3 } from "@/types/previs";

export const PREVIS_DEFAULT_TIME_BEZIER: PrevisTimeBezier = [0.42, 0, 0.58, 1];

export function validPrevisTimeBezier(value: PrevisTimeBezier | undefined): value is PrevisTimeBezier {
    return Array.isArray(value) && value.length === 4 && value.every((item) => Number.isFinite(item) && item >= 0 && item <= 1) && value[0] <= value[2] && value[1] <= value[3];
}

function cubic(a: number, b: number, c: number, d: number, t: number) {
    const s = 1 - t;
    return s * s * s * a + 3 * s * s * t * b + 3 * s * t * t * c + t * t * t * d;
}

/** 已通过单调性校验的时间曲线。用时间 x 反求参数 t，手柄竖直也可稳定求解。 */
export function samplePrevisTimeBezier(curve: PrevisTimeBezier, x: number) {
    if (x <= 0 || x >= 1) return Math.min(1, Math.max(0, x));
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 24; i++) {
        const t = (lo + hi) / 2;
        if (cubic(0, curve[0], curve[2], 1, t) < x) lo = t;
        else hi = t;
    }
    return cubic(0, curve[1], curve[3], 1, (lo + hi) / 2);
}

type CurvePath = Pick<PrevisMotionPath, "points" | "bezierHandles">;

function offset(a: PrevisVec3, b: PrevisVec3, ratio = 1): PrevisVec3 {
    return [(a[0] - b[0]) * ratio, (a[1] - b[1]) * ratio, (a[2] - b[2]) * ratio];
}

export function previsPathHandle(path: CurvePath, index: number, side: keyof PrevisPathHandle): PrevisVec3 {
    const value = path.bezierHandles?.[index]?.[side];
    if (Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)) return value;
    const before = path.points[index - 1];
    const after = path.points[index + 1];
    return offset(after ?? path.points[index], before ?? path.points[index], (side === "in" ? -1 : 1) / (before && after ? 6 : 3));
}

export function samplePrevisBezierSegment(path: CurvePath, index: number, t: number): PrevisVec3 {
    const a = path.points[index];
    const b = path.points[index + 1];
    const start = previsPathHandle(path, index, "out");
    const end = previsPathHandle(path, index + 1, "in");
    const axis = (i: number) => cubic(a[i], a[i] + start[i], b[i] + end[i], b[i], t);
    return [axis(0), axis(1), axis(2)];
}

/** de Casteljau 细分，插点时固定相邻端点的自动切线以保持原轨迹。 */
export function splitPrevisBezierSegment(path: CurvePath, index: number) {
    const a = path.points[index];
    const b = path.points[index + 1];
    const start = previsPathHandle(path, index, "out");
    const end = previsPathHandle(path, index + 1, "in");
    const point = samplePrevisBezierSegment(path, index, 0.5);
    const tangent = offset(offset(b, a, 2), offset(start, end), 0.125);
    const handles = path.points.map((_, i) => ({ ...path.bezierHandles?.[i] }));
    if (index > 0) handles[index].in = previsPathHandle(path, index, "in");
    if (index + 2 < handles.length) handles[index + 1].out = previsPathHandle(path, index + 1, "out");
    handles[index].out = offset(start, [0, 0, 0], 0.5);
    handles[index + 1].in = offset(end, [0, 0, 0], 0.5);
    handles.splice(index + 1, 0, { in: offset([0, 0, 0], tangent), out: tangent });
    return { point, handles };
}
