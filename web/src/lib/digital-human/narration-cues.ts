import { parseSrt, serializeSrtEntries } from "@/lib/timeline/srt-parser";
import { splitSpokenText } from "./profile";

export type NarrationCue = {
    startSample: number;
    endSample: number;
    text: string;
    source: "manual" | "estimated" | "tts" | "asr" | "aligned";
    speaker?: string;
};
// units 只在编辑器保留。切镜沿用字词时间，预览、报价和导出只取 cues。
export type NarrationCaptionTrack = { cues: NarrationCue[]; units?: NarrationCue[] };
export type NarrationMarker = { sample: number; label: string; kind: string };
export const markerKinds = ["动作", "表情", "手势", "镜头", "语气", "停顿"];
export const narrationSources: Record<NarrationCue["source"], string> = {
    manual: "人工 / SRT",
    estimated: "估算",
    tts: "合成音轨",
    asr: "识别时间戳",
    aligned: "原稿对齐",
};

function checkClock(rate: number, total: number) {
    if (!Number.isSafeInteger(rate) || rate <= 0 || !Number.isSafeInteger(total) || total <= 0) throw new Error("请先完成音频分析");
}

export function checkedNarrationCues(rows: NarrationCue[], totalSamples: number) {
    if (rows.length > 5000) throw new Error("最多支持 5000 条字幕，请先合并相邻词句");
    const sorted = rows.slice().sort((a, b) => a.startSample - b.startSample);
    sorted.forEach(({ startSample, endSample, text, speaker }, i) => {
        const label = "第 " + (i + 1) + " 条字幕";
        if (!text.trim() || Array.from(text).length > 500 || /\r?\n\s*\r?\n/.test(text)) throw new Error(label + "请填写 1–500 字，行间不留空行");
        if (speaker && Array.from(speaker).length > 64) throw new Error(label + "的角色名过长");
        if (!Number.isSafeInteger(startSample) || !Number.isSafeInteger(endSample) || startSample < 0 || endSample <= startSample || endSample > totalSamples) throw new Error(label + "的起止时间须在配音范围内，结束须晚于开始");
        if (i && startSample < sorted[i - 1].endSample) throw new Error(label + "与上一条重叠，请调整时间");
    });
    return sorted;
}

// 仅给没有时间信息的文稿提供起始草稿。按累计权重取整，末句与整轨终点一致。
export function estimateNarrationCues(text: string, totalSamples: number, sampleRate: number): NarrationCue[] {
    checkClock(sampleRate, totalSamples);
    if (text.length > 20000) throw new Error("文稿过长，请按段落分别估算");
    const lines = splitSpokenText(text.replace(/([。！？!?]+|\.(?=\s|$))/gu, "$1\n"), 42);
    const weights = lines.map((line) => Array.from(line.replace(/\s/g, "")).length);
    const sum = weights.reduce((a, b) => a + b, 0);
    let position = 0,
        weight = 0;
    const cues = lines.map((line, index): NarrationCue => {
        const startSample = position;
        weight += weights[index];
        position = Math.round((totalSamples * weight) / sum);
        return { startSample, endSample: position, text: line, source: "estimated" };
    });
    return checkedNarrationCues(cues, totalSamples);
}

function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("时间戳条目格式有误，请检查 JSON");
    return value as Record<string, unknown>;
}

type TimeUnit = { text: unknown; start: unknown; end: unknown; speaker?: unknown };
function readUnits(units: TimeUnit[], source: NarrationCue["source"], rate: number, total: number, scale = 1) {
    const rows: NarrationCue[] = [];
    let prefix = "";
    for (const [i, { text, start, end, speaker }] of units.entries()) {
        if (
            typeof text !== "string" ||
            !text.length ||
            typeof start !== "number" ||
            typeof end !== "number" ||
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start < 0 ||
            end < start ||
            (speaker != null && typeof speaker !== "string" && typeof speaker !== "number")
        )
            throw new Error("第 " + (i + 1) + " 个时间戳缺少有效文字或起止时间");
        const startSample = Math.round((start * rate) / scale);
        let endSample = Math.round((end * rate) / scale);
        // 供应商与 SRT 有毫秒量化误差，只接受不足 1 ms 的末端溢出。
        if (endSample > total && endSample - total < rate / 1000) endSample = total;
        if (endSample > total) throw new Error("第 " + (i + 1) + " 个时间戳超出配音长度，请核对文件和单位");
        if (!text.trim()) {
            // 字符级时间戳会将英文词间空格单列，合句时需要保留这个边界。
            if (source === "tts" && rows.length) prefix = " ";
            continue;
        }
        if (endSample === startSample && /^[\p{P}\p{Z}]+$/u.test(text)) {
            if (rows.length) {
                rows[rows.length - 1].text += text;
                prefix = "";
            } else prefix += text;
            continue;
        }
        rows.push({ startSample, endSample, text: prefix + text.trim(), source, ...(speaker == null ? {} : { speaker: String(speaker).trim() }) });
        prefix = "";
    }
    if (!rows.length) throw new Error("文件中没有可用的字幕时间戳");
    return checkedNarrationCues(rows, total);
}

