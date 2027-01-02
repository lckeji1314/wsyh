import { nanoid } from "nanoid";
import { Euler, Matrix4, Quaternion, Vector3, type Object3D } from "three";
import type { PrevisHumanoidBone, PrevisObject, PrevisScene, PrevisTransform, PrevisVec3 } from "@/types/previs";
import { isPrevisStandardActor, UAL_BONE } from "./previs-mannequin";
import { interpolatePrevisTransform } from "./previs-scene";
import { resolvePrevisObjectTransformEdit, snapPrevisTime } from "./previs-animation-semantics";

type Binding = NonNullable<PrevisObject["binding"]>;
type Roots = Map<string, Object3D>;

export const isPrevisBindingActor = (object: PrevisObject) => object.kind === "actor" || object.primitive === "character";
export const isPrevisBindingProp = (object: PrevisObject) => !object.modelScene && (object.kind === "prop" || object.kind === "model" || (object.kind === "primitive" && object.primitive !== "character"));

export function previsVisibleAt(object: PrevisObject, time: number) {
    const range = object.visibleRange;
    return object.visible && (!range || (time >= range.start && time < range.end));
}

/** 首个满足 frame / fps >= time 的帧号。反向比较以避免 25 fps 等分数秒乘回后多进一帧。 */
function firstFrameAtOrAfter(time: number, fps: number) {
    const floor = Math.floor(time * fps);
    return floor / fps >= time ? floor : floor + 1;
}

/** 只判断文档约定的可见性。骨骼是否加载、挂点矩阵是否有效由视口另查。 */
export function createPrevisVisibility(objects: readonly PrevisObject[]) {
    const byId = new Map(objects.map((item) => [item.id, item]));
    // 组合只允许一层。悬空引用、自引用和循环都不能把子物件显示在错误的位置。
    const at = (object: PrevisObject, time: number): boolean => {
        if (!previsVisibleAt(object, time)) return false;
        if (!object.binding) return true;
        const parent = byId.get(object.binding.parentId);
        return !!parent && !parent.binding && previsVisibleAt(parent, time);
    };
    const interval = (object: PrevisObject) => {
        if (!object.visible) return null;
        const parent = object.binding && byId.get(object.binding.parentId);
        if (object.binding && (!parent?.visible || parent.binding)) return null;
        const start = Math.max(0, object.visibleRange?.start ?? 0, parent?.visibleRange?.start ?? 0);
        const end = Math.min(object.visibleRange?.end ?? Infinity, parent?.visibleRange?.end ?? Infinity);
        return start < end ? { start, end } : null;
    };
    // 时间段和帧号范围均为左闭右开，短于一帧的区间可能没有任何有效画面。
    const frames = (object: PrevisObject, shot: { duration: number; fps: number }) => {
        const span = interval(object);
        const { duration, fps } = shot;
        if (!span || duration <= 0 || fps <= 0 || !Number.isFinite(duration * fps)) return null;
        const frameCount = Math.max(1, Math.ceil(duration * fps - 1e-8));
        const start = firstFrameAtOrAfter(span.start, fps);
        const end = Math.min(frameCount, firstFrameAtOrAfter(span.end, fps));
        return start < end ? { start, end } : null;
    };
    return { at, byId, interval, frames };
}

// 只检索视口登记的直接子组，避免每帧递归遍历整套 GLB。
function collectRoots(scene: Object3D | null) {
    const roots: Roots = new Map();
    for (const item of scene?.children ?? []) {
        const id = item.userData.previsObjectId;
        if (typeof id === "string") roots.set(id, item);
    }
    return roots;
}

function matrixOf(value: PrevisTransform) {
    return new Matrix4().compose(new Vector3(...value.position), new Quaternion().setFromEuler(new Euler(...value.rotation)), new Vector3(...value.scale));
}

