import { nanoid } from "nanoid";
import { Box3, Euler, Matrix4, Quaternion, Ray, Vector3 } from "three";

import { evaluatePrevisCamera, resolvePrevisSubjectState } from "@/lib/canvas/previs/previs-camera-moves";
import { resolvePrevisObjectBox } from "@/lib/canvas/previs/previs-frame-bounds";
import { isPrevisStandardActor, resolvePrevisMannequinProfile } from "@/lib/canvas/previs/previs-mannequin";
import { evaluatePrevisActorPose } from "@/lib/canvas/previs/previs-motion";
import { PREVIS_SENSOR_WIDTH_MM, previsAspectValue, previsHorizontalFov } from "@/lib/canvas/previs/previs-optics";
import { createPrevisCamera, interpolatePrevisBoneRotation, interpolatePrevisTransform, uniquePrevisName } from "@/lib/canvas/previs/previs-scene";
import { resolvePrevisActiveCamera, resolvePrevisActiveShot, resolvePrevisViewFraming } from "@/lib/canvas/previs/previs-view-modes";
import type { PrevisCamera, PrevisMotionClip, PrevisObject, PrevisScene, PrevisShot, PrevisVec3 } from "@/types/previs";

export function previsClipSampleTime(clip: PrevisMotionClip, playhead: number, duration: number) {
    if (clip.frozenTime !== undefined) return clip.frozenTime;
    const local = Math.max(0, playhead - clip.start) * clip.playbackRate;
    const length = clip.duration || duration;
    return clip.loop && length > 0 ? local % length : local;
}

function sampleObject(object: PrevisObject, time: number) {
    const transform = interpolatePrevisTransform(object.transform, object.keyframes, time);
    if (!isPrevisStandardActor(object)) return { transform };
    const pose = evaluatePrevisActorPose(object, time);
    // 人偶抬升在局部空间，接拍后去掉动作和路径，需把抬升合入世界坐标。脚底贴地仍由骨骼姿态计算。
    const profile = resolvePrevisMannequinProfile(object.archetype, object.actorProfile);
    const lift = Math.max(0, pose.lift) * profile.height + Math.max(0, pose.worldLift);
    const offset = new Vector3(0, lift * transform.scale[1], 0).applyEuler(new Euler(...transform.rotation));
    const position = offset.add(new Vector3(...transform.position)).toArray() as PrevisVec3;
    return { transform: { ...transform, position }, rotations: pose.rotations };
}

function freezeObject(object: PrevisObject, time: number, duration: number): PrevisObject {
    const { transform, rotations } = sampleObject(object, time);
    const next = { ...object, transform, keyframes: [], motionPath: undefined, motions: undefined, travels: undefined, boneTracks: undefined };
    if (rotations) return { ...next, initialBoneRotations: rotations, boneOverrides: {} };

    // 导入模型保留源动画供再次选择，用模型自己的 mixer 重现定格，避免把未映射骨骼当作标准人偶。
    const motion = object.motionClips?.find((clip) => clip.id === object.activeMotionClipId);
    if (motion && motion.frozenTime === undefined) {
        const frozen = { ...motion, id: nanoid(), name: `${motion.name} · 接拍定格`, start: 0, duration, loop: false, frozenTime: previsClipSampleTime(motion, time, motion.duration) };
        next.motionClips = [...(object.motionClips || []).filter((item) => item.frozenTime === undefined), frozen];
        next.activeMotionClipId = frozen.id;
    }
    for (const { bone, keyframes } of object.boneTracks || []) {
        if (!keyframes.length) continue;
        next.boneOverrides ??= {};
        next.boneOverrides[bone] = interpolatePrevisBoneRotation([0, 0, 0, 1], keyframes, time);
    }
    return next;
}

function staticShot(source: PrevisShot, cameraId: string, name: string, shotSize: PrevisShot["shotSize"]): PrevisShot {
    return { id: nanoid(), cameraId, name, shotSize, duration: source.duration, fps: source.fps, aspectRatio: source.aspectRatio, cameraMove: "static", prompt: "" };
}

