import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useCopyText } from "@/hooks/use-copy-text";
import { useResourceMediaRefresh } from "@/hooks/use-resource-access-revision";
import { App, Button, Checkbox } from "antd";
import { AntTooltip as Tooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { AlertCircle, CheckCircle2, Clock3, Copy, Crosshair, Loader2, XCircle } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { getDramaJob, type DramaJob, type DramaJobAttempt, type DramaJobTask } from "@/services/api/drama";
import { getDramaPriority, setDramaPriority, type DramaRank } from "@/services/api/drama-priority";

import { formatCredits, MediaThumb, useResourceMediaUrl } from "../drama-shared";

export const JOB_KIND_LABEL: Record<DramaJob["kind"], string> = {
    bible: "作品圣经",
    plan: "分集规划",
    cast_image: "参考图",
    cast_extract: "补全新设定",
    script: "剧本与分镜",
    segment_prompt: "段视频提示词",
    segment_video: "段视频",
    render: "合成成片",
    compose: "手动合成成片",
};

export const JOB_STATUS_LABEL: Record<string, string> = {
    queued: "排队中",
    running: "生成中",
    succeeded: "已完成",
    failed: "失败",
    canceled: "已取消",
    cancelled: "已取消",
    rejected: "提交被拒绝",
    auto_rewrite: "输出校验未通过，已自动重写",
    auto_json_repair: "格式自动整理修复",
    auto_safe_rewrite: "安全规范合规润色重试",
    auto_fallback_model: "已自动切换备用模型",
    auto_qc_retry: "成片质检未通过，已自动重抽",
    degraded: "已自动跳过并继续主流程",
    keyframe_fallback: "关键帧回退常规生视频",
};

export function JobStatusIcon({ status }: { status: string }) {
    if (status === "running") return <Loader2 className="size-3.5 animate-spin text-[var(--workspace-accent)]" />;
    if (status === "succeeded") return <CheckCircle2 className="size-3.5 text-[var(--status-success)]" />;
    if (status === "failed" || status === "rejected") return <XCircle className="size-3.5 text-[var(--status-error)]" />;
    if (status === "canceled" || status === "cancelled") return <XCircle className="size-3.5 opacity-35" />;
    return <Clock3 className="size-3.5 opacity-50" />;
}

export function formatJobTime(value?: string) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    return date.toLocaleString("zh-CN", sameDay ? { hour: "2-digit", minute: "2-digit", second: "2-digit" } : { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function formatJobElapsed(start?: string, end?: string, now = Date.now()) {
    if (!start) return "—";
    const startedAt = new Date(start).getTime();
    const finishedAt = end ? new Date(end).getTime() : now;
    const ms = finishedAt - startedAt;
    if (!Number.isFinite(ms) || ms < 0) return "—";
    const seconds = Math.floor(ms / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function formatActivityStage(stage?: string) {
    switch (stage) {
        case "后端接管任务":
            return "正在准备";
        case "调用生成模型":
            return "模型正在思考";
        case "作品创作中":
        case "上游生成中":
            return "正在生成";
        default:
            return stage || "处理中";
    }
}

function formatTextChars(chars?: number) {
    return chars ? `已输出约 ${chars.toLocaleString("zh-CN")} 字` : "";
}

export function formatDramaJobActivity(job: DramaJob) {
    return formatTextChars(job.textChars) || formatActivityStage(job.providerStage || job.taskStage);
}

export function formatDramaTaskActivity(task: DramaJobTask) {
    return formatTextChars(task.textChars) || formatActivityStage(task.stage);
}

function elapsed(start?: string, end?: string) {
    if (!start || !end) return "";
    const ms = new Date(end).getTime() - new Date(start).getTime();
    if (!Number.isFinite(ms) || ms < 0) return "";
    const seconds = Math.round(ms / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

const PARAM_LABEL: Record<string, string> = {
    size: "尺寸",
    imageResolution: "分辨率",
    quality: "质量",
    count: "张数",
    videoSeconds: "时长（秒）",
    vquality: "清晰度",
    videoGenerateAudio: "同步生成声音",
};

export function JobDetailModal({ projectId, job, onClose, onLocate }: { projectId: string; job?: DramaJob; onClose: () => void; onLocate: (job: DramaJob) => void }) {
    const query = useQuery({
        queryKey: ["drama", projectId, "job", job?.id],
        queryFn: ({ signal }) => getDramaJob(projectId, job!.id, signal),
        enabled: Boolean(job),
        refetchInterval: (state) => (state.state.data?.job.status === "running" || state.state.data?.job.status === "queued" ? 3_000 : false),
    });
    const detail = query.data;
    const current = detail?.job || job;
    const status = current?.cancelable ? "queued" : current?.status;
    return (
        <AppModal open={Boolean(job)} onCancel={onClose} footer={null} width={760} flush title={null} centered>
            {current && status ? (
                <div className="drama-jobd">
                    <header className="drama-jobd-head">
                        <span className={`drama-jobd-status is-${status}`}>
                            <JobStatusIcon status={status} />
                            {JOB_STATUS_LABEL[status]}
                        </span>
                        <div className="min-w-0 flex-1">
                            <h3 title={current.label}>{current.label}</h3>
                            <p>
                                {JOB_KIND_LABEL[current.kind]}
                                {detail?.target ? ` · ${detail.target}` : ""}
                            </p>
                        </div>
                        {current.episodeId ? (
                            <Button
                                size="small"
                                icon={<Crosshair className="size-3.5" />}
                                onClick={() => {
                                    onLocate(current);
                                    onClose();
                                }}
                            >
                                定位到镜头
                            </Button>
                        ) : null}
                    </header>
                    <dl className="drama-jobd-facts">
                        <div>
                            <dt>加入队列</dt>
                            <dd>{formatJobTime(current.createdAt)}</dd>
                        </div>
                        <div>
                            <dt>开始</dt>
                            <dd>{formatJobTime(current.startedAt)}</dd>
                        </div>
                        <div>
                            <dt>结束</dt>
                            <dd>
                                {formatJobTime(current.finishedAt)}
                                {elapsed(current.startedAt, current.finishedAt) ? <small>用时 {elapsed(current.startedAt, current.finishedAt)}</small> : null}
                            </dd>
                        </div>
                        <div>
                            <dt>花费</dt>
                            <dd>
                                {current.costMicrocredits ? `${formatCredits(current.costMicrocredits)} 积分` : "0"}
                                <small>重试 {current.attempt} 次</small>
                            </dd>
                        </div>
                    </dl>
                    <div className="drama-jobd-body thin-scrollbar">
                        {current.status === "queued" ? <DispatchPriority key={projectId + current.id} projectId={projectId} job={current} /> : null}
                        {query.isLoading ? <div className="drama-jobd-empty">正在读取请求记录…</div> : null}
                        {detail && !detail.attempts.length ? <div className="drama-jobd-empty">{status === "queued" ? "还没有提交过请求，正在排队。" : "没有请求记录。"}</div> : null}
                        {detail?.attempts.map((attempt, index) => (
                            <AttemptCard key={`${attempt.taskId || "rejected"}-${attempt.at}`} attempt={attempt} index={detail.attempts.length - index} latest={index === 0} />
                        ))}
                    </div>
                </div>
            ) : null}
        </AppModal>
    );
}

const priorityLabels: Record<DramaRank, string> = { priority: "优先", normal: "常规", idle: "闲时精修" };

function DispatchPriority({ projectId, job }: { projectId: string; job: DramaJob }) {
    const [open, setOpen] = useState(false);
    const [selected, setSelected] = useState([job.id]);
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    // 选择期间冻结版本。后台变动由服务端拒绝，不能在用户不知情时替换要调序的批次。
    const plan = useQuery({
        queryKey: ["drama", projectId, "priority", job.id],
        queryFn: ({ signal }) => getDramaPriority(projectId, job.id, signal),
        enabled: open,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: false,
        gcTime: 0,
    });
    const items = plan.data?.items ?? [];
    const targets = items.filter((item) => selected.includes(item.jobId));
    const refresh = () => {
        setSelected([job.id]);
        void plan.refetch();
    };
    const change = useMutation({
        mutationFn: (rank: DramaRank) => setDramaPriority(projectId, targets, rank),
        onSuccess: ({ count }) => {
            void message.success(`已调整 ${count} 项的派发顺序`);
            setSelected([job.id]);
            void queryClient.invalidateQueries({ queryKey: ["drama", projectId] });
        },
        onError: (error) => void message.error(error instanceof Error ? error.message : "调整失败，请刷新后重试"),
    });
    const busy = change.isPending || plan.isFetching;
    return (
        <section className="drama-jobd-attempt">
            <Button size="small" aria-expanded={open} onClick={() => setOpen(!open)}>
                {open ? "收起调序" : "调整派发顺序"}
            </Button>
            {open ? (
                <div className="mt-2 grid gap-2">
                    <p className="drama-jobd-muted">仅调整同工序排队任务，保留依赖、审批与预算限制。排队满 30 分钟后按先后顺序优先派发。</p>
                    <div className="flex flex-wrap items-center gap-2">
                        <Checkbox
                            disabled={busy || !items.length || plan.isError}
                            checked={!!items.length && targets.length === items.length}
                            indeterminate={targets.length > 0 && targets.length < items.length}
                            onChange={(e) => setSelected(e.target.checked ? items.map((item) => item.jobId) : [])}
                        >
                            选择{job.episodeId ? "本集" : "本组"}所列任务（{targets.length}/{items.length}）
                        </Checkbox>
                        {plan.data && plan.data.total > items.length ? <span className="drama-jobd-muted">同组共 {plan.data.total} 项，本次最多 100 项</span> : null}
                        <Button size="small" className="ml-auto" loading={plan.isFetching} disabled={change.isPending} onClick={refresh}>
                            刷新队列
                        </Button>
                    </div>
                    {plan.isError ? (
                        <p role="alert">{plan.error.message}</p>
                    ) : (
                        <div className="grid max-h-44 gap-2 overflow-y-auto py-1 thin-scrollbar">
                            {items.map((item) => (
                                <Checkbox key={item.jobId} checked={selected.includes(item.jobId)} disabled={busy} onChange={(e) => setSelected(e.target.checked ? [...selected, item.jobId] : selected.filter((id) => id !== item.jobId))}>
                                    {item.jobId === job.id ? "当前 · " : ""}
                                    {item.label} · {priorityLabels[item.rank]}
                                    {item.aged ? " · 久候优先" : ""}
                                </Checkbox>
                            ))}
                        </div>
                    )}
                    <div className="flex flex-wrap gap-2">
                        {(["priority", "normal", "idle"] as const).map((rank) => (
                            <Button key={rank} size="small" loading={change.isPending && change.variables === rank} disabled={busy || plan.isError || !targets.some((target) => target.rank !== rank)} onClick={() => change.mutate(rank)}>
                                设为{priorityLabels[rank]}
                            </Button>
                        ))}
                    </div>
                </div>
            ) : null}
        </section>
    );
}

function AttemptCard({ attempt, index, latest }: { attempt: DramaJobAttempt; index: number; latest: boolean }) {
    const copyText = useCopyText();
    const task = attempt.task;
    return (
        <article className={`drama-jobd-attempt ${latest ? "is-latest" : ""}`}>
            <header>
                <span className="drama-jobd-attempt-index">第 {index} 次</span>
                <JobStatusIcon status={attempt.status} />
                <strong>{JOB_STATUS_LABEL[attempt.status] || attempt.status}</strong>
                {task && attempt.status !== "succeeded" ? <span className="drama-jobd-muted">{formatDramaTaskActivity(task)}</span> : null}
                <span className="ml-auto drama-jobd-muted">
                    {formatJobTime(task?.createdAt || attempt.at)}
                    {elapsed(task?.startedAt, task?.completedAt) ? ` · ${elapsed(task?.startedAt, task?.completedAt)}` : ""}
                </span>
            </header>
            <dl className="drama-jobd-grid">
                <div>
                    <dt>模型</dt>
                    <dd title={task?.model}>{task?.modelLabel || "—"}</dd>
                </div>
                <div>
                    <dt>积分</dt>
                    <dd>{attempt.costMicrocredits ? formatCredits(attempt.costMicrocredits) : "0"}</dd>
                </div>
                {task
                    ? Object.entries(task.params).map(([key, value]) => (
                          <div key={key}>
                              <dt>{PARAM_LABEL[key] || key}</dt>
                              <dd title={value}>{value}</dd>
                          </div>
                      ))
                    : null}
            </dl>
            {attempt.error ? (
                <div className="drama-jobd-error">
                    <AlertCircle className="size-4 shrink-0" />
                    <p>{attempt.error}</p>
                    <Tooltip title="复制错误信息">
                        <Button size="small" type="text" icon={<Copy className="size-3.5" />} aria-label="复制错误信息" onClick={() => void copyText(attempt.error!, "已复制")} />
                    </Tooltip>
                </div>
            ) : null}
            {task?.prompt ? (
                <details className="drama-disclosure">
                    <summary>
                        提示词<span className="drama-jobd-muted">{task.prompt.length} 字</span>
                        <Button
                            size="small"
                            type="text"
                            className="!ml-auto"
                            icon={<Copy className="size-3.5" />}
                            aria-label="复制提示词"
                            onClick={(event) => {
                                event.preventDefault();
                                void copyText(task.prompt, "已复制");
                            }}
                        />
                    </summary>
                    <pre className="drama-jobd-pre thin-scrollbar">{task.prompt}</pre>
                </details>
            ) : null}
            {task ? <AttemptResult task={task} /> : null}
        </article>
    );
}

function AttemptResult({ task }: { task: DramaJobTask }) {
    const ids = task.resourceIds || [];
    if (task.resultText) {
        return (
            <details className="drama-disclosure">
                <summary>
                    返回结果<span className="drama-jobd-muted">{task.resultText.length} 字</span>
                </summary>
                <pre className="drama-jobd-pre thin-scrollbar">{task.resultText}</pre>
            </details>
        );
    }
    if (!ids.length) return task.mediaStage ? <p className="drama-jobd-muted">结果保存阶段：{task.mediaStage}</p> : null;
    return (
        <div className="drama-jobd-results">
            {ids.map((id) =>
                task.resultMode === "video" ? (
                    <ResultVideo key={id} id={id} />
                ) : (
                    <div key={id} className="drama-jobd-thumb">
                        <MediaThumb resourceId={id} alt="生成结果" />
                    </div>
                ),
            )}
        </div>
    );
}

function ResultVideo({ id }: { id: string }) {
    const mediaRef = useRef<HTMLVideoElement>(null);
    useResourceMediaRefresh(() => mediaRef.current, id);
    const url = useResourceMediaUrl(id, "playback");
    return <div className="drama-jobd-thumb is-video">{url ? <video ref={mediaRef} src={url} controls playsInline preload="metadata" /> : null}</div>;
}
