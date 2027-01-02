import type { VoiceBatchInput, VoiceBatchLine, VoiceBatchQuote } from "@/services/api/drama-voice-batch";
import type { CreateTaskInput } from "@/services/api/task-center";

export const voiceBatchLimit = 100;

export function isActiveVoice(line: VoiceBatchLine) {
    return line.status === "pending" || line.status === "queued" || line.status === "running";
}

// 允许后台持久化的只有系统语音请求参数。移除渠道鉴权、地址和其他工序的全局设置。
export function systemVoiceTask(task: CreateTaskInput, operationId: string): CreateTaskInput {
    const source = task.input?.config;
    if (!source || typeof source !== "object" || Array.isArray(source) || task.type !== "canvas_audio" || task.input?.mode !== "audio" || task.input.execution) throw new Error("后台配音仅支持系统语音模型");
    const fields = ["channelId", "model", "interfaceType", "apiFormat", "count", "audioMode", "audioVoice", "voiceProfileId", "audioSpeed", "audioFormat", "audioInstructions", "audioParameters", "audioLanguage", "audioDialect", "priceTierId"];
    const config = Object.fromEntries(Object.entries(source).filter(([key]) => fields.includes(key)));
    return { ...task, input: { ...task.input, config }, idempotencyKey: operationId };
}

export function checkedVoiceAmounts(input: VoiceBatchInput, quote: VoiceBatchQuote) {
    const invalid = () => new Error("后台配音报价不完整，请重新报价");
    if (!input.lines.length || !quote.quoteRevision?.trim() || !Array.isArray(quote.lines) || !Number.isSafeInteger(quote.totalMicrocredits) || quote.totalMicrocredits < 0) throw invalid();
    const amounts = new Map<string, number>();
    let total = 0;
    for (const { operationId, amountMicrocredits } of quote.lines) {
        if (!operationId || amounts.has(operationId) || !Number.isSafeInteger(amountMicrocredits) || amountMicrocredits < 0) throw invalid();
        amounts.set(operationId, amountMicrocredits);
        total += amountMicrocredits;
    }
    if (amounts.size !== input.lines.length || new Set(input.lines.map((line) => line.operationId)).size !== amounts.size || input.lines.some((line) => !amounts.has(line.operationId)) || total !== quote.totalMicrocredits) throw invalid();
    return amounts;
}

export type VoiceBatchTarget = { id: string; shotId: string; plan: { signature: string }; originalStartMs: number; state: { pending?: unknown } };

export function voiceQuoteCurrent(input: VoiceBatchInput, episode: { id: string; revision: number }, targets: VoiceBatchTarget[], serverLines: VoiceBatchLine[]) {
    if (input.episodeId !== episode.id || input.expectedRevision !== episode.revision) return false;
    const byId = new Map(targets.map((row) => [row.id, row]));
    const occupied = new Set(serverLines.filter(isActiveVoice).map((line) => line.lineId));
    return input.lines.every((item) => {
        const row = byId.get(item.lineId);
        return (
            !!row &&
            !row.state.pending &&
            !occupied.has(row.id) &&
            row.shotId === item.shotId &&
            row.plan.signature === item.signature &&
            row.originalStartMs === item.startMs &&
            !serverLines.some((line) => line.operationId === item.operationId || (line.lineId === row.id && line.signature === item.signature && line.status === "succeeded" && !line.stale))
        );
    });
}
