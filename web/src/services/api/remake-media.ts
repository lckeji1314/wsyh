import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { http } from "./request";
import { resourceIdFromStorageKey } from "./resources";

export const REMAKE_PROFESSIONAL_VERSION = "5.1";
export type RemakeAnalysisMode = "standard" | "professional";
export type RemakeShotEvidence = {
    index: number;
    startMs: number;
    endMs: number;
    reselected?: boolean;
    transition?: string;
    camera?: string;
    subjectMotion?: string;
    easing?: string;
    rhythm?: string;
    audioVisual?: string;
    reviewReasons?: string[];
};
export type RemakeEnhancement = {
    requestedMode: RemakeAnalysisMode;
    actualMode: RemakeAnalysisMode;
    status: "ready" | "review" | "fallback";
    reason?: string;
    version?: string;
    shots?: RemakeShotEvidence[];
    comparison?: { resourceId: string; status: "measured" | "unknown"; summary?: string };
};
export type RemakeMediaFrame = { resourceId: string; timeMs: number };
export type RemakeMediaShot = { index: number; startMs: number; endMs: number; first: RemakeMediaFrame; middle: RemakeMediaFrame; last: RemakeMediaFrame; samples?: RemakeMediaFrame[] };
export type RemakeMediaAnalysis = {
    resourceId: string;
    durationMs: number;
    width: number;
    height: number;
    fps: number;
    hasAudio: boolean;
    audioResourceId?: string;
    silences: { startMs: number; endMs: number }[];
    shots: RemakeMediaShot[];
    enhancement?: RemakeEnhancement;
};
export type RemakeMediaOptions = {
    analysisMode?: RemakeAnalysisMode;
    renderedResourceId?: string;
    signal?: AbortSignal;
    /** 共享同一后台任务的页面可只停止当前轮询，保留其他页面的分析。 */
    cancelOnAbort?: boolean;
    extractAudio?: boolean;
    onProgress?: (stage: string) => void;
};
type MediaJob = { id: string; status: "running" | "completed" | "failed" | "cancelled"; stage: string; result?: RemakeMediaAnalysis };

/** 仅用于服务端明确报告的抽帧失败。取消、鉴权和响应格式错误保留各自语义。 */
export class RemakeMediaUnavailableError extends Error {}

export type RemakeFrameRequest = {
    resourceId: string;
    startMs: number;
    endMs: number;
    cutMs?: number;
    step?: -1 | 0 | 1;
    previewOnly?: boolean;
};
export type RemakeFrameResult = { resourceId: string; cutMs?: number; shots: RemakeMediaShot[] };

/** 预览只移动到实际帧时间。提取结果单独写入编辑稿，不替换原始拆镜证据。 */
export async function extractRemakeFrames(input: RemakeFrameRequest, signal?: AbortSignal): Promise<RemakeFrameResult> {
    if (workspaceTeamId) throw new Error("请在个人工作区提取视频帧");
    const session = captureUserSession();
    if (!session.userId || session.userId === "guest") throw new Error("请先登录个人工作区");
    const { resourceId, startMs, endMs, cutMs, previewOnly, step = 0 } = input;
    if (!resourceId || resourceIdFromStorageKey(resourceId) !== resourceId) throw new Error("请先选择已保存的视频");
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || startMs >= endMs) throw new Error("原片区间无效");
    if (cutMs == null ? previewOnly || step : !Number.isSafeInteger(cutMs) || cutMs < startMs || cutMs > endMs || (!previewOnly && (cutMs === startMs || cutMs === endMs))) {
        throw new Error("请把切点放在镜头内");
    }
    const combined = signal ? AbortSignal.any([signal, session.signal]) : session.signal;
    combined.throwIfAborted();
    const result = await http.post<RemakeFrameResult>("/remake/media/frames", input, { signal: combined });
    assertCurrentUserSession(session);
    combined.throwIfAborted();
    const cut = result?.cutMs;
    if (result?.resourceId !== resourceId || !Array.isArray(result.shots) || result.shots.length !== (previewOnly ? 0 : cutMs == null ? 1 : 2)) throw new Error("提帧结果与原片不匹配，请重试");
    if (cutMs != null && (cut == null || !Number.isSafeInteger(cut) || cut < startMs || cut >= endMs || (!previewOnly && cut === startMs) || (step < 0 ? cut >= cutMs : step > 0 ? cut <= cutMs : cut < cutMs))) {
        throw new Error("未能定位到有效切点，请重新选择");
    }
    for (const [i, shot] of result.shots.entries()) {
        if (shot?.index !== i + 1 || shot.startMs !== (i === 0 ? startMs : cut) || shot.endMs !== (i === result.shots.length - 1 ? endMs : cut)) throw new Error("提取的画面不属于当前镜头，请重试");
        const samples = [shot.first, shot.middle, shot.last];
        if (
            samples.some((frame) => !frame?.resourceId || resourceIdFromStorageKey(frame.resourceId) !== frame.resourceId || !Number.isSafeInteger(frame.timeMs) || frame.timeMs < shot.startMs || frame.timeMs >= shot.endMs) ||
            shot.first.timeMs > shot.middle.timeMs ||
            shot.middle.timeMs > shot.last.timeMs ||
            (i === 1 && shot.first.timeMs !== cut)
        ) {
            throw new Error("镜头采样帧信息不完整，请重新提取");
        }
    }
    return result;
}

