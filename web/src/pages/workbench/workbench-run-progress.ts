import { DIALOGUE_PRESETS } from "@/lib/drama/storyboard";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { inferVideoOperation, modelCompatibilityError } from "@/lib/model-selection";
import type { WorkbenchRunStep, WorkbenchShot } from "@/services/api/workbench-runs";
import type { AiConfig } from "@/stores/use-config-store";

export const MAX_SHOT_IMAGES = 8;

export function editShotImages(current: readonly string[], incoming: string[], replace?: string) {
    if (!incoming.length || incoming.some((id) => !id.trim())) throw new Error("请选择已上传的图片");
    if (replace !== undefined && (!current.includes(replace) || incoming.length !== 1)) throw new Error("请重新选择要替换的一张图片");
    const next = replace === undefined ? [...current, ...incoming] : current.map((id) => (id === replace ? incoming[0] : id));
    if (next.length > MAX_SHOT_IMAGES) throw new Error("每个镜头最多使用 8 张参考图");
    if (new Set(next).size !== next.length) throw new Error("本镜头已有这张图片，请换一张");
    return next;
}

export function shotSourceRange(shot: WorkbenchShot) {
    const start = shot.sourceStartMs ?? 0;
    const end = shot.sourceEndMs;
    if (!shot.sourceResourceId || !Number.isSafeInteger(start) || start < 0 || end === undefined || !Number.isSafeInteger(end) || end <= start) return null;
    const keyframe = shot.keyframeMs;
    return {
        id: shot.sourceResourceId,
        start: start / 1000,
        end: end / 1000,
        keyframe: keyframe !== undefined && Number.isSafeInteger(keyframe) && keyframe >= start && keyframe <= end ? keyframe / 1000 : undefined,
    };
}

export const shotDirectionFields = {
    frame: [
        ["imageGenerationPrompt", "静帧描述", "留空时按画面描述出图"],
        ["shotSize", "景别", "如：肩部近景"],
        ["lightingAndAtmosphere", "光线与氛围", "如：窗边柔和的侧光"],
        ["negativePrompt", "排除内容", "不希望出现在画面中的内容"],
    ],
    motion: [
        ["videoMotionPrompt", "视频动作", "从什么姿势开始，如何变化"],
        ["camera", "运镜", "如：跟拍至门口停下"],
        ["performanceBlocking", "表演与走位", "如：从画面左侧走向窗边"],
        ["motion", "其他运动", "如：风吹动窗帘"],
    ],
    continuity: [
        ["timeBeats", "镜内节奏", "如：前 2 秒移动，最后 1 秒停留"],
        ["continuityOut", "镜尾状态", "用主体名称写明结束时的姿态和位置"],
    ],
} as const;

// Only generated visual text can reference the ordered images of this shot.
const visualFields = [["visualPrompt", "画面描述"], ...Object.values(shotDirectionFields).flat()] as const;
export function shotDirectionIssue(shot: WorkbenchShot, previous?: WorkbenchShot) {
    if (!shot.visualPrompt.trim()) return "请填写画面描述";
    if (!Number.isInteger(shot.durationSeconds) || shot.durationSeconds < 1 || shot.durationSeconds > 30) return "单镜时长须为 1 到 30 的整数秒";
    const range = shotSourceRange(shot);
    if (shot.sourceResourceId ? !range || (shot.keyframeMs != null && range.keyframe === undefined) : shot.sourceObservation?.trim() || shot.sourceStartMs || shot.sourceEndMs || shot.keyframeMs != null) return "原片区间或关键帧无效，请重新核对来源";
    const mention = /@(图片|视频|音频)[0-9]+/g;
    if (shot.continuityFromShotId) {
        if (!previous) return "首镜不能承接其他镜头，请取消承接或还原顺序";
        if (previous.id !== shot.continuityFromShotId) return "上一镜已变更，请重新选择或取消承接";
        if ((previous.continuityOut?.trim() || previous.visualPrompt).match(mention)) return "请在上一镜的镜尾状态中用主体名称代替素材编号，或取消承接";
    }
    const refs = shot.referenceResourceIds ?? [];
    if (refs.length > MAX_SHOT_IMAGES || new Set(refs).size !== refs.length || refs.some((id) => !id.trim())) return "请保留最多 8 张不重复的参考图";
    if (shot.videoReferenceMode === "frames" && (refs.length < 1 || refs.length > 2)) return "首尾帧模式需要一张首帧和可选的一张尾帧";
    const slots = new Set(refs.map((_, i) => "@图片" + (i + 1)));
    for (const [key, label] of visualFields) {
        const missing = shot[key]?.match(mention)?.find((token) => !slots.has(token));
        if (missing) return missing + " 在「" + label + "」中没有对应的本镜参考图，请核对图片顺序和编号";
    }
    return "";
}

