import { accountFileStorageUsageQueryKey } from "@/lib/account-storage-usage";
import { parseAssetRecord } from "@/lib/asset-record";
import { createClientId, createClientUUID } from "@/lib/client-id";
import { appQueryClient } from "@/lib/query-client";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import type { ParsedMedia } from "@/services/api/media-parse";
import { ApiError } from "@/services/api/request";
import { importResourceFromUrl, resourceFileUrl, resourceStorageKey, type RemoteResource } from "@/services/api/resources";
import { upsertRemoteAsset } from "@/services/api/user-data";
import type { Asset } from "@/stores/use-asset-store";

type Kind = "image" | "audio" | "video";
type Imported = { resourceId: string; kind: Kind; name: string; saved?: boolean };
type Entry = {
    kind: Kind;
    key: string;
    imported?: Promise<RemoteResource>;
    asset?: Asset;
    saving?: Promise<void>;
    saved?: boolean;
};

function mediaUrl(raw: string) {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error("素材链接无效，请重新解析");
    }
    // 与解析服务的公开媒体地址约束保持一致。实际出站检查由资源服务执行。
    const host = url.hostname.replace(/\.$/, "");
    if (!/^https?:\/\/[^/:@?#\\\s]+(?:[/?#]|$)/i.test(raw) || /[\\\r\n\t]/.test(raw) || url.username || url.password || url.port || !/\.[a-z][a-z0-9-]+$/i.test(host) || /\.(local|localhost|internal)$/i.test(host)) {
        throw new Error("素材链接无效，请重新解析");
    }
    url.hash = "";
    return url.href;
}

function libraryAsset(resource: RemoteResource, kind: Kind, title: string): Asset {
    const now = new Date().toISOString();
    const url = resourceFileUrl(resource.id);
    const media = { storageKey: resourceStorageKey(resource.id), bytes: resource.size, mimeType: resource.mimeType };
    const size = { width: resource.width ?? 0, height: resource.height ?? 0 };
    const data = kind === "image" ? { ...media, ...size, dataUrl: url } : { ...media, ...(kind === "video" ? size : {}), url, durationMs: resource.durationMs };
    return parseAssetRecord({
        id: createClientId(),
        kind,
        title,
        category: "material",
        status: "confirmed",
        source: "素材解析",
        tags: ["素材解析"],
        coverUrl: kind === "image" ? url : "",
        createdAt: now,
        updatedAt: now,
        data,
    });
}

// 一次解析结果对应一个实例。直链只在当前结果页内存中作索引，存库和复刻共享个人资源。
export function createParsedMediaImporter() {
    const session = captureUserSession();
    const entries = new Map<string, Entry>();

    return async (item: ParsedMedia, action: "save" | "remake", title: string, signal: AbortSignal): Promise<Imported> => {
        const check = () => {
            assertCurrentUserSession(session);
            signal.throwIfAborted();
        };
        check();
        if (workspaceTeamId || !session.userId || session.userId === "guest") throw new Error("请先登录个人工作区");
        const kind = item.kind === "cover" ? "image" : item.kind;
        if (!["image", "audio", "video"].includes(kind) || (action === "remake" && kind === "audio")) throw new Error("请选择可用的图片或视频");
        const url = mediaUrl(item.url);
        const name = (title.replace(/https?:\/\/\S+/gi, "").trim() || { image: "解析图片", video: "解析视频", audio: "解析音频" }[kind]).slice(0, 100);
        const entry: Entry = entries.get(url) ?? { key: createClientUUID(), kind };
        if (entry.kind !== kind) throw new Error("素材类型不一致，请重新解析");
        entries.set(url, entry);
        let resource: RemoteResource;
        try {
            entry.imported ??= importResourceFromUrl(url, kind, { idempotencyKey: entry.key, expectedUserId: session.scope, signal, timeoutMs: 210_000 })
                .then((result) => {
                    check();
                    if (!result.id || result.userId !== session.userId || result.status !== "ready" || result.kind !== kind || !result.mimeType.startsWith(kind + "/") || !(result.size > 0)) throw new Error("素材不可用");
                    void appQueryClient.invalidateQueries({ queryKey: accountFileStorageUsageQueryKey });
                    return result;
                })
                .catch((error) => {
                    entry.imported = undefined;
                    throw error;
                });
            resource = await entry.imported;
        } catch (error) {
            check();
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            if (error instanceof ApiError && error.status === 429) throw new Error("导入过于频繁，请稍后重试");
            if (error instanceof ApiError && error.status === 413) throw new Error("素材超过导入大小限制，请下载后压缩上传");
            throw new Error("无法导入该素材，请检查链接、文件大小和可用空间，或下载后上传");
        }
        check();
        if (action === "remake" && kind === "video" && (resource.size > 512 * 1024 * 1024 || (resource.durationMs ?? 0) > 600_000)) throw new Error("复刻视频最长 10 分钟，最大 512 MB，请先裁剪或压缩");
        if (action === "save" && !entry.saved) {
            try {
                // 同一份库记录只用一个 ID，回执丢失时重新提交同一 PUT，不再导入媒体。
                const asset = (entry.asset ??= libraryAsset(resource, kind, name));
                entry.saving ??= upsertRemoteAsset(asset)
                    .then(({ asset: remote }) => {
                        assertCurrentUserSession(session);
                        if (remote.id !== asset.id || (remote.kind && remote.kind !== kind)) throw new Error("素材回执不匹配");
                        entry.saved = true;
                        void appQueryClient.invalidateQueries({ queryKey: ["asset-library", session.userId] });
                        void appQueryClient.invalidateQueries({ queryKey: ["asset-picker", session.userId] });
                    })
                    .finally(() => {
                        entry.saving = undefined;
                    });
                await entry.saving;
            } catch (error) {
                check();
                if (error instanceof DOMException && error.name === "AbortError") throw error;
                throw new Error("素材已导入，尚未确认存入个人素材库，请重试保存");
            }
            check();
        }
        return { resourceId: resource.id, kind, name, saved: entry.saved };
    };
}
