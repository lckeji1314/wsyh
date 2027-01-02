import assert from "node:assert/strict";
import { test } from "node:test";
import type { VoiceBatchInput, VoiceBatchLine } from "@/services/api/drama-voice-batch";
import type { CutDub } from "./episode-cut";
import { checkedVoiceAmounts, isActiveVoice, systemVoiceTask, voiceQuoteCurrent } from "./voice-batch";
import { adoptedVoiceChanged, type VoiceVersion } from "./voice-room";

test("有匹配新台词的候选时仍须复核剪辑里实际采用的旧录音", () => {
    const previous: VoiceVersion = { taskId: "first", signature: "A", text: "等等", operationId: "one", model: "tts", asset: { id: "take-1", origin: "episode", name: "第一版", durationMs: 920 } };
    const next: VoiceVersion = { ...previous, taskId: "second", signature: "B", text: "走吧", operationId: "two", asset: { ...previous.asset, id: "take-2" } };
    const dub: CutDub = { lineId: "shot:0", versionId: previous.taskId, asset: previous.asset, sourceMs: 300, volume: 1 };
    assert.equal(adoptedVoiceChanged(dub, [next, previous], "B"), true);
    assert.equal(adoptedVoiceChanged(dub, [next, previous], "A"), false);
    assert.equal(adoptedVoiceChanged({ ...dub, versionId: next.taskId }, [next], "B"), true);
    assert.equal(adoptedVoiceChanged({ ...dub, versionId: next.taskId, asset: next.asset }, [next], "B"), false);
    assert.equal(adoptedVoiceChanged(dub, [], "A"), true);
});

const line = { lineId: "s:0", shotId: "s", signature: "version", model: "system::voice", operationId: "op", text: "再见", startMs: 800 };
const episode = { id: "episode", revision: 3 };
const input: VoiceBatchInput = { operationId: "batch", episodeId: episode.id, expectedRevision: episode.revision, lines: [{ ...line, task: { prompt: line.text } }] };
const target = { id: line.lineId, shotId: line.shotId, plan: { signature: line.signature }, originalStartMs: line.startMs, state: {} };
const prior: VoiceBatchLine = { ...line, operationId: "other-op", batchId: "previous", adopted: false, stale: false, amountMicrocredits: 300, status: "queued" };

test("阻止过期报价、重复生成、原片入点变化和本机未决配音", () => {
    assert.equal(voiceQuoteCurrent(input, episode, [target], []), true);
    assert.equal(voiceQuoteCurrent(input, { ...episode, revision: 4 }, [target], []), false);
    assert.equal(voiceQuoteCurrent(input, episode, [{ ...target, plan: { signature: "new" } }], []), false);
    assert.equal(voiceQuoteCurrent(input, episode, [{ ...target, originalStartMs: 801 }], []), false);
    assert.equal(voiceQuoteCurrent(input, episode, [{ ...target, state: { pending: true } }], []), false);
    for (const status of ["pending", "running", "queued"] as const) {
        assert.equal(isActiveVoice({ ...prior, status }), true);
        assert.equal(voiceQuoteCurrent(input, episode, [target], [{ ...prior, status }]), false);
    }
    assert.equal(voiceQuoteCurrent(input, episode, [target], [{ ...prior, status: "succeeded" }]), false);
    assert.equal(voiceQuoteCurrent(input, episode, [target], [{ ...prior, status: "failed" }]), true);
    assert.equal(voiceQuoteCurrent(input, episode, [target], [{ ...prior, status: "failed", operationId: line.operationId }]), false);
});

test("必须逐行取得对应报价，缺价或总额不符不允许确认", () => {
    const quote = { quoteRevision: "price", totalMicrocredits: 100, lines: [{ operationId: "op", amountMicrocredits: 100 }] };
    assert.equal(checkedVoiceAmounts(input, quote).get("op"), 100);
    assert.throws(() => checkedVoiceAmounts(input, { ...quote, quoteRevision: "" }));
    assert.throws(() => checkedVoiceAmounts(input, { ...quote, lines: [] }));
    assert.throws(() => checkedVoiceAmounts(input, { ...quote, totalMicrocredits: 50 }));
    assert.throws(() => checkedVoiceAmounts(input, { ...quote, lines: [{ operationId: "other", amountMicrocredits: 100 }] }));
    assert.throws(() => checkedVoiceAmounts(input, { ...quote, lines: [...quote.lines, ...quote.lines] }));
});

test("后台配音只保留系统语音入参，不携带用户渠道鉴权或无关生成设置", () => {
    const task = systemVoiceTask({ type: "canvas_audio", prompt: "走吧", input: { mode: "audio", config: { model: "voice", channelId: "system", audioVoice: "female", apiKey: "discard", baseUrl: "discard", videoSeconds: 15 } } }, "line-op");
    assert.equal(task.idempotencyKey, "line-op");
    assert.deepEqual(task.input?.config, { model: "voice", channelId: "system", audioVoice: "female" });
    assert.throws(() => systemVoiceTask({ type: "canvas_video", prompt: "走吧", input: { mode: "video", config: {} } }, "other"));
});
