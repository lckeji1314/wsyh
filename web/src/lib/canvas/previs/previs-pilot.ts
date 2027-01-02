import { nanoid } from "nanoid";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";

import { evaluatePrevisCamera } from "@/lib/canvas/previs/previs-camera-moves";
import { previsHorizontalFov } from "@/lib/canvas/previs/previs-optics";
import { interpolatePrevisCameraTarget, interpolatePrevisTransform, uniquePrevisName, upsertPrevisKeyframe } from "@/lib/canvas/previs/previs-scene";
import { resolvePrevisViewFraming } from "@/lib/canvas/previs/previs-view-modes";
import type { PrevisCamera, PrevisKeyframe, PrevisScene, PrevisShot, PrevisTransform, PrevisVec3 } from "@/types/previs";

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
    const { focalLength, focusDistance, aperture } = evaluatePrevisCamera(scene, camera, playhead);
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
        fov: previsHorizontalFov(focalLength, camera.sensor?.width),
        aperture,
        focusDistance,
        lensKeys: undefined,
        subjectHeightRatio: undefined,
        focusSubjectId: undefined,
        keyframes: [],
        motionPath: undefined,
        moves: undefined,
    };
}

type PilotOptions = { smooth?: boolean; simplify?: boolean };
const poseRotation = (pose: PrevisPilotPose) => new Quaternion().setFromEuler(new Euler(...pose.transform.rotation));

/** 机位与朝向分别低通，首尾构图不动。视距独立保留，避免反向摇镜时目标穿过眼点。 */
function smoothPilotPoses(poses: PrevisPilotPose[]): PrevisPilotPose[] {
    return poses.map((pose, i) => {
        const left = poses[i - 1],
            right = poses[i + 1];
        if (!left || !right) return pose;
        const origin = new Vector3(...pose.transform.position);
        const position = new Vector3(...left.transform.position).lerp(new Vector3(...right.transform.position), 0.5).lerp(origin, 0.5);
        const orientation = poseRotation(pose);
        const a = orientation.clone().slerp(poseRotation(left), 0.5);
        const b = orientation.clone().slerp(poseRotation(right), 0.5);
        const q = a.slerp(b, 0.5);
        const rotation = new Euler().setFromQuaternion(q).toArray().slice(0, 3) as PrevisVec3;
        const view = new Vector3(...pose.target).sub(origin).applyQuaternion(orientation.invert()).applyQuaternion(q);
        return { transform: { ...pose.transform, position: position.toArray() as PrevisVec3, rotation }, target: view.add(position).toArray() as PrevisVec3 };
    });
}

/** 按原时间比较位置、目标与滚转误差。保留转折点与端点，删点后不重新平分时间。 */
function reducePilotKeys(keys: PrevisKeyframe[]) {
    if (keys.length < 3) return keys;
    const keep = new Set([0, keys.length - 1]);
    const pending = [[0, keys.length - 1]];
    const angleLimit = Math.PI / 720;
    while (pending.length) {
        const [first, last] = pending.pop()!;
        const section = [keys[first], keys[last]];
        let worst = 1,
            split = -1;
        for (let i = first + 1; i < last; i++) {
            const key = keys[i];
            const predicted = interpolatePrevisTransform(key.transform, section, key.time);
            const aim = interpolatePrevisCameraTarget(section, key.time)!;
            const positionError = new Vector3(...key.transform.position).distanceTo(new Vector3(...predicted.position));
            const targetError = new Vector3(...key.target!).distanceTo(new Vector3(...aim));
            const rotationError = new Quaternion().setFromEuler(new Euler(...predicted.rotation)).angleTo(new Quaternion().setFromEuler(new Euler(...key.transform.rotation)));
            const error = Math.max(positionError / 0.02, targetError / 0.02, rotationError / angleLimit);
            if (error > worst) {
                worst = error;
                split = i;
            }
        }
        if (split !== -1) {
            keep.add(split);
            pending.push([first, split], [split, last]);
        }
    }
    return keys.filter((_, i) => keep.has(i));
}

/** 记录点按帧均匀铺到镜头的首帧与最后可见帧之间，不与原机位的运镜段叠加。 */
export function createPrevisPilotCamera(camera: PrevisCamera, shot: PrevisShot, poses: PrevisPilotPose[], options: PilotOptions = {}): PrevisCamera {
    if (!poses.length) throw new Error("请先记录机位");
    const last = Math.max(0, Math.ceil(shot.duration * shot.fps - 1e-8) - 1);
    if (poses.length > last + 1) throw new Error("记录点数量超过镜头帧数，请减少记录点或增加镜头时长");
    const samples = options.smooth ? smoothPilotPoses(poses) : poses;
    const keys = samples.map<PrevisKeyframe>(({ transform, target }, index) => ({
        id: nanoid(),
        time: Math.round((last * index) / Math.max(1, poses.length - 1)) / shot.fps,
        transform,
        target,
        easing: options.smooth || options.simplify ? "linear" : "smooth",
    }));
    const keyframes = options.simplify ? reducePilotKeys(keys) : keys;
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
