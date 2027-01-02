import localforage from "localforage";
import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, scopedStorageKey, type UserSessionSnapshot } from "@/lib/user-scope";
import { extractRemakeFrames, type RemakeMediaAnalysis, type RemakeMediaFrame, type RemakeMediaShot } from "@/services/api/remake-media";
import type { AiConfig } from "@/stores/use-config-store";
import { prepareAnalysis, validateSource } from "./analyze";
import type { AnalysisRecovery } from "./analysis-recovery";
import { hasSourceRange } from "./shot-edit";
import type { AnalysisOptions, RemakeDraft, RemakePlan, RemakeShot } from "./types";

export const imageFields = { subject: "人物与主体", scene: "场景", props: "道具与商品", light: "构图与光影", action: "动作", copy: "画面文字" };
export const shotFields = { ...imageFields, motion: "镜头运动", rhythm: "剪辑与转场", sound: "声音", copy: "文案与字幕", firstPrompt: "首帧提示词", lastPrompt: "尾帧提示词" };
const candidateFields = { prompt: "镜头提示词", ...shotFields, facts: "观察事实", title: "标题" };
type CandidateField = keyof typeof candidateFields;
export type ShotChange = { field: CandidateField; label: string; before?: string; after: string };
export type ShotSuggestion = { shot: RemakeShot; index: number; changes: ShotChange[]; evidence?: string; uncertainty?: string };

export type ShotInputMode = "frames" | "clip" | "whole";
export type ShotAnalysisForm = { options: AnalysisOptions; ids: string[]; mode: ShotInputMode };
export type ShotAnalysisRun = { form: ShotAnalysisForm; targets: RemakeMediaShot[]; clipId?: string; recovery?: AnalysisRecovery };

const checkpoints = localforage.createInstance({ name: "yingce", storeName: "remake_shot_analyses", driver: [localforage.INDEXEDDB] });

// 本机只留本次所选区间及任务进度，创作档案只接收用户采用的字段。
export async function shotProgress(draft: RemakeDraft, session: UserSessionSnapshot) {
    const shape = draft.plan.shots.map((s) => [s.id, s.startMs, s.endMs, s.firstResourceId, s.middleResourceId, s.lastResourceId]);
    const key = scopedStorageKey("remake-shots:" + (await sha256Hex(JSON.stringify([draft.source.resourceId, shape]))), session.scope);
    assertCurrentUserSession(session);
    const read = async () => {
        const stored = await checkpoints.getItem<ShotAnalysisRun>(key);
        assertCurrentUserSession(session);
        return stored ?? undefined;
    };
    const write = async (run?: ShotAnalysisRun) => {
        assertCurrentUserSession(session);
        if (run) await checkpoints.setItem(key, run);
        else await checkpoints.removeItem(key);
        assertCurrentUserSession(session);
    };
    const exclusive = async (signal: AbortSignal, action: () => Promise<void>) => {
        if (navigator.locks) return navigator.locks.request(key, { signal }, action);
        return action();
    };
    return { read, write, exclusive };
}

function validFrame(frame: RemakeMediaFrame, shot: RemakeShot) {
    return frame?.resourceId && Number.isSafeInteger(frame.timeMs) && frame.timeMs >= shot.startMs && frame.timeMs < shot.endMs;
}

export function contiguousShots(shots: RemakeShot[]) {
    return shots.length > 0 && shots.every((s, i) => hasSourceRange(s) && (!i || shots[i - 1].endMs === s.startMs));
}

async function targetsFor(draft: RemakeDraft, form: ShotAnalysisForm, media: RemakeMediaAnalysis, signal: AbortSignal, previous?: ShotAnalysisRun) {
    const ids = new Set(form.ids);
    const chosen = draft.plan.shots.filter((s) => ids.has(s.id));
    if (!chosen.length || chosen.length !== ids.size || new Set(chosen.map((s) => s.id)).size !== chosen.length) throw new Error("所选镜头已变更，请重新选择");
    if (form.mode === "clip" && !contiguousShots(chosen)) throw new Error("裁片需要连续的原片区间，请重新选镜");
    const targets: RemakeMediaShot[] = [];
    for (const [i, shot] of draft.plan.shots.entries()) {
        if (!ids.has(shot.id)) continue;
        signal.throwIfAborted();
        const { startMs, endMs } = shot;
        if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || !hasSourceRange(shot) || startMs < media.shots[0].startMs || endMs > media.durationMs) throw new Error("第 " + (i + 1) + " 镜缺少有效原片区间");
        let sample = previous?.targets[targets.length] ?? shot.editedFrames ?? media.shots.find((s) => s.startMs === startMs && s.endMs === endMs);
        if (!sample && !previous) {
            const result = await extractRemakeFrames({ resourceId: media.resourceId, startMs, endMs }, signal);
            sample = result.shots[0];
        }
        if (!sample || startMs !== sample.startMs || endMs !== sample.endMs || ![sample.first, sample.middle, sample.last, ...(sample.samples ?? [])].every((f) => validFrame(f, shot))) throw new Error("第 " + (i + 1) + " 镜的采样已失效，请先补取首尾帧");
        targets.push({ ...sample, index: i + 1 });
    }
    return targets;
}

