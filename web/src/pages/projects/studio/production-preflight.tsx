import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Segmented, Select } from "antd";
import { LocateFixed, RefreshCw } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { isTimelineConflict } from "@/lib/drama/story-facts";
import type { DramaEpisodeDetail, DramaShot } from "@/services/api/drama";
import { checkDramaPreflight, getDramaDependencies, reviewDramaPreflight, type DramaDependency, type DramaPreflightIssue, type DramaPreflightReview, type DramaSegmentPreflight } from "@/services/api/drama-preflight";
import { MediaThumb } from "../drama-shared";
import { useDramaInvalidate } from "./use-studio";
import "./production-preflight.css";

const statuses = { blocked: "阻塞", warning: "提醒", waiting: "等待", ready: "就绪" };
const kinds: Record<DramaDependency["kind"], string> = { image: "参考图", audio: "音色", first_frame: "首帧", shot: "分镜", asset: "设定", fact: "剧情事实" };

function shotLabel(shot: DramaShot) {
    return `镜 ${shot.sourceNumber || shot.position + 1}`;
}

function SubmittedDependencies({ projectId, episodeId, segmentId }: { projectId: string; episodeId: string; segmentId: string }) {
    const [taskId, setTaskId] = useState("");
    const query = useQuery({
        queryKey: ["drama", projectId, "dependencies", episodeId, segmentId],
        queryFn: ({ signal }) => getDramaDependencies(projectId, episodeId, segmentId, signal),
        staleTime: 0,
    });
    if (query.isError)
        return (
            <div role="alert">
                {query.error.message}{" "}
                <Button size="small" onClick={() => void query.refetch()}>
                    重试
                </Button>
            </div>
        );
    if (query.isPending) return <p role="status">正在读取生成记录…</p>;
    const records = query.data.snapshots ?? [];
    const snapshot = records.find((row) => row.taskId === taskId) ?? records[0];
    if (!snapshot) return <p>本段暂无生成依赖记录。</p>;
    return (
        <div className="drama-preflight-deps">
            <Select
                aria-label="查看历史生成任务"
                value={snapshot.taskId}
                options={records.map((row) => ({ value: row.taskId, label: `第 ${row.revision} 版 · ${new Date(row.createdAt).toLocaleString()} · ${row.taskId.slice(0, 8)}` }))}
                onChange={setTaskId}
            />
            <p>提交时的分镜与设定、实际发送的参考 · 任务 {snapshot.taskId}</p>
            {(snapshot.dependencies ?? []).map((item, i) => {
                const label = item.label || item.castId || item.shotId || item.kind;
                return (
                    <div key={i} className="drama-preflight-dependency">
                        <span>{kinds[item.kind] ?? item.kind}</span>
                        {(item.kind === "image" || item.kind === "first_frame") && item.resourceId && <MediaThumb resourceId={item.resourceId} alt={label} fallback={<span>无预览</span>} />}
                        <div>
                            {label}
                            {item.revision > 0 && <small> · {item.kind === "shot" ? new Date(item.revision).toLocaleString() : `版本 ${item.revision}`}</small>}
                            {item.factId && <p>事实编号 {item.factId}</p>}
                            {item.resourceId && <p>资源 {item.resourceId}</p>}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

function IssueReview({ issue, disabled, onReview }: { issue: DramaPreflightIssue; disabled: boolean; onReview: (reason: string) => void }) {
    const [editing, setEditing] = useState(false);
    const [reason, setReason] = useState("");
    if (!issue.waivable) return issue.blocking ? <small>此项须修正后再检查。</small> : null;
    if (issue.waived)
        return (
            <Button disabled={disabled} size="small" onClick={() => onReview("")}>
                撤回放行
            </Button>
        );
    if (!editing)
        return (
            <Button disabled={disabled} size="small" onClick={() => setEditing(true)}>
                填写放行理由
            </Button>
        );
    return (
        <div className="drama-preflight-review">
            <Input.TextArea autoFocus aria-label="放行理由" placeholder="请说明保留当前处理的原因，最多 200 字" value={reason} maxLength={200} autoSize={{ minRows: 2, maxRows: 5 }} onChange={(event) => setReason(event.target.value)} />
            <small>仅放行本版本的这条问题。已获准的排队任务可能继续生成并扣费。</small>
            <div className="drama-preflight-bar">
                <Button size="small" disabled={disabled} onClick={() => setEditing(false)}>
                    取消
                </Button>
                <Button size="small" type="primary" disabled={disabled || !reason.trim()} onClick={() => onReview(reason.trim())}>
                    确认放行
                </Button>
            </div>
        </div>
    );
}

type Props = {
    detail: DramaEpisodeDetail;
    initialSegmentId?: string;
    busy: boolean;
    onClose: () => void;
    onResolveTimeline?: (factIds: string[]) => void;
    onLocate: (index: number, shotId?: string) => void;
};

export function ProductionPreflight({ detail, initialSegmentId, busy, onClose, onResolveTimeline, onLocate }: Props) {
    const { episode } = detail;
    const { projectId, id: episodeId } = episode;
    const [selectedId, select] = useState(initialSegmentId);
    const [filter, setFilter] = useState("all");
    const [showDeps, setShowDeps] = useState(false);
    const { message } = App.useApp();
    const client = useQueryClient();
    const invalidate = useDramaInvalidate(projectId);
    const key = ["drama", projectId, "preflight", episodeId];
    const checks = useQuery({
        queryKey: [...key, episode.revision],
        queryFn: ({ signal }) => checkDramaPreflight(projectId, { episodeId }, signal),
        retry: false,
        staleTime: 0,
        refetchOnWindowFocus: true,
    });
    async function refresh() {
        await Promise.all([invalidate(episodeId), client.invalidateQueries({ queryKey: key }), client.invalidateQueries({ queryKey: ["drama", projectId, "dependencies", episodeId] })]);
    }
    const review = useMutation({
        mutationFn: (input: DramaPreflightReview) => reviewDramaPreflight(projectId, input),
        onSuccess: (_, input) => {
            void message.success(input.waive ? "已放行本版本的问题" : "已撤回放行");
        },
        onError: (error) => {
            void message.error(error.message);
        },
        onSettled: refresh,
    });
    const shots = useMemo(() => new Map(detail.shots.map((shot) => [shot.id, shot])), [detail.shots]);
    const titles = useMemo(() => new Map(detail.segments.map((segment) => [segment.id, segment])), [detail.segments]);
    const all = checks.data?.segments ?? [];
    const pending = all.filter((row) => row.status === "blocked" || row.issues?.some((issue) => !issue.waived));
    const waived = all.filter((row) => row.issues?.some((issue) => issue.waived));
    const visible = filter === "pending" ? pending : filter === "waived" ? waived : all;
    const selected = visible.find((row) => row.segmentId === selectedId) ?? visible[0];
    const current = selected && titles.get(selected.segmentId);
    const matching = current && current.revision === selected.revision && current.index === selected.index;
    const saving = review.isPending;
    const disabled = busy || saving || checks.isFetching;
    function decide(row: DramaSegmentPreflight, issue: DramaPreflightIssue, reason: string) {
        if (disabled || !matching || isTimelineConflict(issue.code) || !issue.waivable || !row.fingerprint || (!issue.waived && !reason)) return;
        review.mutate({ episodeId, segmentId: row.segmentId, fingerprint: row.fingerprint, code: issue.code, shotId: issue.shotId, reason, waive: !issue.waived });
    }
    return (
        <AppModal open centered title={`第 ${episode.number} 集 · 生成预检`} rootClassName="drama-root" width="min(930px, calc(100vw - 24px))" footer={null} onCancel={saving ? undefined : onClose} closable={!saving}>
            <div className="drama-preflight">
                <div className="drama-preflight-bar">
                    <Select
                        aria-label="筛选预检结果"
                        value={filter}
                        onChange={setFilter}
                        disabled={saving}
                        options={[
                            { value: "all", label: `全部 ${all.length} 段` },
                            { value: "pending", label: `待核对 ${pending.length} 段` },
                            { value: "waived", label: `含已放行项 ${waived.length} 段` },
                        ]}
                    />
                    <small role="status">检查已保存的分镜和参考{checks.isSuccess && <> · 阻塞 {all.filter((row) => row.status === "blocked").length} 段</>}</small>
                    <Button size="small" icon={<RefreshCw size={13} />} disabled={saving} loading={checks.isFetching} onClick={() => void refresh()}>
                        重新检查
                    </Button>
                </div>
                {checks.isError ? (
                    <p role="alert">{checks.error.message}</p>
                ) : checks.isPending ? (
                    <p role="status">正在检查本集剧情段…</p>
                ) : !selected ? (
                    <p>当前筛选下没有剧情段。</p>
                ) : (
                    <div className="drama-preflight-body">
                        <nav aria-label="剧情段预检列表">
                            {visible.map((row) => (
                                <button type="button" key={row.segmentId} aria-pressed={row.segmentId === selected.segmentId} disabled={saving} onClick={() => select(row.segmentId)}>
                                    <span>第 {row.index + 1} 段</span>
                                    <span data-state={row.status}>{statuses[row.status]}</span>
                                    <small>{titles.get(row.segmentId)?.title || row.wait || `${row.issues?.length ?? 0} 条问题`}</small>
                                </button>
                            ))}
                        </nav>
                        <section key={selected.segmentId} aria-label="剧情段检查详情">
                            <div className="drama-preflight-bar">
                                <strong>
                                    第 {selected.index + 1} 段 · 版本 {selected.revision}
                                </strong>
                                <Segmented size="small" disabled={saving} options={["预检结果", "生成依赖"]} value={showDeps ? "生成依赖" : "预检结果"} onChange={(value) => setShowDeps(value === "生成依赖")} />
                                <Button size="small" disabled={!matching || saving} onClick={() => onLocate(selected.index)}>
                                    打开剧情段
                                </Button>
                            </div>
                            {!matching && <p role="alert">本段已变化，请重新检查后再操作。</p>}
                            {showDeps ? (
                                <SubmittedDependencies projectId={projectId} episodeId={episodeId} segmentId={selected.segmentId} />
                            ) : (
                                <>
                                    {selected.wait && <p role="status">{selected.wait}</p>}
                                    {!selected.wait && !selected.issues?.length && <p>{selected.status === "ready" ? "当前版本未发现预检问题。派发前仍会核对审批和预算。" : "暂无问题明细，请重新检查。"}</p>}
                                    {(selected.issues ?? []).map((issue) => {
                                        const shot = shots.get(issue.shotId);
                                        return (
                                            <article key={JSON.stringify([selected.fingerprint, issue.code, issue.shotId, issue.waived])}>
                                                <div className="drama-preflight-bar">
                                                    <span data-state={issue.waived ? "ready" : issue.blocking ? "blocked" : "warning"}>{issue.waived ? "已放行" : issue.blocking ? "阻塞" : "提醒"}</span>
                                                    {shot && (
                                                        <Button size="small" icon={<LocateFixed size={13} />} disabled={!matching || saving} onClick={() => onLocate(shot.segmentIndex, shot.id)}>
                                                            定位{shotLabel(shot)}
                                                        </Button>
                                                    )}
                                                </div>
                                                <strong>{issue.message}</strong>
                                                {issue.openingOnly && <p>影响范围 · 仅本集开场，镜头已有独立标注</p>}
                                                {issue.evidence && <p>依据 · {issue.evidence}</p>}
                                                {issue.suggestion && <p>建议 · {issue.suggestion}</p>}
                                                {issue.waived && <p>放行理由 · {issue.reason}</p>}
                                                {isTimelineConflict(issue.code) ? (
                                                    <div className="drama-preflight-bar">
                                                        <small>请先修正或撤回冲突的时序标注，再重新检查。</small>
                                                        {onResolveTimeline && (
                                                            <Button
                                                                size="small"
                                                                disabled={saving || !matching}
                                                                onClick={() => {
                                                                    onClose();
                                                                    onResolveTimeline(issue.factIds ?? []);
                                                                }}
                                                            >
                                                                核对冲突标注
                                                            </Button>
                                                        )}
                                                    </div>
                                                ) : (
                                                    <IssueReview issue={issue} disabled={disabled || !matching || !selected.fingerprint} onReview={(reason) => decide(selected, issue, reason)} />
                                                )}
                                            </article>
                                        );
                                    })}
                                </>
                            )}
                        </section>
                    </div>
                )}
            </div>
        </AppModal>
    );
}
