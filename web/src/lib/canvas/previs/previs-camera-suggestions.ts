import { nanoid } from "nanoid";
import { Vector3 } from "three";

import { previsCameraClearance } from "@/lib/canvas/previs/previs-camera-collision";
import { resolvePrevisCameraFollowShotSize } from "@/lib/canvas/previs/previs-camera-techniques";
import { assessPrevisSubject, previsAxisSide, reviewCamera, type PrevisReviewInput } from "@/lib/canvas/previs/previs-continuity";
import { previsAspectValue, previsFramingDistance, previsGateWidth, previsHorizontalFov, previsVerticalFov } from "@/lib/canvas/previs/previs-optics";
import { createPrevisCamera, uniquePrevisName } from "@/lib/canvas/previs/previs-scene";
import { dialogueActor } from "@/lib/canvas/previs/previs-shot-tools";
import { resolvePrevisActiveShot, resolvePrevisViewFraming } from "@/lib/canvas/previs/previs-view-modes";
import type { PrevisScene, PrevisShotSize, PrevisVec3 } from "@/types/previs";

export type PrevisCameraSuggestion = {
    name: string;
    score: number;
    reason: string;
    position: PrevisVec3;
    target: PrevisVec3;
    focalLength: number;
    shotSize: PrevisShotSize;
    aspect: number;
    points: Vector3[];
    angle: number;
};

const clamp = (x: number) => Math.min(1, Math.max(0, x));
const focalLengths: Record<PrevisShotSize, number[]> = {
    extreme_close_up: [85, 100, 65],
    close_up: [75, 50, 85],
    medium: [50, 35, 65],
    full: [35, 28, 50],
    wide: [28, 24, 35],
    extreme_wide: [24, 18, 28],
};