function transformBy(delta: Matrix4, authored: PrevisTransform): PrevisTransform {
    const position = new Vector3();
    const scale = new Vector3();
    const rotation = new Quaternion();
    matrixOf(authored).premultiply(delta).decompose(position, rotation, scale);
    return {
        position: position.toArray(),
        rotation: new Euler().setFromQuaternion(rotation.normalize()).toArray().slice(0, 3) as PrevisVec3,
        scale: scale.toArray(),
    };
}

function poseAt(item: PrevisObject, time: number) {
    return interpolatePrevisTransform(item.transform, item.keyframes, time);
}

function invertible(matrix: Matrix4) {
    return matrix.elements.every(Number.isFinite) && Math.abs(matrix.determinant()) > 1e-12;
}

export function previsBindingAnchorMatrix(roots: Roots, parent: PrevisObject, bone?: PrevisHumanoidBone) {
    const root = roots.get(parent.id);
    if (!root) return null;
    let anchor = root;
    if (bone) {
        // 标准演员的 rig 记录编辑代理名称；手持物必须挂到可见的蒙皮关节。
        const name = isPrevisStandardActor(parent) ? UAL_BONE[bone as keyof typeof UAL_BONE] : parent.rig?.boneMap[bone];
        const node = name && root.getObjectByName(name);
        if (!node) return null;
        anchor = node;
    }
    anchor.updateWorldMatrix(true, false);
    return invertible(anchor.matrixWorld) ? anchor.matrixWorld.clone() : null;
}

function deltaOf(binding: Binding, anchor: Matrix4 | null) {
    if (!anchor || !Array.isArray(binding.reference) || binding.reference.length !== 16) return null;
    const reference = new Matrix4().fromArray(binding.reference);
    return invertible(reference) ? anchor.multiply(reference.invert()) : null;
}

const plans = new WeakMap<PrevisObject[], { tracked: PrevisObject[]; visibility: ReturnType<typeof createPrevisVisibility> }>();
const evaluated = new WeakMap<Object3D, Map<string, Object3D>>();

/**
 * 编辑与离屏取帧均在模型、骨骼求值后调用。绝不把上次结果当作基础姿态，
 * 因而倒拖或重复求同一帧时不会积累误差，也不改变 React 管理的对象层级。
 */
export function evaluatePrevisBindings(scene: Object3D, objects: PrevisObject[], time: number) {
    let plan = plans.get(objects);
    if (!plan) {
        const tracked = objects.filter((item) => item.binding || item.visibleRange);
        plan = { tracked, visibility: createPrevisVisibility(tracked.length ? objects : []) };
        plans.set(objects, plan);
    }
    const previous = evaluated.get(scene);
    if (!plan.tracked.length && !previous) return;
    const roots = collectRoots(scene);
    const touched = new Map<string, Object3D>();
    for (const object of plan.tracked) {
        const child = roots.get(object.id);
        if (!child) continue;
        touched.set(object.id, child);
        child.visible = plan.visibility.at(object, time);
        const link = object.binding;
        if (!link || child.userData.previsTransforming?.()) continue;
        const parent = plan.visibility.byId.get(link.parentId);
        if (!parent || parent.binding) continue;
        const delta = deltaOf(link, previsBindingAnchorMatrix(roots, parent, link.bone));
        if (!delta) {
            child.visible = false;
            continue;
        }
        matrixOf(poseAt(object, time)).premultiply(delta).decompose(child.position, child.quaternion, child.scale);
        child.quaternion.normalize();
        child.updateMatrix();
    }
    // 撤销、解除显隐区间后，R3F 可能认为原属性没变，需要主动恢复。
    previous?.forEach((node, id) => {
        if (touched.has(id) || node !== roots.get(id)) return;
        node.visible = (plan.visibility.byId.get(id) ?? objects.find((item) => item.id === id))?.visible === true;
        node.userData.previsEvaluate?.(time);
    });
    if (touched.size) evaluated.set(scene, touched);
    else evaluated.delete(scene);
}

