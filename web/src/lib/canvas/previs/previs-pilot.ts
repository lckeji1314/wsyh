import { nanoid } from "nanoid";
import { Euler, Matrix4, Vector3 } from "three";

import { evaluatePrevisCamera } from "@/lib/canvas/previs/previs-camera-moves";
import { previsHorizontalFov } from "@/lib/canvas/previs/previs-optics";
import { interpolatePrevisCameraTarget, interpolatePrevisTransform, uniquePrevisName, upsertPrevisKeyframe } from "@/lib/canvas/previs/previs-scene";
import { resolvePrevisViewFraming } from "@/lib/canvas/previs/previs-view-modes";
import type { PrevisCamera, PrevisScene, PrevisShot, PrevisTransform, PrevisVec3 } from "@/types/previs";

export type PrevisPilotPose = Pick<PrevisCamera, "transform" | "target">;

/** 普通机位继续编辑基础位置，掌镜机位编辑播放头所见的那个点。 */
export function previsPilotCameraAt(camera: PrevisCamera, time: number): PrevisCamera {
    const target = interpolatePrevisCameraTarget(camera.keyframes, time);
    return target ? { ...camera, transform: interpolatePrevisTransform(camera.transform, camera.keyframes, time), target } : camera;
}

export function updatePrevisPilotPoint(camera: PrevisCamera, time: number, transform: PrevisTransform, target: PrevisVec3): PrevisCamera {
    const keyframes = upsertPrevisKeyframe(camera.keyframes, time, transform, target);
    const first = keyframes[0];
    return { ...camera, transform: first.transform, target: first.target ?? camera.target, keyframes };
}

export function initialPrevisPilotCamera(scene: PrevisScene, camera: PrevisCamera, playhead: number): PrevisCamera {
    const framing = resolvePrevisViewFraming({ scene, mode: "camera", cameraId: camera.id, playhead });
    if (!framing) throw new Error("当前摄影机无法取景，请先调整机位");
    const { position, target, up } = framing;
    const orientation = new Matrix4().lookAt(new Vector3(...position), new Vector3(...target), new Vector3(...up));
    const rotation = new Euler().setFromRotationMatrix(orientation).toArray().slice(0, 3) as PrevisVec3;
    const { focalLength } = evaluatePrevisCamera(scene, camera, playhead);
    return {
        ...camera,
        id: nanoid(),
        name: uniquePrevisName(
            scene.cameras.map((item) => item.name),
            "自由掌镜",
        ),
        transform: { position: [...position], rotation, scale: [1, 1, 1] },
        target: [...target],
        focalLength,
        fov: previsHorizontalFov(focalLength),
        keyframes: [],
        motionPath: undefined,
        moves: undefined,
    };
}

/** 记录点按帧均匀铺到镜头的首帧与最后可见帧之间，不与原机位的运镜段叠加。 */
export function createPrevisPilotCamera(camera: PrevisCamera, shot: PrevisShot, poses: PrevisPilotPose[]): PrevisCamera {
    if (!poses.length) throw new Error("请先记录机位");
    const last = Math.max(0, Math.ceil(shot.duration * shot.fps - 1e-8) - 1);
    if (poses.length > last + 1) throw new Error("记录点数量超过镜头帧数，请减少记录点或增加镜头时长");
    const keyframes = poses.map(({ transform, target }, index) => ({
        id: nanoid(),
        time: Math.round((last * index) / Math.max(1, poses.length - 1)) / shot.fps,
        transform,
        target,
        easing: "smooth" as const,
    }));
    return { ...camera, transform: poses[0].transform, target: poses[0].target, keyframes };
}

/** 镜头沿自身前方前进，横移与升降保持水平、垂直。合并多个按键后再归一化，防止斜行加速。 */
export function movePrevisPilot(camera: PrevisCamera, input: { keys: ReadonlySet<string>; turnX: number; turnY: number; speed: number; seconds: number }): PrevisCamera {
    const { keys, turnX, turnY, speed, seconds } = input;
    const axis = (positive: string, negative: string) => Number(keys.has(positive)) - Number(keys.has(negative));
    const dt = Math.min(0.05, Math.max(0, seconds));
    const rotation = new Euler(...camera.transform.rotation).reorder("YXZ");
    rotation.y -= turnX + axis("ArrowRight", "ArrowLeft") * dt;
    const limit = Math.PI / 2 - 0.005;
    rotation.x = Math.max(-limit, Math.min(limit, rotation.x - turnY + axis("ArrowUp", "ArrowDown") * dt));
    const forward = new Vector3(0, 0, -1).applyEuler(rotation);
    const right = new Vector3(Math.cos(rotation.y), 0, -Math.sin(rotation.y));
    const delta = right.multiplyScalar(axis("KeyD", "KeyA")).addScaledVector(forward, axis("KeyW", "KeyS"));
    delta.y += axis("KeyE", "KeyQ");
    const eye = new Vector3(...camera.transform.position);
    const reach = eye.distanceTo(new Vector3(...camera.target));
    eye.addScaledVector(delta.normalize(), speed * dt);
    return {
        ...camera,
        transform: { ...camera.transform, position: eye.toArray() as PrevisVec3, rotation: rotation.reorder("XYZ").toArray().slice(0, 3) as PrevisVec3 },
        target: eye.addScaledVector(forward, reach).toArray() as PrevisVec3,
    };
}
