import { Box3, EdgesGeometry, InstancedMesh, LineBasicMaterial, LineSegments, Matrix3, Matrix4, Mesh, MeshBasicMaterial, PlaneGeometry, Raycaster, Vector3, type Group, type Intersection, type Object3D } from "three";

import { measurePrevis } from "@/lib/canvas/previs/previs-performance";
import { createPrevisSpatialIndex, traversePrevisMeshes } from "@/lib/canvas/previs/previs-spatial-index";
import type { PrevisObject, PrevisVec3 } from "@/types/previs";

const FACE_DISTANCE = 0.12;
const UP = new Vector3(0, 1, 0);
const DOWN = new Vector3(0, -1, 0);

// 每段手势只采集一次实物网格。以道具朝向为基准合并包围盒，旋转墙面不按外接矩形吸附。
function readBody(root: Object3D) {
    root.updateWorldMatrix(true, true);
    const local = new Box3();
    const meshes: Mesh[] = [];
    const inverse = new Matrix4().makeRotationY(-root.rotation.y);
    inverse.multiply(new Matrix4().makeTranslation(-root.position.x, -root.position.y, -root.position.z));
    const box = new Box3();
    const relation = new Matrix4();
    traversePrevisMeshes(root, (mesh) => {
        const source = mesh instanceof InstancedMesh ? mesh : mesh.geometry;
        if (!source.boundingBox) source.computeBoundingBox();
        if (!source.boundingBox) return;
        local.union(box.copy(source.boundingBox).applyMatrix4(relation.multiplyMatrices(inverse, mesh.matrixWorld)));
        meshes.push(mesh);
    });
    if (local.isEmpty()) return null;
    const angle = root.rotation.y;
    const center = local.getCenter(new Vector3()).applyAxisAngle(UP, angle).add(root.position);
    const half = local.getSize(new Vector3()).multiplyScalar(0.5);
    const axes = [new Vector3(1, 0, 0).applyAxisAngle(UP, angle), new Vector3(0, 0, 1).applyAxisAngle(UP, angle)];
    const radius = (normal: Vector3) => Math.abs(axes[0].dot(normal)) * half.x + Math.abs(axes[1].dot(normal)) * half.z;
    return { center, half, axes, radius, meshes, world: local.applyMatrix4(inverse.invert()) };
}

type Body = NonNullable<ReturnType<typeof readBody>>;

/** 只给平移使用。沿单根轴只允许该轴上的邻面贴合，手动高度和摄影机不参与。 */
export function createPrevisObjectSnap(target: Group, object: PrevisObject) {
    const snap = measurePrevis("snapStart", () => prepareSnap(target, object));
    if (!snap) return null;
    return { dispose: snap.dispose, move: (...args: Parameters<typeof snap.move>) => measurePrevis("snap", () => snap.move(...args)) };
}

