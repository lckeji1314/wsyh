import type { DramaEpisode, DramaSegment, DramaShot, DramaShotPatch } from "@/services/api/drama";
import type { CanvasDramaRef } from "@/types/canvas";
import type { PrevisScene } from "@/types/previs";
import { PREVIS_DRAMA_SHOT_SIZES as SHOT_SIZES } from "../drama-previs";
import { compilePrevisShotNotes } from "./previs-prompt-compiler";

export type PrevisWritebackField = "shotSize" | "durationSeconds" | "camera" | "action" | "imagePrompt" | "videoPrompt";
type Change = { field: PrevisWritebackField; label: string; before: string; after: string; limit?: number };
type EpisodePreview = {
    episode: Pick<DramaEpisode, "id" | "projectId" | "number" | "revision">;
    shots: (DramaShot & { updatedAt?: string })[];
    segments: DramaSegment[];
};

function appendNotes(current: string, notes: string) {
    const text = notes.trim();
    if (!text || current.includes(text)) return current;
    return [current, text].filter(Boolean).join("\n");
}

/** 镜头标识和剧情段归属都匹配才允许预览，防止重排后写到旧序号对应的新镜头。 */
export function planPrevisDramaWriteback(scene: PrevisScene, ref: CanvasDramaRef, detail: EpisodePreview) {
    const source = scene.shots.find((item) => item.id === scene.activeShotId);
    const { episode } = detail;
    if (ref.kind !== "segment" || !ref.projectId || !ref.episodeId || !ref.id || !source?.sourceDramaShotId || ref.projectId !== episode.projectId || ref.episodeId !== episode.id || !Number.isSafeInteger(episode.revision) || episode.revision < 0) {
        throw new Error("分镜来源或版本无效，请从制作台重新进入预演");
    }
    const segment = detail.segments.find((item) => item.id === ref.id);
    const target = detail.shots.find((item) => item.id === source.sourceDramaShotId);
    if (!target || !segment || target.deleteAfter || target.projectId !== ref.projectId || target.episodeId !== ref.episodeId || target.segmentIndex !== segment.index || !segment.shotIds.includes(target.id)) {
        throw new Error("来源镜头已移出该段或已被删除，请重新核对分镜");
    }
    // 保留服务端原始时间戳精度。镜头在预览和提交之间也可能被其他人修改。
    if (!target.updatedAt || !Number.isFinite(Date.parse(target.updatedAt))) throw new Error("来源镜头缺少版本，请刷新制作台后再试");
    const notes = compilePrevisShotNotes(scene, source);
    const shotSize = SHOT_SIZES[target.shotSize] === source.shotSize ? target.shotSize : Object.keys(SHOT_SIZES).find((key) => SHOT_SIZES[key] === source.shotSize);
    if (!shotSize) throw new Error("景别无效，请重新选择");
    const proposals: Change[] = [
        { field: "shotSize", label: "景别", before: target.shotSize, after: shotSize, limit: 30 },
        { field: "durationSeconds", label: "时长（秒）", before: String(target.durationMs / 1000), after: String(Math.round(source.duration * 1000) / 1000) },
        { field: "camera", label: "机位与运镜", before: target.camera, after: notes.camera, limit: 60 },
        { field: "action", label: "人物动作与走位", before: target.action, after: appendNotes(target.action, notes.action), limit: 1000 },
        { field: "imagePrompt", label: "起幅画面", before: target.imagePrompt, after: appendNotes(target.imagePrompt, notes.imagePrompt), limit: 2000 },
        { field: "videoPrompt", label: "镜头运动描述", before: target.videoPrompt, after: appendNotes(target.videoPrompt, notes.videoPrompt), limit: 2000 },
    ];
    return { revision: episode.revision, updatedAt: target.updatedAt, shotId: target.id, title: `第 ${episode.number} 集 · 第 ${segment.index + 1} 段 · 镜头 ${target.position + 1}`, changes: proposals.filter((item) => item.before !== item.after) };
}

export function selectedPrevisDramaPatch(plan: ReturnType<typeof planPrevisDramaWriteback>, selected: PrevisWritebackField[]) {
    const patch: DramaShotPatch & { expectedUpdatedAt: string } = { expectedUpdatedAt: plan.updatedAt };
    let changed = false;
    for (const { field, label, before, after, limit } of plan.changes) {
        if (!selected.includes(field) || after.trim() === before.trim()) continue;
        if (field === "durationSeconds") {
            const seconds = Number(after);
            if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60) throw new Error("分镜时长须在 1 到 60 秒之间");
            patch.durationSeconds = seconds;
        } else {
            if (!after.trim() || !limit || Array.from(after.trim()).length > limit) throw new Error(`${label}须填写 1 到 ${limit} 个字`);
            patch[field] = after.trim();
        }
        changed = true;
    }
    if (!changed) throw new Error("请勾选需要回写的差异");
    return patch;
}
