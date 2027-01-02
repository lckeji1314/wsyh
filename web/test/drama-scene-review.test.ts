import { expect, test } from "bun:test";
import { reviewScriptScene } from "../src/lib/drama/scene-review";
import { checkDramaContinuity } from "../src/lib/drama/continuity";
import { factKey, isTimelineConflict, issueTouchesFact, reviseFact, sortStoryFacts, timelineAtSource, timelineRangeLabel, validateFact } from "../src/lib/drama/story-facts";
import type { DramaFact, DramaStoryIssue } from "../src/services/api/drama-story";
import type { DramaCast, DramaEpisode, DramaSegment, DramaShot } from "../src/services/api/drama";

test("连戏按人物归并两套造型，区分同段自动参考冲突、相邻换装和正常转场", () => {
    const cast = ["actor", "blue", "red"].map((id, i) => ({ id, name: "甲", kind: "character", parentId: i ? "actor" : undefined, lookName: id, imageResourceId: id }) as DramaCast);
    const shots = ["blue", "red"].map((id, position) => ({ id, position, episodeId: "ep", scene: "室内 日", action: "对话", durationMs: 1000, castIdsJson: '["actor"]', lookCastIdsJson: JSON.stringify([id]), propIdsJson: "[]" }) as DramaShot);
    const segment = (id: string, shotIds: string[]) => ({ id, shotIds, referenceMode: "auto", durationMs: 1000 * shotIds.length, videoDurationMs: 2000 * shotIds.length, request: { modelMaxImages: 2, references: [] } }) as unknown as DramaSegment;
    const verify = (segments: DramaSegment[]) => checkDramaContinuity({ episode: { number: 1 } as DramaEpisode, shots, segments }, cast);
    const combined = verify([segment("a", ["blue", "red"])]);
    expect(combined.flags.map((f) => f.split)).toEqual([true]);
    expect(combined.appearances.get("actor")).toHaveLength(2);
    expect(combined.shots[1].startMs).toEqual(2000);
    const mixed = segment("a", ["blue", "red"]);
    mixed.request.references.push({ castId: "red", name: "甲·雨衣", label: "参考图1", kind: "character", sent: true });
    shots[0].lookCastIdsJson = "[]";
    const changed = verify([mixed]);
    expect(changed.flags.map((f) => f.split)).toEqual([true]);
    expect(changed.shots[0].requestedLooks["cast:actor"][0].name).toBe("甲·雨衣");
    mixed.referenceMode = "custom";
    expect(verify([mixed]).flags[0].title).toContain("段参考不一致");
    shots[0].lookCastIdsJson = '["blue"]';
    const split = [segment("a", ["blue"]), segment("b", ["red"])];
    expect(verify(split).flags.map((f) => f.split)).toEqual([false]);
    const key = () => verify(split).flags[0].key;
    const reviewed = key();
    shots[0].dialogue = "你怎么换了衣服？";
    expect(key()).not.toBe(reviewed);
    const corrected = key();
    split[0].revision = 2;
    expect(key()).not.toBe(corrected);
    const revision = key();
    cast[1].imageVersion = 3;
    expect(key()).not.toBe(revision);
    shots[1].transition = "fadeblack";
    expect(verify(split).flags).toHaveLength(0);
    shots[1].transition = "cut";
    shots[1].scene = "室内 夜";
    expect(verify(split).flags).toHaveLength(0);
    shots[1].scene = shots[0].scene;
    shots[1].deleteAfter = "pending";
    expect(verify(split).flags).toHaveLength(0);
});

test("跨集倒叙以双时间线区分角色获知和观众揭示，保留原始顺序", () => {
    const fact = (id: string, episodeNumber: number, storyOrder: number, predicate: DramaFact["predicate"]): DramaFact => ({
        id,
        revision: 1,
        episodeId: "ep-" + episodeNumber,
        episodeNumber,
        shotNumber: 1,
        shotId: "shot-" + id,
        predicate,
        storyOrder,
        subjectId: "actor",
        subjectName: "甲",
        topic: "戒指",
        value: "戒指属于甲",
        origin: "human",
        status: "confirmed",
        sourceHash: "old",
        sourceText: "原分镜",
        sourceStale: false,
        currentSourceHash: "old",
        currentSourceText: "原分镜",
    });
    const intro = fact("intro", 1, 2, "thread");
    const reveal = fact("reveal", 2, 3, "audience");
    const past = fact("past", 3, 1, "knowledge");
    const input = [intro, reveal, past];
    expect(sortStoryFacts(input, "story").map(factKey)).toEqual(["past", "intro", "reveal"]);
    expect(sortStoryFacts(input, "screen").map(factKey)).toEqual(["intro", "reveal", "past"]);
    expect(input[0]).toBe(intro);
    expect(validateFact({ ...reviseFact(reveal), topic: "" })).toContain("主题");
    expect(validateFact({ ...reviseFact(past), subjectId: undefined })).toContain("人物");
    expect(validateFact({ ...reviseFact(intro), untilOrder: 1 })).toContain("结束序");
    expect(validateFact({ ...reviseFact(intro), sourceHash: undefined })).toContain("来源");
    expect(validateFact({ ...reviseFact(intro), sourceHash: undefined, expectedEpisodeRevision: 5 })).toBe("");
    expect(reviseFact({ ...past, sourceStale: true, currentSourceHash: "new" }).sourceHash).toBe("new");
    const issue: DramaStoryIssue = { code: "early", severity: "warning", message: "过早揭示", suggestion: "核对", factIds: ["intro", "reveal"], episodeId: intro.episodeId };
    expect(issueTouchesFact(issue, reveal)).toBe(true);
    expect(issueTouchesFact(issue, past)).toBe(false);
    expect(factKey({ ...past, id: "" })).not.toBe(factKey({ ...past, id: "", value: "另一个候选" }));
});