function waitForPoll(signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const abort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new DOMException("已取消分析", "AbortError"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, 1500);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
    });
}

function validateEnhancement(result: RemakeMediaAnalysis, mode: RemakeAnalysisMode, renderedResourceId?: string) {
    const extra = result.enhancement;
    if (!extra) {
        if (mode === "professional") throw new Error("未收到完整的视频分析结果，请刷新后重试");
        return;
    }
    const fallback = mode === "professional" && extra.actualMode === "standard";
    if (extra.requestedMode !== mode || (!fallback && extra.actualMode !== mode) || (fallback ? extra.status !== "fallback" : !["ready", "review"].includes(extra.status))) {
        throw new Error("视频分析模式不匹配，请重新分析");
    }
    if ((extra.version != null && typeof extra.version !== "string") || (extra.reason != null && typeof extra.reason !== "string") || (extra.shots != null && !Array.isArray(extra.shots))) {
        throw new Error("视频分析信息不完整，请重新分析");
    }
    if (extra.actualMode === "professional" && extra.version && extra.version !== REMAKE_PROFESSIONAL_VERSION) throw new Error("专业分析版本不匹配，请刷新后重试");
    const comparison = extra.comparison;
    if (comparison && (!renderedResourceId || comparison.resourceId !== renderedResourceId || !["measured", "unknown"].includes(comparison.status) || (comparison.summary != null && typeof comparison.summary !== "string"))) {
        throw new Error("对照成片与本次选择不匹配，请重新分析");
    }
    const seen = new Set<number>();
    for (const item of extra.shots ?? []) {
        const shot = result.shots[item?.index - 1];
        if (!shot || shot.index !== item.index || shot.startMs !== item.startMs || shot.endMs !== item.endMs || seen.has(item.index)) throw new Error("专业分析与原片镜头不匹配，请重新分析");
        if (item.reviewReasons != null && (!Array.isArray(item.reviewReasons) || item.reviewReasons.some((reason) => typeof reason !== "string"))) throw new Error("镜头复核信息无效，请重新分析");
        seen.add(item.index);
    }
}

/** Reposting the same resource resumes its active job or retrieves its saved evidence. */
export async function analyzeRemakeMedia(resourceId: string, options: RemakeMediaOptions = {}): Promise<RemakeMediaAnalysis> {
    if (workspaceTeamId) throw new Error("请在个人工作区分析视频");
    const id = resourceIdFromStorageKey(resourceId.trim().replace(/^resource:\/\//, "resource:"));
    if (!id) throw new Error("请先将视频上传至个人素材库");
    const session = captureUserSession();
    if (!session.userId || session.userId === "guest") throw new Error("请先登录个人工作区");
    const { analysisMode = "professional", renderedResourceId, extractAudio = false, cancelOnAbort = true, onProgress } = options;
    if (analysisMode !== "standard" && analysisMode !== "professional") throw new Error("视频分析参数无效");
    if (renderedResourceId !== undefined && (analysisMode !== "professional" || !renderedResourceId || resourceIdFromStorageKey(renderedResourceId) !== renderedResourceId || renderedResourceId === id)) {
        throw new Error("请选择另一条已上传的成片进行对照");
    }
    const signal = options.signal ? AbortSignal.any([options.signal, session.signal]) : session.signal;
    signal?.throwIfAborted();
    let job = await http.post<MediaJob>("/remake/media", { resourceId: id, extractAudio, analysisMode, ...(renderedResourceId && { renderedResourceId }) }, { signal });
    assertCurrentUserSession(session);
    const jobId = job?.id;
    if (typeof jobId !== "string" || !jobId.trim()) throw new Error("未收到视频分析任务编号，请重新分析");
    const endpoint = `/remake/media/${encodeURIComponent(jobId)}`;
    try {
        while (job.status === "running") {
            onProgress?.(job.stage);
            await waitForPoll(signal);
            assertCurrentUserSession(session);
            const next = await http.get<MediaJob>(endpoint, { signal });
            assertCurrentUserSession(session);
            if (next?.id !== jobId) throw new Error("视频分析任务编号不匹配，请重新分析");
            job = next;
        }
        signal?.throwIfAborted();
        if (job.status === "cancelled") throw new DOMException("已取消分析", "AbortError");
        if (job.status === "failed" && typeof job.stage === "string" && job.stage.trim() && job.result == null) throw new RemakeMediaUnavailableError(job.stage);
        if (job.status !== "completed" || !job.result || job.result.resourceId !== id || !Array.isArray(job.result.shots) || !job.result.shots.length) throw new Error("视频分析结果无效，请重新分析");
        validateEnhancement(job.result, analysisMode, renderedResourceId);
        return job.result;
    } catch (error) {
        if (cancelOnAbort && signal?.aborted && !session.signal.aborted && job.status === "running") {
            try {
                await http.delete<MediaJob>(endpoint, { timeout: 5000 });
            } catch (cause) {
                // Keep the caller's cancellation semantics while exposing an unconfirmed stop.
                throw Object.assign(new DOMException("已停止等待，后台取消请求未确认", "AbortError"), { cause });
            }
        }
        throw error;
    }
}
