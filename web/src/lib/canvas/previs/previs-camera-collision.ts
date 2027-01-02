import { Box3, DoubleSide, Euler, InstancedMesh, Matrix4, Quaternion, Ray, Triangle, Vector3, Mesh, type Object3D, type Scene } from "three";

import { getPrevisMeshBVH } from "@/lib/canvas/previs/previs-mesh-bvh";
import { interpolatePrevisTransform } from "@/lib/canvas/previs/previs-scene";
import { dialogueActor, previsObstacleBox } from "@/lib/canvas/previs/previs-shot-tools";
import { createPrevisSpatialIndex, traversePrevisMeshes } from "@/lib/canvas/previs/previs-spatial-index";
import { createPrevisVisibility, previsBindingAnchorMatrix } from "@/lib/canvas/previs/previs-object-bindings";
import type { PrevisObject, PrevisScene } from "@/types/previs";

type Obstacle = {
    object: PrevisObject;
    world: Box3;
    mesh?: Mesh;
    matrix?: Matrix4;
    local?: Matrix4;
    transparent?: boolean;
};

// 包络镜头到近裁剪面最远角点，给短焦和竖屏留出足够净空。
export function previsCameraClearance(near: number, verticalFov: number, aspect: number) {
    const h = near * Math.tan((verticalFov * Math.PI) / 360);
    return Math.max(0.06, Math.hypot(near, h, h * aspect));
}

// 检测线段穿过三角形内部、两端和三条边。按世界坐标比较距离，兼容非均匀缩放。
// 复核期间不改 live mesh 的材质、可见性、动画时间及世界矩阵。
function createSegmentTest() {
    const ray = new Ray();
    const box = new Box3();
    const localRay = new Ray();
    const localEnd = new Vector3();
    const inverse = new Matrix4();
    const localBox = new Box3();
    const triangle = new Triangle();
    const hit = new Vector3();
    const edgePoint = new Vector3();
    const bounds = new Box3();
    let end: Vector3;
    let lengthSq = 0,
        radius = 0;

    function hitsEdge(a: Vector3, b: Vector3) {
        return ray.distanceSqToSegment(a, b, edgePoint) <= radius * radius && edgePoint.distanceToSquared(ray.origin) <= lengthSq;
    }

    function hitsFace() {
        const { a, b, c } = triangle;
        if (lengthSq && ray.intersectTriangle(a, b, c, false, hit) && hit.distanceToSquared(ray.origin) <= lengthSq) return true;
        if (!radius) return false;
        const r2 = radius * radius;
        if (triangle.closestPointToPoint(ray.origin, hit).distanceToSquared(ray.origin) <= r2) return true;
        if (!lengthSq) return false;
        return triangle.closestPointToPoint(end, hit).distanceToSquared(end) <= r2 || hitsEdge(a, b) || hitsEdge(b, c) || hitsEdge(c, a);
    }

    function test(item: Obstacle) {
        const { world, mesh, matrix } = item;
        bounds.copy(world).expandByScalar(radius);
        if (!bounds.containsPoint(ray.origin) && (!lengthSq || !ray.intersectBox(bounds, hit) || hit.distanceToSquared(ray.origin) > lengthSq)) return false;
        if (!mesh || !matrix) return true;
        const tree = getPrevisMeshBVH(mesh);
        if (tree) {
            inverse.copy(matrix).invert();
            if (!radius) {
                localRay.copy(ray).applyMatrix4(inverse);
                const far = localEnd.copy(end).applyMatrix4(inverse).distanceTo(localRay.origin);
                return !!tree.raycastFirst(localRay, DoubleSide, 0, far);
            }
            localBox.copy(box).applyMatrix4(inverse);
            return tree.shapecast({
                intersectsBounds: (node) => localBox.intersectsBox(node),
                intersectsTriangle: (face) => {
                    triangle.a.copy(face.a).applyMatrix4(matrix);
                    triangle.b.copy(face.b).applyMatrix4(matrix);
                    triangle.c.copy(face.c).applyMatrix4(matrix);
                    return hitsFace();
                },
            });
        }

        const geometry = mesh.geometry;
        const index = geometry.index;
        const { start, count } = geometry.drawRange;
        const limit = Math.min(start + count, index?.count ?? geometry.attributes.position.count);
        const vertex = (i: number, v: Vector3) => mesh.getVertexPosition(index ? index.getX(i) : i, v).applyMatrix4(matrix);
        for (let i = start; i + 2 < limit; i += 3) {
            vertex(i, triangle.a);
            vertex(i + 1, triangle.b);
            vertex(i + 2, triangle.c);
            if (hitsFace()) return true;
        }
        return false;
    }

    function reset(from: Vector3, to: Vector3, clearance: number) {
        ray.origin.copy(from);
        ray.direction.subVectors(to, from);
        lengthSq = ray.direction.lengthSq();
        ray.direction.normalize();
        end = to;
        radius = clearance;
        return box.makeEmpty().expandByPoint(from).expandByPoint(to).expandByScalar(clearance);
    }
    return { test, reset };
}

