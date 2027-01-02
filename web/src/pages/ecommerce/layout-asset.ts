import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { refreshResource, resourceFileUrl, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { getRemoteAsset, getRemoteAssetsByIds, upsertRemoteAsset } from "@/services/api/user-data";

type UploadOptions = {
    width: number;
    height: number;
    scope: string;
    signal: AbortSignal;
    idempotencyKey: string;
    resourceId?: string;
    assetId?: string;
    onUploaded: (resourceId: string) => Promise<void>;
};

// A re-render after a font or browser update can change the bytes even for identical
// controls. Never bind the previous upload to a different preview. Hash in chunks.
export async function layoutPngDigest(blob: Blob) {
    const { sha256 } = await import("@noble/hashes/sha2");
    const hash = sha256.create();
    const chunk = 512 * 1024;
    for (let start = 0; start < blob.size; start += chunk) hash.update(new Uint8Array(await blob.slice(start, start + chunk).arrayBuffer()));
    return Array.from(hash.digest(), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function uploadLayoutAsset(blob: Blob, { width, height, scope, signal, idempotencyKey, resourceId: previousResource, assetId: previousAsset, onUploaded }: UploadOptions): Promise<{ assetId: string; resourceId: string }> {
    const session = captureUserSession();
    const check = () => {
        assertCurrentUserSession(session);
        if (signal.aborted || scope !== session.scope) throw new DOMException("保存已取消或账号已切换", "AbortError");
    };
    check();
    if (!scope || !session.userId || session.userId === "guest") throw new Error("请登录后保存排版成品");
    if (!idempotencyKey.trim() || blob.type !== "image/png" || !blob.size || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) throw new Error("排版图片或保存参数无效，请重新预览");
    const resource = previousResource ? await refreshResource(previousResource) : await uploadResourceFile(blob, "image", { width, height, fileName: "商品排版成品.png", expectedUserId: scope, signal, idempotencyKey });
    check();
    if ((previousResource && resource.id !== previousResource) || !resource.id || !/^[a-zA-Z0-9_-]{1,80}$/.test(resource.id) || resource.userId !== scope || resource.kind !== "image" || resource.status !== "ready")
        throw new Error("排版图片尚未保存至当前账号，请重新保存");
    if (resource.mimeType !== blob.type || resource.size !== blob.size || (resource.width && resource.width !== width) || (resource.height && resource.height !== height)) throw new Error("上传结果与当前成品不符，请重新预览");

    // 上传或素材登记的回执丢失时复用同一个素材，不覆盖用户后续修改的标题和分类。
    const resourceId = resource.id;
    if (!previousResource) await onUploaded(resourceId);
    check();
    const assetId = "ecs-layout-" + (await sha256Hex(JSON.stringify([scope, resourceId])));
    check();
    if (previousAsset && previousAsset !== assetId) throw new Error("排版素材与原上传记录不一致，请重新核对");
    const { assets } = await getRemoteAssetsByIds([assetId]);
    check();
    const storageKey = resourceStorageKey(resourceId);
    let existing = assets.find((asset) => asset.id === assetId);
    if (!existing && previousAsset) throw new Error("原排版素材已不可用，请检查素材库或重新排版");
    if (!existing) {
        const url = resourceFileUrl(resourceId);
        await upsertRemoteAsset({
            id: assetId,
            kind: "image",
            title: "商品排版成品",
            category: "material",
            source: "ecommerce-layout",
            tags: ["电商影棚"],
            coverUrl: url,
            data: { dataUrl: url, storageKey, width, height, bytes: blob.size, mimeType: blob.type },
            createdAt: resource.createdAt,
            updatedAt: resource.createdAt,
        });
        check();
        existing = (await getRemoteAsset(assetId)).asset;
        check();
    }
    if (existing?.id !== assetId || existing.kind !== "image" || existing.data.storageKey !== storageKey || existing.status === "archived") throw new Error("排版素材已归档或资源关联不一致，请核对素材库后重试");
    return { assetId, resourceId };
}
