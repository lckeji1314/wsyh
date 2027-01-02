import { expect, spyOn, test } from "bun:test";
import { cutAudioMix, needsCutMixdown } from "../src/lib/drama/cut-audio";
import { arrangedVoiceIds, remapVoiceDraft, voiceScript, voiceAnchor, positionVoices } from "../src/lib/drama/voice-room";
import { initialArrangement, mergeShots, splitShot } from "../src/lib/drama/shot-arrange";
import type { DramaCast, DramaEpisodeDetail, DramaShot, DramaSegment } from "../src/services/api/drama";
import { cutCaptionFrames, cutCaptionTrack, cutSrt, editedCueTrack, importCutSrt, inspectCutCaptions } from "../src/lib/drama/cut-captions";
import { layoutCutCaption } from "../src/lib/drama/cut-caption";
import {
    applyCutEdit,
    canSplitClip,
    clipDuration,
    CUT_SPEEDS,
    cutFadeGain,
    cutFades,
    cutFadeWindow,
    cutDubTrack,
    cutFilmMarkers,
    cutFramingAt,
    cutInsertionTime,
    cutLayout,
    cutMotionPoints,
    cutReviewPoints,
    cutTimecode,
    cutTransform,
    maxEqualCutParts,
    overlayPosition,
    remapDubClips,
    sourceAt,
    wholeClip,
    type EpisodeCut,
} from "../src/lib/drama/episode-cut";
import { hasPartialAudioFade } from "../src/services/drama-timeline-studio";

test("商品分镜按视频实测时长对齐配音，整篇旁白与逐镜配音互斥，未配镜头保留原声", async () => {
    const { prepareMix, mixTimeline } = await import("../src/pages/ecommerce/video-mix");
    const storage = await import("../src/services/file-storage");
    const metadata = await import("../src/lib/media-metadata");
    const url = spyOn(storage, "resolveMediaUrl").mockImplementation(async (key) => key || "");
    const probe = spyOn(metadata, "probeMediaUrlDurationMs").mockImplementation(async (key) => (key === "resource:a" ? 1200 : 2100));
    try {
        const signal = new AbortController().signal;
        const voice = { storageKey: "resource:voice", name: "口播", durationMs: 2500 };
        const clips = [
            { id: "first", resourceId: "a", name: "开场", ratio: "9:16" },
            { id: "last", resourceId: "b", name: "卖点", voice },
        ];
        const settings = { original: 0.75, voice: 0.9, bgm: 0.2, duck: true, fade: true, music: { storageKey: "resource:bgm", name: "配乐", durationMs: 1500 } };
        const prepared = await prepareMix({ clips }, signal);
        expect(prepared.durationMs).toBe(3300);
        expect(prepared.ratio).toBe("9:16");
        expect(prepared.warnings[0]).toContain("卖点");
        const shot = await mixTimeline(prepared, settings, signal);
        expect(shot.clips.map((clip) => clip.volume)).toEqual([0.75, 0]);
        expect(cutDubTrack(shot.clips)[0]).toMatchObject({ startMs: 1200, playMs: 2100, volume: 0.9 });
        expect(shot.music).toMatchObject({ volume: 0.2, loop: true, duckVoice: true });
        const restored = await mixTimeline(prepared, { ...settings, keepDubbedOriginal: true, bgm: 0 }, signal);
        expect(restored.clips.map((clip) => clip.volume)).toEqual([0.75, 0.75]);
        expect(restored.music).toBeNull();
        const narrated = await prepareMix({ clips, narration: { ...voice, shotIds: ["first"], durationMs: 4500 } }, signal);
        expect(narrated.warnings).toHaveLength(1);
        expect(narrated.warnings[0]).toContain("整篇旁白");
        const full = await mixTimeline(narrated, settings, signal);
        expect(full.clips.map((clip) => clip.volume)).toEqual([0, 0.75]);
        expect(cutDubTrack(full.clips)).toHaveLength(0);
        expect(full.audioLayers?.[0]).toMatchObject({ startMs: 0, role: "voice", volume: 0.9 });
        await expect(prepareMix({ clips: [] }, signal)).rejects.toThrow("请先选择要合成的视频");
        await expect(mixTimeline(prepared, { ...settings, music: { ...settings.music, storageKey: "local:bgm" } }, signal)).rejects.toThrow("尚未同步");
    } finally {
        url.mockRestore();
        probe.mockRestore();
    }
});

