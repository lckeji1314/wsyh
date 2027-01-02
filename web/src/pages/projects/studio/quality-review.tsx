import { productionLabel } from "@/lib/drama/production-labels";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Checkbox, Input, Pagination } from "antd";
import { Clapperboard, RefreshCw, ScanLine, StepForward } from "lucide-react";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import type { DramaEpisodeDetail } from "@/services/api/drama";
import { listDramaQualityReports, saveDramaQualityReview, scanDramaQuality, type DramaQualityDecision, type DramaQualityReport } from "@/services/api/drama-quality";
import { nextPendingReport, qualityQueue, reviewEach, reviewKey } from "./quality-review-queue";
import { QualityReviewVideo } from "./quality-review-video";
import "./quality-review.css";

type Props = { projectId: string; detail: DramaEpisodeDetail; onSegment: (index: number) => void };
type Filter = "all" | "pending" | "issues" | "retake";
const pageSize = 50;
const qualityLabel = { passed: "检测通过", warning: "疑似异常", failed: "检测异常", unavailable: "未能检测" };
const decisionLabel = { accept: "已接受", retake: "待返工", "": "待审核" };
const segmentLabel = (report: DramaQualityReport) => `第 ${report.segmentIndex + 1} 段`;

export function QualityReview({ projectId, detail, onSegment }: Props) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <Button size="small" type="text" icon={<Clapperboard size={15} />} onClick={() => setOpen(true)}>
                {productionLabel("takeReview")}
            </Button>
            {/* 审片、双帧取样与确认共用 Modal 的焦点栈，避免两套独立焦点锁来回抢占。 */}
            <AppModal centered rootClassName="drama-root" title={`第 ${detail.episode.number} 集 · 视频审片`} open={open} width="min(1180px, calc(100vw - 24px))" footer={null} onCancel={() => setOpen(false)}>
                {open && (
                    <ReviewWorkspace
                        key={detail.episode.id}
                        projectId={projectId}
                        detail={detail}
                        onSegment={(index) => {
                            setOpen(false);
                            onSegment(index);
                        }}
                    />
                )}
            </AppModal>
        </>
    );
}

