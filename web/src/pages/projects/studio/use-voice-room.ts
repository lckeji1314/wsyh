import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createClientUUID } from "@/lib/client-id";
import { adoptedVoiceChanged, positionVoices, voiceScript, type VoiceDraft, type VoiceState, type VoiceOrder } from "@/lib/drama/voice-room";
import { isActiveVoice } from "@/lib/drama/voice-batch";
import { listVoiceBatches, type VoiceBatchLine } from "@/services/api/drama-voice-batch";
import { assertCurrentUserSession } from "@/lib/user-scope";
import type { DramaEpisodeDetail, DramaCast } from "@/services/api/drama";
import { ApiError } from "@/services/api/request";
import { createGenerationTask, isGenerationTaskTerminalError } from "@/services/api/task-center";
import { prepareVoiceTask, readVoices, recoverVoice, saveVoices, voicePlan, voiceQuote, type VoicePlan } from "@/services/drama-voice";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { useUserStore } from "@/stores/use-user-store";
import { useEpisodeCut } from "./use-episode-cut";

type Batch = { title: string; plans: VoicePlan[]; quote?: string };
const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));
export function useVoiceRoom(projectId: string, detail: DramaEpisodeDetail, cast: DramaCast[]) {
    const editor = useEpisodeCut(projectId, detail, detail.segments.some((s) => s.videoResourceId && (s.videoStatus === "ready" || s.videoStatus === "stale")) ? "segments" : "cut", false);
    const { key, session } = editor;
    const server = useQuery({
        queryKey: ["drama", projectId, "voice-batches", session.scope, session.version, detail.episode.id, detail.episode.revision],
        enabled: !workspaceTeamId && !session.signal.aborted,
        queryFn: ({ signal }) => listVoiceBatches(projectId, detail.episode.id, AbortSignal.any([signal, session.signal])),
        refetchInterval: (query) => (query.state.data?.lines?.some(isActiveVoice) ? 4000 : false),
        retry: 1,
    });
    const config = useEffectiveConfig();
    const credits = useUserStore((s) => s.features.creditsEnabled);
    const [draft, setDraft] = useState<VoiceDraft>({ people: {}, lines: {} });
    const current = useRef(draft);
    const [ready, setReady] = useState(false);
    const [readAttempt, retryRead] = useState(0);
    const [storage, setStorage] = useState("");
    const [problem, setProblem] = useState("");
    const [batch, setBatch] = useState<Batch>();
    const [progress, setProgress] = useState("");
    const [running, setRunning] = useState("");
    const active = useRef<AbortController | null>(null);
    const stop = useRef(false);
    const locked = useRef(false);
    useEffect(() => {
        let mounted = true;
        void readVoices(key)
            .then((saved) => {
                if (!mounted) return;
                current.current = saved;
                setDraft(saved);
                setReady(true);
                setStorage("");
            })
            .catch((reason) => {
                if (mounted) setStorage("本机配音读取失败：" + message(reason));
            });
        return () => {
            mounted = false;
            active.current?.abort();
        };
    }, [key, readAttempt]);

    async function save(changes: Partial<VoiceDraft>) {
        if (!ready) return false;
        const next = { ...current.current, ...changes };
        try {
            assertCurrentUserSession(session);
            current.current = next;
            setDraft(next);
            setStorage("正在保存…");
            await saveVoices(key, next);
            if (current.current === next) setStorage("");
            return true;
        } catch (reason) {
            if (current.current === next) setStorage("本机配音未保存：" + message(reason));
            return false;
        }
    }
    function update(id: string, changes: Partial<VoiceState>) {
        const { lines } = current.current;
        return save({ lines: { ...lines, [id]: { ...lines[id], ...changes } } });
    }
    const model = draft.model ?? config.audioModel;
    const script = useMemo(() => voiceScript(detail, cast), [detail, cast]);
    const rows = useMemo(() => {
        const batches = new Map<string, VoiceBatchLine[]>();
        for (const line of server.data?.lines ?? []) {
            const group = batches.get(line.lineId);
            if (group) group.push(line);
            else batches.set(line.lineId, [line]);
        }
        return positionVoices(script.lines, draft, editor.cut.clips).map((row, index) => {
            const plan = voicePlan(config, row, model, draft.people[row.actor]);
            const matching = row.versions.find((version) => version.signature === plan.signature);
            const changed = row.adopted ? adoptedVoiceChanged(row.adopted.dub, row.versions, plan.signature) : !!row.versions.length && !matching;
            const previous = batches.get(row.id) ?? [];
            const queued = previous.some(isActiveVoice);
            const produced = previous.find((v) => v.status === "succeeded" && !v.stale && v.signature === plan.signature);
            return { ...row, plan, changed, matching, queued, produced, originalStartMs: script.lines[index].startMs };
        });
    }, [config, model, script, draft, editor.cut.clips, server.data]);

    async function importRecording(line: VoiceBatchLine, signal: AbortSignal) {
        const row = rows.find((item) => item.id === line.lineId);
        if (!row || line.status !== "succeeded" || !line.taskId || !line.operationId || !line.resourceId || line.shotId !== row.shotId) throw new Error("当前分镜没有可取回的录音");
        const { taskId, text, signature, model, operationId } = line;
        const version = await recoverVoice(projectId, key, { taskId, text, signature, model, operationId }, row.name, signal);
        signal.throwIfAborted();
        assertCurrentUserSession(session);
        if (version.asset.id !== line.resourceId) throw new Error("录音资源已变化，请刷新后核对");
        const previous = current.current.lines[line.lineId]?.versions ?? [];
        if (!previous.some((item) => item.taskId === taskId) && !(await update(line.lineId, { versions: [version, ...previous] }))) throw new Error("本机保存失败，请重试");
        return version;
    }

    function close() {
        if (running) return;
        active.current?.abort();
        active.current = null;
        setBatch(undefined);
    }
    async function request(title: string, plans: VoicePlan[]) {
        if (active.current || !ready) return;
        if (workspaceTeamId) {
            setProblem("团队空间暂不支持音频生成");
            return;
        }
        const selected = plans.filter((plan) => !current.current.lines[plan.line.id]?.pending && !rows.some((row) => row.id === plan.line.id && row.queued));
        const invalid = selected.find((p) => p.issue);
        if (invalid) {
            setProblem("镜头 " + invalid.line.number + " · " + invalid.line.name + "：" + invalid.issue);
            return;
        }
        if (!selected.length) {
            setProblem("没有符合条件的台词，已提交的句子可取回结果");
            return;
        }
        const controller = new AbortController();
        active.current = controller;
        const signal = AbortSignal.any([controller.signal, session.signal]);
        setBatch({ title, plans: selected });
        setProblem("");
        try {
            const quote = credits ? await voiceQuote(selected, signal) : "未启用积分报价，费用以实际渠道结算为准";
            if (!signal.aborted) setBatch({ title, plans: selected, quote });
        } catch (reason) {
            if (!signal.aborted) {
                close();
                setProblem(message(reason));
            }
        }
    }

    const resumed = useRef("");
    useEffect(() => {
        if (!ready || resumed.current === key || active.current || workspaceTeamId) return;
        resumed.current = key;
        const pending = rows.filter((row) => row.state.pending).map((row) => row.plan);
        if (pending.length) void run(pending);
    }, [ready, key, rows]);

    async function run(recover?: VoicePlan | VoicePlan[]) {
        if (!ready || locked.current || (recover ? active.current : !batch?.quote || !active.current)) return;
        const plans = recover ? (Array.isArray(recover) ? recover : [recover]) : batch!.plans;
        if (!recover && plans.some((p) => !rows.some((r) => r.id === p.line.id && !r.queued && r.plan.signature === p.signature) || current.current.lines[p.line.id]?.pending)) {
            close();
            setProblem("分镜、参数或任务状态有变化，请重新确认费用");
            return;
        }
        // 先锁定当前操作，再等待本机落盘。取回结果只读已有任务，绝不重新创建。
        if (active.current?.signal.aborted) return;
        locked.current = true;
        active.current?.abort();
        const controller = new AbortController();
        active.current = controller;
        const signal = AbortSignal.any([controller.signal, session.signal]);
        setBatch(undefined);
        stop.current = false;
        setProblem("");
        let finished = 0;
        try {
            for (const plan of plans) {
                if (stop.current || signal.aborted) break;
                const { line, config: chosen, signature, text } = plan;
                const { id } = line;
                let pending = current.current.lines[id]?.pending;
                setRunning(id);
                setProgress((recover ? "取回结果" : "生成中") + " · " + (finished + 1) + " / " + plans.length + " · " + line.name);
                try {
                    assertCurrentUserSession(session);
                    if (!recover) {
                        if (pending) throw new Error("本句已经提交，请先取回结果");
                        const order: VoiceOrder = { text, signature, model: chosen.audioModel, operationId: createClientUUID() };
                        const input = await prepareVoiceTask(plan, projectId, detail.episode.id, order.operationId, signal);
                        signal.throwIfAborted();
                        if (!(await update(id, { pending: order, error: undefined }))) throw new Error("本机保存失败，未提交本句");
                        signal.throwIfAborted();
                        assertCurrentUserSession(session);
                        pending = order;
                        try {
                            const task = await createGenerationTask({ ...input, idempotencyKey: order.operationId });
                            pending = { ...order, taskId: task.id };
                        } catch (reason) {
                            if (reason instanceof ApiError && reason.status && reason.status < 500 && reason.status !== 408 && reason.status !== 409) pending = undefined;
                            throw reason;
                        }
                        signal.throwIfAborted();
                        await update(id, { pending });
                    }
                    if (!pending) throw new Error("没有待取回的任务");
                    const version = await recoverVoice(projectId, key, pending, line.name, signal);
                    signal.throwIfAborted();
                    const prior = current.current.lines[id]?.versions ?? [];
                    const stored = await update(id, { pending: undefined, error: undefined, versions: [version, ...prior.filter((v) => v.taskId !== version.taskId)] });
                    if (!stored) {
                        setProblem("结果尚未保存，请先重试保存");
                        break;
                    }
                    finished++;
                } catch (reason) {
                    if (signal.aborted) return;
                    if (isGenerationTaskTerminalError(reason)) pending = undefined;
                    const error = message(reason);
                    await update(id, { pending, error });
                    setProblem("镜头 " + line.number + " · " + line.name + "：" + error);
                    if (Array.isArray(recover)) continue;
                    break;
                }
            }
        } finally {
            locked.current = false;
            if (active.current === controller) {
                active.current = null;
                setRunning("");
                setProgress("已完成 " + finished + " / " + plans.length + " 句" + (finished ? " · 试听后采用到剪辑" : ""));
            }
        }
    }
    return {
        editor,
        server,
        importRecording,
        draft,
        model,
        rows,
        config,
        ready,
        storage,
        problem,
        batch,
        running,
        progress,
        duration: script.duration,
        save,
        update,
        close,
        request,
        run,
        retry: () => (ready ? void save({}) : retryRead((value) => value + 1)),
        stop: () => {
            stop.current = true;
            setProgress("完成当前句后停止");
        },
    };
}