test("配音按分镜顺序拆出角色、画外音和旁白，镜头时长映射到视频，改词只影响对应句", () => {
    const person = { id: "actor", kind: "character", name: "小林", aliasesJson: '["林同学"]', voiceSampleResourceId: "sample" } as DramaCast;
    const shots = [
        { id: "a", position: 0, segmentIndex: 0, speaker: "", dialogue: "林同学：等等！\n小林（画外音）：有人吗？", durationMs: 3000 },
        { id: "b", position: 1, segmentIndex: 0, speaker: "", dialogue: "天亮了。", durationMs: 1000 },
    ] as DramaShot[];
    const segments = [{ id: "s", index: 0, videoDurationMs: 9000, videoContentDurationMs: 8000 }] as DramaSegment[];
    const { lines, duration } = voiceScript({ shots, segments }, [person]);
    expect(duration).toBe(8000);
    expect(lines.map((r) => [r.name, r.kind, r.sample])).toEqual([
        ["小林", "对白", "sample"],
        ["小林", "画外音", "sample"],
        ["旁白", "旁白", undefined],
    ]);
    expect(lines[2].startMs).toBe(6000);
    const draft = { people: {}, lines: { "a:0": { edit: { original: "等等！", text: "等我！" } } } };
    const clip = wholeClip({ id: "clip", origin: "episode", segmentId: "s", name: "来信", durationMs: 8000 }, "c");
    const rows = positionVoices(lines, draft, [{ ...clip, speed: 2 }]);
    expect(rows.map((r) => r.text)).toEqual(["等我！", "有人吗？", "天亮了。"]);
    expect(rows[2].startMs).toBe(3000);
    expect(voiceAnchor([{ ...clip, speed: 2 }], 3000)).toEqual({ clipId: "c", sourceMs: 6000 });
    expect(positionVoices([{ ...lines[0], original: "快来！" }], draft, [])[0].text).toBe("快来！");
});

test("拆镜再合镜使用服务端镜头编号迁移版本和音轨，半句保留待核对，关联不重复播放", () => {
    const detail = {
        episode: { revision: 7 },
        shots: [
            { id: "a", speaker: "小林", dialogue: "走吧。等等！", action: "", durationMs: 5000 },
            { id: "b", speaker: "小林", dialogue: "明天见。", action: "", durationMs: 3000 },
        ],
        segments: [{ id: "s", shotIds: ["a", "b"] }],
    } as DramaEpisodeDetail;
    const cut = { atMs: 2500, dialogueAt: 3, actionAt: 0 };
    const original = initialArrangement(detail);
    const split = splitShot(original, "a", cut);
    const merged = mergeShots(split, [split.segments[0].shotIds[1], "b"]);
    const mapping = arrangedVoiceIds(detail, merged, ["a", "saved"], []);
    const asset = { id: "recording", origin: "episode" as const, name: "等等！", durationMs: 1800 };
    const take = { taskId: "v", operationId: "op", text: "等等！", model: "m", signature: "sig", asset };
    const state = { anchor: { clipId: "c", sourceMs: 1400 }, versions: [take] };
    const voices = { people: {}, lines: { "a:1": state, "b:0": { pending: take } } };
    const next = remapVoiceDraft(voices, mapping);
    expect(next.lines).toEqual({ "saved:0": state, "saved:1": { pending: take } });
    const clip = { ...wholeClip({ ...asset, id: "video", durationMs: 5000 }, "c"), dubs: [{ lineId: "a:1", versionId: "v", asset, sourceMs: 1400, volume: 1, caption: "等等！" }] };
    const clips = remapDubClips([clip], mapping);
    expect(cutDubTrack(clips)[0]).toMatchObject({ startMs: 1400, dub: { lineId: "saved:0", caption: "等等！" } });
    const partial = splitShot(original, "a", { ...cut, dialogueAt: 4 });
    const ambiguous = arrangedVoiceIds(detail, partial, ["a", "saved", "b"], []);
    const orphan = ambiguous.get("a:1")!;
    expect(orphan).toStartWith("review:");
    expect(remapVoiceDraft(voices, ambiguous).lines[orphan]).toBe(state);
    const restored = applyCutEdit({ clips: remapDubClips([clip], ambiguous), music: null }, { type: "relinkDub", lineId: orphan, target: "saved:0" });
    expect(cutDubTrack(restored.clips)).toEqual(cutDubTrack(clips));
    expect(cutCaptionTrack(restored)).toHaveLength(1);
    expect(cutAudioMix(restored, 5000).filters.join(" ")).toContain("atrim=duration=1.8");
});

