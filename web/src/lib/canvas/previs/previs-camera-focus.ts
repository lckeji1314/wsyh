import { Euler, Vector3, type Object3D } from "three";
import { projectPrevisSubject } from "@/lib/canvas/previs/previs-composition";
import { resolvePrevisObjectBox } from "@/lib/canvas/previs/previs-frame-bounds";
import { isPrevisStandardActor, resolvePrevisMannequinProfile, UAL_BONE } from "@/lib/canvas/previs/previs-mannequin";
import { evaluatePrevisActorPose } from "@/lib/canvas/previs/previs-motion";
import { interpolatePrevisKeyframeLift, interpolatePrevisTransform } from "@/lib/canvas/previs/previs-scene";
import type { PrevisCamera, PrevisLensKey, PrevisObject, PrevisScene } from "@/types/previs";
import type { PrevisViewFraming } from "./previs-view-modes";

export const PREVIS_MAX_LENS_KEYS = 256;
export type PrevisLensValues = Omit<PrevisLensKey, "time">;

/** 时间严格递增。首尾以外保持端点，区间内按镜头时间插值，任意方向拖动播放头都可重复求值。 */
export function samplePrevisLens(camera: PrevisCamera, time: number): PrevisLensValues {
    const keys = camera.lensKeys;
    if (!keys?.length) return camera;
    let lo = 0;
    let hi = keys.length - 1;
    if (time <= keys[lo].time) return keys[lo];
    if (time >= keys[hi].time) return keys[hi];
    while (hi - lo > 1) {
        const mid = (lo + hi) >>> 1;
        if (keys[mid].time <= time) lo = mid;
        else hi = mid;
    }
    const a = keys[lo];
    const b = keys[hi];
    const t = (time - a.time) / (b.time - a.time);
    return {
        focalLength: a.focalLength + t * (b.focalLength - a.focalLength),
        aperture: a.aperture + t * (b.aperture - a.aperture),
        focusDistance: a.focusDistance + t * (b.focusDistance - a.focusDistance),
    };
}

export function editPrevisLensKey(camera: PrevisCamera, time: number, patch: Partial<PrevisLensValues> | "delete"): PrevisLensKey[] | undefined {
    const keys = camera.lensKeys ?? [];
    const rest = keys.filter((key) => Math.abs(key.time - time) > 1e-6);
    if (patch === "delete") return rest.length ? rest : undefined;
    if (rest.length >= PREVIS_MAX_LENS_KEYS || !Number.isFinite(time) || time < 0 || time > 60) return camera.lensKeys;
    const { focalLength, aperture, focusDistance } = samplePrevisLens(camera, time);
    const key = { time, focalLength, aperture, focusDistance, ...patch };
    if (!(key.focalLength >= 1 && key.focalLength <= 300 && key.aperture >= 0.7 && key.aperture <= 32 && key.focusDistance >= 0.1 && key.focusDistance <= 200)) return camera.lensKeys;
    return [...rest, key].sort((a, b) => a.time - b.time);
}

type FocusTarget = Pick<PrevisCamera, "focusAnchor" | "focusOffset" | "subjectHeightRatio">;
type Projection = Parameters<typeof projectPrevisSubject>[0];