// 裁片的时间从零起算。仅给分析器制作片内证据副本，原片测量与绝对时间不改写。
function localEvidence(media: RemakeMediaAnalysis, targets: RemakeMediaShot[], clipId: string) {
    const start = targets[0].startMs;
    const end = targets[targets.length - 1].endMs;
    const shift = (f: RemakeMediaFrame) => ({ ...f, timeMs: f.timeMs - start });
    const shots = targets.map((s) => ({ ...s, startMs: s.startMs - start, endMs: s.endMs - start, first: shift(s.first), middle: shift(s.middle), last: shift(s.last), samples: s.samples?.map(shift) }));
    const silences = (media.silences ?? []).filter((s) => s.startMs < end && s.endMs > start).map((s) => ({ startMs: Math.max(start, s.startMs) - start, endMs: Math.min(end, s.endMs) - start }));
    return { media: { ...media, resourceId: clipId, durationMs: end - start, enhancement: undefined, audioResourceId: undefined, shots: shots.map((s, i) => ({ ...s, index: i + 1 })), silences }, shots };
}

export async function quoteSelectedShots(base: AiConfig, draft: RemakeDraft, form: ShotAnalysisForm, signal: AbortSignal, onCheckpoint: (run: ShotAnalysisRun) => Promise<void>, previous?: ShotAnalysisRun) {
    const { source, evidence } = draft;
    validateSource(source, evidence);
    if (source.kind !== "video" || !evidence) throw new Error("需要原片和有效的拆镜记录");
    const targets = await targetsFor(draft, form, evidence, signal, previous);
    const startMs = targets[0].startMs;
    const endMs = targets[targets.length - 1].endMs;
    let clipId = previous?.clipId;
    if (form.mode === "clip" && (startMs !== 0 || endMs !== evidence.durationMs) && !clipId) {
        const { prepareShotClip } = await import("./shot-reference");
        const clip = await prepareShotClip(evidence.resourceId, { startMs, endMs }, signal, evidence.durationMs);
        if (clip.id === source.resourceId) throw new Error("没有取得所选区间的裁片，请调整参考范围");
        clipId = clip.id;
    }
    const run = { form, targets, clipId };
    const ref = clipId ? localEvidence(evidence, targets, clipId) : { media: evidence, shots: targets };
    const quote = await prepareAnalysis(base, { ...source, resourceId: ref.media.resourceId }, ref.media, form.options, signal, {
        targets: ref.shots,
        framesOnly: form.mode === "frames",
        clip: !!clipId,
        recovery: previous?.recovery,
        onCheckpoint: (recovery) => onCheckpoint({ ...run, recovery }),
    });
    if (quote.video !== (form.mode !== "frames")) throw new Error("当前模型无法读取所选参考，请改用关键帧或更换分析模型");
    return { quote, run };
}

export function compareShots(draft: RemakeDraft, run: ShotAnalysisRun, plan: RemakePlan): ShotSuggestion[] {
    if (plan.shots.length !== run.targets.length) throw new Error("返回镜头数量与所选范围不一致，请核对任务");
    const offset = run.clipId ? run.targets[0].startMs : 0;
    return run.targets.map((target, i) => {
        const current = draft.plan.shots[target.index - 1];
        const next = plan.shots[i];
        if (!current || !run.form.ids.includes(current.id) || target.startMs !== current.startMs || target.endMs !== current.endMs || next.startMs + offset !== current.startMs || next.endMs + offset !== current.endMs)
            throw new Error("镜头已变更，未自动写入分析结果");
        const changes = (Object.keys(candidateFields) as CandidateField[]).flatMap((field) => {
            const after = next[field]?.trim();
            if (!after || after === current[field]?.trim() || (field === "title" && /^镜头\s*\d+$/.test(after))) return [];
            return [{ field, label: candidateFields[field], before: current[field], after }];
        });
        const evidence = run.clipId ? "裁片起点 " + offset + "ms · " + (next.analysisEvidence ?? "") : next.analysisEvidence;
        return { shot: current, index: target.index, changes, evidence, uncertainty: next.uncertainty };
    });
}

export function adoptShotChanges(plan: RemakePlan, suggestions: ShotSuggestion[], selected: Set<ShotChange>): RemakePlan {
    const shots = plan.shots.slice();
    for (const item of suggestions) {
        const current = shots[item.index - 1];
        if (current !== item.shot) throw new Error("方案已变更，请重新核对候选内容");
        const changes = item.changes.filter((c) => selected.has(c));
        if (!changes.length) continue;
        const shot = { ...current };
        for (const change of changes) shot[change.field] = change.after;
        const evidence = item.evidence && "重分析（" + changes.map((c) => c.label).join("、") + "） · " + item.evidence;
        shot.analysisEvidence = [current.analysisEvidence, evidence].filter(Boolean).join("\n");
        shot.uncertainty = [...new Set([current.uncertainty, item.uncertainty].filter(Boolean))].join("\n");
        shots[item.index - 1] = shot;
    }
    return { ...plan, shots };
}
