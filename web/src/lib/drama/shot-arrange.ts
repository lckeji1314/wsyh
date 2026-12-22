import type { DramaEpisodeDetail, DramaShot } from "@/services/api/drama";
import type { DramaArrangeRequest } from "@/services/api/drama-arrange";

export type ArrangementDraft = DramaArrangeRequest & { shots: Map<string, DramaShot> };
export type ShotCut = { atMs: number; dialogueAt: number; actionAt: number };

export function initialArrangement(detail: Pick<DramaEpisodeDetail, "episode" | "shots" | "segments">): ArrangementDraft {
    return {
        revision: detail.episode.revision,
        edits: [],
        segments: detail.segments.map((item) => ({ sourceId: item.id, shotIds: item.shotIds })),
        shots: new Map(detail.shots.map((item) => [item.id, item])),
    };
}

function lineBreak(text: string, ratio: number, sentence: boolean) {
    const chars = Array.from(text);
    const offset = chars.length * ratio;
    if (sentence) {
        const points = chars.flatMap((c, index) => (/[。？！.!?…\n]/u.test(c) && index + 1 < chars.length ? [index + 1] : []));
        if (points.length) return points.reduce((best, next) => (Math.abs(next - offset) < Math.abs(best - offset) ? next : best));
    }
    return Math.round(offset);
}

// 对齐完整语句时按最近标点重新分配两镜时长，始终保留原始总时长。
export function suggestShotCut(shot: DramaShot, ms: number, sentence = false): ShotCut {
    const main = shot.dialogue || shot.action;
    const ratio = ms / shot.durationMs;
    const offset = lineBreak(main, ratio, sentence);
    const suggested = sentence && main ? Math.round((offset / Array.from(main).length) * shot.durationMs) : ms;
    const atMs = Math.min(shot.durationMs - 1000, Math.max(1000, suggested));
    return {
        atMs,
        dialogueAt: shot.dialogue ? offset : 0,
        actionAt: shot.dialogue ? lineBreak(shot.action, atMs / shot.durationMs, sentence) : offset,
    };
}

export function splitShot(draft: ArrangementDraft, id: string, cut: ShotCut): ArrangementDraft {
    const shot = draft.shots.get(id);
    if (!shot || cut.atMs < 1000 || cut.atMs > shot.durationMs - 1000) return draft;
    const newId = "split-" + draft.edits.length;
    const dialogue = Array.from(shot.dialogue);
    const action = Array.from(shot.action);
    const shots = new Map(draft.shots);
    shots.set(id, { ...shot, durationMs: cut.atMs, dialogue: dialogue.slice(0, cut.dialogueAt).join(""), action: action.slice(0, cut.actionAt).join("") });
    shots.set(newId, { ...shot, id: newId, transition: "cut", durationMs: shot.durationMs - cut.atMs, dialogue: dialogue.slice(cut.dialogueAt).join(""), action: action.slice(cut.actionAt).join("") });
    return {
        ...draft,
        shots,
        edits: [...draft.edits, { kind: "split", shotId: id, newId, ...cut }],
        segments: draft.segments.map((group) => (group.shotIds.includes(id) ? { ...group, shotIds: group.shotIds.flatMap((key) => (key === id ? [key, newId] : [key])) } : group)),
    };
}

export function mergeShots(draft: ArrangementDraft, ids: string[]): ArrangementDraft {
    if (ids.length < 2) return draft;
    const shots = new Map(draft.shots);
    const edits = [...draft.edits];
    const shotId = ids[0];
    let first = shots.get(shotId)!;
    for (const otherId of ids.slice(1)) {
        const next = shots.get(otherId)!;
        if (first.dialogue.trim() && next.dialogue.trim() && (first.speaker?.trim() || "旁白") !== (next.speaker?.trim() || "旁白")) return draft;
        first = {
            ...first,
            durationMs: first.durationMs + next.durationMs,
            speaker: !first.dialogue.trim() && next.dialogue.trim() ? next.speaker : first.speaker,
            dialogue: [first.dialogue, next.dialogue].join("\n").trim(),
            action: [first.action, next.action].join("\n").trim(),
            scene: first.scene || next.scene,
            sourceNumber: [...new Set([first.sourceNumber, next.sourceNumber].filter(Boolean))].join(" / "),
        };
        edits.push({ kind: "merge", shotId, otherId });
        shots.delete(otherId);
    }
    shots.set(shotId, first);
    const segments = draft.segments.map((group) => ({ ...group, shotIds: group.shotIds.filter((id) => shots.has(id)) })).filter((group) => group.shotIds.length);
    return { ...draft, edits, shots, segments };
}

// 选择可以横跨多个段。保留选择两侧的镜头各自所属的原段，空段自动收起。
export function groupShots(draft: ArrangementDraft, ids: string[], separate = false): ArrangementDraft {
    const selected = new Set(ids);
    const segments: ArrangementDraft["segments"] = [];
    for (const group of draft.segments) {
        const start = group.shotIds.findIndex((id) => selected.has(id));
        if (start === -1) {
            segments.push(group);
            continue;
        }
        const picked = group.shotIds.filter((id) => selected.has(id));
        if (start > 0) segments.push({ ...group, shotIds: group.shotIds.slice(0, start) });
        if (separate) {
            for (const id of picked) segments.push({ ...group, shotIds: [id] });
        } else if (picked[0] === ids[0]) {
            segments.push({ ...group, shotIds: ids });
        }
        const trailing = group.shotIds.slice(start + picked.length);
        if (trailing.length) segments.push({ ...group, shotIds: trailing });
    }
    return { ...draft, segments };
}

export function moveShots(draft: ArrangementDraft, ids: string[], target: number, position: number): ArrangementDraft {
    const selected = new Set(ids);
    const segments = draft.segments
        .map((group, index) => {
            const keep = (id: string) => !selected.has(id);
            const keys = group.shotIds.filter(keep);
            if (index === target) keys.splice(group.shotIds.slice(0, position).filter(keep).length, 0, ...ids);
            return { ...group, shotIds: keys };
        })
        .filter((group) => group.shotIds.length);
    return { ...draft, segments };
}

export function moveSection(draft: ArrangementDraft, from: number, to: number): ArrangementDraft {
    if (from === to || to < 0 || to >= draft.segments.length) return draft;
    const segments = [...draft.segments];
    segments.splice(to, 0, ...segments.splice(from, 1));
    return { ...draft, segments };
}
