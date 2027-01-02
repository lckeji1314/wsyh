import { http } from "./request";
import type { VideoSeriesPlan, VideoSeriesView } from "./video-series";
import type { NarrationAnalysis } from "@/lib/digital-human/narration-plan";

export async function analyzeNarrationAudio(resourceId: string, signal: AbortSignal) {
    const analysis = await http.post<NarrationAnalysis>("/digital-human/audio/analyze", { resourceId }, { signal, timeout: 120000 });
    if (analysis.resourceId !== resourceId || !analysis.fingerprint || !analysis.peaks?.length || !Number.isSafeInteger(analysis.sampleRate) || analysis.sampleRate <= 0 || !Number.isSafeInteger(analysis.totalSamples) || analysis.totalSamples <= 0)
        throw new Error("没有取得这条配音的完整分析结果");
    return { ...analysis, pauses: analysis.pauses ?? [] };
}

export function quoteNarration(plan: VideoSeriesPlan, signal: AbortSignal) {
    if (!plan.narration?.consent || !plan.parts.length || plan.source !== "digital-human") throw new Error("请先核对配音分段和素材授权");
    if (new TextEncoder().encode(JSON.stringify(plan)).byteLength > 2 * 1024 * 1024) throw new Error("制作计划超过 2 MiB，请减少表演提示或字幕内容");
    return http.post<VideoSeriesView>("/digital-human/narrations/quote", plan, { signal, timeout: 180000 });
}