/** 取时间区间 [0, duration) 内最后一帧，避免循环动作在 duration 处回到首帧。 */
export function continuePrevisScene(scene: PrevisScene, shot: PrevisShot): PrevisScene {
    if (!(shot.duration > 0 && shot.fps > 0) || !Number.isFinite(shot.duration * shot.fps)) throw new Error("镜头时长或帧率无效，无法接拍");
    const time = Math.max(0, Math.ceil(shot.duration * shot.fps - 1e-8) - 1) / shot.fps;
    const next = structuredClone(scene);
    next.activeShotId = shot.id;
    const camera = next.cameras.find((item) => item.id === shot.cameraId);
    const frame = resolvePrevisViewFraming({ scene: next, mode: "camera", cameraId: shot.cameraId, playhead: time });
    if (!camera || !frame) throw new Error("当前镜头没有有效的拍摄机位，无法接拍");
    const state = evaluatePrevisCamera(next, camera, time);
    // 摄影机朝向由 target 和 up 共同决定，把运镜附加的滚转也写回静态机位。
    const rotation = state.roll
        ? (new Euler()
              .setFromQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), new Vector3(...frame.up).normalize()))
              .toArray()
              .slice(0, 3) as PrevisVec3)
        : state.rotation;
    const transform = { ...camera.transform, position: frame.position, rotation };
    const fov = state.focalLength > 0 ? previsHorizontalFov(state.focalLength) : frame.fov;
    const frozen: PrevisCamera = { ...camera, id: nanoid(), transform, target: frame.target, fov, focalLength: state.focalLength, keyframes: [], moves: undefined, motionPath: undefined };
    const follow = staticShot(shot, frozen.id, `${shot.name} · 接拍`, shot.shotSize);
    const now = new Date().toISOString();
    return {
        ...next,
        id: nanoid(),
        title: `${scene.title} · 接拍`,
        objects: next.objects.map((object) => freezeObject(object, time, shot.duration)),
        cameras: [frozen],
        shots: [follow],
        activeShotId: follow.id,
        createdAt: now,
        updatedAt: now,
    };
}

function dialogueActor(scene: PrevisScene, id: string, time: number) {
    const object = scene.objects.find((item) => item.id === id && item.visible && (item.kind === "actor" || item.primitive === "character"));
    if (!object) throw new Error("请选择两位可见演员");
    const { transform } = sampleObject(object, time);
    const { min, max } = resolvePrevisObjectBox({ ...object, transform });
    const height = max.y - min.y;
    const face = new Vector3(...transform.position);
    face.y += height * 0.87;
    const forward = new Vector3(...resolvePrevisSubjectState(object, time).forward);
    const half = max.clone().sub(min).multiplyScalar(0.5);
    return { name: object.name, face, forward, height, min, max, half };
}

type DialogueActor = ReturnType<typeof dialogueActor>;
type DialogueView = { name: string; position: Vector3; target: Vector3; focal: number };