function ReviewWorkspace({ projectId, detail, onSegment }: Props) {
    const { message, modal } = App.useApp();
    const [session] = useState(() => captureUserSession(true));
    const [page, setPage] = useState(1);
    const [filter, setFilter] = useState<Filter>("all");
    const [focus, setFocus] = useState("");
    const [checked, setChecked] = useState<string[]>([]);
    const [errors, setErrors] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const [scanUntil, setScanUntil] = useState(0);
    const mounted = useRef(false);
    const running = useRef<AbortController | null>(null);
    const client = useQueryClient();
    const episodeId = detail.episode.id;
    const prefix = ["drama", projectId, "quality", episodeId, session.scope] as const;
    const queryKey = [...prefix, page] as const;
    const query = useQuery({
        queryKey,
        queryFn: ({ signal }) => listDramaQualityReports(projectId, episodeId, (page - 1) * pageSize, pageSize, signal),
        refetchOnMount: "always",
        // 人工补检只轮询当前页一分钟，后续批次必须再次手动发起。
        refetchInterval: () => (!busy && Date.now() < scanUntil ? 5_000 : false),
    });
    // 视频可能在审片期间完成或被换版。只在来源变化时重读，避免为每个播放位置持续轮询。
    const sources = JSON.stringify(detail.segments.map((s) => [s.id, s.revision, s.videoStatus, s.videoResourceId, s.videoContentDurationMs]));
    const previousSources = useRef(sources);
    useEffect(() => {
        if (previousSources.current === sources) return;
        previousSources.current = sources;
        void query.refetch();
    }, [sources, query.refetch]);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            running.current?.abort();
        };
    }, []);

    const reports = query.data?.items ?? [];
    const queue = qualityQueue(detail, reports);
    const visible = queue.filter((r) => filter === "all" || (filter === "issues" && r.status !== "passed") || (filter === "pending" && !r.decision) || (filter === "retake" && r.decision === "retake"));
    const current = visible.find((r) => r.id === focus) ?? visible.find((r) => !r.decision && r.status !== "passed") ?? visible[0];
    const selected = visible.filter((r) => !r.decision && checked.includes(reviewKey(r)));
    const next = current && nextPendingReport(visible, current.id);
    const segment = detail.segments.find((s) => s.id === current?.segmentId);
    const refresh = () => Promise.all([client.invalidateQueries({ queryKey: prefix }), client.invalidateQueries({ queryKey: dramaKeys.episode(projectId, episodeId) })]);
    const canScan = detail.segments.some((item) => item.videoStatus === "ready" && !!item.videoResourceId);
    const scan = useMutation({
        retry: false,
        mutationFn: () => {
            assertCurrentUserSession(session);
            return scanDramaQuality(projectId, episodeId, detail.episode.revision, session.signal);
        },
        onSuccess: ({ started, remaining }) => {
            if (!mounted.current || session.signal.aborted) return;
            setScanUntil(started || remaining ? Date.now() + 60_000 : 0);
            void client.invalidateQueries({ queryKey: prefix });
        },
        onError: (error) => {
            if (!mounted.current || session.signal.aborted) return;
            void message.error(error.message || "无法开始检测，请刷新后重试");
            void refresh();
        },
    });

    function confirmReview(targets: DramaQualityReport[], decision: DramaQualityDecision, note: string) {
        if (!targets.length || busy) return;
        const label = decision === "accept" ? "接受" : "标记返工";
        const list = targets.map(segmentLabel).join("、");
        const targetKeys = new Set(targets.map(reviewKey));
        modal.confirm({
            title: `确认${label}${targets.length > 1 ? `选中的 ${targets.length} 段` : list}？`,
            content: (
                <div>
                    {targets.length > 1 && <p className="max-h-36 overflow-y-auto">{list}</p>}
                    {decision === "accept" && targets.some((r) => r.status !== "passed") && <p>包含检测异常或未完成检测的视频，请确认已人工核对。</p>}
                    <p>只记录当前版本的审片意见，不会生成新视频或批准整集。</p>
                </div>
            ),
            okText: label,
            cancelText: "取消",
            onOk: async () => {
                if (!mounted.current || running.current) return;
                const controller = new AbortController();
                const abort = () => controller.abort();
                running.current = controller;
                session.signal.addEventListener("abort", abort);
                setBusy(true);
                setErrors([]);
                try {
                    assertCurrentUserSession(session);
                    const { updated, failures } = await reviewEach(targets, controller.signal, (report) => {
                        assertCurrentUserSession(session);
                        return saveDramaQualityReview(projectId, report, decision, note, controller.signal);
                    });
                    assertCurrentUserSession(session);
                    client.setQueryData<typeof query.data>(
                        queryKey,
                        (previous) =>
                            previous && {
                                ...previous,
                                items: previous.items.map((item) => updated.get(reviewKey(item)) ?? item),
                            },
                    );
                    const failed = targets.filter((r) => failures.has(reviewKey(r)));
                    setErrors(failed.map((r) => `${segmentLabel(r)} · ${failures.get(reviewKey(r))}`));
                    setChecked((before) => before.filter((key) => failures.has(key)));
                    if (failed.length) {
                        setFocus(failed[0].id);
                        void message.warning(`已保存 ${updated.size} 段，另有 ${failed.length} 段未保存，请核对后重试`);
                    } else {
                        if (current && targetKeys.has(reviewKey(current))) setFocus(nextPendingReport(visible, current.id, targetKeys)?.id ?? current.id);
                        void message.success(`已保存 ${updated.size} 段审片意见`);
                    }
                    void refresh();
                } catch (error) {
                    if (!controller.signal.aborted) void message.error(error instanceof Error ? error.message : "审片意见保存失败");
                } finally {
                    session.signal.removeEventListener("abort", abort);
                    running.current = null;
                    if (mounted.current) setBusy(false);
                }
            },
        });
    }

    if (query.isError) return <WorkspaceErrorState compact title="无法读取质检报告" description={query.error.message} onRetry={() => void refresh()} />;
    if (!query.data) return <WorkspaceLoadingState label="正在读取本集质检报告…" />;
    const total = query.data.total;
    const shots = current ? detail.shots.filter((shot) => shot.segmentIndex === current.segmentIndex) : [];
    const targets = selected.length ? selected : current ? [current] : [];
    return (
        <div className="drama-root drama-quality">
            <div className="drama-quality-header">
                <SegmentedControl<Filter>
                    size="sm"
                    ariaLabel="筛选本页报告"
                    disabled={busy}
                    value={filter}
                    options={[
                        { value: "all", label: "全部" },
                        { value: "pending", label: "待审" },
                        { value: "issues", label: "异常与未检" },
                        { value: "retake", label: "待返工" },
                    ]}
                    onChange={(value) => {
                        setFilter(value);
                        setFocus("");
                        setChecked([]);
                    }}
                />
                <span>
                    本集 {total} 份报告 · {total > pageSize ? "本页" : ""}
                    {queue.filter((r) => !r.decision).length} 段待审
                </span>
                <Button size="small" icon={<ScanLine size={14} />} title="每次最多检测两段已就绪的视频，不调用付费模型" disabled={busy || !canScan} loading={scan.isPending} onClick={() => scan.mutate()}>
                    检测未检视频
                </Button>
                <Button size="small" icon={<RefreshCw size={14} />} loading={query.isFetching} disabled={busy} onClick={() => void refresh()}>
                    刷新
                </Button>
            </div>
            {scan.data && (
                <p role="status">
                    {scan.data.started || scan.data.remaining ? `本次已启动 ${scan.data.started} 段检测，报告将在一分钟内定时刷新。` : "没有需要补检的就绪视频。"}
                    {scan.data.remaining > 0 && `另有 ${scan.data.remaining} 段本次未排入，可能正在检测。稍后可再次点击补检。`}
                </p>
            )}
            {reports.length > queue.length && <p role="status">已隐藏 {reports.length - queue.length} 份与当前视频不符或仍在处理中的报告，请刷新后核对。</p>}
            {errors.length > 0 && (
                <div role="alert" className="drama-quality-errors">
                    {errors.map((text) => (
                        <p key={text}>{text}</p>
                    ))}
                </div>
            )}
            {!current || !segment ? (
                <WorkspaceState
                    compact
                    title={total ? "本页没有符合条件的报告" : "本集暂无质检报告"}
                    description={total ? "可切换条件或刷新本集状态。" : canScan ? "点击「检测未检视频」可对本集已就绪的视频补检，每次最多两段，不调用付费模型。" : "新视频完成检测后会在这里显示。没有报告的视频仍需人工核对。"}
                    action={
                        filter !== "all" && (
                            <Button size="small" onClick={() => setFilter("all")}>
                                查看全部
                            </Button>
                        )
                    }
                />
            ) : (
                <div className="drama-quality-main">
                    <aside aria-label="审片队列">
                        <div className="drama-quality-line">
                            <span>{selected.length ? `已选 ${selected.length} 段` : "勾选待审段可批量处理"}</span>
                            {selected.length > 0 && (
                                <Button size="small" type="link" disabled={busy} onClick={() => setChecked([])}>
                                    清空
                                </Button>
                            )}
                        </div>
                        <ol>
                            {visible.map((r) => {
                                const key = reviewKey(r);
                                return (
                                    <li key={key} data-active={current.id === r.id}>
                                        <Checkbox
                                            checked={checked.includes(key)}
                                            aria-label={`选择${segmentLabel(r)}`}
                                            disabled={busy || !!r.decision}
                                            onChange={(e) => setChecked(e.target.checked ? [...checked, key] : checked.filter((v) => v !== key))}
                                        />
                                        <button type="button" aria-pressed={current.id === r.id} disabled={busy} onClick={() => setFocus(r.id)}>
                                            <strong>{segmentLabel(r)}</strong>
                                            <span>{decisionLabel[r.decision] || "待审核"}</span>
                                            <span data-result={r.status}>
                                                {qualityLabel[r.status]}
                                                {r.issues?.length ? ` · ${r.issues.length} 项` : ""}
                                            </span>
                                        </button>
                                    </li>
                                );
                            })}
                        </ol>
                    </aside>
                    <section className="drama-quality-inspector" key={reviewKey(current)} aria-label="视频和质检证据">
                        <div className="drama-quality-line">
                            <strong>
                                {segmentLabel(current)} {segment.title}
                            </strong>
                            <Button size="small" onClick={() => next && setFocus(next.id)} disabled={!next || busy} icon={<StepForward size={14} />}>
                                下一待审
                            </Button>
                            <Button size="small" onClick={() => onSegment(current.segmentIndex)} disabled={busy}>
                                打开剧情段
                            </Button>
                        </div>
                        <p>
                            {shots.length > 0 && `镜头 ${shots.map((shot) => shot.sourceNumber || detail.shots.indexOf(shot) + 1).join("、")} · `}修订 {current.revision} · 检测规则 {current.ruleVersion}
                        </p>
                        <QualityReviewVideo projectId={projectId} detail={detail} report={current} />
                        {current.note && <p>上次意见 · {current.note}</p>}
                        {current.decision === "accept" && segment.videoReprocessable && <p>本版已接受，可打开剧情段重新处理已有视频。</p>}
                        <ReviewForm key={JSON.stringify(targets.map(reviewKey))} reports={targets} batch={selected.length > 0} disabled={busy || query.isFetching} onSave={confirmReview} />
                    </section>
                </div>
            )}
            {(total > pageSize || page > 1) && (
                <Pagination
                    size="small"
                    simple
                    disabled={busy}
                    total={total}
                    pageSize={pageSize}
                    current={page}
                    showSizeChanger={false}
                    onChange={(n) => {
                        setPage(n);
                        setFocus("");
                        setChecked([]);
                    }}
                />
            )}
        </div>
    );
}

function ReviewForm({ reports, batch, disabled, onSave }: { reports: DramaQualityReport[]; batch: boolean; disabled: boolean; onSave: (reports: DramaQualityReport[], decision: DramaQualityDecision, note: string) => void }) {
    const [note, setNote] = useState(batch ? "" : (reports[0].note ?? ""));
    return (
        <div className="drama-quality-form">
            <label>
                {batch ? `为已勾选的 ${reports.length} 段记录同一意见` : `${segmentLabel(reports[0])}审片意见`}
                <Input.TextArea value={note} onChange={(e) => setNote(e.target.value)} placeholder="可选，记录创作意图或返工要求" maxLength={500} autoSize={{ minRows: 2, maxRows: 5 }} disabled={disabled} />
            </label>
            <div className="drama-quality-line">
                <Button type="primary" disabled={disabled} onClick={() => onSave(reports, "accept", note)}>
                    {batch ? "接受所选" : "确认接受"}
                </Button>
                <Button disabled={disabled} onClick={() => onSave(reports, "retake", note)}>
                    {batch ? "所选标记返工" : "标记返工"}
                </Button>
                <span>标记返工不会提交生成任务。</span>
            </div>
        </div>
    );
}
