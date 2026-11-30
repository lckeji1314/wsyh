import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { inspirationReferenceLabels, inspirationReferenceResourceId, inspirationReferenceUrl, normalizeInspirationReferences, resolveInspirationRevisionReference } from "@/lib/inspirations/references";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { resourceFileUrl, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { useUserStore } from "@/stores/use-user-store";
import type { CreationAttachment } from "./creation-assets";

export async function creationInspirationAttachments(item: CreationInspiration, signal: AbortSignal): Promise<CreationAttachment[]> {
    const session = captureUserSession();
    const userId = useUserStore.getState().user?.id;
    const references = item.references || [];
    const normalized = normalizeInspirationReferences(
        references.map((reference) => {
            const controlled = reference.url ? resolveInspirationRevisionReference(reference.url) : undefined;
            return controlled && !reference.resourceId ? { ...reference, resourceId: controlled.resourceId } : reference;
        }),
    );
    const assertCurrent = () => {
        assertCurrentUserSession(session);
        if (signal.aborted || session.signal.aborted || useUserStore.getState().user?.id !== userId) throw new DOMException("灵感使用已取消", "AbortError");
    };
    assertCurrent();
    const counts = { image: 0, video: 0, audio: 0 };
    const attachments: CreationAttachment[] = [];
    for (const [index, reference] of normalized.entries()) {
        assertCurrent();
        const source = references[index];
        const controlled = source?.url ? resolveInspirationRevisionReference(source.url) : undefined;
        let resourceId = inspirationReferenceResourceId(reference);
        let url = inspirationReferenceUrl(source || reference);
        let type = reference.kind === "image" ? "image/png" : reference.kind === "video" ? "video/mp4" : "audio/mpeg";
        let bytes: number | undefined;
        let width: number | undefined;
        let height: number | undefined;
        let durationMs: number | undefined;
        if (controlled) {
            if ((resourceId && resourceId !== controlled.resourceId) || controlled.inspirationId !== catalogIdOf(item) || controlled.revision !== item.revision) throw new Error("灵感参考素材版本不匹配，请刷新后重试");
            resourceId = controlled.resourceId;
        }
        if (resourceId && item.ownerId !== userId) {
            if (!userId) throw new Error("请先登录后使用包含参考素材的灵感");
            if (!controlled) throw new Error("参考素材缺少可授权的灵感地址，请刷新后重试");
            const uploadMB = useUserStore.getState().runtimeLimits.resourceUploadMB;
            if (!Number.isFinite(uploadMB) || uploadMB <= 0) throw new Error("上传限制尚未就绪，请刷新后重试");
            const blob = await readControlledReference(controlled.url, reference.kind, uploadMB * 1024 * 1024, AbortSignal.any([signal, session.signal, AbortSignal.timeout(60_000)]));
            assertCurrent();
            const uploaded = await uploadResourceFile(blob, reference.kind, {
                fileName: `${reference.kind}-${controlled.resourceId}`,
                expectedUserId: session.userId,
                idempotencyKey: `inspiration:${controlled.inspirationId}:${controlled.revision}:${controlled.resourceId}`,
                signal,
            });
            assertCurrent();
            if (uploaded.userId !== userId || uploaded.status !== "ready" || uploaded.kind !== reference.kind) throw new Error("参考素材保存结果无效，请重试");
            resourceId = uploaded.id;
            type = uploaded.mimeType || blob.type;
            bytes = uploaded.size;
            width = uploaded.width;
            height = uploaded.height;
            durationMs = uploaded.durationMs;
        }
        if (resourceId) url = resourceFileUrl(resourceId);
        attachments.push({
            id: `inspiration:${item.id || item.title}:${index}`,
            name: `${inspirationReferenceLabels[reference.kind]} ${++counts[reference.kind]}`,
            type,
            url,
            previewUrl: url,
            ...(reference.kind === "image" ? { dataUrl: url } : {}),
            ...(resourceId ? { storageKey: resourceStorageKey(resourceId) } : {}),
            ...(bytes !== undefined ? { bytes } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
        } as CreationAttachment);
    }
    assertCurrent();
    return attachments;
}

async function readControlledReference(url: string, kind: "image" | "video" | "audio", maxBytes: number, signal: AbortSignal) {
    const response = await fetch(url, { credentials: "include", redirect: "error", referrerPolicy: "no-referrer", signal });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`参考素材读取失败（HTTP ${response.status}）`);
    }
    const mime = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() || "";
    const declaredSize = Number(response.headers.get("Content-Length"));
    if (!mime.startsWith(`${kind}/`) || mime === "image/svg+xml" || mime.endsWith("+xml")) {
        await response.body?.cancel();
        throw new Error("参考素材类型与灵感记录不一致");
    }
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
        await response.body?.cancel();
        throw new Error("参考素材超过当前账号单次上传限制");
    }
    if (!response.body) throw new Error("参考素材内容为空");
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let size = 0;
    try {
        while (true) {
            const result = await reader.read();
            if (result.done) break;
            size += result.value.byteLength;
            if (size > maxBytes) {
                await reader.cancel();
                throw new Error("参考素材超过当前账号单次上传限制");
            }
            chunks.push(new Uint8Array(result.value));
        }
    } finally {
        reader.releaseLock();
    }
    if (!size) throw new Error("参考素材内容为空");
    return new Blob(chunks, { type: mime });
}
