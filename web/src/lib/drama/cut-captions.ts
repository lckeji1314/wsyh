import { parseSrt, serializeSrtEntries } from "@/lib/timeline/srt-parser";
import { CUT_FPS, cutFrameSize, type CutCaptionStyle, type CutCue } from "./episode-cut";
import { layoutCutCaption } from "./cut-caption";

export { cutDialogueCaptions as cutCaptionTrack } from "./episode-cut";

export type CutCaptionIssue = {
    cue: CutCue;
    kind: "time" | "overlap" | "duplicate" | "overflow" | "unmeasured";
    reason: string;
};

/** 时间线剪短后保留的旧字幕也须检查。提醒创作者核对，绝不自动删除重复台词。 */
export function inspectCutCaptions(cues: CutCue[], duration: number, ratio: string, style?: CutCaptionStyle, context?: Pick<CanvasRenderingContext2D, "font" | "measureText"> | null) {
    if (!cues.length) return [];
    const frame = cutFrameSize(ratio);
    const issues: CutCaptionIssue[] = [];
    const measure = context === undefined ? document.createElement("canvas").getContext("2d") : context;
    if (!measure) issues.push({ cue: cues[0], kind: "unmeasured", reason: "无法测量文字，字幕安全区尚未检查" });
    let previous: CutCue | undefined;
    let previousText = "";
    for (const cue of cues) {
        if (cue.startMs < 0 || cue.endMs > duration || Math.ceil((cue.startMs * CUT_FPS) / 1000) >= Math.ceil((cue.endMs * CUT_FPS) / 1000)) {
            issues.push({ cue, kind: "time", reason: "字幕超出当前剪辑或不足一帧" });
        }
        const normalized = cue.text
            .normalize("NFKC")
            .replace(/[\s\p{P}]/gu, "")
            .toLowerCase();
        if (previous) {
            if (cue.startMs < previous.endMs) issues.push({ cue, kind: "overlap", reason: "与上一条字幕重叠" });
            if (normalized && normalized === previousText && cue.startMs - previous.endMs <= 500) {
                issues.push({ cue, kind: "duplicate", reason: "与上一句台词重复，请核对是否为有意重复" });
            }
        }
        if (measure && layoutCutCaption(measure, cue.text, frame.width, frame.height, style).overflow) {
            issues.push({ cue, kind: "overflow", reason: "文字超出画面安全区，建议拆句" });
        }
        previous = cue;
        previousText = normalized;
    }
    return issues;
}

export function editedCueTrack(current: CutCue[], changed: CutCue[], duration: number) {
    const ids = new Set(changed.map((cue) => cue.id));
    for (const cue of changed) {
        if (!cue.text.trim()) throw new Error("请输入字幕文字");
        if (!Number.isInteger(cue.startMs) || !Number.isInteger(cue.endMs) || cue.startMs < 0 || cue.endMs <= cue.startMs || cue.endMs > duration) throw new Error(`「${cue.text.slice(0, 18)}」的起止时间须在本集范围内，结束须晚于开始`);
        if (Math.ceil((cue.startMs * CUT_FPS) / 1000) >= Math.ceil((cue.endMs * CUT_FPS) / 1000)) throw new Error("字幕时段至少需要覆盖一个工程帧");
    }
    const track = [...current.filter((cue) => !ids.has(cue.id)), ...changed].sort((left, right) => left.startMs - right.startMs);
    for (let index = 1; index < track.length; index++) {
        if (track[index].startMs < track[index - 1].endMs) throw new Error(`「${track[index - 1].text.slice(0, 12)}」与「${track[index].text.slice(0, 12)}」时间重叠，请调整起止时间`);
    }
    return track;
}

export function importCutSrt(source: string, current: CutCue[], duration: number) {
    const text = source.trim();
    const entries = parseSrt(text);
    if (!entries.length || entries.length !== text.split(/\r?\n\s*\r?\n/).length) throw new Error("无法读取完整 SRT，请检查序号、时间码与字幕文本");
    return editedCueTrack(
        current,
        entries.map(({ startMs, endMs, text }) => ({ id: crypto.randomUUID(), startMs, endMs, text })),
        duration,
    );
}

export function cutSrt(cues: CutCue[], duration: number) {
    return serializeSrtEntries(cues.filter((cue) => cue.startMs < duration).map((cue, index) => ({ ...cue, index: index + 1, endMs: Math.min(cue.endMs, duration) })));
}

export function cutCaptionFrames(cues: CutCue[], duration: number) {
    const spans: { text: string; frames: number }[] = [];
    const last = Math.ceil((duration * CUT_FPS) / 1000);
    let cursor = 0;
    for (const cue of cues) {
        const start = Math.ceil((cue.startMs * CUT_FPS) / 1000);
        if (start >= last) break;
        const end = Math.min(last, Math.ceil((cue.endMs * CUT_FPS) / 1000));
        if (end <= start) continue;
        if (start > cursor) spans.push({ text: "", frames: start - cursor });
        spans.push({ text: cue.text, frames: end - start });
        cursor = end;
    }
    if (cursor < last) spans.push({ text: "", frames: last - cursor });
    return spans;
}
