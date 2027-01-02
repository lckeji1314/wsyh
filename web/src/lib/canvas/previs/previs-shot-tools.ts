import { nanoid } from "nanoid";
import { Box3, Euler, Matrix4, Quaternion, Ray, Vector3 } from "three";

import { evaluatePrevisCamera, resolvePrevisSubjectState } from "@/lib/canvas/previs/previs-camera-moves";
import { resolvePrevisFrameBounds, resolvePrevisObjectBox } from "@/lib/canvas/previs/previs-frame-bounds";
import { isPrevisStandardActor, resolvePrevisMannequinProfile } from "@/lib/canvas/previs/previs-mannequin";
import { createPrevisVisibility, previsVisibleAt } from "@/lib/canvas/previs/previs-object-bindings";
import { evaluatePrevisActorPose } from "@/lib/canvas/previs/previs-motion";
import { PREVIS_SENSOR_WIDTH_MM, previsAspectValue, previsFramingDistance, previsGateWidth, previsHorizontalFov, previsVerticalFov } from "@/lib/canvas/previs/previs-optics";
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
    return { transform: { ...transform, position }, rotations: pose.rotations, lift };
}

function freezeObject(object: PrevisObject, time: number, duration: number, rootLifts: Map<string, number>): PrevisObject {
    const { transform, rotations, lift } = sampleObject(object, time);
    if (lift) rootLifts.set(object.id, lift);
    // 仅冻结对象自己的显隐。子物件被父级暂时隐藏时，重新显示父级仍应看见它。
    const next = {
        ...object,
        visible: previsVisibleAt(object, time),
        visibleRange: undefined,
        transform,
        keyframes: [],
        motionPath: undefined,
        motions: undefined,
        travels: undefined,
        boneTracks: undefined,
    };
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
    return { id: nanoid(), sourceDramaShotId: source.sourceDramaShotId, cameraId, name, shotSize, duration: source.duration, fps: source.fps, aspectRatio: source.aspectRatio, cameraMove: "static", prompt: "" };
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
    const fov = state.focalLength > 0 ? previsHorizontalFov(state.focalLength, previsGateWidth(previsAspectValue(shot.aspectRatio), camera.sensor)) : frame.fov;
    const frozen: PrevisCamera = {
        ...camera,
        id: nanoid(),
        transform,
        target: frame.target,
        fov,
        focalLength: state.focalLength,
        focusDistance: state.focusDistance,
        aperture: state.aperture,
        lensKeys: undefined,
        focusSubjectId: undefined,
        subjectHeightRatio: undefined,
        keyframes: [],
        moves: undefined,
        motionPath: undefined,
    };
    const follow = staticShot(shot, frozen.id, `${shot.name} · 接拍`, shot.shotSize);
    const rootLifts = new Map<string, number>();
    const objects = next.objects.map((object) => freezeObject(object, time, shot.duration, rootLifts));
    for (const object of objects) {
        const link = object.binding;
        if (!link || link.bone) continue;
        const lift = rootLifts.get(link.parentId);
        if (!lift) continue;
        // 抬升原本只作用于演员内部人偶，接拍后移入演员根变换。根挂点的参考矩阵
        // 同样右乘局部抬升，保持 root * inverse(reference) 不变。实际骨骼不需要补偿。
        const reference = new Matrix4().fromArray(link.reference).multiply(new Matrix4().makeTranslation(0, lift, 0));
        object.binding = { ...link, reference: reference.toArray() };
    }
    const now = new Date().toISOString();
    return {
        ...next,
        id: nanoid(),
        title: `${scene.title} · 接拍`,
        objects,
        cameras: [frozen],
        shots: [follow],
        activeShotId: follow.id,
        createdAt: now,
        updatedAt: now,
    };
}

export function dialogueActor(object: PrevisObject, time: number) {
    const { transform } = sampleObject(object, time);
    const { min, max } = resolvePrevisObjectBox({ ...object, transform });
    const height = max.y - min.y;
    const face = new Vector3(...transform.position);
    face.y += height * 0.87;
    const forward = new Vector3(...resolvePrevisSubjectState(object, time).forward);
    const half = max.clone().sub(min).multiplyScalar(0.5);
    return { object: { ...object, transform }, name: object.name, face, forward, height, min, max, half };
}

export type DialogueActor = ReturnType<typeof dialogueActor>;
type DialogueView = { name: string; position: Vector3; target: Vector3; focal: number; size: PrevisShot["shotSize"] };
export type DramaCoveragePreset = "pair" | "reverse" | "over" | "close" | "reaction" | "wide" | "group";

function appendCoverage(scene: PrevisScene, source: PrevisShot, views: DialogueView[]): PrevisScene {
    const cameras = [...scene.cameras];
    const shots = [...scene.shots];
    for (const view of views) {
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
                view.size,
            ),
        );
    }
    return { ...scene, shots, cameras, activeShotId: shots[scene.shots.length].id };
}