/** 纯场景求值用于建议机位、离线文本和未加载主体。 */
export function trackPrevisFocus(object: PrevisObject, time: number, camera: Projection, settings: FocusTarget) {
    const transform = interpolatePrevisTransform(object.transform, object.keyframes, time);
    const actor = object.kind === "actor" || object.primitive === "character";
    // 在局部空间计算尺寸和缩放。旋转只在局部转世界时应用一次。
    const { min, max } = resolvePrevisObjectBox({ ...object, transform: { ...transform, position: [0, 0, 0], rotation: [0, 0, 0] } });
    let lift = 0;
    if (isPrevisStandardActor(object)) {
        if (object.travels?.length || object.motions?.length) {
            const pose = evaluatePrevisActorPose(object, time);
            const profile = resolvePrevisMannequinProfile(object.archetype, object.actorProfile);
            lift = Math.max(0, pose.lift) * profile.height + Math.max(0, pose.worldLift);
        } else lift = interpolatePrevisKeyframeLift(object.keyframes, time);
    }
    const rotation = new Euler(...transform.rotation);
    const origin = new Vector3(...transform.position);
    const world = (x: number, y: number, z: number) => new Vector3(x, y + lift * transform.scale[1], z).applyEuler(rotation).add(origin);
    const anchor = settings.focusAnchor ?? (actor ? "eyes" : "center");
    const fraction = { eyes: 0.91, head: 0.93, chest: 0.72, leftHand: 0.49, rightHand: 0.49, center: 0.5, custom: 0.5 }[anchor] ?? 0.5;
    const side = anchor === "leftHand" ? 0.7 : anchor === "rightHand" ? -0.7 : 0;
    const offset = settings.focusOffset;
    const center =
        anchor === "custom" && offset?.length === 3 && offset.every((v) => Number.isFinite(v) && Math.abs(v) <= 100)
            ? world(offset[0] * transform.scale[0], offset[1] * transform.scale[1], offset[2] * transform.scale[2])
            : world((min.x + max.x + side * (max.x - min.x)) / 2, min.y + (max.y - min.y) * fraction, (min.z + max.z) / 2);
    const points: Vector3[] = [];
    // 演员按脚底到头顶计算身高，手臂展开时不会把镜头推远。道具投影全部八个角。
    if (actor) points.push(world(0, min.y, 0), world(0, max.y, 0));
    else for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) points.push(world(x, y, z));
    return projectPrevisSubject(camera, center, points, settings.subjectHeightRatio);
}

/** 仅按当前渲染树查关节，不保留另一镜头、上一幕或上次播放的姿态缓存。 */
export function resolvePrevisFocusJoint(root: Object3D, object: PrevisObject, anchor?: PrevisCamera["focusAnchor"]) {
    const actor = object.kind === "actor" || object.primitive === "character";
    const part = anchor ?? (actor ? "eyes" : "center");
    if (part === "center" || part === "custom") return null;
    const bone = part === "eyes" ? "head" : part;
    const name = isPrevisStandardActor(object) ? UAL_BONE[bone] : object.rig?.boneMap[bone];
    if (!name) return null;
    const model = root.children.find((item) => item.userData.previsObjectId === object.id && item.visible);
    const node = model?.getObjectByName(name);
    if (!node) return null;
    const point = node.getWorldPosition(new Vector3());
    // 当前骨架协议只映射至头部。由颈部到头关节的方向近似眼高，不冒充双眼骨骼。
    if (part === "eyes") {
        const neckName = isPrevisStandardActor(object) ? UAL_BONE.neck : object.rig?.boneMap.neck;
        const neck = neckName && model?.getObjectByName(neckName);
        if (neck) point.addScaledVector(point.clone().sub(neck.getWorldPosition(new Vector3())), 0.5);
    }
    return point.toArray().every(Number.isFinite) ? point : null;
}

/** 在动画和绑定完成后取关节深度。只修正焦平面，保留之前算好的取景和焦距。 */
export function resolvePrevisRenderLens(frame: PrevisViewFraming, scene: Pick<PrevisScene, "objects" | "cameras">, world: Object3D | null, aspect: number) {
    const lens = frame.lens;
    if (!world || !lens?.tracking) return lens;
    const camera = scene.cameras.find((c) => c.id === frame.cameraId);
    const object = camera?.focusSubjectId && scene.objects.find((o) => o.id === camera.focusSubjectId);
    if (!camera || !object) return lens;
    const point = resolvePrevisFocusJoint(world, object, camera.focusAnchor);
    if (!point) return lens;
    const focus = projectPrevisSubject({ ...frame, aspect, gateWidth: lens.gateWidth, focalLength: lens.focalLength }, point, [point]);
    if (!focus?.projection) return lens;
    const { x, y } = focus.projection;
    return { ...lens, focusDistance: focus.focusDistance, projection: lens.projection && { ...lens.projection, x, y } };
}
