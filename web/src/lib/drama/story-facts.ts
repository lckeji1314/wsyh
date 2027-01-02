import type { DramaFact, DramaFactDraft, DramaFactPredicate, DramaStoryIssue } from "@/services/api/drama-story";

export const factPredicateLabels = {
    identity: "人物身份",
    look: "服装造型",
    relationship: "人物关系",
    state: "人物状态",
    owner: "道具归属",
    location: "所在位置",
    time: "时间",
    season: "季节",
    weather: "天气",
    position: "人物站位",
    action: "动作",
    knowledge: "人物知情",
    audience: "观众知情",
    thread: "埋下伏笔",
    payoff: "回收伏笔",
    timeline: "时序标注",
} satisfies Record<DramaFactPredicate, string>;

export const factStatuses = { confirmed: "已确认", candidate: "候选", withdrawn: "已撤回" };

export function factSubjectKind(predicate: DramaFactPredicate) {
    if (predicate === "owner") return "prop";
    if (["identity", "look", "relationship", "state", "position", "action", "knowledge"].includes(predicate)) return "character";
    return undefined;
}

export function factNeedsTopic(predicate: DramaFactPredicate) {
    return ["knowledge", "audience", "thread", "payoff", "relationship"].includes(predicate);
}

export function factLabel(fact: DramaFact) {
    return [fact.subjectName, factPredicateLabels[fact.predicate], fact.topic].filter(Boolean).join(" · ");
}

export function factLocation(fact: DramaFact) {
    return [fact.episodeNumber ? `第 ${fact.episodeNumber} 集` : "原集已移除", fact.shotNumber ? `镜 ${fact.shotNumber}` : ""].filter(Boolean).join(" · ");
}

export function factKey(fact: DramaFact) {
    return fact.id || JSON.stringify([fact.episodeId, fact.shotId, fact.sourceHash, fact.predicate, fact.subjectId, fact.topic, fact.value, fact.storyOrder]);
}

export function sortStoryFacts(facts: DramaFact[], order: "story" | "screen") {
    // 同一时点的状态变化遵循镜序。回忆可改变故事序，但不改变观众看到的先后。
    return [...facts].sort((a, b) => {
        if (order === "story") {
            const byTime = a.storyOrder - b.storyOrder || a.shotNumber - b.shotNumber;
            if (byTime) return byTime;
        }
        return a.episodeNumber - b.episodeNumber || a.shotNumber - b.shotNumber || a.storyOrder - b.storyOrder || a.value.localeCompare(b.value, "zh-CN");
    });
}

export function issueTouchesFact(issue: DramaStoryIssue, fact: DramaFact) {
    return issue.factIds?.length ? Boolean(fact.id && issue.factIds.includes(fact.id)) : issue.episodeId === fact.episodeId && (!issue.shotId || issue.shotId === fact.shotId);
}

export function isTimelineConflict(code: string) {
    return code === "story_timeline_conflict" || code.startsWith("story_timeline_conflict_");
}

// 生效镜序由服务端解析。故事序可来回跳转，不能用它或结束序推算受影响的镜头。
export function timelineRangeLabel(issue: DramaStoryIssue) {
    const from = issue.fromShotNumber ?? 0;
    const until = issue.untilShotNumber ?? 0;
    if (!isTimelineConflict(issue.code) || from < 0 || (until !== 0 && until < from)) return "";
    if (issue.openingOnly) return "仅本集开场，镜头已有独立标注";
    if (from === 0) return until ? `本集开场至镜 ${until}` : "整集";
    if (from === 1 && until === 0) return "整集";
    if (until === 0) return `镜 ${from} 至本集结尾`;
    return until === from ? `镜 ${from}` : `镜 ${from} 至镜 ${until}`;
}

export function timelineAtSource(facts: DramaFact[], draft: DramaFactDraft, exceptId?: string) {
    if (draft.predicate !== "timeline") return [];
    return facts.filter((f) => f.id && f.id !== exceptId && f.predicate === "timeline" && f.status === "confirmed" && !f.sourceStale && f.episodeId === draft.episodeId && (f.shotId || "") === (draft.shotId || ""));
}

export function reviseFact(fact: DramaFact): DramaFactDraft {
    const { episodeId, shotId, subjectId, predicate, value, storyOrder, untilOrder, topic } = fact;
    return {
        episodeId,
        shotId: shotId || undefined,
        subjectId: subjectId || undefined,
        predicate,
        value,
        storyOrder,
        untilOrder: predicate === "timeline" ? undefined : untilOrder || undefined,
        topic: topic || undefined,
        status: "confirmed",
        sourceHash: fact.sourceStale ? fact.currentSourceHash : fact.sourceHash,
    };
}

export function validateFact(draft: DramaFactDraft) {
    if (!draft.episodeId || !(draft.sourceHash || draft.expectedEpisodeRevision != null)) return "请核对并选择有效的剧情来源";
    if (factSubjectKind(draft.predicate) && !draft.subjectId) return draft.predicate === "owner" ? "请选择道具" : "请选择人物";
    if (!draft.value.trim()) return "请填写事实内容";
    if (factNeedsTopic(draft.predicate) && !draft.topic?.trim()) return "请填写主题以关联同一条线索或信息";
    if (!Number.isInteger(draft.storyOrder) || draft.storyOrder < 1 || draft.storyOrder > 1000000) return "故事序须为 1 至 1000000 的整数";
    if (draft.untilOrder != null && (!Number.isInteger(draft.untilOrder) || draft.untilOrder < draft.storyOrder || draft.untilOrder > 1000000)) return "结束序须不早于故事序且不超过 1000000";
    return "";
}