export function bindPrevisProps(scene: PrevisScene, root: Object3D | null, parentId: string, ids: string[], time: number, bone?: PrevisHumanoidBone, snap = false): PrevisScene {
    const parent = scene.objects.find((item) => item.id === parentId);
    const selected = new Set(ids);
    const children = scene.objects.filter((item) => selected.has(item.id));
    if (!parent || parent.binding || selected.has(parentId) || !selected.size || children.length !== selected.size || !previsVisibleAt(parent, time)) throw new Error("请选择当前可见的独立主对象");
    if (!(isPrevisBindingProp(parent) || isPrevisBindingActor(parent)) || (bone && !isPrevisBindingActor(parent))) throw new Error("骨骼挂点仅适用于演员");
    if (children.some((item) => !isPrevisBindingProp(item) || item.binding) || scene.objects.some((item) => item.binding && selected.has(item.binding.parentId))) throw new Error("请先将道具从已有组合中移出");
    const anchor = previsBindingAnchorMatrix(collectRoots(root), parent, bone);
    if (!anchor) throw new Error("挂点尚未就绪，请检查模型、缩放与骨骼映射");
    return {
        ...scene,
        objects: scene.objects.map((item) => {
            if (!selected.has(item.id)) return item;
            const reference = anchor.clone();
            if (snap) reference.setPosition(...poseAt(item, time).position);
            return { ...item, binding: { parentId, bone, reference: reference.toArray() } };
        }),
    };
}

/** 子物件编辑仍在其原始参考系写帧，避免下一帧再次附加主物件的位移。 */
export function resolvePrevisBoundDrag(scene: Object3D, objects: PrevisObject[], object: PrevisObject, from: PrevisTransform, to: PrevisTransform): [PrevisTransform, PrevisTransform] {
    const binding = object.binding;
    if (!binding) return [from, to];
    const parent = objects.find((item) => item.id === binding.parentId);
    const delta = parent && deltaOf(binding, previsBindingAnchorMatrix(collectRoots(scene), parent, binding.bone));
    if (!delta || !invertible(delta)) return [from, to];
    const inverse = delta.invert();
    return [transformBy(inverse, from), transformBy(inverse, to)];
}

function moveTrack(item: PrevisObject, delta: Matrix4): PrevisObject {
    const path = item.motionPath;
    return {
        ...item,
        transform: transformBy(delta, item.transform),
        keyframes: item.keyframes.map((key) => ({ ...key, transform: transformBy(delta, key.transform) })),
        motionPath: path && { ...path, points: path.points.map((point) => new Vector3(...point).applyMatrix4(delta).toArray()) },
    };
}

/** 将当前挂点的差量烘焙进基础姿态、路径及变换帧，骨骼轨和片段不变。 */
export function unbindPrevisProps(scene: PrevisScene, root: Object3D | null, ids: string[], time: number): PrevisScene {
    const selected = new Set(ids);
    const roots = collectRoots(root);
    const byId = new Map(scene.objects.map((item) => [item.id, item]));
    return {
        ...scene,
        objects: scene.objects.map((item) => {
            const binding = item.binding;
            if (!binding || !selected.has(item.id)) return item;
            const parent = byId.get(binding.parentId);
            const anchor = parent && (previsBindingAnchorMatrix(roots, parent, binding.bone) ?? (!binding.bone ? matrixOf(poseAt(parent, time)) : null));
            const delta = deltaOf(binding, anchor ?? null);
            return { ...(delta ? moveTrack(item, delta) : item), binding: undefined };
        }),
    };
}

export function removePrevisObjectWithBindings(scene: PrevisScene, id: string, root: Object3D | null, time: number) {
    const children = scene.objects.filter((item) => item.binding?.parentId === id).map((item) => item.id);
    const { objects } = children.length ? unbindPrevisProps(scene, root, children, time) : scene;
    return { ...scene, objects: objects.filter((item) => item.id !== id) };
}