test("采用的配音与字幕随剪辑移动、裁切、拆分，混音从实际音频偏移读取，手工改字后独立保留", () => {
    const asset = { id: "video", origin: "episode" as const, name: "路口", durationMs: 4000 };
    const project = { clips: [wholeClip(asset, "a"), wholeClip(asset, "b")], music: null };
    const dub = { lineId: "s:1", versionId: "v1", asset: { ...asset, id: "voice", durationMs: 1800 }, caption: "等等！", volume: 0.8, sourceMs: 1100 };
    const placed = applyCutEdit(project, { type: "dub", placements: [{ clipId: "a", dub }] });
    expect(needsCutMixdown(placed)).toBe(true);
    const moved = applyCutEdit(placed, { type: "move", id: "a", to: 1 });
    expect(cutCaptionTrack(moved)[0]).toMatchObject({ startMs: 5100, endMs: 6900, text: "等等！" });
    const split = applyCutEdit(moved, { type: "split", id: "a", offsetMs: 2000, newId: "tail" });
    const retake = applyCutEdit(split, { type: "dub", placements: [{ clipId: "a", dub: { ...dub, versionId: "v2" } }] });
    expect(cutDubTrack(retake.clips).map((t) => [t.dub.versionId, t.offsetMs])).toEqual([
        ["v2", 0],
        ["v2", 900],
    ]);
    const trimmed = applyCutEdit(split, { type: "trim", id: "a", inMs: 1400, outMs: 2000 });
    expect(cutDubTrack(trimmed.clips).map((t) => [t.startMs, t.offsetMs, t.playMs])).toEqual([
        [4000, 300, 600],
        [4600, 900, 900],
    ]);
    expect(cutAudioMix(trimmed, 6600).filters.join(" ")).toContain("atrim=start=0.9:duration=0.9");
    expect(cutCaptionTrack(trimmed).map((t) => [t.startMs, t.endMs])).toEqual([
        [4000, 4600],
        [4600, 5500],
    ]);
    const edited = applyCutEdit(moved, { type: "captions", cues: [{ ...cutCaptionTrack(moved)[0], text: "等我！" }] });
    const removed = applyCutEdit(edited, { type: "removeDub", lineId: dub.lineId });
    expect(cutCaptionTrack(removed)[0].text).toBe("等我！");
    expect(cutDubTrack(removed.clips)).toHaveLength(0);
});

test("跨切点配音保留录音偏移，左右片段独立变速和换录音后字幕与混音使用同一区间", () => {
    const video = { id: "video", origin: "episode" as const, name: "路口", durationMs: 6000 };
    const dub = { lineId: "s:0", versionId: "v1", sourceMs: 1200, asset: { ...video, id: "audio", durationMs: 3500 }, volume: 1, caption: "等等！" };
    const start = { clips: [{ ...wholeClip(video, "a"), dubs: [dub] }], music: null };
    const split = applyCutEdit(start, { type: "split", id: "a", offsetMs: 3000, newId: "b" });
    const faster = applyCutEdit(split, { type: "speed", id: "b", speed: 2 });
    const retake = applyCutEdit(faster, { type: "dub", placements: [{ clipId: "a", dub: { ...dub, versionId: "v2" } }] });
    expect(cutDubTrack(retake.clips).map((track) => [track.offsetMs, track.playMs])).toEqual([
        [0, 1800],
        [1800, 1500],
    ]);
    expect(cutCaptionTrack(retake).map((cue) => [cue.startMs, cue.endMs])).toEqual([
        [1200, 3000],
        [3000, 4500],
    ]);
    expect(cutAudioMix(retake, 4500).filters.join(" ")).toContain("atrim=start=1.8:duration=1.5");
    const slower = applyCutEdit(retake, { type: "speed", id: "a", speed: 0.5 });
    expect(cutDubTrack(slower.clips)[0].playMs).toBe(1800);
    const divided = applyCutEdit(faster, { type: "split", id: "b", offsetMs: 600, newId: "c" });
    expect(cutDubTrack(divided.clips).map((track) => track.offsetMs)).toEqual([0, 1800, 2400]);
});

test("新建剧情段以正片作为初始出点，手动剪点仍可用完整素材", () => {
    const asset = { id: "video", origin: "episode" as const, name: "来信", durationMs: 15000, contentDurationMs: 9200 };
    const clip = wholeClip(asset, "scene");
    expect([clip.inMs, clip.outMs, clip.asset.durationMs]).toEqual([0, 9200, 15000]);
    const edited = applyCutEdit({ clips: [clip], music: null }, { type: "trim", id: clip.id, inMs: 800, outMs: 14800 });
    expect([edited.clips[0].inMs, edited.clips[0].outMs]).toEqual([800, 14800]);
    expect(wholeClip({ ...asset, contentDurationMs: 0 }, "legacy").outMs).toBe(15000);
    expect(wholeClip({ ...asset, durationMs: 8400 }, "shorter").outMs).toBe(8400);
});

