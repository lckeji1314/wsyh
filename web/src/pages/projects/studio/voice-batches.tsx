import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Popconfirm } from "antd";
import { Headphones, RefreshCw } from "lucide-react";
import { useCutUrl } from "@/components/cut/cut-preview";
import { AppModal } from "@/components/ui/product/app-modal";
import { createClientUUID } from "@/lib/client-id";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { cutTimecode } from "@/lib/drama/episode-cut";
import { checkedVoiceAmounts, isActiveVoice, systemVoiceTask, voiceBatchLimit, voiceQuoteCurrent } from "@/lib/drama/voice-batch";
import type { VoiceVersion } from "@/lib/drama/voice-room";
import { assertCurrentUserSession } from "@/lib/user-scope";
import type { DramaEpisode } from "@/services/api/drama";
import { adoptVoiceBatchLine, cancelVoiceBatch, estimateVoiceBatch, submitVoiceBatch, type VoiceBatchInput, type VoiceBatchLine, type VoiceBatchQuote } from "@/services/api/drama-voice-batch";
import { prepareVoiceTask } from "@/services/drama-voice";
import { modelOptionName, resolveModelChannel } from "@/stores/use-config-store";
import type { useVoiceRoom } from "./use-voice-room";

type Room = ReturnType<typeof useVoiceRoom>;
type Row = Room["rows"][number];
type Offer = { input: VoiceBatchInput; quote: VoiceBatchQuote; amounts: Map<string, number>; samples: number };
type Props = {
    room: Room;
    projectId: string;
    episode: DramaEpisode;
    chosen: string[];
    close: () => void;
    onImport: (row: Row, version: VoiceVersion) => void;
};
const statusLabels = { pending: "待提交", queued: "排队中", running: "生成中", succeeded: "已完成", failed: "失败", cancelled: "已取消" };
const credits = (amount: number) => (amount / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 }) + " 积分";

function RecordingPreview({ line, storageKey }: { line: VoiceBatchLine; storageKey: string }) {
    const src = useCutUrl(line.resourceId ? { id: line.resourceId, name: line.text, durationMs: line.durationMs ?? 0, origin: "episode" } : undefined, storageKey);
    if (src.error) return <span role="alert">{src.error}</span>;
    return src.url ? <audio className="h-9 w-full" src={src.url} controls autoPlay /> : <span>正在读取录音…</span>;
}

