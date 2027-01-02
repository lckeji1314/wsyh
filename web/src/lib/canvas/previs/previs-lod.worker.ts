import { MeshoptSimplifier } from "meshoptimizer/simplifier";

type Request = { positions: Float32Array; indices?: Uint32Array; normals?: Float32Array };

// 合并非索引、无贴图程序化道具上完全相同的顶点，法线不同的顶点仍保留明暗分界。
function weld(positions: Float32Array, normals: Float32Array) {
    const indices = new Uint32Array(positions.length / 3);
    const seen = new Map<string, number>();
    for (let i = 0, offset = 0; i < indices.length; i++, offset += 3) {
        const key = [positions[offset], positions[offset + 1], positions[offset + 2], normals[offset], normals[offset + 1], normals[offset + 2]].join(",");
        const existing = seen.get(key);
        if (existing === undefined) seen.set(key, i);
        indices[i] = existing ?? i;
    }
    return indices;
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
    let result: Uint32Array | null = null;
    try {
        if (MeshoptSimplifier.supported) {
            await MeshoptSimplifier.ready;
            const indices = data.indices ?? (data.normals && weld(data.positions, data.normals));
            if (indices && indices.every((index) => index < data.positions.length / 3) && data.positions.every(Number.isFinite)) {
                const [reduced] = MeshoptSimplifier.simplify(indices, data.positions, 3, Math.floor(indices.length / 6) * 3, 0.008, ["LockBorder"]);
                if (reduced.length > 0 && reduced.length < indices.length * 0.85) result = reduced;
            }
        }
    } catch {
        // 格式不适用、WASM 不可用时保留全分辨率网格。
    }
    self.postMessage(result, { transfer: result ? [result.buffer] : [] });
};