test("同段换版只替换选中片段，保留剪点、变速、字幕和音轨，拒绝跨段或过短的视频", () => {
    const asset = { id: "old", origin: "episode" as const, name: "来信", durationMs: 8000, segmentIndex: 1, segmentId: "letter", posterId: "old-poster" };
    const replacement = { ...asset, id: "new", segmentIndex: 2, durationMs: 7000, contentDurationMs: 4000, posterId: undefined };
    const clip = { ...wholeClip(asset, "a"), inMs: 1300, outMs: 6100, speed: 1.5, caption: "来信", volume: 0.7, fadeInMs: 750, fadeOutMs: 700 };
    const copy = { ...clip, id: "b" };
    const before: EpisodeCut = {
        clips: [clip, copy],
        music: { asset, volume: 0.4, startMs: 1000 },
        captions: [{ id: "cue", text: "回信", startMs: 600, endMs: 1650 }],
        audioLayers: [{ id: "voice", role: "voice", asset, startMs: 100, volume: 1 }],
    };
    const take = { type: "take" as const, id: "a", asset: replacement };
    const after = applyCutEdit(before, take);
    expect(after.clips[0]).toEqual({ ...clip, asset: replacement });
    expect(after.clips[1]).toBe(copy);
    expect(after.music).toBe(before.music);
    expect(after.captions).toBe(before.captions);
    expect(after.audioLayers).toBe(before.audioLayers);
    expect(before.clips[0].asset.id).toBe("old");
    for (const invalid of [asset, { ...replacement, origin: "file" as const }, { ...replacement, segmentId: "other" }, { ...replacement, durationMs: 4799 }, { ...replacement, durationMs: NaN }]) {
        expect(applyCutEdit(before, { ...take, asset: invalid })).toBe(before);
    }
});

test("换版时素材容得下原片段但不够原出点，平移运镜和淡化锚点并保持后续时间", () => {
    const asset = { id: "old", origin: "episode" as const, name: "来信", durationMs: 9000, segmentIndex: 2, segmentId: "letter" };
    for (const speed of CUT_SPEEDS) {
        const clip = {
            ...wholeClip(asset, "a"),
            inMs: 3301,
            outMs: 8102,
            speed,
            fadeInMs: 500,
            fadeInAnchorMs: 3286,
            fadeOutMs: 300,
            fadeOutAnchorMs: 8147,
            framingKeys: [
                { sourceMs: 4301, framing: { scale: 1.2, panX: 0, panY: 0 } },
                { sourceMs: 7101, framing: { scale: 1.6, panX: 0.25, panY: 0 } },
            ],
        };
        const before = { clips: [clip, wholeClip(asset, "next")], music: null };
        const after = applyCutEdit(before, { type: "take", id: "a", asset: { ...asset, id: "new", durationMs: 5900 } });
        const updated = after.clips[0];
        expect(updated.asset.id).toBe("new");
        expect(updated.inMs).toBeGreaterThanOrEqual(0);
        expect(updated.outMs).toBeLessThanOrEqual(5900);
        expect(cutMotionPoints(updated)).toEqual(cutMotionPoints(clip));
        expect(cutFadeWindow(updated)).toEqual(cutFadeWindow(clip));
        expect(cutLayout(after.clips)[1].start).toBe(cutLayout(before.clips)[1].start);
    }
});

test("换版保留批注证据并重新待审，旧稿和未替换镜头的结论不变", () => {
    const asset = { id: "old", origin: "episode" as const, name: "院外", durationMs: 6000, segmentId: "yard" };
    const note = { id: "coat", sourceMs: 3200, text: "袖口有污渍", resolved: true };
    const clip = { ...wholeClip(asset, "clip"), inMs: 2000, notes: [note] };
    const start = { clips: [clip, { ...clip, id: "other" }], music: null };
    for (const durationMs of [6000, 5000]) {
        const next = applyCutEdit(start, { type: "take", id: clip.id, asset: { ...asset, id: "new", durationMs } });
        expect(next.clips[0].notes).toEqual([{ ...note, sourceMs: note.sourceMs - (6000 - durationMs), resolved: false }]);
        expect(next.clips[1].notes?.[0].resolved).toBe(true);
        expect(start.clips[0].notes[0].resolved).toBe(true);
    }
});

test("字幕使用实际画幅测宽，保留完整单词与字素并核对安全区", () => {
    const measure = { font: "", measureText: (text: string) => ({ width: Array.from(text).length * 15 }) as TextMetrics };
    const portrait = layoutCutCaption(measure, "Hi Alex", 100, 180);
    expect(portrait.lines).toEqual(["Hi", "Alex"]);
    expect(portrait.overflow).toBe(false);
    expect(layoutCutCaption(measure, "Hi Alex", 180, 100).lines).toEqual(["Hi Alex"]);
    expect(layoutCutCaption(measure, "一二三👩‍🚀", 100, 180).lines).toEqual(["一二三", "👩‍🚀"]);
    expect(layoutCutCaption(measure, "太长\n".repeat(24), 1080, 1920, "cinema_bar").overflow).toBe(true);
});

test("剪辑后定位重复台词、重叠与越界，无法测量时明确标为未检查", () => {
    const cues = [
        { id: "a", startMs: 0, endMs: 1000, text: "等一下！" },
        { id: "b", startMs: 1000, endMs: 1800, text: "等 一 下" },
        { id: "c", startMs: 1700, endMs: 3000, text: "转身。" },
    ];
    expect(inspectCutCaptions(cues, 2700, "16:9", "classic", null).map(({ cue, kind }) => [cue.id, kind])).toEqual([
        ["a", "unmeasured"],
        ["b", "duplicate"],
        ["c", "time"],
        ["c", "overlap"],
    ]);
    expect(cues[2].endMs).toBe(3000);
});