/** 由局部尺寸构造世界包围盒。modelSize 的占地本身考虑偏航，传入局部旋转零值避免重复旋转。 */
export function previsObstacleBox(object: PrevisObject, time: number) {
    const transform = interpolatePrevisTransform(object.transform, object.keyframes, time);
    const { min, max } = resolvePrevisObjectBox({ ...object, transform: { ...transform, position: [0, 0, 0], rotation: [0, 0, 0] } });
    const matrix = new Matrix4().makeRotationFromEuler(new Euler(...transform.rotation)).setPosition(...transform.position);
    return new Box3(min, max).applyMatrix4(matrix);
}

function sightTest(objects: PrevisObject[], time: number) {
    // 布景的包围盒覆盖整片街区，不是实心障碍物。对独立可见对象做机位及视线的近似遮挡检查。
    const obstacles = objects.filter((item) => item.kind !== "layout" && !item.modelScene && item.kind !== "actor" && item.primitive !== "character").map((item) => previsObstacleBox(item, time));
    return (position: Vector3, face: Vector3, allowTargetInside = false) => {
        const ray = new Ray(position, face.clone().sub(position).normalize());
        const distance = position.distanceToSquared(face);
        const hit = new Vector3();
        return !obstacles.some((box) => box.containsPoint(position) || ((!allowTargetInside || !box.containsPoint(face)) && ray.intersectBox(box, hit) && position.distanceToSquared(hit) < distance));
    };
}

const up = new Vector3(0, 1, 0);
const sideAngles = [0, 15, -15, 32, -32, 50, -50].map((degrees) => (degrees * Math.PI) / 180);

/** 以当前播放头的站位取景，整组三机位在轴线同侧。只新增镜头，不修改演员、原机位或时间轴。 */
export function createDialogueCoverage(scene: PrevisScene, firstId: string, secondId: string, time: number, viewportAspect?: number): PrevisScene {
    return coverage(scene, "dialogue", firstId, secondId, time, viewportAspect);
}

export function createDramaCoverage(scene: PrevisScene, preset: DramaCoveragePreset, firstId: string, secondId: string, time: number, viewportAspect?: number): PrevisScene {
    return coverage(scene, preset, firstId, secondId, time, viewportAspect);
}

