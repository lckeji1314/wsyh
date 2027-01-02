import { nanoid } from "nanoid";

import { dramaSegmentPrompt } from "@/lib/canvas/drama-canvas-projection";
import { createPrevisSceneFromTemplate } from "@/lib/canvas/previs/previs-templates";
import { generationPromptFingerprint } from "@/lib/generation-error";
import type { DramaEpisode, DramaSegment, DramaShot } from "@/services/api/drama";
import type { CanvasNodeData } from "@/types/canvas";
import type { PrevisAspectRatio, PrevisScene, PrevisShot, PrevisShotSize } from "@/types/previs";

export function previsSamplePoints(shot: Pick<PrevisShot, "duration" | "fps">, mode: "start" | "ends" | "all") {
    const last = Math.max(0, Math.ceil(shot.duration * shot.fps - 1e-8) - 1);
    const points = [{ name: "首帧", time: 0 }];
    if (mode === "all" && last >= 2) points.push({ name: "中帧", time: Math.round(last / 2) / shot.fps });
    if (mode !== "start" && last > 0) points.push({ name: "尾帧", time: last / shot.fps });
    return points;
}

export function previsReferencePlan(segment: DramaSegment, frames: { name: string; sourceDramaShotId?: string }[]) {
    const current = segment.request.references;
    const existing = current.filter((r) => r.kind === "image");
    const available = Math.max(0, Math.min(20 - existing.length, segment.request.referenceCapacity - current.length));
    if (frames.some((f) => f.sourceDramaShotId && !segment.shotIds.includes(f.sourceDramaShotId))) throw new Error("来源镜头已移出该段，请回到制作台核对分镜");
    if (existing.some((r) => !r.resourceId)) throw new Error("原参考图片缺失，请先在制作台核对");
    if (!frames.length || frames.length > available) throw new Error("保留原参考后可追加 " + available + " 张，请调整选图或更换模型");
    return existing.map((r) => ({ resourceId: r.resourceId!, name: r.name }));
}

export type DramaPrevisRequest = {
    episode: Pick<DramaEpisode, "id" | "projectId" | "number">;
    segment: DramaSegment;
    shots: DramaShot[];
    aspectRatio: string;
    sourceNodeId: string;
};

const ASPECT_RATIOS: ReadonlySet<string> = new Set(["auto", "2.39:1", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]);
export const PREVIS_DRAMA_SHOT_SIZES: Record<string, PrevisShotSize> = {
    大远景: "extreme_wide",
    远景: "wide",
    全景: "full",
    中景: "medium",
    近景: "close_up",
    特写: "close_up",
    大特写: "extreme_close_up",
};

export function findDramaPrevisDraft(nodes: CanvasNodeData[], scenes: PrevisScene[], projectId: string, segmentId: string) {
    for (const node of nodes.slice().reverse()) {
        const metadata = node.metadata;
        const source = metadata?.dramaRef;
        if (metadata?.workflowKind !== "shot" || source?.projectId !== projectId || source.kind !== "segment" || source.id !== segmentId) continue;
        const scene = scenes.find((item) => item.id === metadata.previsSceneId);
        if (scene) return { node, scene };
    }
    return undefined;
}

