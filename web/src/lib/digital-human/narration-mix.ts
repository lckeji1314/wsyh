import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getResource, getResourceBlob, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import type { NarrationCue } from "./narration-cues";

type NarrationTrack = { audioResourceId: string; text: string; pauseMs?: number; person?: { name: string } };
const rate = 32_000;
const maximumSamples = 300 * rate;

// 合成物保留每句的真实解码范围，只有显式标出的停顿会在句后增加静音。
function monoPcm(buffer: AudioBuffer) {
    const data = new ArrayBuffer(buffer.length * 2);
    const view = new DataView(data);
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels === 2 ? buffer.getChannelData(1) : left;
    for (let i = 0; i < buffer.length; i++) {
        const sample = (left[i] + right[i]) / 2;
        if (!Number.isFinite(sample)) throw new Error("配音含无效采样，请重新生成");
        view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true);
    }
    return data;
}

function monoWav(parts: ArrayBuffer[], samples: number) {
    const header = new ArrayBuffer(44);
    const view = new DataView(header);
    const write = (pos: number, tag: string) => {
        for (let i = 0; i < tag.length; i++) view.setUint8(pos + i, tag.charCodeAt(i));
    };
    write(0, "RIFF");
    view.setUint32(4, 36 + samples * 2, true);
    write(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, "data");
    view.setUint32(40, samples * 2, true);
    return new Blob([header, ...parts], { type: "audio/wav" });
}

export async function mixNarrationTracks(tracks: NarrationTrack[], signal: AbortSignal) {
    if (!tracks.length || tracks.length > 300) throw new Error("一次可拼接 1–300 段配音");
    if (typeof OfflineAudioContext === "undefined") throw new Error("此浏览器不支持 Web Audio，请换用支持离线解码的浏览器");
    const session = captureUserSession();
    signal = AbortSignal.any([signal, session.signal]);
    signal.throwIfAborted();
    const context = new OfflineAudioContext(1, 1, rate);
    const parts: ArrayBuffer[] = [];
    const cues: (NarrationCue & { source: "tts" })[] = [];
    let cursor = 0;
    for (const [i, track] of tracks.entries()) {
        signal.throwIfAborted();
        const id = track.audioResourceId;
        const pause = track.pauseMs ?? 0;
        const label = "第 " + (i + 1) + " 段配音";
        if (!id) throw new Error(label + "缺少已保存的音频");
        if (!Number.isSafeInteger(pause) || pause < 0 || pause > 10_000) throw new Error(label + "的停顿应为 0–10000 毫秒");
        const resource = await getResource(id);
        signal.throwIfAborted();
        if (resource.id !== id || resource.userId !== session.scope || resource.status !== "ready" || resource.kind !== "audio") throw new Error(label + "不可用，请重新选择");
        if (resource.size > 128 * 1024 * 1024 || (resource.durationMs ?? 0) > 300_000) throw new Error(label + "过长或超出浏览器拼接容量");
        const blob = await getResourceBlob(resourceStorageKey(id));
        signal.throwIfAborted();
        if (!blob || blob.size !== resource.size) throw new Error(label + "的文件长度不匹配，请重新读取");
        const bytes = await blob.arrayBuffer();
        signal.throwIfAborted();
        if (!bytes.byteLength) throw new Error(label + "未包含声音数据");
        const decoded = await context.decodeAudioData(bytes).catch(() => {
            throw new Error(label + "解码失败，请检查音频格式");
        });
        signal.throwIfAborted();
        if (!decoded.length || decoded.numberOfChannels < 1 || decoded.numberOfChannels > 2 || decoded.sampleRate !== rate) throw new Error(label + "无法解码为单声道或双声道");
        const endSample = cursor + decoded.length;
        const pauseSamples = (pause * rate) / 1000;
        if (endSample + pauseSamples > maximumSamples) throw new Error("配音和停顿合计超过 5 分钟，请分批制作");
        parts.push(monoPcm(decoded));
        if (pauseSamples) parts.push(new ArrayBuffer(pauseSamples * 2));
        const text = track.text.trim();
        if (text) cues.push({ startSample: cursor, endSample, text, source: "tts", speaker: track.person?.name.trim() || undefined });
        cursor = endSample + pauseSamples;
    }
    assertCurrentUserSession(session);
    signal.throwIfAborted();
    const file = await uploadResourceFile(monoWav(parts, cursor), "audio", {
        fileName: "数字人分句配音.wav",
        durationMs: Math.ceil((cursor * 1000) / rate),
        expectedUserId: session.scope,
        signal,
    });
    assertCurrentUserSession(session);
    signal.throwIfAborted();
    if (!file.id || file.userId !== session.scope || file.kind !== "audio" || file.status !== "ready") throw new Error("合成音轨尚未就绪，请稍后重试");
    return { resourceId: file.id, cues };
}
