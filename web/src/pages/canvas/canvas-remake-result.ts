import { isFramesOnlyVideoAnalysis, validateSource } from "@/lib/remake/analyze";
import { exportText } from "@/lib/remake/export";
import { shotObservation } from "@/lib/remake/media-evidence";
import type { RemakeDraft, RemakeSource } from "@/lib/remake/types";

function details(...values: (string | undefined)[]) {
    return [...new Set(values.map(exportText).filter(Boolean))].join("，").replaceAll("@", "＠");
}

// 只消费本轮完整结果。模型提供可见内容，时段和测量只来自同一资源、同一镜号的取证。
export function canvasRemakeResult(initial: RemakeSource, draft: RemakeDraft) {
    const { source, evidence, plan, options } = draft;
    if (!initial.resourceId || source.resourceId !== initial.resourceId || source.kind !== initial.kind || plan.kind !== source.kind) throw new Error("分析结果与画布素材不匹配");
    validateSource(source, evidence);
    if (source.kind === "image") {
        const shot = plan.shots[0];
        const prompt = details(plan.prompt || shot?.prompt || shot?.facts || plan.summary, shot?.subject, shot?.scene, shot?.props, shot?.light, plan.style, plan.copy);
        return { prompt, shots: [], review: false, fallback: false, framesOnly: false };
    }
    const extra = evidence?.enhancement;
    if (!evidence || !extra || extra.requestedMode !== "professional" || plan.shots.length !== evidence.shots.length) throw new Error("缺少完整的原片分析，请重新拆镜");
    const fallback = extra.actualMode === "standard";
    if (fallback !== (extra.status === "fallback")) throw new Error("分析模式不匹配，请重新拆镜");
    const measurements = new Map(extra.shots?.map((item) => [item.index, item]));
    const framesOnly = isFramesOnlyVideoAnalysis(options);
    const review = extra.status === "review" || !!extra.shots?.some((item) => item.reviewReasons?.length);
    const wants = (name: string) => options?.mode !== "custom" || options.modules.includes(name);
    const shots = plan.shots.map((shot, i) => {
        const original = evidence.shots[i];
        const { startMs, endMs } = original;
        if (shot.startMs !== startMs || shot.endMs !== endMs || shot.firstResourceId !== original.first.resourceId || shot.middleResourceId !== original.middle.resourceId || shot.lastResourceId !== original.last.resourceId) {
            throw new Error(`第 ${i + 1} 镜与原片取证不符，请重新分析`);
        }
        const observed = !fallback && !framesOnly ? measurements.get(original.index) : undefined;
        const item = observed?.startMs === startMs && observed.endMs === endMs ? observed : undefined;
        const sound = evidence.hasAudio && !evidence.silences?.some((s) => s.startMs <= startMs && s.endMs >= endMs);
        const measured = (key: "motion" | "action" | "rhythm" | "sound") => item && shotObservation(item, { motion: false, action: false, rhythm: false, sound: false, [key]: true });
        const motion = details((wants("运镜分析") && measured("motion")) || shot.motion);
        const action = details((wants("动作分析") && measured("action")) || shot.action);
        const rhythm = details((wants("剪辑节奏") && measured("rhythm")) || shot.rhythm);
        const audio = sound ? details((wants("声音分析") && measured("sound")) || undefined, shot.sound) : "";
        const scene = details(shot.subject, shot.scene, shot.props, shot.light, shot.facts || shot.prompt, shot.copy);
        const prompt = `${startMs / 1000}–${endMs / 1000} 秒｜` + details(motion, action, rhythm, audio, scene || shot.title);
        return { ...shot, motion, action, rhythm, sound: audio, prompt, durationMs: endMs - startMs };
    });
    const prompt = [fallback ? "基础拆镜，仅采用时间码与模型解读。" : "", details(plan.style, plan.continuity), ...shots.map((shot) => shot.prompt)].filter(Boolean).join("\n");
    return { prompt, shots, review, fallback, framesOnly };
}