test("审阅批注跟随拆分、换版和变速；剪掉的批注保留，复制不重复，原片只按合成时的记录定位", () => {
    const asset = { id: "take-1", origin: "episode" as const, name: "雨夜", durationMs: 7000, segmentId: "rain", segmentIndex: 0 };
    const note = { id: "note", sourceMs: 4000, text: "雨声音量偏大", resolved: false };
    const start = { clips: [{ ...wholeClip(asset, "clip"), notes: [note] }], music: null };
    const split = applyCutEdit(start, { type: "split", id: "clip", newId: "right", offsetMs: 4000 });
    const replaced = applyCutEdit(split, { type: "take", id: "right", asset: { ...asset, id: "take-2", durationMs: 3500 } });
    const layout = cutLayout(replaced.clips);
    expect(cutReviewPoints(layout).map(({ note, clip, time }) => [note.sourceMs, clip?.id, time])).toEqual([[500, "right", 4000]]);
    const faster = applyCutEdit(replaced, { type: "speed", id: "clip", speed: 2 });
    const copy = applyCutEdit(faster, { type: "duplicate", id: "right", newId: "copy" });
    expect(cutReviewPoints(cutLayout(copy.clips)).map(({ time }) => time)).toEqual([2000]);
    const trim = applyCutEdit(copy, { type: "trim", id: "right", inMs: 1000, outMs: 3500 });
    expect(cutReviewPoints(cutLayout(trim.clips))[0]).toMatchObject({ time: undefined, note: { text: "雨声音量偏大" } });
    const film = { resourceId: "final", markers: cutFilmMarkers(replaced.clips), notes: [note] };
    expect(cutReviewPoints(cutLayout(faster.clips), film)[0]).toMatchObject({ time: 4000, takeAt: 2000, segmentId: "rain" });
    expect(cutReviewPoints(layout, { ...film, markers: [] })[0].segmentId).toBeUndefined();
    const original = { ...film, markers: cutFilmMarkers(start.clips) };
    expect(cutReviewPoints(cutLayout(copy.clips), original)[0].takeAt).toBe(2000);
    expect(cutReviewPoints(cutLayout(trim.clips), original)[0].takeAt).toBeUndefined();
    const exported = { ...start.clips[0], inMs: 1000, speed: 2 };
    const marked = { ...film, markers: cutFilmMarkers([exported]), notes: [{ ...note, sourceMs: 2000 }] };
    const trimmed = applyCutEdit(split, { type: "trim", id: "right", inMs: 4500, outMs: 7000 });
    expect(cutReviewPoints(cutLayout(trimmed.clips), marked)[0].takeAt).toBe(4500);
});

test("在变速片段中手动插字卡，字幕让开字卡，后续音画同步后移", () => {
    const asset = { id: "source", origin: "episode" as const, name: "院外", durationMs: 7000 };
    const take = { ...wholeClip(asset, "scene"), inMs: 1000, speed: 2, caption: "原片台词" };
    const card = wholeClip({ id: "title", origin: "file", name: "字卡 · 次日", durationMs: 1500 }, "card");
    const cut: EpisodeCut = {
        clips: [take],
        music: { asset, startMs: 0, volume: 0.3 },
        audioLayers: [{ id: "voice", role: "voice", asset, startMs: 1000, volume: 1 }],
        overlay: { asset, startMs: 2000, durationMs: 500, scale: 0.35, corner: "tr" },
        captions: [
            { id: "crossing", startMs: 400, endMs: 1400, text: "过门" },
            { id: "after", startMs: 1500, endMs: 2000, text: "进屋" },
        ],
    };
    const edit = { type: "insert" as const, clip: card, atMs: 1000, rightId: "right" };
    const result = applyCutEdit(cut, edit);
    expect(result.clips.map(({ id, inMs, outMs }) => [id, inMs, outMs])).toEqual([
        ["scene", 1000, 3000],
        ["card", 0, 1500],
        ["right", 3000, 7000],
    ]);
    expect(cutLayout(result.clips).at(-1)?.end).toBe(4500);
    expect(result.captions?.map(({ startMs, endMs, text }) => [startMs, endMs, text])).toEqual([
        [400, 1000, "过门"],
        [2500, 2900, "过门"],
        [3000, 3500, "进屋"],
    ]);
    expect(result.music).toBe(cut.music);
    expect(result.audioLayers?.[0].startMs).toBe(2500);
    expect(result.overlay?.startMs).toBe(3500);
    const withoutTrack = applyCutEdit({ ...cut, captions: undefined }, edit);
    expect(cutCaptionTrack(withoutTrack).map(({ startMs, endMs }) => [startMs, endMs])).toEqual([
        [0, 1000],
        [2500, 4500],
    ]);
    const [row] = cutLayout(cut.clips);
    for (const [position, exact, ids] of [
        [10, 0, ["card", "scene"]],
        [2999, 3000, ["scene", "card"]],
    ] as const) {
        const atMs = cutInsertionTime(row, position);
        expect(atMs).toBe(exact);
        expect(applyCutEdit(cut, { ...edit, atMs }).clips.map(({ id }) => id)).toEqual([...ids]);
    }
    expect(applyCutEdit(cut, { ...edit, atMs: 3001 })).toBe(cut);
});

