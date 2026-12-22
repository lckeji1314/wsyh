import { expect, test } from "bun:test";
import { reviewScriptScene } from "../src/lib/drama/scene-review";
import { checkDramaContinuity } from "../src/lib/drama/continuity";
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
    shots[1].transition = "fadeblack";
    expect(verify(split).flags).toHaveLength(0);
    shots[1].transition = "cut";
    shots[1].scene = "室内 夜";
    expect(verify(split).flags).toHaveLength(0);
    shots[1].scene = shots[0].scene;
    shots[1].deleteAfter = "pending";
    expect(verify(split).flags).toHaveLength(0);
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