export function shotNarrationHint(shot: WorkbenchShot) {
    const characters = shot.narration.match(/\p{Script=Han}/gu)?.length ?? 0;
    const seconds = Math.ceil(characters / DIALOGUE_PRESETS.standard.speechRate);
    return seconds > shot.durationSeconds ? "按常规中文语速约需 " + seconds + " 秒，建议精简旁白或延长镜头。" : "";
}

export function shotVideoIssue(config: AiConfig, model: string, shot: WorkbenchShot, size?: string) {
    if (!model) return "没有可用的视频模型";
    const imageCount = shot.referenceResourceIds?.length || 0;
    const profile = modelCapabilityConfigFor(config, model).video;
    const frames = shot.videoReferenceMode === "frames";
    const roles = profile?.modeLimits?.image_to_video?.inputRoles;
    if (frames && roles && !roles.includes("first_frame")) return "不支持首帧，请切换用图方式或视频模型";
    if (frames && imageCount === 2 && roles && !roles.includes("last_frame")) return "不支持尾帧，请移除尾帧或更换视频模型";
    const input = { textCount: 1, imageCount, referenceImageCount: frames ? 0 : imageCount, videoCount: 0, audioCount: 0, characterCount: 0 };
    const issue = modelCompatibilityError(config, model, {
        capability: "video",
        videoOperation: inferVideoOperation(input),
        videoSeconds: String(shot.durationSeconds),
        options: { size },
        input,
    });
    if (issue) return issue;
    if (profile && imageCount < profile.references.minImages) return `至少需要 ${profile.references.minImages} 张参考图`;
    return "";
}

export function workbenchRunProgress(shots: WorkbenchShot[], steps: WorkbenchRunStep[], now: number, includeNarration: boolean) {
    const pending = steps.filter((step) => step.status === "prepared" && step.applicable && Date.parse(step.expiresAt) > now);
    const pendingCost = pending.reduce((sum, step) => sum + (step.kind === "agent" ? 0 : step.quote.amountMicrocredits), 0);
    const settledCost = steps.reduce((sum, step) => sum + (step.settledMicrocredits ?? 0), 0);
    const active = steps.filter((step) => step.status === "submitted");
    const latest = new Map<string, WorkbenchRunStep>();
    for (const step of steps) if (step.applicable && (step.status !== "prepared" || pending.includes(step))) latest.set(step.kind + ":" + (step.shotId || ""), step);
    const attention = steps.filter((step) => step.status === "save_failed" || (step.status === "failed" && latest.get(step.kind + ":" + (step.shotId || "")) === step));
    const versions = (kind: string, id: string) => {
        const matches = (step: WorkbenchRunStep) => step.kind === kind && step.shotId === id;
        const usable = steps.filter((step) => matches(step) && step.reusable);
        const adopted = usable.find((step) => step.adopted);
        const running = active.some(matches);
        const quoted = pending.some(matches);
        const saving = attention.some((step) => step.status === "save_failed" && step.applicable && matches(step));
        const status = running ? "制作中" : saving ? "待保存" : quoted ? "待确认" : adopted ? "已完成" : attention.some(matches) ? "失败" : "未生成";
        return { usable, adopted, status, quoted, canPrepare: !running && !saving };
    };
    const rows = shots.map((shot) => ({ shot, video: versions("video", shot.id), audio: versions("audio", shot.id), image: versions("image", shot.id) }));
    const narrated = rows.filter((row) => row.shot.narration.trim());
    const missingVideo = rows.filter((row) => !row.video.adopted);
    const missingAudio = narrated.filter((row) => !row.audio.adopted);
    const blockers: string[] = [];
    if (missingVideo.length) blockers.push(`缺 ${missingVideo.length} 个视频镜头`);
    if (includeNarration && missingAudio.length) blockers.push(`缺 ${missingAudio.length} 段旁白`);
    for (const { shot, video, audio } of rows) {
        const duration = shot.durationSeconds * 1000;
        const actual = Number(video.adopted?.result?.durationMs);
        if (video.adopted && !(actual > 0 && actual + 100 >= duration)) blockers.push(`${shot.title}的视频时长不足或未知`);
        if (includeNarration && shot.narration.trim() && audio.adopted) {
            const length = Number(audio.adopted.result?.durationMs);
            if (!(length > 0) || length > Math.min(actual || duration, duration)) blockers.push(`${shot.title}的旁白过长或时长未知`);
        }
    }
    return { rows, pending, active, attention, pendingCost, settledCost, missingVideo, missingAudio, narrated, blockers };
}