/** 一次复核共享静态分区。运动物体逐样本更新副本矩阵，不切换工作台播放头。 */
export function createPrevisCollisionQuery(scene: PrevisScene, world: Scene | null) {
    const visibility = createPrevisVisibility(scene.objects);
    const roots = new Map<string, Object3D>();
    world?.updateMatrixWorld(true);
    world?.traverse((root) => {
        if (root.userData.previsObjectId) roots.set(root.userData.previsObjectId, root);
    });
    const fixed: Obstacle[] = [];
    const moving: Obstacle[] = [];
    const pending = new Set<string>();
    const approximated = new Set<string>();
    const bindings = new Map<PrevisObject, { parent: PrevisObject; offset: Matrix4 }>();
    for (const object of scene.objects) {
        if (!visibility.interval(object)) continue;
        if (object.kind === "actor" || object.primitive === "character") {
            moving.push({ object, world: new Box3() });
            continue;
        }
        const root = roots.get(object.id);
        const link = object.binding;
        if (link) {
            const parent = visibility.byId.get(link.parentId);
            const offset = Array.isArray(link.reference) && link.reference.length === 16 ? new Matrix4().fromArray(link.reference) : null;
            if (!parent || !offset || !offset.elements.every(Number.isFinite) || Math.abs(offset.determinant()) <= 1e-12) {
                pending.add(object.name);
                continue;
            }
            offset.invert();
            if (link.bone) {
                // 只读复核可采样父物轨迹，骨骼保留当前局部姿势并在结果中标明近似。
                const bone = previsBindingAnchorMatrix(roots, parent, link.bone);
                const anchor = previsBindingAnchorMatrix(roots, parent);
                if (!bone || !anchor) {
                    pending.add(object.name);
                    continue;
                }
                offset.premultiply(anchor.invert().multiply(bone));
                approximated.add(object.name);
            }
            bindings.set(object, { parent, offset });
        }
        const dynamic = !!object.keyframes.length || !!link;
        const out = dynamic ? moving : fixed;
        const previous = out.length;
        if (root) {
            const toLocal = root.matrixWorld.clone().invert();
            const visit = (visual: Mesh) => {
                const mesh = visual.userData.previsFullGeometry ? new Mesh(visual.userData.previsFullGeometry, visual.material) : visual;
                if (!mesh.geometry.attributes.position) return;
                const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
                if (mats.every((m) => !m.visible || (m.transparent && m.opacity <= 0))) return;
                const transparent = mats.every((m) => (m.transparent && m.opacity < 0.5) || ("transmission" in m && Number(m.transmission) > 0.6));
                if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
                const localBox = mesh.geometry.boundingBox;
                if (!localBox || localBox.isEmpty()) return;
                if (mesh.morphTargetInfluences || "isSkinnedMesh" in mesh || object.activeMotionClipId || object.layout?.crowd) approximated.add(object.name);
                const instances = visual instanceof InstancedMesh ? visual.count : 1;
                for (let i = 0; i < instances; i++) {
                    const matrix = new Matrix4();
                    if (visual instanceof InstancedMesh) visual.getMatrixAt(i, matrix);
                    matrix.premultiply(visual.matrixWorld);
                    out.push({ object, mesh, matrix, world: localBox.clone().applyMatrix4(matrix), local: dynamic ? matrix.clone().premultiply(toLocal) : undefined, transparent });
                }
            };
            // 根组可能只在当前播放头隐藏。内部隐藏分支、批量代理和辅助线仍按原规则筛选。
            if (root.visible || root.userData.previsBatchedProxy) traversePrevisMeshes(root, visit);
            else if (!root.userData.previsCaptureExclude && !root.userData.previsBatchVisual) {
                for (const child of root.children) traversePrevisMeshes(child, visit);
            }
        }
        if (previous === out.length) {
            pending.add(object.name);
            // 组合布景的盒内包含可拍摄空间。没有真实网格时提示待检，不封死整座建筑。
            if (!object.modelScene && object.kind !== "layout") out.push({ object, world: previsObstacleBox(object, 0) });
        }
    }

    const index = createPrevisSpatialIndex(fixed);
    const candidates: Obstacle[] = [];
    const segment = createSegmentTest();
    const matrix = new Matrix4();
    const delta = new Matrix4();
    const position = new Vector3();
    const rotation = new Quaternion();
    const euler = new Euler();
    const scale = new Vector3();
    const sampleMatrix = (object: PrevisObject, time: number, target: Matrix4) => {
        const pose = interpolatePrevisTransform(object.transform, object.keyframes, time);
        return target.compose(position.set(...pose.position), rotation.setFromEuler(euler.set(...pose.rotation)), scale.set(...pose.scale));
    };
    const sampleWorld = (object: PrevisObject, time: number) => {
        sampleMatrix(object, time, matrix);
        const binding = bindings.get(object);
        if (binding) {
            // 与 evaluatePrevisBindings 一致，父物采样矩阵 × 挂点偏移 × 子物原始轨道。
            sampleMatrix(binding.parent, time, delta).multiply(binding.offset);
            matrix.premultiply(delta).decompose(position, rotation, scale);
            matrix.compose(position, rotation.normalize(), scale);
        }
        return matrix;
    };
    const positionAt = (object: PrevisObject, time: number) => {
        if (!visibility.at(object, time) || (object.binding && !bindings.has(object))) return;
        return new Vector3().setFromMatrixPosition(sampleWorld(object, time));
    };
    let currentTime = 0;
    const at = (time: number) => {
        currentTime = time;
        let last: PrevisObject | undefined;
        for (const item of moving) {
            const object = item.object;
            if (!visibility.at(object, time)) continue;
            if (last !== object && (object.binding || item.local)) {
                sampleWorld(object, time);
                last = object;
            }
            if (item.local && item.mesh && item.matrix) {
                item.matrix.multiplyMatrices(matrix, item.local);
                item.world.copy(item.mesh.geometry.boundingBox!).applyMatrix4(item.matrix);
            } else if (object.kind === "actor" || object.primitive === "character") {
                const { height, face, min, max } = dialogueActor(object, time);
                const r = height * 0.11;
                item.world.min.set(face.x - r, min.y, face.z - r);
                item.world.max.set(face.x + r, max.y, face.z + r);
            } else if (object.binding) {
                const { x, y, z } = euler.setFromQuaternion(rotation);
                item.world.copy(previsObstacleBox({ ...object, keyframes: [], transform: { position: position.toArray(), rotation: [x, y, z], scale: scale.toArray() } }, time));
            } else item.world.copy(previsObstacleBox(object, time));
        }
    };
    const clipped = new Vector3();
    const trace = (from: Vector3, to: Vector3, radius = 0, ignoreId?: string, fromTime = currentTime) => {
        const bounds = segment.reset(from, to, radius);
        index.queryBox(bounds, candidates);
        for (const item of moving) if (bounds.intersectsBox(item.world)) candidates.push(item);
        for (const item of candidates) {
            const { object } = item;
            if (object.id === ignoreId || (!radius && item.transparent) || !visibility.at(object, currentTime)) continue;
            if (fromTime < currentTime && !visibility.at(object, fromTime)) {
                // 新出现的物体只检查可见区间内的相机轨迹，避免将之前经过的位置判为穿墙。
                const start = visibility.interval(object)!.start;
                clipped.lerpVectors(from, to, (start - fromTime) / (currentTime - fromTime));
                segment.reset(clipped, to, radius);
                if (segment.test(item)) return object;
                segment.reset(from, to, radius);
            } else if (segment.test(item)) return object;
        }
    };
    at(0);
    return { at, trace, pending, approximated, visibility, positionAt };
}
export type PrevisCollisionQuery = ReturnType<typeof createPrevisCollisionQuery>;
