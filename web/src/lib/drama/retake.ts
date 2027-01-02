import type { DramaReferenceImage, DramaShot } from "@/services/api/drama";
import type { RetakeDraft, RetakeItem, RetakeQuote } from "@/services/api/drama-retakes";

export type RetakeRange = [fromMs: number, toMs: number];

/** 仅供 UI 选择镜头。设计镜长和实际录像可能有差异，最终帧边界由服务端探测。 */
export function retakeShotRanges(shots: Pick<DramaShot, "id" | "durationMs" | "position">[], durationMs: number) {
    const total = shots.reduce((sum, shot) => sum + Math.max(0, shot.durationMs), 0);
    if (!Number.isFinite(total) || total <= 0 || !Number.isSafeInteger(durationMs) || durationMs < 1) return [];
    let elapsed = 0;
    return shots.flatMap((shot) => {
        const start = Math.round((durationMs * elapsed) / total);
        elapsed += Math.max(0, shot.durationMs);
        const end = Math.round((durationMs * elapsed) / total);
        return start === end ? [] : [{ id: shot.id, number: shot.position + 1, range: [start, end] as RetakeRange }];
    });
}

export function retakeInputIssue(draft: RetakeDraft, durationMs: number) {
    if (!draft.episodeId || !draft.segmentId || !draft.sourceResourceId || !Number.isSafeInteger(draft.expectedRevision) || draft.expectedRevision < 0) return "原片版本缺失，请刷新后重试";
    if (![durationMs, draft.fromMs, draft.toMs].every(Number.isSafeInteger) || draft.fromMs < 0 || draft.toMs <= draft.fromMs || draft.toMs > durationMs) return "请在原片时长内选择有效区间";
    if (draft.fromMs === 0 && draft.toMs === durationMs) return "请缩短区间。整段换版请使用版本记录";
    if (draft.patchResourceId !== undefined) {
        if (!draft.patchResourceId || draft.patchResourceId === draft.sourceResourceId) return "请上传补片或选择其他版本";
        const offset = draft.patchFromMs ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) return "补片入点必须在视频内";
    } else if (!draft.prompt?.trim()) return "请描述待修正的画面和动作";
    else if (Array.from(draft.prompt).length > 8000) return "补拍描述请控制在 8000 字内";
    return "";
}

export function retakeQuoteIssue(quote: RetakeQuote) {
    if (quote.blocked) return quote.blocked;
    if (!quote.quoteRevision || !Number.isSafeInteger(quote.costMicrocredits) || quote.costMicrocredits < 0) return "报价不完整，请重新核对";
    if (![quote.fromMs, quote.toMs, quote.sourceDurationMs].every(Number.isSafeInteger) || quote.fromMs < 0 || quote.toMs <= quote.fromMs || quote.toMs > quote.sourceDurationMs) return "原片区间无效，请重新核对";
    return "";
}

export function retakeMatchesSource(item: RetakeItem, source: Pick<RetakeDraft, "segmentId" | "sourceResourceId" | "expectedRevision">) {
    return !!source.sourceResourceId && item.segmentId === source.segmentId && item.sourceResourceId === source.sourceResourceId && item.revision === source.expectedRevision;
}

/** 只替换原参考图所在位置，不能将过期的替换操作变成追加。 */
export function replaceReferenceImage(images: DramaReferenceImage[], previousId: string, nextId: string) {
    if (!nextId || !previousId || !images.some((image) => image.resourceId === previousId)) throw new Error("待替换的参考图已变化，请重新选择");
    if (images.some((image) => image.resourceId === nextId)) throw new Error("本段已引用这张图片，请选择另一张");
    return images.map((image) => (image.resourceId === previousId ? { ...image, resourceId: nextId } : image));
}
