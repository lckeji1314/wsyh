import { BufferAttribute, BufferGeometry, InterleavedBuffer, InterleavedBufferAttribute, type TypedArray } from "three";
import { MeshBVH } from "three-mesh-bvh";

export type PrevisBVHInput = {
    position: TypedArray;
    normalized: boolean;
    stride: number;
    offset: number;
    index?: TypedArray;
};

self.onmessage = ({ data }: MessageEvent<PrevisBVHInput>) => {
    try {
        const geometry = new BufferGeometry();
        // GLB 的量化和交错属性必须以原 stride、offset 和 normalized 解码。
        const position = data.stride ? new InterleavedBufferAttribute(new InterleavedBuffer(data.position, data.stride), 3, data.offset, data.normalized) : new BufferAttribute(data.position, 3, data.normalized);
        geometry.setAttribute("position", position);
        if (data.index) geometry.setIndex(new BufferAttribute(data.index, 1));

        // 0.8.3 运行时支持 indirect，但尚未将它写入声明。保留原三角形顺序与 faceIndex。
        const options = { indirect: true, setBoundingBox: false };
        const tree = new MeshBVH(geometry, options);
        const { roots, indirectBuffer } = MeshBVH.serialize(tree, { cloneBuffers: false }) as { roots: ArrayBuffer[]; indirectBuffer?: Uint16Array | Uint32Array };
        if (!indirectBuffer) throw new Error("Missing indirect BVH");
        self.postMessage({ roots, indirectBuffer }, { transfer: [...roots, indirectBuffer.buffer] });
    } catch {
        // 无法建立索引时主线程继续使用 Three 原生求交。
        self.postMessage(null);
    }
};