// 只按协议解析单位，不依据数值大小推断秒或毫秒。SRT 不能证明语音对齐来源。
export function parseNarrationCues(input: string, sampleRate: number, totalSamples: number): NarrationCue[] {
    checkClock(sampleRate, totalSamples);
    if (new TextEncoder().encode(input).length > 2 * 1024 * 1024) throw new Error("时间戳文件最大为 2 MiB，请移除内嵌的媒体数据");
    const source = input.trim();
    if (!source.startsWith("{") && !source.startsWith("[")) {
        const rows = parseSrt(source);
        if (!rows.length || rows.length !== source.split(/\r?\n\s*\r?\n/).length) throw new Error("请检查 SRT 序号、时间码和字幕文本");
        return readUnits(
            rows.map((r) => ({ start: r.startMs, end: r.endMs, text: r.text })),
            "manual",
            sampleRate,
            totalSamples,
            1000,
        );
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(source);
    } catch {
        throw new Error("时间戳 JSON 无法读取，请检查文件格式");
    }
    const data: Record<string, unknown> = Array.isArray(parsed) ? { items: parsed } : object(parsed);
    const alignment = object(data.alignment ?? data.normalized_alignment ?? data);
    if (Array.isArray(alignment.characters)) {
        const chars = alignment.characters,
            starts = alignment.character_start_times_seconds,
            ends = alignment.character_end_times_seconds;
        if (!Array.isArray(starts) || !Array.isArray(ends) || starts.length !== chars.length || ends.length !== chars.length) throw new Error("字符和起止时间戳的数量不一致");
        return readUnits(
            chars.map((text, i) => ({ text, start: starts[i], end: ends[i] })),
            "tts",
            sampleRate,
            totalSamples,
        );
    }
    if (Array.isArray(data.items)) {
        const items = data.items.map(object);
        return readUnits(
            items.map((row) => ({ text: row.text, start: row.start_time, end: row.end_time, speaker: row.speaker })),
            "aligned",
            sampleRate,
            totalSamples,
        );
    }
    const tracks = Array.isArray(data.transcripts) ? data.transcripts.map(object) : [data];
    const sentences = tracks.flatMap((track) => {
        if (!Array.isArray(track.sentences)) throw new Error("请选择 SRT、Qwen 对齐或转写结果、ElevenLabs 字符时间戳 JSON");
        return track.sentences.map(object);
    });
    const words = sentences.flatMap((line) => {
        const items = Array.isArray(line.words) && line.words.length ? line.words.map(object) : [line];
        return items.map((w) => ({
            start: w.begin_time,
            end: w.end_time,
            text: typeof w.text === "string" && typeof w.punctuation === "string" ? w.text + w.punctuation : w.text,
            speaker: w.speaker_id ?? line.speaker_id,
        }));
    });
    return readUnits(words, "asr", sampleRate, totalSamples, 1000);
}

function appendUnit(left: string, right: NarrationCue) {
    const space = right.source !== "tts" && ((/\p{Script=Latin}$/u.test(left) && /^[\p{Script=Latin}\d]/u.test(right.text)) || (/[,;:!?]$/u.test(left) && /^\p{Script=Latin}/u.test(right.text)));
    return left + (space ? " " : "") + right.text;
}

const closingPunctuation = /^[。！？、，；：…,.!?;:%％”’」』）》)\]]+$/u;