/** 保留制作台的逐镜头脚本；空间布局从空场景开始，不把文本推测为人物站位或摄影机轨迹。 */
export function buildDramaPrevisScene({ episode, segment, shots, aspectRatio }: DramaPrevisRequest): PrevisScene {
    const segmentShots = shots.filter((shot) => shot.episodeId === episode.id && shot.segmentIndex === segment.index).sort((left, right) => left.position - right.position);
    if (!episode.projectId || !episode.id || !segment.id || !segmentShots.length) throw new Error("本段镜头数据不完整，请刷新制作台后重试");
    if (!ASPECT_RATIOS.has(aspectRatio)) throw new Error("当前画幅尚不支持 3D 预演，请先调整作品画幅");
    if (segmentShots.some((shot) => !Number.isFinite(shot.durationMs) || shot.durationMs <= 0)) throw new Error("镜头时长无效，请先在制作台修正");

    const title = `第 ${episode.number} 集 · 第 ${segment.index + 1} 段 · ${segment.title}`;
    const scene = createPrevisSceneFromTemplate("empty", title);
    const baseCamera = scene.cameras[0];
    const cameras = segmentShots.map((shot) => ({ ...structuredClone(baseCamera), id: nanoid(), name: `镜头 ${shot.position + 1} 摄影机` }));
    const prompt = dramaSegmentPrompt(segment);
    const projectedShots = segmentShots.map((shot, index) => ({
        ...scene.shots[0],
        id: nanoid(),
        sourceDramaShotId: shot.id,
        name: `镜头 ${shot.position + 1}${shot.scene ? ` · ${shot.scene}` : ""}`,
        cameraId: cameras[index].id,
        duration: shot.durationMs / 1000,
        aspectRatio: aspectRatio as PrevisAspectRatio,
        shotSize: PREVIS_DRAMA_SHOT_SIZES[shot.shotSize] || scene.shots[0].shotSize,
        prompt: [
            "【制作台镜头脚本】",
            shot.scene && `场景：${shot.scene}`,
            shot.shotSize && `景别：${shot.shotSize}`,
            shot.camera && `运镜要求：${shot.camera}`,
            shot.action && `动作：${shot.action}`,
            shot.dialogue && `对白${shot.speaker ? `（${shot.speaker}）` : ""}：${shot.dialogue}`,
            shot.imagePrompt && `画面提示词：${shot.imagePrompt}`,
            shot.videoPrompt && `镜头视频提示词：${shot.videoPrompt}`,
            shot.sourceQuote && `剧本原文：${shot.sourceQuote}`,
            prompt && `\n【完整段视频提示词】\n${prompt}`,
        ]
            .filter(Boolean)
            .join("\n"),
    }));
    const sourceShots = projectedShots.map(({ id, duration, prompt, aspectRatio, shotSize, name }) => ({ id, duration, promptHash: generationPromptFingerprint(prompt), aspectRatio, shotSize, name }));
    const signature = generationPromptFingerprint(
        JSON.stringify([
            title,
            sourceShots.map(({ id, ...fields }, index) => [projectedShots[index].sourceDramaShotId, fields]),
            segment.request.operation,
            segment.request.firstFrameResourceId,
            segment.request.tailFrameAsReference,
            segment.request.references.filter((r) => r.sent).map((r) => [r.kind, r.castId, r.resourceId, r.label, r.name]),
        ]),
    );
    return { ...scene, cameras, shots: projectedShots, activeShotId: projectedShots[0].id, dramaSource: { signature, shots: sourceShots } };
}

export function syncDramaPrevisScene(saved: PrevisScene, fresh: PrevisScene): PrevisScene {
    if (!fresh.dramaSource) throw new Error("缺少制作台镜头来源");
    const original = new Map(saved.dramaSource?.shots.map((shot) => [shot.id, shot]));
    const primary = new Map<string, PrevisShot>();
    const extras: PrevisShot[] = [];
    for (const shot of saved.shots) {
        const source = shot.sourceDramaShotId;
        if (source && !primary.has(source) && (!saved.dramaSource || original.has(shot.id))) primary.set(source, shot);
        else extras.push(shot);
    }
    const cameras = [...saved.cameras];
    const shots = fresh.shots.map((shot, index) => {
        const current = primary.get(shot.sourceDramaShotId!);
        if (!current || !saved.cameras.some((camera) => camera.id === current.cameraId)) {
            cameras.push(fresh.cameras.find((camera) => camera.id === shot.cameraId)!);
            return shot;
        }
        const base = original.get(current.id);
        const next = fresh.dramaSource!.shots[index];
        return {
            ...current,
            name: base?.name === next.name ? current.name : shot.name,
            duration: base?.duration === next.duration ? current.duration : shot.duration,
            prompt: base?.promptHash === next.promptHash ? current.prompt : shot.prompt,
            aspectRatio: base && base.aspectRatio === next.aspectRatio ? current.aspectRatio : shot.aspectRatio,
            shotSize: base?.shotSize === next.shotSize ? current.shotSize : shot.shotSize,
        };
    });
    const dramaSource = { ...fresh.dramaSource, shots: fresh.dramaSource.shots.map((shot, index) => ({ ...shot, id: shots[index].id })) };
    const sources = new Set(shots.map((shot) => shot.sourceDramaShotId));
    for (const extra of extras) shots.push(sources.has(extra.sourceDramaShotId) ? extra : { ...extra, sourceDramaShotId: undefined });
    return { ...saved, title: fresh.title, shots, cameras, dramaSource, activeShotId: shots.some((shot) => shot.id === saved.activeShotId) ? saved.activeShotId : shots[0].id, updatedAt: new Date().toISOString() };
}
