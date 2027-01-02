import { Matrix4, Mesh, Ray, StaticDrawUsage, type BufferGeometry, type Intersection, type Object3D, type Raycaster } from "three";
import { MeshBVH, type SerializedBVH } from "three-mesh-bvh";

import type { PrevisBVHInput } from "@/lib/canvas/previs/previs-mesh-bvh.worker";
import { measurePrevis, previsOptimizationEnabled, recordPrevisTiming } from "@/lib/canvas/previs/previs-performance";
import { traversePrevisMeshes } from "@/lib/canvas/previs/previs-spatial-index";

const MIN_TRIANGLES = 2048;
// 每次只复制一个网格。除输入副本外，给三角形边界、间接索引和节点预留构建空间。
const MAX_BUILD_BYTES = 128 * 1024 * 1024;

type Build = {
    geometry: BufferGeometry;
    valid: () => boolean;
    users: number;
    tree?: MeshBVH;
};

const geometries = new WeakMap<BufferGeometry, Build>();
const bindings = new WeakMap<Mesh, { build: Build; users: number }>();
const pending = new Set<Build>();
let active: Build | undefined;
let worker: Worker | undefined;
let unavailable = false;
let scheduled = false;

// 让刚挂载的模型先获得一次绘制机会。等待期间仍使用原始射线检测，卸载时从 pending 删除即可。
function requestBuild() {
    if (active || scheduled || !pending.size || unavailable) return;
    scheduled = true;
    const start = () => {
        scheduled = false;
        runNext();
    };
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return queueMicrotask(start);
    window.requestAnimationFrame(() => {
        if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(start, { timeout: 120 });
        else window.setTimeout(start, 0);
    });
}

function closeWorker() {
    worker?.terminate();
    worker = undefined;
    active = undefined;
}

function disableWorker() {
    closeWorker();
    pending.clear();
    unavailable = true;
}

function runNext(): void {
    if (active) return;
    const build = pending.values().next().value;
    if (!build) return closeWorker();
    pending.delete(build);
    if (!build.valid()) return queueMicrotask(runNext);

    try {
        const started = performance.now();
        const current = (worker ??= new Worker(new URL("./previs-mesh-bvh.worker.ts", import.meta.url), { type: "module" }));
        active = build;
        current.onmessage = ({ data }: MessageEvent<SerializedBVH | null>) => {
            if (current !== worker || active !== build) return;
            active = undefined;
            try {
                if (data && build.valid()) {
                    build.tree = MeshBVH.deserialize(data, build.geometry, { setIndex: false });
                    recordPrevisTiming("bvhBuild", performance.now() - started);
                }
            } catch {
                // 索引版本不匹配或资源已变化，不影响预演模型的正常显示和拾取。
            }
            runNext();
        };
        current.onerror = current.onmessageerror = () => {
            if (current === worker) disableWorker();
        };
        const { position } = build.geometry.attributes;
        const input: PrevisBVHInput = {
            position: position.array.slice(),
            normalized: position.normalized,
            stride: "data" in position ? position.data.stride : 0,
            offset: "data" in position ? position.offset : 0,
            index: build.geometry.index?.array.slice(),
        };
        current.postMessage(input, input.index ? [input.position.buffer, input.index.buffer] : [input.position.buffer]);
        recordPrevisTiming("bvhDispatch", performance.now() - started);
    } catch {
        // Worker 被浏览器禁用或资源不足时降级，避免持续重试。
        disableWorker();
    }
}

function schedule(geometry: BufferGeometry) {
    const { position } = geometry.attributes;
    const { index } = geometry;
    const buffer = "data" in position ? position.data : position;
    const version = buffer.version;
    const indexVersion = index?.version;
    const build: Build = {
        users: 0,
        geometry,
        valid: () => geometry.attributes.position === position && buffer.version === version && geometry.index === index && index?.version === indexVersion && geometry.drawRange.start === 0 && geometry.drawRange.count >= (index?.count ?? position.count),
    };
    geometries.set(geometry, build);
    pending.add(build);
    requestBuild();
    return build;
}

/** 模型切换、变形、材质改成多组或顶点版本变化时按原生网格处理。 */
export function getPrevisMeshBVH(mesh: Mesh) {
    const build = bindings.get(mesh)?.build;
    if (build?.tree && mesh.geometry === build.geometry && !Array.isArray(mesh.material) && !mesh.morphTargetInfluences && build.valid()) return build.tree;
    return undefined;
}

const localRay = new Ray();
const inverse = new Matrix4();

function raycast(this: Mesh, caster: Raycaster, intersections: Intersection[]) {
    measurePrevis("meshPick", () => {
        const tree = getPrevisMeshBVH(this);
        if (!tree || !this.material) return Mesh.prototype.raycast.call(this, caster, intersections);
        localRay.copy(caster.ray).applyMatrix4(inverse.copy(this.matrixWorld).invert());
        // 需要所有命中，不能漏掉斜面下方的有效支撑面。等距时保持原始三角形顺序。
        const hits = tree.raycast(localRay, this.material);
        if (hits.length > 1) hits.sort((a, b) => a.faceIndex! - b.faceIndex!);
        for (const hit of hits) {
            hit.point.applyMatrix4(this.matrixWorld);
            hit.distance = hit.point.distanceTo(caster.ray.origin);
            if (hit.distance < caster.near || hit.distance > caster.far) continue;
            hit.object = this;
            intersections.push(hit);
        }
    });
}

function eligible(mesh: Mesh) {
    const { geometry } = mesh;
    const { position } = geometry.attributes;
    if (mesh.raycast !== Mesh.prototype.raycast || Array.isArray(mesh.material) || mesh.morphTargetInfluences || geometry.morphAttributes.position?.length || geometry.boundsTree) return false;
    if (!position || position.itemSize !== 3 || "isFloat16BufferAttribute" in position || ("data" in position ? position.data : position).usage !== StaticDrawUsage) return false;
    if (geometry.index && geometry.index.usage !== StaticDrawUsage) return false;
    const count = geometry.index?.count ?? position.count;
    const bytes = position.array.byteLength + (geometry.index?.array.byteLength ?? 0) + (count / 3) * 32;
    return count >= MIN_TRIANGLES * 3 && count % 3 === 0 && bytes <= MAX_BUILD_BYTES && geometry.drawRange.start === 0 && geometry.drawRange.count >= count;
}

/** 只替换当前视口内可加速 Mesh 的 raycast，缓存随最后一个网格解绑而释放。 */
export function registerPrevisStaticMeshes(root: Object3D) {
    if (unavailable || typeof Worker === "undefined" || !previsOptimizationEnabled("bvh")) return;
    const meshes: Mesh[] = [];
    traversePrevisMeshes(root, (mesh) => {
        const binding = bindings.get(mesh);
        if (binding) {
            binding.users++;
        } else {
            if (!eligible(mesh)) return;
            const build = geometries.get(mesh.geometry) ?? schedule(mesh.geometry);
            build.users++;
            bindings.set(mesh, { build, users: 1 });
            mesh.raycast = raycast;
        }
        meshes.push(mesh);
    });
    return () => {
        for (const mesh of meshes) {
            const binding = bindings.get(mesh);
            if (!binding || --binding.users > 0) continue;
            bindings.delete(mesh);
            if (mesh.raycast === raycast) mesh.raycast = Mesh.prototype.raycast;
            const { build } = binding;
            if (--build.users > 0) continue;
            geometries.delete(build.geometry);
            pending.delete(build);
            if (active === build) {
                closeWorker();
                requestBuild();
            }
        }
        meshes.length = 0;
    };
}