function keepTogether(text: string, next: NarrationCue) {
    if (closingPunctuation.test(next.text) || /[“‘「『（《(\[]$/u.test(text)) return true;
    if (/\d[.,]?$/u.test(text) && /^(?:\d|千克|公斤|毫升|厘米|克|米|元|万|亿|年|月|日|kg|ml|cm)/iu.test(next.text)) return true;
    return next.source === "tts" && /[\p{Script=Latin}\d]$/u.test(text) && /^[\p{Script=Latin}\d]/u.test(next.text);
}

// 以真实的字词起止点为候选，比较相邻断法，避免按固定字数切出单字尾句。
export function groupNarrationCues(units: NarrationCue[], rate: number, ratio?: string): NarrationCaptionTrack {
    if (!Number.isSafeInteger(rate) || rate <= 0) throw new Error("请先确认字幕采样率");
    const [width, height] = (ratio ?? "").split(/[:x×*]/i).map(Number);
    const limit = width < height ? 14 : 22;
    const steps = new Array<number>(units.length);
    const costs = new Array<number>(units.length + 1).fill(Infinity);
    costs[units.length] = 0;
    for (let i = units.length - 1; i >= 0; i--) {
        let text = "";
        for (let j = i; j < units.length; j++) {
            const unit = units[j];
            text = j === i ? unit.text.trim() : appendUnit(text, unit);
            let length = 0;
            for (const char of text) length += char.charCodeAt(0) < 128 ? 0.5 : 1;
            const duration = (unit.endSample - units[i].startSample) / rate;
            const closesLine = closingPunctuation.test(unit.text) && length <= limit + 2 && duration <= 5.3;
            if (j > i && (length > limit || duration > 5) && !closesLine) break;
            const next = units[j + 1];
            const gap = next ? (next.startSample - unit.endSample) / rate : 0;
            const boundary = !next || next.speaker !== unit.speaker || next.source !== unit.source || gap >= 0.5;
            const protectedPair = !boundary && keepTogether(text, next);
            const stop = !protectedPair && /[。！？…；.!?;][”’」』）》)\]]*$/u.test(text);
            const soft = gap >= 0.22 || /[，、：,:]$/u.test(text);
            // 避免拆开词组，优先在句尾、逗号或短停顿处换行。短于 600 ms 的尾句尽量向前借字。
            const split = boundary || stop ? 0 : protectedPair ? 20 : soft ? 0.3 : 1;
            const short = duration < 0.6 ? (0.6 - duration) * 6 : 0;
            const cost = costs[j + 1] + 1 + split + short + (length / limit) ** 2;
            if (cost < costs[i]) {
                costs[i] = cost;
                steps[i] = j + 1;
            }
            if (boundary || (stop && duration >= 0.6)) break;
        }
    }
    const cues: NarrationCue[] = [];
    for (let i = 0; i < units.length; i = steps[i]) {
        const end = steps[i];
        const text = units.slice(i, end).reduce(appendUnit, "").trim();
        cues.push({ ...units[i], endSample: units[end - 1].endSample, text });
    }
    return cues.length < units.length ? { cues, units } : { cues: units };
}

export function importNarrationCaptions(input: string, rate: number, total: number, ratio?: string): NarrationCaptionTrack {
    const units = parseNarrationCues(input, rate, total);
    return units[0].source === "manual" ? { cues: units } : groupNarrationCues(units, rate, ratio);
}

export function narrationCutWords({ cues, units }: NarrationCaptionTrack) {
    const words: NarrationCue[] = [];
    let index = 0;
    for (const cue of cues) {
        if (cue.source === "estimated") continue;
        // 人工改过起止时间的句子优先使用新边界，其他句子仍可在内部词间切镜。
        while (units && units[index]?.startSample < cue.startSample) index++;
        const start = index;
        while (units && units[index]?.endSample <= cue.endSample) index++;
        const matched = units?.slice(start, index);
        if (matched?.length && matched[0].startSample === cue.startSample && matched[matched.length - 1].endSample === cue.endSample && matched.every((word) => word.source !== "estimated")) words.push(...matched);
        else words.push(cue);
    }
    return words;
}

export function narrationSrt(cues: NarrationCue[], sampleRate: number, totalSamples: number) {
    checkClock(sampleRate, totalSamples);
    return serializeSrtEntries(
        checkedNarrationCues(cues, totalSamples).map((cue, i) => {
            const startMs = Math.round((cue.startSample * 1000) / sampleRate);
            const endMs = Math.round((cue.endSample * 1000) / sampleRate);
            if (startMs >= endMs) throw new Error("第 " + (i + 1) + " 条字幕不足 1 毫秒，请合并后再导出");
            return { index: i + 1, startMs, endMs, text: cue.text };
        }),
    );
}
