import { translate } from "@/i18n";
import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { inspirationReferenceLabels, inspirationReferenceResourceId, inspirationReferenceUrl, normalizeInspirationReferences } from "@/lib/inspirations/references";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { resourceFileUrl, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { useUserStore } from "@/stores/use-user-store";
import type { CreationAttachment } from "./creation-assets";

export async function creationInspirationAttachments(item: CreationInspiration, signal: AbortSignal): Promise<CreationAttachment[]> {
    const session = captureUserSession();
    const userId = useUserStore.getState().user?.id;
    const references = item.references || [];
    const normalized = normalizeInspirationReferences(references);
    const assertCurrent = () => {
        assertCurrentUserSession(session);
        if (signal.aborted || session.signal.aborted || useUserStore.getState().user?.id !== userId) throw new DOMException(translate("create.flow.inspirationCancelled"), "AbortError");
    };
    assertCurrent();
    const counts = { image: 0, video: 0, audio: 0 };
    const attachments: CreationAttachment[] = [];
    for (const [index, reference] of normalized.entries()) {
        assertCurrent();
        const source = references[index];
        let resourceId = inspirationReferenceResourceId(reference);
        let url = inspirationReferenceUrl(source || reference);
        let type = reference.kind === "image" ? "image/png" : reference.kind === "video" ? "video/mp4" : "audio/mpeg";
        let bytes: number | undefined;
        let width: number | undefined;
        let height: number | undefined;
        let durationMs: number | undefined;
        if (resourceId && item.ownerId !== userId) {
            if (!userId) throw new Error(translate("create.flow.loginForRefs"));
            if (!source?.url) throw new Error(translate("create.flow.noReferenceUrl"));
            const uploadMB = useUserStore.getState().runtimeLimits.resourceUploadMB;
            if (!Number.isFinite(uploadMB) || uploadMB <= 0) throw new Error(translate("create.flow.uploadLimitPending"));
            const blob = await readInspirationReference(url, reference.kind, uploadMB * 1024 * 1024, AbortSignal.any([signal, session.signal, AbortSignal.timeout(60_000)]));
            assertCurrent();
            const uploaded = await uploadResourceFile(blob, reference.kind, {
                fileName: `${reference.kind}-${resourceId}`,
                expectedUserId: session.userId,
                idempotencyKey: `inspiration:${catalogIdOf(item)}:${item.revision ?? 0}:${resourceId}`,
                signal,
            });
            assertCurrent();
            if (uploaded.userId !== userId || uploaded.status !== "ready" || uploaded.kind !== reference.kind) throw new Error(translate("create.flow.referenceSaveFailed"));
            resourceId = uploaded.id;
            type = uploaded.mimeType || blob.type;
            bytes = uploaded.size;
            width = uploaded.width;
            height = uploaded.height;
            durationMs = uploaded.durationMs;
        }
        if (resourceId && (item.ownerId !== userId || !url)) url = resourceFileUrl(resourceId);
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

async function readInspirationReference(url: string, kind: "image" | "video" | "audio", maxBytes: number, signal: AbortSignal) {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(translate("create.flow.referenceFetchFailed", { status: response.status }));
    }
    const mime = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() || "";
    const declaredSize = Number(response.headers.get("Content-Length"));
    if (!mime.startsWith(`${kind}/`) || mime === "image/svg+xml" || mime.endsWith("+xml")) {
        await response.body?.cancel();
        throw new Error(translate("create.flow.referenceTypeMismatch"));
    }
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
        await response.body?.cancel();
        throw new Error(translate("create.flow.referenceTooLarge"));
    }
    if (!response.body) throw new Error(translate("create.flow.emptyReference"));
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
                throw new Error(translate("create.flow.referenceTooLarge"));
            }
            chunks.push(new Uint8Array(result.value));
        }
    } finally {
        reader.releaseLock();
    }
    if (!size) throw new Error(translate("create.flow.emptyReference"));
    return new Blob(chunks, { type: mime });
}