/** 以当前播放头的站位取景，整组三机位在轴线同侧。只新增镜头，不修改演员、原机位或时间轴。 */
export function createDialogueCoverage(scene: PrevisScene, firstId: string, secondId: string, time: number, viewportAspect?: number): PrevisScene {
    if (firstId === secondId) throw new Error("请选择两位不同的演员");
    const source = resolvePrevisActiveShot(scene);
    if (!source) throw new Error("请先建立镜头");
    const first = dialogueActor(scene, firstId, time);
    const second = dialogueActor(scene, secondId, time);
    const axis = second.face.clone().sub(first.face).setY(0);
    const separation = axis.length();
    if (!(separation > 0.2)) throw new Error("演员站位过近，请拉开距离再生成对话机位");
    axis.normalize();
    const side = new Vector3(-axis.z, 0, axis.x);
    const top = Math.max(first.max.y, second.max.y);
    const bottom = Math.min(first.min.y, second.min.y);
    const middle = first.face
        .clone()
        .lerp(second.face, 0.5)
        .setY((top + bottom) / 2);
    const active = resolvePrevisActiveCamera(scene);
    const current = active ? new Vector3(...evaluatePrevisCamera(scene, active, time).position).sub(middle) : null;
    // 并排同向时尽量拍到正脸。面对面时优先沿用原摄影机所在的一侧。
    const facing = first.forward.clone().add(second.forward).dot(side);
    if ((Math.abs(facing) > 1 ? facing : current?.dot(side) || facing) < 0) side.negate();

    // 布景的包围盒覆盖整片街区，不是实心障碍物。对独立可见对象做机位及视线的近似遮挡检查。
    const obstacles = scene.objects
        .filter((item) => item.visible && item.id !== firstId && item.id !== secondId && item.kind !== "layout")
        .map((item) => {
            const transform = interpolatePrevisTransform(item.transform, item.keyframes, time);
            const { min, max } = resolvePrevisObjectBox({ ...item, transform: { ...transform, position: [0, 0, 0] } });
            const matrix = new Matrix4().makeRotationFromEuler(new Euler(...transform.rotation)).setPosition(...transform.position);
            return new Box3(min, max).applyMatrix4(matrix);
        });
    const clear = (position: Vector3, face: Vector3) => {
        const ray = new Ray(position, face.clone().sub(position).normalize());
        const distance = position.distanceToSquared(face);
        const hit = new Vector3();
        return !obstacles.some((box) => box.containsPoint(position) || (ray.intersectBox(box, hit) && position.distanceToSquared(hit) < distance));
    };

    const aspect = previsAspectValue(source.aspectRatio, viewportAspect);
    const projectedHalf = (direction: Vector3) => Math.max(...[first, second].map(({ half }) => Math.abs(direction.x) * half.x + Math.abs(direction.z) * half.z));
    const frameWidth = Math.max(separation + 2 * projectedHalf(axis), (top - bottom) * aspect) * 1.1;
    const wide = (): DialogueView | undefined => {
        for (const focal of [35, 28, 22]) {
            const distance = (frameWidth * focal) / PREVIS_SENSOR_WIDTH_MM + projectedHalf(side);
            const position = middle.clone().addScaledVector(side, distance);
            if (clear(position, first.face) && clear(position, second.face)) return { name: "双人全景", position, target: middle, focal };
        }
    };
    const over = (near: DialogueActor, far: DialogueActor, sign: number): DialogueView | undefined => {
        const back = Math.max(0.55, near.height * 0.5);
        const width = far.height * Math.max(0.85, 0.68 * aspect);
        const focal = Math.max(25, Math.min(100, Math.round(((separation + back) * PREVIS_SENSOR_WIDTH_MM) / width)));
        // 移出近演员的肩线，并在构图中给对方留出视线空间。短距离对话需要更多横向偏移。
        const offset = Math.max(near.height * 0.15, (back * 17) / focal) * (1 + back / separation);
        const target = far.face.clone().addScaledVector(side, -width * 0.08);
        target.y -= far.height * 0.095;
        for (const spread of [1, 1.35, 1.7]) {
            const position = near.face
                .clone()
                .addScaledVector(axis, -sign * back)
                .addScaledVector(side, offset * spread);
            position.y += 0.05;
            if (clear(position, far.face)) return { name: `过${near.name}肩拍${far.name}`, position, target, focal };
        }
    };
    for (let attempt = 0; attempt < 2; attempt++, side.negate()) {
        const master = wide();
        const reverse = over(first, second, 1);
        const counter = over(second, first, -1);
        if (!master || !reverse || !counter) continue;
        const cameras = [...scene.cameras];
        const shots = [...scene.shots];
        for (const view of [master, reverse, counter]) {
            const camera = createPrevisCamera(
                uniquePrevisName(
                    cameras.map((item) => item.name),
                    view.name,
                ),
            );
            camera.transform.position = view.position.toArray() as PrevisVec3;
            camera.target = view.target.toArray() as PrevisVec3;
            camera.focalLength = view.focal;
            camera.fov = previsHorizontalFov(view.focal);
            camera.focusDistance = view.position.distanceTo(view.target);
            cameras.push(camera);
            shots.push(
                staticShot(
                    source,
                    camera.id,
                    uniquePrevisName(
                        shots.map((item) => item.name),
                        view.name,
                    ),
                    view === master ? "wide" : "medium",
                ),
            );
        }
        return { ...scene, shots, cameras, activeShotId: shots[scene.shots.length].id };
    }
    throw new Error("对话机位两侧都有遮挡，请调整站位或移开遮挡物");
}