function prepareSnap(target: Group, object: PrevisObject) {
    const parent = target.parent;
    if (!parent || object.kind === "layout" || object.modelScene || object.kind === "billboard") return null;
    const moving = readBody(target);
    if (!moving) return null;
    const others: Body[] = [];
    for (const peer of parent.children) {
        if (peer === target || !peer.visible || !peer.userData.previsSupport) continue;
        const body = readBody(peer);
        if (body) others.push(body);
    }
    if (!others.length) return null;
    const index = createPrevisSpatialIndex(others);
    const nearby: Body[] = [];
    const hits: Intersection[] = [];
    const region = new Box3();
    // 侧贴合按对方的两条局部轴投影，粗筛范围须覆盖该朝向下投影矩形的四角。
    const reach = Math.SQRT2 * Math.hypot(moving.half.x, moving.half.z) + FACE_DISTANCE;
    const actor = object.kind === "actor" || object.primitive === "character";
    const footOffset = actor ? 0 : target.position.y - moving.world.min.y;
    const initialFoot = target.position.y - footOffset;
    const offset = moving.center.clone().sub(target.position);
    const probe = new Raycaster();
    const normal = new Vector3();
    const matrix = new Matrix3();
    const center = new Vector3();
    const difference = new Vector3();
    const instance = new Matrix4();
    const supports = (hit: Intersection) => {
        if (!hit.face) return false;
        let world = hit.object.matrixWorld;
        if (hit.object instanceof InstancedMesh && hit.instanceId !== undefined) {
            hit.object.getMatrixAt(hit.instanceId, instance);
            world = instance.premultiply(world);
        }
        return normal.copy(hit.face.normal).applyNormalMatrix(matrix.getNormalMatrix(world)).y >= 0.88;
    };
    const pointerSurface = (pointer: Raycaster) => {
        let nearest: Intersection | undefined;
        for (const { meshes } of index.queryRay(pointer.ray, nearby)) {
            hits.length = 0;
            const hit = pointer.intersectObjects(meshes, false, hits)[0];
            if (hit && (!nearest || hit.distance < nearest.distance)) nearest = hit;
        }
        return nearest && supports(nearest) ? nearest.point : undefined;
    };

    // 包围盒仅用于粗筛。支撑高度从可见网格的向上表面求得，穿过空洞的射线不会误落在盒顶。
    const supportAt = (x: number, z: number, limit: number) => {
        probe.ray.origin.set(x, limit + 0.001, z);
        probe.ray.direction.copy(DOWN);
        let height = 0;
        region.min.set(x, 0, z);
        region.max.set(x, limit, z);
        for (const { world, meshes } of index.queryBox(region, nearby)) {
            if (world.max.y <= height) continue;
            hits.length = 0;
            for (const hit of probe.intersectObjects(meshes, false, hits)) {
                if (hit.point.y <= height) break;
                if (!supports(hit)) continue;
                height = hit.point.y;
                break;
            }
        }
        return height;
    };
    const startedOnSurface = initialFoot > 0.01 && Math.abs(initialFoot - supportAt(moving.center.x, moving.center.z, initialFoot + 0.02)) < 0.02;
    const guide = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ color: "#5eead4", transparent: true, opacity: 0.32, depthWrite: false, depthTest: false }));
    const border = new LineSegments(new EdgesGeometry(guide.geometry), new LineBasicMaterial({ color: "#5eead4", transparent: true, depthWrite: false, depthTest: false }));
    guide.userData.previsCaptureExclude = true;
    guide.raycast = border.raycast = () => {};
    guide.visible = false;
    guide.rotation.order = "YXZ";
    guide.rotation.set(-Math.PI / 2, target.rotation.y, 0);
    guide.scale.set(Math.max(0.1, moving.half.x * 2), Math.max(0.1, moving.half.z * 2), 1);
    guide.renderOrder = 100;
    border.renderOrder = 101;
    guide.add(border);
    parent.add(guide);

    return {
        move(raw: PrevisVec3, axes: string, bypass: boolean, pointer?: Raycaster): PrevisVec3 {
            guide.visible = false;
            if (bypass || axes.includes("Y")) return raw;
            let [x, y, z] = raw;
            center.set(x, y, z).add(offset);
            const followSurface = axes === "XZ" && (initialFoot <= 0.01 || startedOnSurface);
            let limit = initialFoot + 1.5;
            if (followSurface) {
                // 斜视时指针所指台面与地面交点相距很远。直接拖动以指针所指的真实表面为准。
                const surface = pointer && pointerSurface(pointer);
                if (surface && surface.y > 0) {
                    x = surface.x - offset.x;
                    z = surface.z - offset.z;
                    y = surface.y + footOffset;
                    limit = surface.y + 0.02;
                    center.set(x, y, z).add(offset);
                } else {
                    const height = supportAt(center.x, center.z, limit);
                    if (height > 0 || startedOnSurface) y = height + footOffset;
                }
            }
            center.y = y + offset.y;
            let best = FACE_DISTANCE;
            let dx = 0,
                dz = 0;
            region.min.set(center.x - reach, center.y - moving.half.y, center.z - reach);
            region.max.set(center.x + reach, center.y + moving.half.y, center.z + reach);
            for (const other of index.queryBox(region, nearby)) {
                difference.subVectors(center, other.center);
                if (Math.abs(difference.y) >= moving.half.y + other.half.y - 0.001) continue;
                for (let index = 0; index < 2; index++) {
                    const axis = other.axes[index];
                    const tangent = other.axes[1 - index];
                    const distance = difference.dot(axis);
                    if (Math.abs(distance) < 0.0001) continue;
                    const gap = (other.radius(axis) + moving.radius(axis)) * Math.sign(distance) - distance;
                    if (Math.abs(gap) > best || Math.abs(difference.dot(tangent)) > other.radius(tangent) + moving.radius(tangent)) continue;
                    const nx = axes.includes("X") ? axis.x : 0;
                    const nz = axes.includes("Z") ? axis.z : 0;
                    const strength = nx * nx + nz * nz;
                    if (strength < 0.001 || Math.abs(gap) > best * Math.sqrt(strength)) continue;
                    dx = (nx * gap) / strength;
                    dz = (nz * gap) / strength;
                    best = Math.hypot(dx, dz);
                }
            }
            x += dx;
            z += dz;
            // 侧贴合可能把脚底移出台面或推入空洞。保留手动抬高与单轴约束。
            if (followSurface && (dx !== 0 || dz !== 0)) y = supportAt(x + offset.x, z + offset.z, limit) + footOffset;
            guide.visible = true;
            guide.position.set(x + offset.x, y - footOffset + 0.005, z + offset.z);
            return [x, y, z];
        },
        dispose() {
            guide.removeFromParent();
            guide.geometry.dispose();
            guide.material.dispose();
            border.geometry.dispose();
            border.material.dispose();
        },
    };
}
