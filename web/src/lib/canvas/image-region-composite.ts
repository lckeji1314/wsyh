import { MAX_LAYER_PIXELS } from "@/lib/canvas/canvas-image-layers";
import { readFileAsDataUrl } from "@/lib/image-utils";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getResourceBlob, refreshResource, resourceStorageKey } from "@/services/api/resources";
import { pngBlob } from "@/services/canvas-image-layer-compositor";

export type RegionProtection = { sourceResourceId: string; maskResourceId: string; feather: number };
export const MAX_REGION_FEATHER = 32;

async function readRegionImage(id: string, signal: AbortSignal) {
    const session = captureUserSession();
    signal.throwIfAborted();
    if (!id || !session.userId || session.userId === "guest" || session.scope !== session.userId) throw new Error("请在原个人工作区读取返修素材");
    const image = await refreshResource(id);
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    if (image.id !== id || image.userId !== session.userId || image.status !== "ready" || image.kind !== "image") throw new Error("返修素材未就绪或不属于当前账号");
    const blob = await getResourceBlob(resourceStorageKey(id), "browser-process");
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    if (!blob?.size) throw new Error("无法读取返修素材，请重新核对作品");
    return blob;
}

export async function loadRegionMask(maskResourceId: string, signal: AbortSignal) {
    const blob = await readRegionImage(maskResourceId, signal);
    if (blob.type !== "image/png") throw new Error("返修蒙版必须为 PNG 图片");
    const url = await readFileAsDataUrl(blob);
    signal.throwIfAborted();
    return url;
}

// 蒙版透明处可编辑。两遍距离扫描只在选区内部衰减，避免模糊蒙版把新图带到选区外。
function innerWeights(mask: ImageData, feather: number) {
    const { data, width, height } = mask;
    const weights = new Uint8Array(width * height);
    const radius = Math.max(1, feather * 3);
    let selected = false;
    for (let i = 0; i < weights.length; i++) {
        const alpha = data[i * 4 + 3];
        if (alpha === 255) continue;
        if (alpha !== 0) throw new Error("返修蒙版已发生变化，请重新选择区域");
        weights[i] = radius;
        selected = true;
    }
    if (!selected) throw new Error("返修蒙版没有可修改区域");
    if (feather) {
        for (const step of [1, -1]) {
            for (let i = step === 1 ? 0 : weights.length - 1; i >= 0 && i < weights.length; i += step) {
                if (!weights[i]) continue;
                const x = i % width;
                const previous = i - width * step;
                let d = weights[i];
                if (x - step >= 0 && x - step < width) d = Math.min(d, weights[i - step] + 3);
                if (previous >= 0 && previous < weights.length) {
                    d = Math.min(d, weights[previous] + 3);
                    if (x > 0) d = Math.min(d, weights[previous - 1] + 4);
                    if (x + 1 < width) d = Math.min(d, weights[previous + 1] + 4);
                }
                weights[i] = d;
            }
        }
    }
    return { weights, radius };
}

export function blendRegionPixels(source: ImageData, generated: ImageData, mask: ImageData, feather: number) {
    if (!Number.isSafeInteger(feather) || feather < 0 || feather > MAX_REGION_FEATHER) throw new Error("边缘融合范围无效");
    if ([mask, generated].some((layer) => layer.width !== source.width || layer.height !== source.height)) throw new Error("返修图、蒙版与原图的尺寸不一致，不能锁定选区外内容");
    const { weights, radius } = innerWeights(mask, feather);
    for (let i = 0; i < weights.length; i++) {
        if (!weights[i]) continue;
        const offset = i * 4;
        const t = weights[i] / radius;
        const mix = t * t * (3 - 2 * t);
        const before = (1 - mix) * source.data[offset + 3];
        const after = mix * generated.data[offset + 3];
        const alpha = before + after;
        for (let channel = offset; channel < offset + 3; channel++) {
            source.data[channel] = alpha ? (before * source.data[channel] + after * generated.data[channel]) / alpha : 0;
        }
        source.data[offset + 3] = alpha;
    }
}

export async function compositeRegionImage(protection: RegionProtection, generatedResourceId: string, signal: AbortSignal) {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("当前浏览器不支持图片合成");
    const session = captureUserSession();
    const read = async (id: string, original = false) => {
        assertCurrentUserSession(session);
        const bitmap = await createImageBitmap(await readRegionImage(id, signal));
        try {
            signal.throwIfAborted();
            const { width, height } = bitmap;
            if (original) {
                if (!width || !height || width * height > MAX_LAYER_PIXELS) throw new Error("原图尺寸超过浏览器合成上限");
                Object.assign(canvas, { width, height });
            } else if (width !== canvas.width || height !== canvas.height) {
                throw new Error(`原图为 ${canvas.width} × ${canvas.height}，返修素材为 ${width} × ${height}。尺寸不同，未合成或替换原图。`);
            }
            context.clearRect(0, 0, width, height);
            context.drawImage(bitmap, 0, 0);
            return context.getImageData(0, 0, width, height);
        } finally {
            bitmap.close();
        }
    };
    try {
        const source = await read(protection.sourceResourceId, true);
        const generated = await read(generatedResourceId);
        const mask = await read(protection.maskResourceId);
        blendRegionPixels(source, generated, mask, protection.feather);
        context.putImageData(source, 0, 0);
        const blob = await pngBlob(canvas);
        signal.throwIfAborted();
        assertCurrentUserSession(session);
        return { blob, width: source.width, height: source.height };
    } finally {
        canvas.width = canvas.height = 0;
    }
}
