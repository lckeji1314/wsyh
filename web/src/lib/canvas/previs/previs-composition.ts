import { Euler, Vector3 } from "three";

import type { PrevisVec3 } from "@/types/previs";

export const PREVIS_VIEW_COLLINEAR_EPSILON = 1e-6;

/** CAM、投影辅助线和自动变焦共用同一取景基，正上方和正下方也能得到稳定的 up。 */
export function resolvePrevisViewUp(rotation: PrevisVec3, viewDirection: PrevisVec3): PrevisVec3 {
    const view = new Vector3(...viewDirection);
    if (view.lengthSq() <= PREVIS_VIEW_COLLINEAR_EPSILON) return [0, 1, 0];
    const rolled = new Vector3(0, 1, 0).applyEuler(new Euler(...rotation));
    const candidates: PrevisVec3[] = [rolled.toArray() as PrevisVec3, [0, 1, 0], [0, 0, -1], [1, 0, 0]];
    return candidates.find((candidate) => new Vector3(...candidate).cross(view).length() > PREVIS_VIEW_COLLINEAR_EPSILON) ?? [0, 1, 0];
}

export type PrevisComposition = {
    /** 相对成片画幅，原点在左上角，保留越出画面的数值。 */
    x: number;
    y: number;
    heightRatio: number;
    limited: boolean;
};

type Projection = {
    position: PrevisVec3;
    target: PrevisVec3;
    up: PrevisVec3;
    near: number;
    gateWidth: number;
    aspect: number;
    focalLength: number;
};

/** 按成片投影解焦距。透视投影的画面高度与焦距成正比，无需迭代搜索或移动摄影机。 */
export function projectPrevisSubject(camera: Projection, center: Vector3, corners: Vector3[], desiredHeight?: number) {
    const eye = new Vector3(...camera.position);
    const forward = new Vector3(...camera.target).sub(eye).normalize();
    const right = forward
        .clone()
        .cross(new Vector3(...camera.up))
        .normalize();
    const vertical = right.clone().cross(forward);
    const offset = center.clone().sub(eye);
    const depth = forward.dot(offset);
    if (!(depth > camera.near) || right.lengthSq() < PREVIS_VIEW_COLLINEAR_EPSILON) return null;
    const gateHeight = camera.gateWidth / camera.aspect;
    let low = Infinity;
    let high = -Infinity;
    for (const corner of corners) {
        const delta = corner.clone().sub(eye);
        const z = forward.dot(delta);
        // 包围盒跨越近裁剪面时不变焦，避免主体靠近镜头时焦段突然拉到极限。
        if (!(z > camera.near)) return { focusDistance: depth, focalLength: camera.focalLength };
        const height = vertical.dot(delta) / z;
        low = Math.min(low, height);
        high = Math.max(high, height);
    }
    const ratioPerMm = (high - low) / gateHeight;
    const lock = desiredHeight !== undefined && desiredHeight >= 0.05 && desiredHeight <= 2 && ratioPerMm > 1e-8;
    const requested = lock ? desiredHeight / ratioPerMm : camera.focalLength;
    const focalLength = lock ? Math.max(8, Math.min(300, requested)) : camera.focalLength;
    const projection: PrevisComposition = {
        x: 0.5 + (right.dot(offset) * focalLength) / (depth * camera.gateWidth),
        y: 0.5 - (vertical.dot(offset) * focalLength) / (depth * gateHeight),
        heightRatio: ratioPerMm * focalLength,
        limited: lock && requested !== focalLength,
    };
    return { focusDistance: depth, focalLength, projection };
}