test("时序证据依照播出位置和当前状态归集，故事序仅用于展示与核对", () => {
    const memory: DramaFact = {
        id: "z",
        revision: 2,
        episodeId: "ep",
        episodeNumber: 3,
        shotId: "s",
        shotNumber: 2,
        subjectName: "",
        predicate: "timeline",
        value: "回忆",
        storyOrder: 1,
        origin: "human",
        status: "confirmed",
        sourceHash: "current",
        sourceText: "镜头",
        currentSourceText: "镜头",
        currentSourceHash: "current",
        sourceStale: false,
    };
    const now = { ...memory, id: "a", topic: "现实线", subjectId: "actor", value: "现实", storyOrder: 3 };
    const records: DramaFact[] = [
        now,
        memory,
        { ...memory, id: "b", status: "candidate" },
        { ...memory, id: "c", status: "withdrawn" },
        { ...memory, id: "d", sourceStale: true },
        { ...memory, id: "e", episodeId: "other" },
        { ...memory, id: "f", shotId: "other" },
        { ...memory, id: "g", shotId: "", shotNumber: 0 },
    ];
    for (const sequence of [records, [...records].reverse()]) {
        const peers = timelineAtSource(sequence, reviseFact(memory));
        expect(sortStoryFacts(peers, "screen").map((row) => row.storyOrder)).toEqual([1, 3]);
        expect(timelineAtSource(sequence, reviseFact(memory), memory.id)).toEqual([now]);
        expect(timelineAtSource(sequence, { ...reviseFact(memory), shotId: undefined }).map(factKey)).toEqual(["g"]);
    }
    const issue: DramaStoryIssue = { code: "story_timeline_conflict", severity: "block", message: "时序冲突", episodeId: "ep", shotId: "s", factIds: ["z", "a"], fromShotNumber: 2, untilShotNumber: 4 };
    expect(timelineRangeLabel(issue)).toBe("镜 2 至镜 4");
    expect(timelineRangeLabel({ ...issue, untilShotNumber: 0 })).toBe("镜 2 至本集结尾");
    expect(timelineRangeLabel({ ...issue, untilShotNumber: 2 })).toBe("镜 2");
    expect(timelineRangeLabel({ ...issue, fromShotNumber: 1, untilShotNumber: 0 })).toBe("整集");
    expect(timelineRangeLabel({ ...issue, fromShotNumber: undefined })).toBe("本集开场至镜 4");
    expect(timelineRangeLabel({ ...issue, untilShotNumber: undefined })).toBe("镜 2 至本集结尾");
    expect(timelineRangeLabel({ ...issue, fromShotNumber: undefined, untilShotNumber: undefined, openingOnly: true })).toContain("仅本集开场");
    expect(reviseFact({ ...memory, untilOrder: 8 }).untilOrder).toBeUndefined();
    expect(isTimelineConflict("story_timeline_conflict_abc")).toBe(true);
    expect(isTimelineConflict("story_knowledge_early")).toBe(false);
});

function shot(segmentIndex: number, speaker: string, dialogue: string, durationMs = 3500) {
    return { segmentIndex, speaker, dialogue, durationMs };
}

test("同场的对手戏与短镜可跨剧情段核对，只出现一次并随剧本修改更新", () => {
    const meeting = [shot(0, "李浩", "库里还有多少？", 1500), shot(0, "", "", 1500), shot(1, "李浩", "先拨六十。", 1900), shot(1, "李浩", "开工。")];
    const notes = reviewScriptScene(meeting);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("3 个有台词的镜头都由李浩开口");
    expect(notes[1]).toContain("4 镜中有 3 镜不足 2 秒");
    const response = meeting.map((item, index) => (index === 2 ? { ...item, speaker: "局长", durationMs: 2000 } : item));
    expect(reviewScriptScene(response)).toEqual([]);
});

test("单段已有的提醒不重报，旁白、独白标记和留白不触发对手戏提示", () => {
    const oneSegment = [shot(1, "李浩", "一。", 1500), shot(1, "李浩", "二。", 1500), shot(1, "李浩", "三。", 1500), shot(2, "", "")];
    expect(reviewScriptScene(oneSegment)).toEqual([]);
    for (const source of ["旁白", "画外音", "内心独白", ""]) {
        expect(reviewScriptScene([shot(1, source, "春。"), shot(1, source, "夏。"), shot(2, source, "秋。")])).toEqual([]);
    }
    expect(reviewScriptScene([shot(0, "李浩", ""), shot(1, "", " "), shot(2, "", "")])).toEqual([]);
});
