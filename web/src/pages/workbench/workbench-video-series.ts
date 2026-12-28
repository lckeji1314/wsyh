import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { refreshResource } from "@/services/api/resources";
import type { GenerationTask } from "@/services/api/task-center";
import type { VideoSeriesReference, VideoSeriesSeed } from "@/services/api/video-series";
import { logicalModelIDForConfig, modelOptionName, resolveModelChannel, type AiConfig } from "@/stores/use-config-store";
import { aspectRatioOf, workbenchTaskOutputs, workbenchTaskSnapshot, type ProductShotRequest, type WorkbenchOutput } from "./workbench-batches";
import type { WorkbenchReference } from "./workbench-composer";

type SeriesRequest = {
    prompt: string;
    generationConfig: AiConfig;
    parameters: Record<string, unknown>;
    references: WorkbenchReference[];
};

function seriesReferences(references: WorkbenchReference[]): VideoSeriesReference[] {
    return references.map(({ resourceId, kind, role, uploading, error }) => {
        if (!resourceId || uploading || error) throw new Error("请先确认参考素材已上传成功");
        return { resourceId, kind, role: kind === "image" && role !== "reference" ? role : "reference_" + kind };
    });
}

// 分镜保留编剧给出的目标时长，由长视频分段器拆分；不能拿普通单段已就近取整的时长代替。
export function workbenchSeriesSeed(projectId: string, model: string, prefix: string | undefined, requests: SeriesRequest[], shots?: ProductShotRequest[]): VideoSeriesSeed {
    const first = requests[0];
    if (!first || (shots && shots.length !== requests.length)) throw new Error("请先选择有效分镜");
    const config = first.generationConfig;
    if (resolveModelChannel(config, model).scope !== "system") throw new Error("长视频需要后台接续生成，请先选择系统视频模型");
    const ratio = config.size;
    const resolution = config.vquality;
    const blocks = requests.map(({ prompt, generationConfig, parameters, references }, index) => {
        if (generationConfig.size !== ratio || generationConfig.vquality !== resolution) throw new Error("镜头画幅或清晰度不一致，请先在视频创作中统一规格");
        const shot = shots?.[index];
        if (shot && (!Number.isSafeInteger(shot.seconds) || shot.seconds < 1)) throw new Error("请检查镜头时长");
        return {
            text: prompt,
            references: seriesReferences(references),
            seconds: shot?.seconds,
            generateAudio: typeof parameters.generateAudio === "boolean" ? parameters.generateAudio : undefined,
            cut: shot && (shot.resourceId || /(?:^|\n)画面：\s*(?:换场|转场|切至|切到|硬切|新场景|场景切换)/.test(prompt)) ? true : undefined,
        };
    });
    return {
        source: "ecommerce",
        projectId,
        title: shots ? `商品长视频 · ${shots.length} 镜` : "商品长视频",
        config,
        model,
        ratio,
        resolution,
        prefix,
        generateAudio: blocks.every((block) => block.generateAudio === blocks[0].generateAudio) ? blocks[0].generateAudio : undefined,
        blocks,
        totalSeconds: shots?.reduce((sum, shot) => sum + shot.seconds, 0),
    };
}

// 一个自由创作输入最多绑定一条完整音轨。它不能跨段重放或按默认秒数截断。
export async function withSeriesAudioDuration(seed: VideoSeriesSeed): Promise<VideoSeriesSeed> {
    const block = seed.blocks[0];
    const tracks = block.references?.filter((item) => item.kind === "audio") || [];
    if (!tracks.length) return seed;
    if (tracks.length > 1) throw new Error("长视频每段只能绑定一条参考音轨，请移除多余音频");
    const track = await refreshResource(tracks[0].resourceId);
    const ms = track.durationMs;
    if (track.id !== tracks[0].resourceId || track.status !== "ready" || track.kind !== "audio" || !ms || !Number.isSafeInteger(ms) || ms < 1) {
        throw new Error("无法核对参考音频的时长，请重新选择带时长的音频");
    }
    const seconds = Math.ceil(ms / 1000);
    return { ...seed, totalSeconds: seconds, blocks: [{ ...block, seconds }] };
}

// 详情只读公开任务快照，不能把当前编辑器中的新商品、参考图或台词挪到另一条作品。
export function workbenchContinuationSeed(config: AiConfig, models: string[], projectId: string, prefix: string | undefined, output: WorkbenchOutput, task: GenerationTask & { logicalModelId?: string }): VideoSeriesSeed {
    if (!projectId || task.projectId !== projectId || task.status !== "succeeded" || task.id !== output.taskId || output.kind !== "video" || !output.resourceId) {
        throw new Error("请选择当前商品下已经生成成功的视频作品");
    }
    const original = workbenchTaskOutputs(task, "video").find((item) => item.index === output.index);
    if (original?.resourceId !== output.resourceId) throw new Error("作品与原任务不一致，请刷新后重新选择");
    const snapshot = workbenchTaskSnapshot(task);
    if (snapshot?.kind !== "video") throw new Error("无法读取原视频的生成规格，请重新打开作品");
    const matches = models.filter((candidate) => (task.logicalModelId ? logicalModelIDForConfig({ ...config, model: candidate }) === task.logicalModelId : candidate === task.model || modelOptionName(candidate) === task.model));
    const model = matches[0];
    if (!model || matches.length !== 1 || resolveModelChannel(config, model).scope !== "system") {
        throw new Error("无法唯一匹配原作品使用的系统视频模型，请检查模型是否仍可用");
    }
    const { ratio, resolution, generateAudio } = snapshot.parameters;
    const video = modelCapabilityConfigFor(config, model).video;
    if (!video) throw new Error("原视频模型不可用");
    const actual = output.width && output.height ? output.width / output.height : undefined;
    const originalRatio = typeof ratio === "string" && aspectRatioOf(ratio) ? ratio : actual && video.ratios.find((option) => Math.abs((aspectRatioOf(option) || 0) / actual - 1) < 0.02);
    if (!originalRatio) throw new Error("无法确定原作品的画幅，请检查视频规格后重试");
    return {
        source: "ecommerce",
        projectId,
        title: "商品视频 · 续拍",
        config,
        model,
        ratio: originalRatio,
        resolution: typeof resolution === "string" ? resolution.replace(/p$/i, "") : undefined,
        generateAudio: typeof generateAudio === "boolean" ? generateAudio : undefined,
        baseResourceId: output.resourceId,
        prefix,
        blocks: [{ text: "" }],
    };
}
