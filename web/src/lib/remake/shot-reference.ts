import type { VideoSegmentRange } from "@/lib/canvas/canvas-video-segment";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { ApiError } from "@/services/api/request";
import { getResource, refreshResource, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile, type RemoteResource } from "@/services/api/resources";
import type { RemakeDraft, RemakeShot } from "./types";

export type VideoReferenceSettings = { scope: "shot" | "full"; beforeMs: number; afterMs: number; sourceDurationMs?: number };

export function shotReferenceSettings(draft: RemakeDraft, options?: VideoReferenceSettings): VideoReferenceSettings {
    const durationMs = draft.evidence?.resourceId === draft.source.resourceId ? draft.evidence?.durationMs : undefined;
    return {
        scope: options?.scope ?? "shot",
        beforeMs: options?.beforeMs ?? 0,
        afterMs: options?.afterMs ?? 0,
        sourceDurationMs: durationMs || options?.sourceDurationMs || Math.max(0, ...draft.original.shots.map((shot) => shot.endMs)),
    };
}

// 使用原片时钟，不能拿改编后的目标时长裁片。
export function shotReferenceRange(shot: RemakeShot, settings: VideoReferenceSettings): VideoSegmentRange {
    const { beforeMs, afterMs, sourceDurationMs } = settings;
    if (![shot.startMs, shot.endMs, beforeMs, afterMs].every((ms) => Number.isSafeInteger(ms) && ms >= 0) || shot.endMs <= shot.startMs) throw new Error("「" + shot.title + "」没有有效的原片区间，请改用其他参考方式");
    if (!sourceDurationMs || !Number.isSafeInteger(sourceDurationMs) || shot.endMs > sourceDurationMs) throw new Error("镜头超出原片范围，请核对原片与分镜");
    return { startMs: Math.max(0, shot.startMs - beforeMs), endMs: Math.min(sourceDurationMs, shot.endMs + afterMs) };
}

type VideoInput = VideoSegmentRange & { resourceId: string; durationMs: number; width?: number; height?: number };

// 电商分析和单镜制作共用裁片上传。调用方负责核对页面状态与缓存身份。
export async function referenceClip(video: VideoInput, check: () => void, signal: AbortSignal, cached?: RemoteResource, idempotencyKey?: string) {
    const { resourceId, startMs, endMs, durationMs, width, height } = video;
    let clip = cached;
    if (!clip) {
        const { trimVideoSegment } = await import("@/lib/canvas/canvas-video-segment");
        check();
        const blob = await trimVideoSegment({ storageKey: resourceStorageKey(resourceId) }, { startMs, endMs }, durationMs, undefined, signal);
        check();
        clip = await uploadResourceFile(blob, "video", { fileName: "参考片段.mp4", durationMs: endMs - startMs, width, height, signal, idempotencyKey });
    }
    check();
    if (!clip.id || clip.id === resourceId || clip.kind !== "video" || clip.status !== "ready" || (!workspaceTeamId && clip.userId !== getActiveUserScope())) throw new Error("参考片段不可用，请重新选择");
    return clip;
}

// 只留少量资源编号，跨页面试做前复查归属和可用性。同一区间预览与核价可同时请求。
const clips = new Map<string, string>();
const preparing = new Map<string, Promise<RemoteResource>>();

export async function prepareShotClip(resourceId: string, range: VideoSegmentRange, signal: AbortSignal, sourceDurationMs?: number): Promise<RemoteResource> {
    const session = captureUserSession();
    if (!session.userId || session.userId === "guest" || workspaceTeamId) throw new Error("请在个人工作区准备参考片段");
    const id = resourceIdFromStorageKey(resourceId.replace(/^resource:\/\//, "resource:"));
    if (!id) throw new Error("原片尚未保存，请重新选择");
    const check = () => {
        signal.throwIfAborted();
        assertCurrentUserSession(session);
    };
    check();
    const source = await getResource(id);
    check();
    if (source.id !== id || source.kind !== "video" || source.status !== "ready" || source.userId !== session.userId) throw new Error("原片已不可用，请重新选择");
    const durationMs = sourceDurationMs || source.durationMs;
    const { startMs, endMs } = range;
    if (!durationMs || !Number.isSafeInteger(durationMs) || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs || endMs > durationMs) throw new Error("请核对原片时长与所选范围");
    if (startMs === 0 && endMs === durationMs && source.durationMs === durationMs) return source;

    const key = ["remake-clip-v1", session.scope, id, startMs, endMs].join(":");
    const pending = preparing.get(key);
    if (pending) {
        try {
            const clip = await pending;
            check();
            return clip;
        } catch (error) {
            check();
            if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
            return prepareShotClip(resourceId, range, signal, sourceDurationMs);
        }
    }
    const prepare = async () => {
        const saved = clips.get(key);
        let cached: RemoteResource | undefined;
        if (saved) {
            try {
                cached = await refreshResource(saved);
            } catch (error) {
                if (!(error instanceof ApiError && (error.status === 404 || error.code === 404))) throw error;
                clips.delete(key);
            }
            check();
            if (cached && cached.id !== saved) throw new Error("参考片段与所选区间不符，请重新核对");
        }
        const clip = await referenceClip({ resourceId: id, startMs, endMs, durationMs, width: source.width, height: source.height }, check, AbortSignal.any([signal, session.signal]), cached, key);
        if (!clip.size || !clip.durationMs || Math.abs(clip.durationMs - (endMs - startMs)) > 500) throw new Error("参考片段时长异常，请调整范围后重试");
        clips.set(key, clip.id);
        if (clips.size > 240) clips.delete(clips.keys().next().value!);
        return clip;
    };
    const request = prepare();
    preparing.set(key, request);
    try {
        return await request;
    } finally {
        preparing.delete(key);
    }
}