test("trim, split and reorder keep the original media range, caption and gain", () => {
    const asset = { id: "video", origin: "episode" as const, name: "镜头", durationMs: 6000 };
    const original: EpisodeCut = { clips: [wholeClip(asset, "first")], music: null };
    let cut = applyCutEdit(original, { type: "trim", id: "first", inMs: 1200, outMs: 5600 });
    cut = applyCutEdit(cut, { type: "volume", id: "first", value: 0.42 });
    cut = applyCutEdit(cut, { type: "caption", id: "first", text: "回家" });
    cut = applyCutEdit(cut, { type: "split", id: "first", offsetMs: 900, newId: "second" });
    cut = applyCutEdit(cut, { type: "move", id: "second", to: 0 });
    expect(cut.clips.map(({ id, inMs, outMs, volume, caption }) => [id, inMs, outMs, volume, caption])).toEqual([
        ["second", 2100, 5600, 0.42, "回家"],
        ["first", 1200, 2100, 0.42, "回家"],
    ]);
    expect(cutLayout(cut.clips).map(({ start, end }) => [start, end])).toEqual([
        [0, 3500],
        [3500, 4400],
    ]);
    expect(original.clips).toEqual([wholeClip(asset, "first")]);
    expect(applyCutEdit(cut, { type: "split", id: "second", offsetMs: 0, newId: "empty" })).toBe(cut);
});

test("变速后的拆分、淡化和叠加使用各自的时间基准", () => {
    const asset = { id: "take", origin: "file" as const, name: "镜头", durationMs: 6000 };
    const initial: EpisodeCut = { clips: [{ ...wholeClip(asset, "take"), inMs: 1000, outMs: 5000, fadeInMs: 300, fadeOutMs: 400 }], music: null };
    const fast = applyCutEdit(initial, { type: "speed", id: "take", speed: 2 });
    expect(clipDuration(fast.clips[0])).toBe(2000);
    expect(sourceAt(fast.clips[0], 750)).toBe(2500);
    const split = applyCutEdit(fast, { type: "split", id: "take", newId: "tail", offsetMs: 750 });
    expect(cutLayout(split.clips).map(({ start, end }) => [start, end])).toEqual([
        [0, 750],
        [750, 2000],
    ]);
    expect(split.clips.map(cutFades)).toEqual([
        { fadeIn: 300, fadeOut: 0 },
        { fadeIn: 0, fadeOut: 400 },
    ]);
    const overlay = { asset, startMs: 500, durationMs: 1000, corner: "tr" as const, scale: 0.35 };
    const layered = applyCutEdit(split, { type: "overlay", overlay });
    expect(overlayPosition(overlay)).toEqual({ x: 0.61, y: 0.04 });
    expect(applyCutEdit(layered, { type: "duplicate", id: "take", newId: "copy" }).clips[1].speed).toBe(2);
    expect(applyCutEdit(layered, { type: "overlay", overlay: { ...overlay, durationMs: 6001 } })).toBe(layered);
    expect(applyCutEdit(layered, { type: "speed", id: "take", speed: 0 })).toBe(layered);
});

test("等分只替换选中的源区间，每段独立，全部切点一次生效", () => {
    const asset = { id: "one-video", origin: "file" as const, name: "成片", durationMs: 9000 };
    const clip = { ...wholeClip(asset, "main"), inMs: 1001, outMs: 7003, volume: 0.4, caption: "回家", speed: 1.5, fadeInMs: 120, fadeOutMs: 140 };
    const before = wholeClip(asset, "before");
    const after = wholeClip(asset, "after");
    const project: EpisodeCut = { clips: [before, clip, after], captions: [{ id: "cue", text: "整轨", startMs: 400, endMs: 1200 }], music: { asset, startMs: 0, volume: 0.25 } };
    const divided = applyCutEdit(project, { type: "splitEqual", id: clip.id, newIds: ["middle", "right"] });
    expect(divided.clips.map((part) => part.id)).toEqual(["before", "main", "middle", "right", "after"]);
    const parts = divided.clips.slice(1, 4);
    expect(parts.map(({ inMs, outMs }) => [inMs, outMs])).toEqual([
        [1001, 3002],
        [3002, 5002],
        [5002, 7003],
    ]);
    expect(parts.map(cutFades)).toEqual([
        { fadeIn: 120, fadeOut: 0 },
        { fadeIn: 0, fadeOut: 0 },
        { fadeIn: 0, fadeOut: 140 },
    ]);
    expect(parts.every((part) => part.asset === asset && part.volume === clip.volume && part.speed === clip.speed && part.caption === clip.caption)).toBe(true);
    expect(divided.captions).toBe(project.captions);
    expect(divided.music).toBe(project.music);
    expect(divided.clips[0]).toBe(before);
    expect(divided.clips.at(-1)).toBe(after);
    const trimmed = applyCutEdit(divided, { type: "trim", id: "middle", inMs: 3600, outMs: 4100 });
    expect(trimmed.clips[1]).toBe(parts[0]);
    expect(trimmed.clips[2].inMs).toBe(3600);
    expect(trimmed.clips[3]).toBe(parts[2]);
    expect(project.clips[1]).toEqual(clip);
    expect(maxEqualCutParts(clip)).toBe(60);
    for (const newIds of [[], ["middle", "middle"], [before.id], Array.from({ length: 60 }, (_, index) => `part-${index}`)]) {
        expect(applyCutEdit(project, { type: "splitEqual", id: clip.id, newIds })).toBe(project);
    }
});