export function VoiceBatches({ room, projectId, episode, chosen, close, onImport }: Props) {
    const { server, rows, editor } = room;
    const queryClient = useQueryClient();
    const [offer, setOffer] = useState<Offer>();
    const [preview, setPreview] = useState("");
    const [problem, setProblem] = useState("");
    const [notice, setNotice] = useState("");
    const [working, setWorking] = useState("");
    const active = useRef<AbortController | null>(null);
    const [failedOnly, setFailedOnly] = useState(false);
    const { refetch } = server;
    useEffect(() => {
        void refetch();
        return () => active.current?.abort();
    }, [refetch]);
    const lines = server.data?.lines ?? [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const adopted = new Map(lines.filter((line) => line.adopted).map((line) => [line.lineId, line.operationId]));
    const batches = new Map<string, VoiceBatchLine[]>();
    for (const line of lines) {
        if (failedOnly && line.status !== "failed") continue;
        const existing = batches.get(line.batchId);
        if (existing) existing.push(line);
        else batches.set(line.batchId, [line]);
    }
    const choices = new Set(chosen);
    const canSubmit = (row: Row) => !row.queued && !row.produced && !row.state.pending && !row.matching;
    const selected = rows.filter((row) => choices.has(row.id) && canSubmit(row));
    const missing = rows.filter(canSubmit);
    const targets = choices.size ? selected : missing;
    const stale = !!offer && !voiceQuoteCurrent(offer.input, episode, rows, lines);
    const disabled = !!working || !server.data || server.isError;
    async function perform(label: string, action: (signal: AbortSignal) => Promise<void>) {
        if (active.current) return;
        const controller = new AbortController();
        active.current = controller;
        const signal = AbortSignal.any([controller.signal, editor.session.signal]);
        setWorking(label);
        setProblem("");
        setNotice("");
        try {
            assertCurrentUserSession(editor.session);
            await action(signal);
        } catch (error) {
            if (!signal.aborted) {
                setProblem(error instanceof Error ? error.message : "操作未完成，请刷新记录后核对");
                void refetch();
            }
        } finally {
            active.current = null;
            if (!signal.aborted) setWorking("");
        }
    }
    function estimate(items: Row[]) {
        void perform("获取后台报价", async (signal) => {
            if (!items.length || items.length > voiceBatchLimit) throw new Error("请勾选 1 至 " + voiceBatchLimit + " 句台词");
            const input: VoiceBatchInput = { episodeId: episode.id, expectedRevision: episode.revision, operationId: createClientUUID(), lines: [] };
            for (const row of items) {
                const { plan } = row;
                if (plan.issue) throw new Error("镜头 " + row.number + " · " + row.name + "　" + plan.issue);
                if (resolveModelChannel(plan.config, plan.config.audioModel).scope !== "system") throw new Error("请为 " + row.name + " 选择系统语音模型，或使用配音间的本机生成");
                const operationId = createClientUUID();
                const task = await prepareVoiceTask(plan, projectId, episode.id, operationId, signal);
                signal.throwIfAborted();
                input.lines.push({ operationId, lineId: row.id, shotId: row.shotId, text: plan.text, signature: plan.signature, model: plan.config.audioModel, startMs: row.originalStartMs, task: systemVoiceTask(task, operationId) });
            }
            const quote = await estimateVoiceBatch(projectId, input, signal);
            signal.throwIfAborted();
            setOffer({ input, quote, amounts: checkedVoiceAmounts(input, quote), samples: items.filter((row) => row.plan.sample).length });
            setPreview("");
        });
    }
    function confirm(approved: Offer) {
        void perform("提交授权批次", async (signal) => {
            const state = await refetch({ throwOnError: true });
            signal.throwIfAborted();
            if (!state.data || !voiceQuoteCurrent(approved.input, episode, rows, state.data.lines)) throw new Error("本集台词、声音设置或任务状态有变化，请重新报价");
            await submitVoiceBatch(projectId, approved.input, approved.quote, signal);
            signal.throwIfAborted();
            setOffer(undefined);
            setFailedOnly(false);
            setNotice("批次已提交。离开页面后，后台会继续处理这些台词。");
            await Promise.all([refetch(), queryClient.invalidateQueries({ queryKey: dramaKeys.summary(projectId) })]);
        });
    }
    function toggle(line: VoiceBatchLine) {
        void perform("更新后台成片配音", async (signal) => {
            await adoptVoiceBatchLine(projectId, line.batchId, { operationId: line.operationId, expectedRevision: episode.revision, adopted: !line.adopted, previousOperationId: adopted.get(line.lineId) ?? "" }, signal);
            signal.throwIfAborted();
            setNotice(line.adopted ? "已从后台成片移出，本机剪辑不变。" : "已用于后台成片，本机剪辑不变。");
            await Promise.all([refetch(), queryClient.invalidateQueries({ queryKey: dramaKeys.episode(projectId, episode.id) }), queryClient.invalidateQueries({ queryKey: dramaKeys.summary(projectId) })]);
        });
    }
    function cancel(batchId: string) {
        void perform("停止未提交台词", async (signal) => {
            await cancelVoiceBatch(projectId, batchId, signal);
            signal.throwIfAborted();
            setNotice("已停止本批未提交的台词。已受理的任务仍可返回结果。");
            await refetch();
        });
    }
    return (
        <AppModal
            open
            centered
            width={740}
            title={offer ? "确认后台配音费用" : "后台配音"}
            footer={null}
            closable={!working}
            keyboard={!working}
            onCancel={() => {
                if (!working) close();
            }}
        >
            <div className="flex max-h-[72dvh] min-h-0 flex-col gap-3 text-sm">
                {offer ? (
                    <>
                        <strong>
                            {offer.input.lines.length} 句 · 本批最多 {credits(offer.quote.totalMicrocredits)}
                        </strong>
                        <p>确认后，服务器按本集原片时间逐句提交。关页后仍会继续，单句失败不影响其他台词。已生成的结果需要手动采用。</p>
                        {offer.samples > 0 && <p>其中 {offer.samples} 句会将角色样音发送给语音模型。请确认你有权使用相应声音。</p>}
                        <ol className="min-h-0 overflow-auto">
                            {offer.input.lines.map((item) => {
                                const row = byId.get(item.lineId);
                                return (
                                    <li key={item.operationId} className="border-b border-[var(--border)] py-2">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span>
                                                镜 {row?.number} · {row?.name} · {modelOptionName(item.model)} · {cutTimecode(item.startMs)}
                                            </span>
                                            <span>{credits(offer.amounts.get(item.operationId)!)}</span>
                                        </div>
                                        <p className="break-words">{item.text}</p>
                                    </li>
                                );
                            })}
                        </ol>
                        {stale && <p role="alert">报价对应的台词、设置或后台记录已变化，请返回核对。</p>}
                        <div className="flex flex-wrap justify-end gap-2">
                            <Button
                                disabled={!!working}
                                onClick={() => {
                                    setOffer(undefined);
                                    setProblem("");
                                }}
                            >
                                返回核对
                            </Button>
                            <Button type="primary" disabled={disabled || stale} loading={!!working} onClick={() => confirm(offer)}>
                                确认并提交 {offer.input.lines.length} 句
                            </Button>
                        </div>
                    </>
                ) : (
                    <>
                        <p>后台使用系统语音模型，按原片入点配音。改词会随本批提交。已匹配的录音和进行中的句子会自动跳过，取回本机后仍需采用到剪辑。</p>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button type="primary" disabled={disabled || server.isFetching || !targets.length} onClick={() => estimate(targets.slice(0, voiceBatchLimit))}>
                                {choices.size ? "所选报价" : "补齐报价"} · {Math.min(targets.length, voiceBatchLimit)} 句
                            </Button>
                            <Button disabled={!!working} aria-pressed={failedOnly} onClick={() => setFailedOnly(!failedOnly)}>
                                {failedOnly ? "查看全部" : "仅看失败"}
                            </Button>
                            <Button disabled={!!working} icon={<RefreshCw size={14} />} loading={server.isFetching} onClick={() => void refetch()}>
                                刷新
                            </Button>
                            <span className="text-[var(--text-secondary)]">
                                已采用 {adopted.size} 句 · 进行中 {lines.filter(isActiveVoice).length} 句
                            </span>
                        </div>
                        {targets.length > voiceBatchLimit && <p>本次仅报价前 {voiceBatchLimit} 句，其余台词需另行确认。</p>}
                        <div className="min-h-0 overflow-auto">
                            {!batches.size && !server.isError && <p className="py-5 text-center text-[var(--text-secondary)]">{server.isPending ? "正在读取配音批次…" : failedOnly ? "没有失败的台词" : "暂无后台配音，可在配音间勾选台词后报价。"}</p>}
                            {Array.from(batches, ([batchId, group]) => (
                                <section key={batchId} className="mb-4">
                                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] py-2">
                                        <strong>
                                            批次 {batchId.slice(0, 8)} · {group.length} 句
                                        </strong>
                                        {group.some((line) => line.status === "pending") && (
                                            <Popconfirm title="停止本批未提交的台词？" description="已受理的句子仍会继续生成和结算。" okText="停止后续提交" cancelText="返回" onConfirm={() => cancel(batchId)}>
                                                <Button size="small" disabled={disabled}>
                                                    停止后续提交
                                                </Button>
                                            </Popconfirm>
                                        )}
                                    </div>
                                    {group.map((line) => {
                                        const row = byId.get(line.lineId);
                                        const outdated = line.stale || !row || row.plan.signature !== line.signature || line.shotId !== row.shotId;
                                        const imported = row?.versions.some((version) => version.taskId === line.taskId);
                                        return (
                                            <div key={line.operationId} className="grid gap-1.5 border-b border-[var(--border)] py-3">
                                                <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)]">
                                                    <span>{row ? "镜 " + row.number + " · " + row.name : "原镜头已变更"}</span>
                                                    <span>
                                                        {cutTimecode(line.startMs)} · {modelOptionName(line.model)}
                                                    </span>
                                                    <span>
                                                        {statusLabels[line.status]}
                                                        {line.adopted ? " · 后台已采用" : ""}
                                                        {outdated ? " · 待核对" : ""}
                                                    </span>
                                                </div>
                                                <p className="break-words">{line.text}</p>
                                                {!!line.error && <p className="break-words text-[var(--status-error)]">{line.error}</p>}
                                                {preview === line.operationId && <RecordingPreview line={line} storageKey={editor.key} />}
                                                <div className="flex flex-wrap gap-2">
                                                    {line.status === "succeeded" && line.resourceId && (
                                                        <>
                                                            <Button size="small" icon={<Headphones size={14} />} onClick={() => setPreview(preview === line.operationId ? "" : line.operationId)}>
                                                                {preview === line.operationId ? "收起试听" : "试听"}
                                                            </Button>
                                                            <Button
                                                                size="small"
                                                                disabled={disabled || !row || imported}
                                                                onClick={() =>
                                                                    row &&
                                                                    void perform("取回录音", async (signal) => {
                                                                        const version = await room.importRecording(line, signal);
                                                                        signal.throwIfAborted();
                                                                        onImport(row, version);
                                                                    })
                                                                }
                                                            >
                                                                {imported ? "已取回本机" : "取回本机"}
                                                            </Button>
                                                            <Popconfirm
                                                                title={line.adopted ? "从后台成片移出本句？" : adopted.has(line.lineId) ? "替换后台成片中已采用的录音？" : "将本句用于后台成片？"}
                                                                description="本机剪辑不会更改。"
                                                                okText="确认"
                                                                cancelText="返回"
                                                                onConfirm={() => toggle(line)}
                                                            >
                                                                <Button size="small" disabled={disabled || (!line.adopted && outdated)}>
                                                                    {line.adopted ? "从后台成片移出" : "用于后台成片"}
                                                                </Button>
                                                            </Popconfirm>
                                                        </>
                                                    )}
                                                    {row && (line.status === "failed" || line.status === "cancelled") && (
                                                        <Button size="small" disabled={disabled || !canSubmit(row)} onClick={() => estimate([row])}>
                                                            按当前设置重新报价
                                                        </Button>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </section>
                            ))}
                        </div>
                    </>
                )}
                {server.isError && <p role="alert">后台记录读取失败，请刷新后再操作。{server.error.message}</p>}
                {problem && (
                    <p role="alert" className="break-words text-[var(--status-error)]">
                        {problem}
                    </p>
                )}
                {(working || notice) && <p role="status">{working || notice}</p>}
            </div>
        </AppModal>
    );
}
