import { Box3, LoaderUtils, Matrix4, Mesh, Vector3, type AnimationClip, type InstancedMesh, type Material, type Object3D, type SkinnedMesh, type Texture } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { SkeletonUtils } from "three-stdlib";

import { previsLibraryModelUrl } from "./previs-model-paths";
import { recordPrevisTiming } from "./previs-performance";
import { disposePrevisTemplateScenes } from "./previs-resources";

export type PrevisModelSource = { libraryId?: string; storageKey?: string; url?: string };

export type PrevisModelTemplate = {
    scene: Object3D;
    scenes: Object3D[];
    animations: AnimationClip[];
    bounds: Box3;
    isStatic: boolean;
    estimatedBytes?: number;
};

/** 模板只读，实际挂载的对象独立持有变换、骨架和形变权重。 */
export function clonePrevisModel(template: PrevisModelTemplate) {
    const clone = template.isStatic ? template.scene.clone() : SkeletonUtils.clone(template.scene);
    clone.userData.previsStaticModel = template.isStatic;
    return clone;
}

// 只复用位置属性及线性变换完全相同的顶点极值。旋转、剪切后先逐顶点求极值，不能旋转局部 AABB 代替。
function staticBounds(meshes: Mesh[]) {
    const cache = new Map<Mesh["geometry"]["attributes"]["position"], Map<string, Box3>>();
    const bounds = new Box3();
    const linear = new Matrix4();
    const vertex = new Vector3();
    const translation = new Vector3();
    for (const mesh of meshes) {
        const position = mesh.geometry.attributes.position;
        let variants = cache.get(position);
        if (!variants) {
            variants = new Map();
            cache.set(position, variants);
        }
        linear.copy(mesh.matrixWorld).setPosition(0, 0, 0);
        const key = linear.elements.join(",");
        let local = variants.get(key);
        if (!local) {
            local = new Box3();
            for (let i = 0; i < position.count; i++) local.expandByPoint(vertex.fromBufferAttribute(position, i).applyMatrix4(linear));
            variants.set(key, local);
        }
        if (local.isEmpty()) continue;
        translation.setFromMatrixPosition(mesh.matrixWorld);
        bounds.min.min(vertex.copy(local.min).add(translation));
        bounds.max.max(vertex.copy(local.max).add(translation));
    }
    return bounds;
}

/** 仅在模板初次解析时执行。沿用静态判定的遍历收集网格与贴图，不在实例挂载时重算。 */
export function inspectPrevisModelTemplate(scene: Object3D, animations: AnimationClip[], bufferBytes: number) {
    scene.updateMatrixWorld(true);
    const meshes: Mesh[] = [];
    const materials = new Set<Material>();
    let isStatic = !animations.length;
    let canReuse = true;
    scene.traverse((child) => {
        const mesh = child as Mesh;
        if ((child as SkinnedMesh).isSkinnedMesh || mesh.morphTargetInfluences?.length || (mesh.geometry && Object.keys(mesh.geometry.morphAttributes).length)) isStatic = false;
        if (!mesh.geometry) return;
        if (Array.isArray(mesh.material)) mesh.material.forEach((material) => materials.add(material));
        else if (mesh.material) materials.add(mesh.material);
        const m = mesh.matrixWorld.elements;
        if (!mesh.isMesh || (mesh as InstancedMesh).isInstancedMesh || mesh.getVertexPosition !== Mesh.prototype.getVertexPosition || !mesh.geometry.attributes.position || m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) canReuse = false;
        meshes.push(mesh);
    });
    const bounds = isStatic && canReuse ? staticBounds(meshes) : new Box3().setFromObject(scene, true);
    if (bounds.isEmpty() || ![...bounds.min.toArray(), ...bounds.max.toArray()].every(Number.isFinite)) throw new Error("模型空间范围无效");
    let estimatedBytes = bufferBytes;
    const images = new Set<unknown>();
    for (const material of materials) {
        for (const value of Object.values(material)) {
            if (!(value as Texture | null)?.isTexture) continue;
            const image = (value as Texture).image as { width?: number; height?: number } | null;
            if (!image?.width || !image.height || images.has(image)) continue;
            images.add(image);
            estimatedBytes += image.width * image.height * 4;
        }
    }
    return { bounds, isStatic, estimatedBytes };
}

export async function loadPrevisModelTemplate(source: PrevisModelSource, signal: AbortSignal): Promise<PrevisModelTemplate> {
    let url = source.url;
    if (source.libraryId) {
        url = previsLibraryModelUrl(source.libraryId);
    } else if (source.storageKey) {
        const { resolveMediaUrl } = await import("@/services/file-storage");
        signal.throwIfAborted();
        url = await resolveMediaUrl(source.storageKey, url);
    }
    signal.throwIfAborted();
    if (!url) throw new Error("模型地址无效");
    const fetchStart = performance.now();
    const response = await fetch(url, { credentials: "same-origin", signal });
    if (!response.ok) throw new Error("模型加载失败");
    const bytes = await response.arrayBuffer();
    recordPrevisTiming("fetch", performance.now() - fetchStart);
    signal.throwIfAborted();
    const loader = new GLTFLoader();
    // 读取解析器已处理过的扩展列表，普通 GLB 不加载解码器，也不重复解码 JSON 块。
    loader.register((parser) => ({
        name: "PrevisMeshopt",
        async beforeRoot() {
            const extensions = parser.json.extensionsUsed;
            if (!extensions?.includes("EXT_meshopt_compression") && !extensions?.includes("KHR_meshopt_compression")) return;
            const { MeshoptDecoder } = await import("three/examples/jsm/libs/meshopt_decoder.module.js");
            signal.throwIfAborted();
            parser.options.meshoptDecoder = MeshoptDecoder;
        },
    }));
    const start = performance.now();
    const { scene, scenes, animations, parser } = await loader.parseAsync(bytes, LoaderUtils.extractUrlBase(url));
    try {
        recordPrevisTiming("parse", performance.now() - start);
        signal.throwIfAborted();
        const boundsStart = performance.now();
        let bufferBytes = 0;
        for (const buffer of parser.json.buffers ?? []) bufferBytes += buffer.byteLength;
        const info = inspectPrevisModelTemplate(scene, animations, Math.max(bytes.byteLength, bufferBytes));
        recordPrevisTiming("bounds", performance.now() - boundsStart);
        // 避免缓存 GLTFParser 和整个原始二进制文件。
        return { scene, scenes, animations, ...info };
    } catch (error) {
        disposePrevisTemplateScenes(scenes);
        throw error;
    }
}
