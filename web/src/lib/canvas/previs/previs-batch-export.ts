import { previsSamplePoints } from "@/lib/canvas/drama-previs";
import { createPrevisShotSequence } from "./previs-shot-sequence";
import type { PrevisRenderMode, PrevisShot } from "@/types/previs";

export type PrevisBatchChannel = PrevisRenderMode | "mask";
export const PREVIS_BATCH_LABELS: Record<PrevisBatchChannel, string> = { beauty: "彩色", clay: "白膜", depth: "深度", normal: "法线", pose: "姿态", mask: "物体遮罩" };
export type PrevisBatchSettings = {
    shots: PrevisShot[];
    channels: PrevisBatchChannel[];
    points: Parameters<typeof previsSamplePoints>[1];
    video: boolean;
    longEdge: number;
    objectMaskId?: string;
};
type CaptureOptions = { shotId: string; time?: number; signal: AbortSignal; longEdge: number; objectMaskId?: string; primeEncoder?: boolean };
type Source = {
    capture: (mode: PrevisRenderMode, options: CaptureOptions) => Promise<Blob>;
    recordVideo: (duration: number, fps: number, mode: PrevisRenderMode, options: CaptureOptions) => Promise<Blob>;
};

export function previsBatchPlan({ shots, channels, points, video, objectMaskId }: PrevisBatchSettings) {
    if (!channels.length) throw new Error("请至少选择一个输出通道");
    if (channels.includes("mask") && (video || !objectMaskId)) throw new Error("请在帧图模式下选择遮罩对象");
    return createPrevisShotSequence(shots).clips.flatMap(({ shot }, index) => {
        const samples = video ? [{ name: "整镜", time: undefined }] : previsSamplePoints(shot, points);
        // 归档路径不使用未经处理的用户输入；镜号负责区分同名镜头。
        const folder =
            String(index + 1).padStart(3, "0") +
            "_" +
            shot.name
                .replace(/[\x00-\x1f\\/:*?"<>|]/g, "_")
                .slice(0, 56)
                .replace(/[. ]+$/, "");
        return samples.flatMap(({ name, time }) => channels.map((channel) => ({ shot, name, time, channel, stem: `${folder}/${name}_${PREVIS_BATCH_LABELS[channel]}` })));
    });
}

/** 串行捕捉，逐文件送入压缩包，取消或快照过期时不交付残缺的包。 */
export async function writePrevisBatch(settings: PrevisBatchSettings, viewport: Source, signal: AbortSignal, add: (path: string, blob: Blob) => Promise<void>, progress: (text: string) => void) {
    const jobs = previsBatchPlan(settings);
    const items = [];
    let bytes = 0;
    for (const [i, { shot, name, time, channel, stem }] of jobs.entries()) {
        signal.throwIfAborted();
        const label = [shot.name, name, PREVIS_BATCH_LABELS[channel]].join(" · ");
        progress(`批量输出 ${i + 1} / ${jobs.length} · ${label}`);
        const options = { shotId: shot.id, signal, longEdge: settings.longEdge };
        try {
            const blob = settings.video
                ? await viewport.recordVideo(shot.duration, shot.fps, channel === "mask" ? "beauty" : channel, { ...options, primeEncoder: true })
                : await viewport.capture(channel === "mask" ? "beauty" : channel, { ...options, time, objectMaskId: channel === "mask" ? settings.objectMaskId : undefined });
            signal.throwIfAborted();
            if (!blob.size) throw new Error("未收到有效文件");
            bytes += blob.size;
            // 现有 packageFiles 使用 ZIP32，预留目录和文件元信息空间。
            if (bytes > 4_000_000_000 || jobs.length >= 65535) throw new Error("超出单个压缩包容量，请分批导出");
            const extension = settings.video ? (blob.type.startsWith("video/mp4") ? "mp4" : "webm") : "png";
            const path = stem + "." + extension;
            await add(path, blob);
            items.push({ path, shot: shot.name, fps: shot.fps, duration: shot.duration, aspectRatio: shot.aspectRatio ?? "9:16", time, channel });
        } catch (error) {
            signal.throwIfAborted();
            throw new Error(label + " · " + (error instanceof Error ? error.message : "输出失败"));
        }
    }
    signal.throwIfAborted();
    await add("镜头清单.json", new Blob([JSON.stringify({ longEdge: settings.longEdge, items }, null, 2)], { type: "application/json" }));
}