/** 在所选时刻采样目标和遮挡，先筛可行性，再对候选作稳定排序；直到采纳才分配新 ID。 */
export function* suggestPrevisCameras({ scene, query, subject, partner, viewportAspect }: PrevisReviewInput, time: number, size: PrevisShotSize) {
    const shot = resolvePrevisActiveShot(scene);
    const base = scene.cameras.find((c) => c.id === shot?.cameraId);
    const current = resolvePrevisViewFraming({ scene, mode: "camera", playhead: time, viewportAspect });
    const preset = resolvePrevisCameraFollowShotSize(size);
    if (!shot || !base || !current || !preset) throw new Error("请先选择有效的镜头和摄影机");
    if (!subject || !query.visibility.at(subject, time)) throw new Error("请选择当前时刻可见的演员");
    const actor = dialogueActor(subject, time);
    const other = partner && query.visibility.at(partner, time) ? dialogueActor(partner, time) : undefined;
    const aspect = previsAspectValue(shot.aspectRatio, viewportAspect);
    const origin = new Vector3(...current.position);
    const actorSide = (position: Vector3) => (other ? previsAxisSide(actor.face, other.face, position) : 0);
    const fromSide = actorSide(origin);
    const up = new Vector3(0, 1, 0);
    const oldDirection = origin.clone().sub(actor.face).setY(0).normalize();
    const candidates: PrevisCameraSuggestion[] = [];
    const angles = [0, -20, 20, -40, 40, -60, 60, -80, 80, -105, 105];
    query.at(time);
    for (const [index, angle] of angles.entries()) {
        const direction = actor.forward.clone().applyAxisAngle(up, (angle * Math.PI) / 180);
        const sideVector = new Vector3(direction.z, 0, -direction.x);
        for (const focalLength of focalLengths[size]) {
            const fov = previsVerticalFov(focalLength, aspect, base.sensor);
            const required = previsCameraClearance(base.near, fov, aspect);
            const distance = previsFramingDistance(actor.height * preset.extent, focalLength, aspect, base.sensor);
            const eye = actor.face.clone().addScaledVector(direction, distance);
            eye.y = actor.min.y + actor.height * preset.eye;
            if (eye.y < required || query.trace(eye, eye, required)) continue;
            const target = actor.face.clone();
            target.y = actor.min.y + actor.height * preset.aim;
            // 沿画面右向给人物眼前留空间。近距离时限制偏移，防止侧脸出画。
            target.addScaledVector(sideVector, actor.forward.dot(sideVector) * actor.height * Math.min(0.25, preset.extent * 0.15));
            const position = eye.toArray() as PrevisVec3;
            const aim = target.toArray() as PrevisVec3;
            const camera = reviewCamera({ position, target: aim, up: [0, 1, 0], near: base.near, far: base.far, fov, cameraId: base.id }, aspect);
            const view = assessPrevisSubject(camera, actor, query);
            const p = view.facePoint;
            if (view.eyes < 2 || ![p.x, p.y, p.z].every((v) => Number.isFinite(v) && Math.abs(v) <= 1)) continue;
            const ratio = actor.height / (2 * eye.distanceTo(target) * Math.tan((fov * Math.PI) / 360) * Math.min(aspect, 1));
            const framing = clamp(1 - Math.abs(ratio * preset.extent - 1));
            const faceY = Math.min(0.68, ((0.87 - preset.aim) * 2 * Math.min(aspect, 1)) / preset.extent);
            const composition = clamp(1 - Math.abs(p.y - faceY) - Math.abs(Math.abs(p.x) - 0.22) * 0.6);
            const side = actorSide(eye);
            const cross = Boolean(fromSide && side && fromSide !== side);
            const gaze = clamp(1 - Math.max(0, p.x * Math.sign(view.gaze)) - Math.abs(angle) / 180);
            const cut = clamp((oldDirection.angleTo(direction) * 6) / Math.PI);
            const room = query.trace(eye, eye, required + 0.25) ? 0.5 : 1;
            const score = Math.round(30 * view.visibility + 20 * framing + 15 * composition + 15 * gaze * (cross ? 0.3 : 1) + 10 * room + 10 * cut);
            const name = angle === 0 ? "正面" : (angle < 0 ? "左" : "右") + Math.abs(angle) + "°";
            const reason = ["可见 " + Math.round(view.visibility * 100) + "%", cross ? "越轴备选" : other ? "延续对话轴线" : "按当前朝向", room === 1 ? "机位宽裕" : "靠近布景"].join(" · ");
            candidates.push({ name, score, reason, position, target: aim, focalLength, shotSize: size, aspect, points: view.landmarks, angle });
        }
        yield (index + 1) / angles.length;
    }
    const choices: PrevisCameraSuggestion[] = [];
    for (const item of candidates.sort((a, b) => b.score - a.score)) {
        if (choices.every((other) => Math.abs(item.angle - other.angle) >= 20)) choices.push(item);
        if (choices.length === 3) break;
    }
    return choices;
}

export function applyPrevisSuggestion(scene: PrevisScene, item: PrevisCameraSuggestion): PrevisScene {
    const shot = resolvePrevisActiveShot(scene);
    const base = scene.cameras.find((c) => c.id === shot?.cameraId);
    if (!shot || !base) throw new Error("原镜头或机位已变化，请重新推荐");
    const title = item.name + " · " + item.focalLength + " mm";
    const next = createPrevisCamera(
        uniquePrevisName(
            scene.cameras.map((c) => c.name),
            title,
        ),
    );
    next.transform.position = [...item.position];
    next.target = [...item.target];
    next.near = base.near;
    next.far = base.far;
    next.aperture = base.aperture;
    next.sensor = base.sensor && { ...base.sensor };
    next.focalLength = item.focalLength;
    next.fov = previsHorizontalFov(item.focalLength, previsGateWidth(item.aspect, next.sensor));
    next.focusDistance = new Vector3(...item.position).distanceTo(new Vector3(...item.target));
    const id = nanoid();
    return {
        ...scene,
        cameras: [...scene.cameras, next],
        shots: [
            ...scene.shots,
            {
                id,
                name: uniquePrevisName(
                    scene.shots.map((s) => s.name),
                    title,
                ),
                sourceDramaShotId: shot.sourceDramaShotId,
                cameraId: next.id,
                duration: shot.duration,
                fps: shot.fps,
                aspectRatio: shot.aspectRatio,
                shotSize: item.shotSize,
                cameraMove: "static",
                prompt: "",
            },
        ],
        activeShotId: id,
    };
}