test("在变速片段上连续下刀和多等分都保持总时长与相邻素材边界", () => {
    const asset = { id: "take", origin: "episode" as const, name: "原片", durationMs: 9000 };
    for (const speed of CUT_SPEEDS) {
        const clip = { ...wholeClip(asset, "part-0"), inMs: 103, outMs: 8384, speed };
        const original = { clips: [clip], music: null };
        const originalDuration = clipDuration(clip);
        const positions = [417, 1007, 1429];
        let project: EpisodeCut = original;
        for (const [index, position] of positions.entries()) {
            const active = cutLayout(project.clips).at(-1)!;
            const offsetMs = position - active.start;
            expect(canSplitClip(active.clip, offsetMs)).toBe(true);
            project = applyCutEdit(project, { type: "split", id: active.clip.id, offsetMs, newId: `part-${index + 1}` });
            expect(Math.abs(cutLayout(project.clips).at(-1)!.start - position)).toBeLessThanOrEqual(1);
            expect(cutLayout(project.clips).at(-1)!.end).toBe(originalDuration);
        }
        const equal = applyCutEdit(original, { type: "splitEqual", id: clip.id, newIds: Array.from({ length: 81 }, (_, index) => `equal-${index}`) });
        expect(equal.clips).toHaveLength(82);
        for (const cut of [project, equal]) {
            expect(cut.clips[0].inMs).toBe(clip.inMs);
            expect(cut.clips.at(-1)!.outMs).toBe(clip.outMs);
            for (const [index, part] of cut.clips.entries()) {
                if (index) expect(part.inMs).toBe(cut.clips[index - 1].outMs);
                expect(sourceAt(part, 0)).toBe(part.inMs);
                expect(sourceAt(part, clipDuration(part))).toBe(part.outMs);
            }
            expect(cutLayout(cut.clips).at(-1)!.end).toBe(originalDuration);
        }
        for (const offsetMs of [0, 10, originalDuration, NaN]) {
            expect(canSplitClip(clip, offsetMs)).toBe(false);
            expect(applyCutEdit(original, { type: "split", id: clip.id, newId: "invalid", offsetMs })).toBe(original);
        }
    }
});

test("切过淡化内部并继续等分时，每一帧亮度和原声增益与原素材一致", () => {
    const asset = { id: "stage", origin: "episode" as const, name: "舞台", durationMs: 10000 };
    for (const speed of [0.75, 1, 1.5]) {
        const clip = { ...wholeClip(asset, "main"), inMs: 731, outMs: 6731, speed, volume: 0.8, fadeInMs: 1800, fadeOutMs: 1700 };
        const original: EpisodeCut = { clips: [clip], music: null };
        const originalFade = cutFadeWindow(clip);
        const first = applyCutEdit(original, { type: "split", id: clip.id, offsetMs: 601, newId: "tail" });
        const split = applyCutEdit(first, { type: "splitEqual", id: "tail", newIds: ["middle", "penultimate", "end"] });
        expect(split.clips).toHaveLength(5);
        for (const { clip: part, start, end } of cutLayout(split.clips)) {
            const window = cutFadeWindow(part);
            for (const offset of [0, (end - start) / 3, (2 * (end - start)) / 3, end - start]) expect(cutFadeGain(window, offset)).toBeCloseTo(cutFadeGain(originalFade, start + offset), 10);
        }
        const reshaped = applyCutEdit(split, { type: "fade", id: "tail", edge: "fadeInMs", ms: 200 });
        const adjusted = cutFadeWindow(reshaped.clips[1]);
        expect(cutFadeGain(adjusted, 0)).toBe(0);
        expect(cutFadeGain(adjusted, 100)).toBe(0.5);
        expect(cutFadeGain(adjusted, 200)).toBe(1);
    }
});

