import { InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, SkinnedMesh, Vector3, type BufferGeometry, type Object3D, type Scene } from "three";

import { canSimplifyPrevisGeometry } from "./previs-lod";
import type { PrevisObject } from "@/types/previs";

/** 用较长的轴划分空间，避免少量分散对象被固定格网切成大量单件批次。保留每个实例的原编号。 */
export function splitPrevisInstances<T extends { x: number; z: number }>(items: T[], maxCount = 160): T[][] {
    if (items.length <= Math.max(1, maxCount)) return [items];
    let minX = Infinity,
        minZ = Infinity,
        maxX = -Infinity,
        maxZ = -Infinity;
    for (const entry of items) {
        minX = Math.min(minX, entry.x);
        minZ = Math.min(minZ, entry.z);
        maxX = Math.max(maxX, entry.x);
        maxZ = Math.max(maxZ, entry.z);
    }
    // 紧凑的一簇一起进入视锥，切分只会增加提交量。
    if (Math.max(maxX - minX, maxZ - minZ) < 16) return [items];
    const axis = maxX - minX > maxZ - minZ ? "x" : "z";
    const ordered = items.slice().sort((a, b) => a[axis] - b[axis]);
    const cut = Math.floor(ordered.length / 2);
    return [...splitPrevisInstances(ordered.slice(0, cut), maxCount), ...splitPrevisInstances(ordered.slice(cut), maxCount)];
}

type Source = { mesh: Mesh; id: string; x: number; z: number };
type Batch = { visual: InstancedMesh; sources: Source[] };

function staticObject(object: PrevisObject) {
    return (
        object.visible &&
        (object.kind === "prop" || object.kind === "model") &&
        !object.binding &&
        !object.visibleRange &&
        !object.motionPath &&
        !object.keyframes.length &&
        !object.motionClips?.length &&
        !object.boneTracks?.length &&
        !object.activeMotionClipId
    );
}

// 负缩放及复合剪切不能直接用实例法线矩阵；按源材质标识分组并保留每份阴影和图层设置。
function ordinaryMesh(child: Object3D): child is Mesh<BufferGeometry, MeshBasicMaterial | MeshStandardMaterial> {
    if (!(child instanceof Mesh) || child instanceof InstancedMesh || child instanceof SkinnedMesh || child.morphTargetInfluences?.length || child.userData.previsCaptureExclude) return false;
    const mat = child.material;
    if (!(mat instanceof MeshStandardMaterial || mat instanceof MeshBasicMaterial) || !mat.visible || mat.transparent || ("transmission" in mat && mat.transmission)) return false;
    if (child.customDepthMaterial || child.customDistanceMaterial || child.children.length || !(child.matrixWorld.determinant() > 0)) return false;
    const x = new Vector3().setFromMatrixColumn(child.matrixWorld, 0).normalize();
    const y = new Vector3().setFromMatrixColumn(child.matrixWorld, 1).normalize();
    const z = new Vector3().setFromMatrixColumn(child.matrixWorld, 2).normalize();
    return Math.abs(x.dot(y)) < 1e-5 && Math.abs(y.dot(z)) < 1e-5 && Math.abs(z.dot(x)) < 1e-5;
}

function inStaticModel(mesh: Mesh, root: Object3D) {
    for (let item = mesh.parent; item && item !== root; item = item.parent) {
        if (item.userData.previsStaticModel === true) return true;
    }
    return false;
}

/**
 * 只合并绘制提交，保留每件原网格的世界变换和原始 raycast，R3F 仍向原对象派发点击及拖动事件。
 * 选中、动效、不同材质、蒙皮和玻璃继续走独立绘制；没有修改模型模板或 PrevisScene。
 */
export function createPrevisInstanceBatches(scene: Scene, objects: readonly PrevisObject[], selectedId: string | null, allowLod = false) {
    const parents = new Set(objects.map((object) => object.binding?.parentId));
    const staticIds = new Map(objects.filter((object) => object.id !== selectedId && staticObject(object) && !parents.has(object.id)).map((object) => [object.id, object.kind]));
    const groups = new Map<string, Source[]>();
    scene.updateWorldMatrix(true, false);
    const inverse = new Matrix4().copy(scene.matrixWorld).invert();
    for (const root of scene.children) {
        const id: string | undefined = root.userData.previsObjectId;
        if (!id || !staticIds.has(id) || !root.visible) continue;
        root.updateWorldMatrix(false, true);
        root.traverseVisible((mesh) => {
            if (!ordinaryMesh(mesh) || (staticIds.get(id) === "model" && !inStaticModel(mesh, root))) return;
            const key = [mesh.geometry.uuid, mesh.material.uuid, mesh.castShadow, mesh.receiveShadow, mesh.layers.mask, mesh.renderOrder].join(":");
            const entry = { mesh, id, x: mesh.matrixWorld.elements[12], z: mesh.matrixWorld.elements[14] };
            const group = groups.get(key);
            if (group) group.push(entry);
            else groups.set(key, [entry]);
        });
    }
    const batches: Batch[] = [];
    const matrix = new Matrix4();
    for (const group of groups.values()) {
        const first = group[0].mesh;
        // 单个高密网格也可生成独立的远景显示替身，拾取、吸附、导出均以原几何为准。
        if (group.length === 1 && !(allowLod && canSimplifyPrevisGeometry(first.geometry))) continue;
        for (const sources of splitPrevisInstances(group)) {
            const visual = new InstancedMesh(first.geometry, first.material, sources.length);
            visual.castShadow = first.castShadow;
            visual.receiveShadow = first.receiveShadow;
            visual.layers.mask = first.layers.mask;
            visual.renderOrder = first.renderOrder;
            visual.userData.previsBatchVisual = true;
            visual.userData.previsBatchObjectIds = sources.map((item) => item.id);
            visual.raycast = () => {};
            sources.forEach(({ mesh }, index) => visual.setMatrixAt(index, matrix.multiplyMatrices(inverse, mesh.matrixWorld)));
            visual.computeBoundingSphere();
            batches.push({ visual, sources });
        }
    }

    function setIndividual(individual: boolean) {
        for (const { visual, sources } of batches) {
            visual.visible = !individual;
            for (const { mesh } of sources) {
                mesh.visible = individual;
                if (individual) delete mesh.userData.previsBatchedProxy;
                else mesh.userData.previsBatchedProxy = true;
            }
        }
    }
    for (const { visual } of batches) scene.add(visual);
    setIndividual(false);
    return {
        visuals: batches.map(({ visual }) => visual),
        individual() {
            setIndividual(true);
            return () => setIndividual(false);
        },
        dispose() {
            setIndividual(true);
            for (const { visual } of batches) {
                visual.removeFromParent();
                visual.dispose();
            }
            batches.length = 0;
        },
    };
}
