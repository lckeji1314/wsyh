import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { http } from "./request";
import { resourceIdFromStorageKey } from "./resources";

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
};
export type RemakeMediaOptions = {
    signal?: AbortSignal;
    /** 共享同一后台任务的页面可只停止当前轮询，保留其他页面的分析。 */
    cancelOnAbort?: boolean;
    extractAudio?: boolean;
    onProgress?: (stage: string) => void;
};
type MediaJob = { id: string; status: "running" | "completed" | "failed" | "cancelled"; stage: string; result?: RemakeMediaAnalysis };

/** 仅用于服务端明确报告的抽帧失败。取消、鉴权和响应格式错误保留各自语义。 */
export class RemakeMediaUnavailableError extends Error {}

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

/** Reposting the same resource resumes its active job or retrieves its saved evidence. */
export async function analyzeRemakeMedia(resourceId: string, options: RemakeMediaOptions = {}): Promise<RemakeMediaAnalysis> {
    if (workspaceTeamId) throw new Error("请在个人工作区分析视频");
    const id = resourceIdFromStorageKey(resourceId.trim().replace(/^resource:\/\//, "resource:"));
    if (!id) throw new Error("请先将视频上传至个人素材库");
    const session = captureUserSession();
    const { signal, extractAudio = false, cancelOnAbort = true, onProgress } = options;
    signal?.throwIfAborted();
    let job = await http.post<MediaJob>("/remake/media", { resourceId: id, extractAudio }, { signal });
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