function coverage(scene: PrevisScene, preset: DramaCoveragePreset | "dialogue", firstId: string, secondId: string, time: number, viewportAspect?: number): PrevisScene {
    const source = resolvePrevisActiveShot(scene);
    if (!source) throw new Error("请先建立镜头");
    const aspect = previsAspectValue(source.aspectRatio, viewportAspect);
    const active = resolvePrevisActiveCamera(scene);
    const frame = active && evaluatePrevisCamera(scene, active, time);
    const visibility = createPrevisVisibility(scene.objects);
    const objectsAtTime = scene.objects.filter((item) => visibility.at(item, time));
    const clear = sightTest(objectsAtTime, time);

    if (preset === "wide") {
        if (!frame) throw new Error("请先建立摄影机");
        const target = new Vector3(...frame.target);
        const offset = new Vector3(...frame.position).sub(target);
        if (offset.lengthSq() < 1e-6) offset.set(0, 0, 3);
        for (const scale of [1.6, 1.3, 1.1])
            for (const angle of sideAngles) {
                const position = target.clone().addScaledVector(offset.clone().applyAxisAngle(up, angle), scale);
                position.y = Math.max(0.05, position.y);
                if (clear(position, target, true)) {
                    return appendCoverage(scene, source, [{ name: "环境交代", size: "extreme_wide", position, target, focal: Math.min(28, frame.focalLength) }]);
                }
            }
        throw new Error("当前机位后方有遮挡，请调整摄影机再试");
    }

    const actors = objectsAtTime.filter((item) => item.kind === "actor" || item.primitive === "character").map((item) => dialogueActor(item, time));
    const first = actors.find((actor) => actor.object.id === firstId);
    const second = actors.find((actor) => actor.object.id === secondId);
    // 手臂展开的包围盒会误挡正常的过肩镜头。只检查其他演员的头部与前景身体。
    const visible = (position: Vector3, subject: DialogueActor) => {
        if (!clear(position, subject.face)) return false;
        const line = subject.face.clone().sub(position);
        const length = line.lengthSq();
        return !actors.some((other) => {
            if (other === subject) return false;
            const progress = other.face.clone().sub(position).dot(line) / length;
            if (progress >= 1) return false;
            const hit = position.clone().addScaledVector(line, Math.max(progress, 0));
            return hit.y >= other.min.y && hit.y <= other.max.y && Math.hypot(hit.x - other.face.x, hit.z - other.face.z) < other.height * 0.11;
        });
    };

    if (preset === "group") {
        if (actors.length < 3) throw new Error("多人机位至少需要三位可见演员");
        const objects = actors.map((actor) => actor.object);
        const center = actors.reduce((sum, actor) => sum.add(actor.face), new Vector3()).divideScalar(actors.length);
        const view = frame ? new Vector3(...frame.position).sub(center).setY(0) : new Vector3();
        if (view.lengthSq() < 1e-6) view.set(0, 0, 1);
        view.normalize();
        for (const angle of sideAngles)
            for (const focal of [35, 28, 22]) {
                const direction = view.clone().applyAxisAngle(up, angle).setY(0.16).normalize();
                const bounds = resolvePrevisFrameBounds(objects, undefined, aspect, previsVerticalFov(focal, aspect), direction)!;
                const position = bounds.target.clone().addScaledVector(direction, bounds.fitDistance * 1.1);
                if (actors.every((actor) => visible(position, actor))) return appendCoverage(scene, source, [{ name: "多人全景", size: "wide", position, target: bounds.target, focal }]);
            }
        throw new Error("多人站位有遮挡，请错开演员或移开遮挡物");
    }

    if (!first) throw new Error("请选择一位可见的主角");
    if (preset === "close" && (!second || second === first || first.face.clone().sub(second.face).setY(0).length() <= 0.2)) {
        const view = portrait(
            first,
            "主角特写",
            sideAngles.map((angle) => first.forward.clone().applyAxisAngle(up, angle)),
        );
        if (view) return appendCoverage(scene, source, [view]);
        throw new Error("主角前方有遮挡，请调整站位或移开遮挡物");
    }
    if (!second || second === first) throw new Error("请选择两位不同的可见演员");

    function portrait(subject: DialogueActor, label: string, directions: Vector3[], medium = false): DialogueView | undefined {
        const target = subject.face.clone();
        target.y -= subject.height * (medium ? 0.12 : 0.035);
        const width = subject.height * (medium ? 0.56 : 0.31);
        for (const focal of medium ? [50, 40, 32] : [75, 60, 50])
            for (const direction of directions) {
                const position = subject.face.clone().addScaledVector(direction, previsFramingDistance(width, focal, aspect));
                if (visible(position, subject)) return { name: label + " · " + subject.name, size: medium ? "medium" : "close_up", position, target, focal };
            }
    }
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
    const current = frame ? new Vector3(...frame.position).sub(middle) : null;
    // 并排同向时尽量拍到正脸。面对面时优先沿用原摄影机所在的一侧。
    const facing = first.forward.clone().add(second.forward).dot(side);
    if ((Math.abs(facing) > 1 ? facing : current?.dot(side) || facing) < 0) side.negate();

    const projectedHalf = (direction: Vector3) => Math.max(...[first, second].map(({ half }) => Math.abs(direction.x) * half.x + Math.abs(direction.z) * half.z));
    const frameWidth = Math.max(separation + 2 * projectedHalf(axis), (top - bottom) * aspect) * 1.1;
    const wide = (): DialogueView | undefined => {
        for (const focal of [35, 28, 22]) {
            const distance = (frameWidth * focal) / PREVIS_SENSOR_WIDTH_MM + projectedHalf(side);
            const position = middle.clone().addScaledVector(side, distance);
            if (visible(position, first) && visible(position, second)) return { name: "双人全景", size: "wide", position, target: middle, focal };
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
            if (visible(position, far)) return { name: `过${near.name}肩拍${far.name}`, size: "medium", position, target, focal };
        }
    };

    // 正反打优先靠近视线轴，两台都能看清脸才采用这一侧。过肩保留前景人物。
    const single = (actor: DialogueActor, sign: number, label: string, medium = false) => {
        if (actor.forward.dot(axis) * sign < -0.55) sign *= -1;
        const angles = actor.forward.dot(side) > 0.7 ? [0.3, 0.55, 0, 1] : [1.65, 1, 0.55, 0.2];
        return portrait(
            actor,
            label,
            angles.map((k) =>
                side
                    .clone()
                    .addScaledVector(axis, k * sign)
                    .normalize(),
            ),
            medium,
        );
    };
    for (let attempt = 0; attempt < 2; attempt++, side.negate()) {
        let views: (DialogueView | undefined)[];
        switch (preset) {
            case "dialogue":
                views = [wide(), over(first, second, 1), over(second, first, -1)];
                break;
            case "pair":
                views = [wide()];
                break;
            case "over":
                views = [over(second, first, -1)];
                break;
            case "close":
                views = [single(first, 1, "主角特写")];
                break;
            case "reaction":
                views = [single(second, -1, "听者反应")];
                break;
            case "reverse":
                views = [single(first, 1, "正打", true), single(second, -1, "反打", true)];
                break;
        }
        if (views.every((view): view is DialogueView => !!view)) return appendCoverage(scene, source, views);
    }
    throw new Error("对话机位两侧都有遮挡，请调整站位或移开遮挡物");
}