export function duplicatePrevisGroup(scene: PrevisScene, parentId: string): PrevisScene {
    const members = scene.objects.filter((item) => item.id === parentId || item.binding?.parentId === parentId);
    if (members.length < 2 || !members.some((item) => item.id === parentId && !item.binding)) throw new Error("请选择已有组合的主对象");
    const newParent = nanoid();
    const offset = new Matrix4().makeTranslation(0.8, 0, 0.8);
    const copies = members.map((original) => {
        const copy = moveTrack(structuredClone(original), offset);
        copy.id = original.id === parentId ? newParent : nanoid();
        copy.name += " · 副本";
        if (copy.binding) {
            copy.binding.parentId = newParent;
            copy.binding.reference = new Matrix4().fromArray(copy.binding.reference).premultiply(offset).toArray();
        }
        for (const frame of copy.keyframes) frame.id = frame.id.startsWith(original.id + "-path-") ? copy.id + frame.id.slice(original.id.length) : nanoid();
        for (const track of copy.boneTracks ?? []) for (const key of track.keyframes) key.id = nanoid();
        for (const clip of copy.motionClips ?? []) {
            const id = nanoid();
            if (copy.activeMotionClipId === clip.id) copy.activeMotionClipId = id;
            clip.id = id;
        }
        for (const clip of [...(copy.motions ?? []), ...(copy.travels ?? [])]) clip.id = nanoid();
        return copy;
    });
    return { ...scene, objects: [...scene.objects, ...copies] };
}

/** 面朝 +Z。保留站位时仅转向；排位时以主角为一端，将对手摆成向心弧。 */
export function arrangePrevisDialogue(scene: PrevisScene, ids: string[], time: number, spacing?: number): PrevisScene {
    const shot = scene.shots.find((item) => item.id === scene.activeShotId);
    const t = snapPrevisTime(time, shot?.fps ?? 24);
    const byId = new Map(scene.objects.map((item) => [item.id, item]));
    if (
        ids.length < 2 ||
        new Set(ids).size !== ids.length ||
        !ids.every((id) => {
            const item = byId.get(id);
            return item && isPrevisBindingActor(item) && previsVisibleAt(item, t);
        })
    )
        throw new Error("请选择两位以上当前可见的演员");
    const poses = ids.map((id) => poseAt(byId.get(id)!, t));
    const first = poses[0];
    if (spacing !== undefined && (!Number.isFinite(spacing) || spacing < 0.5 || spacing > 20)) throw new Error("请将间距设在 0.5 至 20 米之间");
    const positions = poses.map((pose, index): PrevisVec3 => {
        if (index === 0 || !spacing) return pose.position;
        // 以相邻演员的弦长决定半径。主角位于圆上，其他演员依次占用其余等分点。
        const radius = spacing / (2 * Math.sin(Math.PI / poses.length));
        const angle = first.rotation[1] + (2 * Math.PI * index) / poses.length;
        return [first.position[0] + radius * (Math.sin(first.rotation[1]) - Math.sin(angle)), pose.position[1], first.position[2] + radius * (Math.cos(first.rotation[1]) - Math.cos(angle))];
    });
    const center = positions.reduce((sum, point) => sum.add(new Vector3(...point)), new Vector3()).divideScalar(positions.length);
    return {
        ...scene,
        objects: scene.objects.map((item) => {
            const index = ids.indexOf(item.id);
            if (index < 0) return item;
            const rendered = poses[index];
            const position = positions[index];
            const dx = center.x - position[0],
                dz = center.z - position[2];
            if (Math.hypot(dx, dz) < 0.001 && poses.length === 2) throw new Error("演员站位重叠，请先按间距排位");
            const rotation: PrevisVec3 = Math.hypot(dx, dz) < 0.001 ? rendered.rotation : [0, Math.atan2(dx, dz), 0];
            const edit = resolvePrevisObjectTransformEdit({ base: item.transform, keyframes: item.keyframes, rendered, edited: { ...rendered, position, rotation }, autoKey: !!item.keyframes.length, time: t });
            return { ...item, transform: edit.transform, keyframes: edit.keyframes };
        }),
    };
}
