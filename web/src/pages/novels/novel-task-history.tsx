import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Skeleton } from "antd";
import { ClipboardList, RefreshCw } from "lucide-react";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import { taskBillingLabel } from "@/lib/generation-task-billing";
import { generationTaskStatusLabel } from "@/lib/generation-task-display";
import { getNovelTasks } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";
import "./novel-task-history.css";

type Props = { projectId: string };
type PaginationState = { scope: string; cursors: string[]; revision: number };

export function NovelTaskHistory({ projectId }: Props) {
    const userId = useUserStore((state) => state.user?.id);
    const scope = JSON.stringify([userId, projectId]);
    const [pagination, setPagination] = useState<PaginationState>({ scope, cursors: [""], revision: 0 });
    const current = pagination.scope === scope ? pagination : { scope, cursors: [""], revision: 0 };
    const cursor = current.cursors.at(-1)!;
    const page = current.cursors.length;
    const pageIdentity = JSON.stringify([scope, current.revision, cursor]);
    const navigation = useRef<string | null>(null);
    const query = useQuery({
        queryKey: ["novel-task-history", userId, projectId, current.revision, cursor],
        queryFn: ({ signal }) => getNovelTasks(projectId, { pageSize: 20, cursor: cursor || undefined }, signal),
        enabled: Boolean(userId && projectId),
        retry: false,
        staleTime: 0,
        refetchOnMount: "always",
        refetchOnWindowFocus: false,
    });
    const data = userId && projectId ? query.data : undefined;
    const summary = data?.summary;
    const invalidCursor = Boolean(data?.nextCursor && current.cursors.includes(data.nextCursor));
    const loadingFirstPage = cursor === "" && query.isFetching;

    useEffect(() => {
        setPagination({ scope, cursors: [""], revision: 0 });
    }, [scope]);
    useEffect(() => {
        navigation.current = null;
    }, [pageIdentity]);

    const refresh = () => {
        if (!userId || !projectId || loadingFirstPage || navigation.current === pageIdentity) return;
        navigation.current = pageIdentity;
        setPagination({ scope, cursors: [""], revision: current.revision + 1 });
    };
    const changePage = (direction: "previous" | "next") => {
        if (!userId || query.isFetching || navigation.current === pageIdentity) return;
        if (direction === "previous" ? page === 1 : !data?.nextCursor || query.isError || invalidCursor) return;
        navigation.current = pageIdentity;
        setPagination({ ...current, cursors: direction === "previous" ? current.cursors.slice(0, -1) : [...current.cursors, data!.nextCursor!] });
    };

    return (
        <div className="novel-task-history" aria-label="生成记录与费用核对" aria-busy={query.isFetching}>
            <div className="novel-task-history-heading">
                <h2>任务账单汇总</h2>
                <Button icon={<RefreshCw className="size-4" />} disabled={!userId || !projectId} loading={loadingFirstPage} onClick={refresh}>
                    刷新记录
                </Button>
            </div>
            <p className="novel-task-history-note">统计本书当前保留任务的关联账单。仅统计平台积分；个人渠道费用请在对应服务商核对。</p>
            {!userId ? (
                <Callout>请登录后查看生成记录。</Callout>
            ) : query.isError ? (
                <Callout tone="error" role="alert">
                    <p>{query.error instanceof Error ? query.error.message : "无法读取生成记录，请重试。"}</p>
                    {data ? <p>当前保留上次读取的本页数据，账单可能已有变化。</p> : null}
                    <Button loading={query.isFetching} onClick={() => void query.refetch({ cancelRefetch: false })}>
                        重新读取本页
                    </Button>
                </Callout>
            ) : null}
            {query.isFetching && data ? (
                <p className="novel-task-history-note" role="status">
                    正在刷新本页，暂显示上次读取的数据。
                </p>
            ) : null}
            {userId && !data && query.isFetching ? (
                <div role="status">
                    <p>正在读取第 {page} 页记录与账单汇总…</p>
                    <Skeleton active={false} title={false} paragraph={{ rows: 4 }} />
                </div>
            ) : null}
            {summary ? (
                <>
                    <dl className="novel-task-history-amounts" aria-label="平台积分汇总">
                        <div>
                            <dt>已结算实收</dt>
                            <dd>{formatCredits(summary.chargedMicrocredits)} 积分</dd>
                        </div>
                        <div>
                            <dt>当前冻结</dt>
                            <dd>{formatCredits(summary.heldMicrocredits)} 积分</dd>
                        </div>
                        <div>
                            <dt>已退回</dt>
                            <dd>{formatCredits(summary.refundedMicrocredits)} 积分</dd>
                        </div>
                    </dl>
                    <p className="novel-task-history-note">冻结金额包含待核对账单，暂不计为实收；已退回金额包含结算差额退回。</p>
                    <dl className="novel-task-history-counts" aria-label="任务账单数量">
                        <div>
                            <dt>任务总数</dt>
                            <dd>{summary.totalTasks.toLocaleString()}</dd>
                        </div>
                        <div>
                            <dt>已结算</dt>
                            <dd>{summary.settledTasks.toLocaleString()}</dd>
                        </div>
                        <div>
                            <dt>待结算</dt>
                            <dd>{summary.pendingBillingTasks.toLocaleString()}</dd>
                        </div>
                        <div>
                            <dt>已退回账单</dt>
                            <dd>{summary.refundedTasks.toLocaleString()}</dd>
                        </div>
                        <div>
                            <dt>待核对</dt>
                            <dd>{summary.uncertainTasks.toLocaleString()}</dd>
                        </div>
                        <div>
                            <dt>无平台计费记录</dt>
                            <dd>{summary.unbilledTasks.toLocaleString()}</dd>
                        </div>
                    </dl>
                </>
            ) : null}
            {data ? (
                <section className="novel-task-history-section" aria-label="生成任务记录">
                    <h2>生成记录</h2>
                    {data.tasks.length ? (
                        <ul className="novel-task-history-list">
                            {data.tasks.map((task) => {
                                const taskStatus = task.providerCancelStatus === "requested" ? "正在确认停止" : task.status === "cancelled" && task.providerCancelStatus === "uncertain" ? "本地已停止 · 上游待确认" : generationTaskStatusLabel(task);
                                const createdAt = Number.isFinite(Date.parse(task.createdAt)) ? new Date(task.createdAt).toLocaleString() : "未记录时间";
                                return (
                                    <li className="novel-task-history-record" key={task.id}>
                                        <div className="novel-task-history-heading">
                                            <h3>{task.model?.trim() || "未记录模型"}</h3>
                                            <span>{taskStatus}</span>
                                        </div>
                                        <dl className="novel-task-history-details">
                                            <div>
                                                <dt>创建时间</dt>
                                                <dd>{createdAt}</dd>
                                            </div>
                                            <div>
                                                <dt>平台账单</dt>
                                                <dd>{task.billing ? taskBillingLabel(task.billing) : "无平台计费记录"}</dd>
                                            </div>
                                            <div className="novel-task-history-id">
                                                <dt>任务 ID</dt>
                                                <dd>{task.id}</dd>
                                            </div>
                                        </dl>
                                        {task.status === "cancelled" && task.providerCancelStatus === "uncertain" ? <p className="novel-task-history-note">本地生成已停止，供应商是否停止及最终费用仍待账单确认。</p> : null}
                                    </li>
                                );
                            })}
                        </ul>
                    ) : (
                        <EmptyState
                            icon={ClipboardList}
                            size="compact"
                            title={summary?.totalTasks === 0 ? "还没有生成记录" : "本页没有生成记录"}
                            description={summary?.totalTasks === 0 ? "本书提交生成任务后，可在这里查看任务状态和平台账单。" : "任务记录可能已有变化，可返回上一页或刷新查看最新记录。"}
                        />
                    )}
                </section>
            ) : null}
            {invalidCursor ? <Callout tone="warning">分页位置已失效，请刷新记录后继续查看。</Callout> : null}
            {userId ? (
                <div className="novel-task-history-pagination">
                    <Button disabled={page === 1 || query.isFetching} onClick={() => changePage("previous")}>
                        上一页
                    </Button>
                    <span className="novel-task-history-note" role="status">
                        第 {page} 页{data ? ` · 本页 ${data.tasks.length} 条` : ""} · 每页最多 20 条
                    </span>
                    <Button disabled={!data?.nextCursor || query.isFetching || query.isError || invalidCursor} onClick={() => changePage("next")}>
                        下一页
                    </Button>
                </div>
            ) : null}
        </div>
    );
}
