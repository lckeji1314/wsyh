import { BufferAttribute, InstancedMesh, Matrix4, Vector3, type BufferGeometry, type Camera } from "three";

import type { PrevisRenderQuality } from "./previs-render-quality";

const MEMORY_LIMIT = 32 * 1024 * 1024;

export function canSimplifyPrevisGeometry(geometry: BufferGeometry) {
    const position = geometry.getAttribute("position");
    const count = geometry.index?.count ?? position?.count;
    return (
        !!position &&
        position.itemSize === 3 &&
        position.count <= 120000 &&
        count >= 1800 &&
        count <= 300000 &&
        count % 3 === 0 &&
        geometry.groups.length <= 1 &&
        geometry.drawRange.start === 0 &&
        geometry.drawRange.count >= count &&
        !Object.keys(geometry.morphAttributes).length &&
        !geometry.hasAttribute("skinIndex")
    );
}

/** 近景与远景阈值不同，避免推拉经过临界点时来回切换。 */
export function shouldReducePrevisDetail(quality: PrevisRenderQuality, pixels: number, reduced: boolean) {
    const entry = quality === "economy" ? 148 : 80;
    return quality !== "full" && pixels > 0 && pixels < entry * (reduced ? 1.25 : 1);
}

function triples(geometry: BufferGeometry, channel: string) {
    const attribute = geometry.getAttribute(channel);
    const data = new Float32Array(attribute.count * 3);
    for (let i = 0; i < attribute.count; i++) {
        // getX/Y/Z 同时兼容量化及交错缓冲区。
        data[i * 3] = attribute.getX(i);
        data[i * 3 + 1] = attribute.getY(i);
        data[i * 3 + 2] = attribute.getZ(i);
    }
    return data;
}

type Level = { mesh: InstancedMesh; high: BufferGeometry; radius: number };
function estimateBytes(high: BufferGeometry) {
    const buffers = new Set(Object.values(high.attributes).map((attribute) => attribute.array.buffer));
    let bytes = (high.index?.count ?? high.getAttribute("position").count) * 4;
    for (const buffer of buffers) bytes += buffer.byteLength;
    return bytes;
}

/**
 * 视口暂存屏幕占比很小的静态网格。只在有候选时创建单个 Worker，只传副本，主线程始终可访问原始模型。
 * 简化仅作用于渲染替身。完整网格由模型或道具所有者管理。
 */
export function createPrevisLod(quality: PrevisRenderQuality, invalidate: () => void) {
    let levels: Level[] = [];
    const cache = new Map<BufferGeometry, BufferGeometry | null>();
    let worker: Worker | undefined;
    let running: BufferGeometry | undefined;
    let unavailable = false;
    let bytes = 0;
    const center = new Vector3();
    const local = new Matrix4();

    function disable() {
        unavailable = true;
        worker?.terminate();
        running = undefined;
    }

    function request(high: BufferGeometry) {
        if (running || unavailable || cache.has(high)) return;
        const size = estimateBytes(high);
        if (size + bytes > MEMORY_LIMIT) {
            cache.set(high, null);
            return;
        }
        try {
            if (!worker) {
                worker = new Worker(new URL("./previs-lod.worker.ts", import.meta.url), { type: "module" });
                worker.onerror = disable;
                worker.onmessageerror = disable;
                worker.onmessage = ({ data }: MessageEvent<Uint32Array | null>) => {
                    const source = running;
                    running = undefined;
                    if (source && levels.some((entry) => entry.high === source)) {
                        // 克隆顶点缓冲区，简化版本卸载不能删除 Three 仍用于原件的 GPU 资源。
                        const low = data ? source.clone().setIndex(new BufferAttribute(data, 1)) : null;
                        if (low) {
                            low.clearGroups();
                            low.setDrawRange(0, data!.length);
                            bytes += estimateBytes(source);
                        }
                        cache.set(source, low);
                    }
                    invalidate();
                };
            }
            const positions = triples(high, "position");
            const indices = high.index ? new Uint32Array(high.index.array) : undefined;
            const normals = !indices ? triples(high, "normal") : undefined;
            running = high;
            worker.postMessage({ positions, indices, normals }, [positions.buffer, (indices ?? normals!).buffer]);
        } catch {
            disable();
        }
    }

    function restore() {
        for (const { mesh, high } of levels) mesh.geometry = high;
    }

    return {
        setMeshes(meshes: InstancedMesh[]) {
            restore();
            levels = [];
            const used = new Set<BufferGeometry>();
            for (const mesh of meshes) {
                const high = mesh.geometry;
                if (!canSimplifyPrevisGeometry(high)) continue;
                if (!high.index && (!high.hasAttribute("normal") || Array.isArray(mesh.material) || ("map" in mesh.material && mesh.material.map) || mesh.material.vertexColors)) continue;
                if (!high.boundingSphere) high.computeBoundingSphere();
                if (!mesh.boundingSphere) mesh.computeBoundingSphere();
                let scale = 0;
                for (let i = 0; i < mesh.count; i++) {
                    mesh.getMatrixAt(i, local);
                    scale = Math.max(scale, local.getMaxScaleOnAxis());
                }
                levels.push({ mesh, high, radius: high.boundingSphere!.radius * scale });
                used.add(high);
            }
            for (const [source, low] of cache) {
                if (used.has(source)) continue;
                if (low) bytes -= estimateBytes(source);
                low?.dispose();
                cache.delete(source);
            }
        },
        update(camera: Camera, height: number) {
            let changed = false;
            const projection = Math.abs(camera.projectionMatrix.elements[5]) * height;
            const perspective = camera.projectionMatrix.elements[11] === -1;
            for (const { mesh, high, radius } of levels) {
                const bounds = mesh.boundingSphere!;
                const scale = mesh.matrixWorld.getMaxScaleOnAxis();
                center.copy(bounds.center).applyMatrix4(mesh.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
                const distance = perspective ? -center.z - bounds.radius * scale : 1;
                const pixels = distance > 0 ? (projection * radius * scale) / distance : Infinity;
                let geometry = high;
                if (shouldReducePrevisDetail(quality, pixels, mesh.geometry !== high)) {
                    request(high);
                    geometry = cache.get(high) ?? high;
                }
                if (mesh.geometry !== geometry) {
                    mesh.geometry = geometry;
                    changed = true;
                }
            }
            return changed;
        },
        fullDetail() {
            const reduced = levels.filter(({ mesh, high }) => mesh.geometry !== high);
            restore();
            return () => {
                for (const { mesh, high } of reduced) mesh.geometry = cache.get(high) ?? high;
            };
        },
        dispose() {
            restore();
            levels = [];
            disable();
            cache.forEach((low) => low?.dispose());
            cache.clear();
        },
    };
}