test("工程导出只提示音量与首尾淡化无法还原的半段原声渐变", () => {
    const asset = { id: "stage", origin: "file" as const, name: "舞台", durationMs: 6000 };
    const original: EpisodeCut = { clips: [{ ...wholeClip(asset, "all"), fadeInMs: 2000, fadeOutMs: 2000 }], music: null };
    const thirds = applyCutEdit(original, { type: "splitEqual", id: "all", newIds: ["middle", "tail"] });
    expect(thirds.clips.map(cutFades)).toEqual([
        { fadeIn: 2000, fadeOut: 0 },
        { fadeIn: 0, fadeOut: 0 },
        { fadeIn: 0, fadeOut: 2000 },
    ]);
    expect(hasPartialAudioFade(thirds)).toBe(false);
    const trimmed = applyCutEdit(original, { type: "split", id: "all", offsetMs: 1000, newId: "halfway" });
    expect(hasPartialAudioFade(trimmed)).toBe(true);
    expect(hasPartialAudioFade({ ...trimmed, clips: [trimmed.clips[0]] })).toBe(false);
    expect(hasPartialAudioFade(applyCutEdit(trimmed, { type: "volume", id: "halfway", value: 0 }))).toBe(false);
});

test("运镜关键帧锚定源画面，变速拆分或裁切后仍衔接", () => {
    const asset = { id: "garden", origin: "file" as const, name: "庭院", durationMs: 6000 };
    const initial = { clips: [{ ...wholeClip(asset, "shot"), inMs: 1000, outMs: 5000, speed: 2 }], music: null };
    const wide = { scale: 1.2, panX: -0.5, panY: 0 };
    const close = { scale: 1.8, panX: 1, panY: 0.5 };
    let cut = applyCutEdit(initial, { type: "framingKey", id: "shot", sourceMs: 3500, framing: close });
    cut = applyCutEdit(cut, { type: "framingKey", id: "shot", sourceMs: 1500, framing: wide });
    const clip = cut.clips[0];
    expect(cutFramingAt(clip, 1000)).toEqual(wide);
    expect(cutFramingAt(clip, 4000)).toEqual(close);
    const mid = cutTransform(cutFramingAt(clip, 2500));
    expect(mid.scale).toBeCloseTo(1.5);
    expect(mid.x).toBeCloseTo(-17.5);
    expect(mid.y).toBeCloseTo(-10);
    const split = applyCutEdit(cut, { type: "split", id: "shot", offsetMs: 750, newId: "next" });
    expect(cutMotionPoints(split.clips[0]).at(-1)).toEqual({ offsetMs: 750, ...mid });
    expect(cutMotionPoints(split.clips[1])[0]).toEqual({ offsetMs: 0, ...mid });
    const trimmed = applyCutEdit(cut, { type: "trim", id: "shot", inMs: 2000, outMs: 3000 });
    const points = cutMotionPoints(trimmed.clips[0]);
    expect(points.map(({ offsetMs }) => offsetMs)).toEqual([0, 500]);
    expect(points[0].scale).toBeCloseTo(1.35);
    expect(points[1].scale).toBeCloseTo(1.65);
    const removed = applyCutEdit(cut, { type: "framingKey", id: "shot", sourceMs: 1510, framing: null });
    expect(removed.clips[0].framingKeys?.length).toBe(1);
    const still = applyCutEdit(removed, { type: "framingKey", id: "shot", sourceMs: 3500, framing: null });
    expect(cutFramingAt(still.clips[0], 2000)).toEqual(close);
    expect(cutTimecode(33)).toBe("00:00:00:01");
    expect(cutTimecode(3_600_967)).toBe("01:00:00:29");
});

test("字幕按工程时间跨镜头，导入与导出保留间隙，短片尾只剪交付范围", () => {
    const asset = { id: "take", origin: "file" as const, name: "镜头", durationMs: 1000 };
    const original: EpisodeCut = { clips: [{ ...wholeClip(asset, "first"), caption: "旧稿字幕" }, wholeClip(asset, "second")], music: null };
    expect(cutCaptionTrack(original)[0].endMs).toBe(1000);
    const srt = "1\n00:00:00,200 --> 00:00:01,300\n跨镜一句\n\n2\n00:00:01,500 --> 00:00:01,900\n收尾\n";
    const track = importCutSrt(srt, [], 2000);
    expect(cutSrt(track, 2000)).toBe(srt);
    expect(cutCaptionFrames(track, 1600)).toEqual([
        { text: "", frames: 6 },
        { text: "跨镜一句", frames: 33 },
        { text: "", frames: 6 },
        { text: "收尾", frames: 3 },
    ]);
    const cut = applyCutEdit(original, { type: "captions", cues: track });
    expect(cutCaptionTrack(applyCutEdit(cut, { type: "move", id: "second", to: 0 }))).toEqual(track);
    expect(() => editedCueTrack(track, [{ ...track[1], startMs: 1100 }], 2000)).toThrow("重叠");
    expect(() => importCutSrt(srt + "\n损坏的字幕", [], 2000)).toThrow("完整 SRT");
    expect(() => importCutSrt(srt, [], 1500)).toThrow("本集范围");
    expect(cutSrt(track, 1200)).toContain("00:00:01,200");
});
