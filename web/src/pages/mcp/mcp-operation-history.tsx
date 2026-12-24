import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Select, Skeleton } from "antd";
import { History, RefreshCw } from "lucide-react";
import { Link } from "react-router";

import { EmptyState } from "@/components/ui/product/empty-state";
import { currentLocale } from "@/i18n";
import { listMCPHistory, type MCPHistoryItem } from "@/services/api/mcp-server";
import { listRemoteCanvasProjectsPage } from "@/services/api/user-data";
import { MCPStatusPill, type MCPStatusTone } from "./mcp-access-setup";

const STATUSES: Record<string, [string, MCPStatusTone]> = {
    pending_approval: ["待审批", "warning"],
    approved: ["待提交", "processing"],
    submitted: ["已提交", "processing"],
    completed: ["已完成", "active"],
    failed: ["失败", "danger"],
    rejected: ["已拒绝", "muted"],
};
const LABELS: Record<string, string> = {
    canvas_create: "创建画布",
    canvas_apply_ops: "修改画布",
    canvas_arrange_nodes: "排列节点",
    canvas_add_assets: "引用素材",
    generate_media: "媒体生成",
    canvas_create_storyboard: "创建分镜",
    canvas_edit_storyboard: "修改分镜",
    canvas_create_character: "创建角色",
    canvas_edit_batch_table: "修改批量表格",
    canvas_build_board: "创建画板",
    previs_scene_create: "新建预演场景",
    previs_apply_patch: "修改预演场景",
};

function charge(item: MCPHistoryItem) {
    const amount = item.settledMicrocredits ?? item.estimatedMicrocredits;
    if (item.refunded) return "已退款";
    if (amount === undefined) return "—";
    const value = (amount / 1_000_000).toLocaleString(currentLocale(), { maximumFractionDigits: 6 });
    return item.settledMicrocredits === undefined ? `预计 ${value}` : `实扣 ${value}`;
}

function HistoryRow({ item }: { item: MCPHistoryItem }) {
    const pending = item.status === "pending_approval" || item.status === "approved";
    const expired = pending && Date.parse(item.expiresAt) <= Date.now();
    const status = STATUSES[item.status];
    const canvas = item.canvasTitle || (item.canvasAvailable ? "未命名画布" : "画布已移除");
    const node = item.nodeId ? `?focusNodeId=${encodeURIComponent(item.nodeId)}` : "";
    const time = new Date(item.createdAt).toLocaleString(currentLocale(), { dateStyle: "short", timeStyle: "short" });
    return (
        <article className="mcp-history-row">
            <div className="mcp-history-source">
                <time dateTime={item.createdAt}>{time}</time>
                <span className="mcp-access-muted">{item.source || "来源未记录"}</span>
            </div>
            <details className="mcp-history-content">
                <summary>{item.title || LABELS[item.toolName] || item.toolName}</summary>
                <div className="mcp-history-detail">
                    <p>
                        {LABELS[item.toolName] || "画布操作"} · {item.toolName}
                    </p>
                    {item.detail && item.status !== "failed" && <p>{item.detail}</p>}
                    {item.taskIds?.length ? <p>任务 {item.taskIds.join("、")}</p> : null}
                    <p>操作编号 {item.id}</p>
                </div>
            </details>
            <div className="mcp-history-canvas">{canvas}</div>
            <div>
                <MCPStatusPill tone={expired ? "muted" : (status?.[1] ?? "muted")}>{expired ? "已过期" : item.status === "submitted" && item.taskStatus === "running" ? "生成中" : (status?.[0] ?? item.status)}</MCPStatusPill>
            </div>
            <div className="mcp-history-charge">{charge(item)}</div>
            <div className="mcp-history-action">
                {item.status === "pending_approval" && !expired ? (
                    <Link to={`/mcp?tab=operations&operation=${encodeURIComponent(item.id)}`}>去审批</Link>
                ) : item.canvasAvailable ? (
                    <Link to={`/canvas/${encodeURIComponent(item.canvasId)}${node}`}>{item.nodeId ? "定位节点" : "打开画布"}</Link>
                ) : null}
            </div>
            {item.status === "failed" && <p className="mcp-history-error">{item.detail || "未记录失败原因，可在任务详情中查看。"}</p>}
        </article>
    );
}

export function MCPOperationHistory({ userId }: { userId: string }) {
    const [filters, setFilters] = useState<{ page: number; canvasId?: string; type?: string; status?: string }>({ page: 1 });
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState("");
    const [showCanvases, setShowCanvases] = useState(false);
    useEffect(() => {
        const timer = window.setTimeout(() => setQuery(search), 250);
        return () => window.clearTimeout(timer);
    }, [search]);
    const canvases = useQuery({ queryKey: ["mcp-access", userId, "canvases", query], queryFn: ({ signal }) => listRemoteCanvasProjectsPage({ page: 1, pageSize: 50, query, signal }), enabled: showCanvases, retry: false });
    const history = useQuery({
        queryKey: ["mcp-access", userId, "history", filters],
        queryFn: ({ signal }) => listMCPHistory(filters, signal),
        retry: false,
        refetchInterval: (query) => (query.state.data?.items.some((item) => ["pending_approval", "submitted", "approved"].includes(item.status)) ? 15_000 : false),
    });
    const change = (key: "canvasId" | "type" | "status", value?: string) => setFilters((current) => ({ ...current, page: 1, [key]: value }));
    return (
        <div className="mcp-access-stack">
            <div className="mcp-access-section-header">
                <div>
                    <h3>操作记录</h3>
                    <p>查看外部 Agent 的画布修改和生成请求。实际积分以账单结算为准。</p>
                </div>
                <Button icon={<RefreshCw aria-hidden className="size-4" />} loading={history.isFetching} onClick={() => void history.refetch()}>
                    刷新
                </Button>
            </div>
            <div className="mcp-history-filters">
                <Select
                    allowClear
                    showSearch
                    filterOption={false}
                    placeholder="全部画布"
                    aria-label="筛选画布"
                    onOpenChange={setShowCanvases}
                    onSearch={setSearch}
                    loading={canvases.isFetching}
                    value={filters.canvasId}
                    onChange={(value) => change("canvasId", value)}
                    notFoundContent={canvases.error ? "画布读取失败，请重新打开" : canvases.isFetching ? "正在查找…" : "没有找到画布"}
                    options={canvases.data?.projects.map((canvas) => ({ value: canvas.id, label: canvas.title || canvas.id }))}
                />
                <Select
                    allowClear
                    placeholder="全部操作"
                    aria-label="筛选操作"
                    value={filters.type}
                    onChange={(value) => change("type", value)}
                    options={[
                        { label: "画布操作", value: "canvas" },
                        { label: "素材引用", value: "assets" },
                        { label: "媒体生成", value: "generation" },
                    ]}
                />
                <Select allowClear placeholder="全部状态" aria-label="筛选状态" value={filters.status} onChange={(value) => change("status", value)} options={Object.entries(STATUSES).map(([value, [label]]) => ({ label, value }))} />
            </div>
            {history.error ? (
                <div role="alert" className="mcp-access-error">
                    未能读取记录，请刷新重试。
                </div>
            ) : history.isPending ? (
                <Skeleton active />
            ) : history.data.items.length ? (
                <div className="mcp-history-list">
                    <div className="mcp-history-row mcp-history-heading">
                        <span>时间与来源</span>
                        <span>操作详情</span>
                        <span>所属画布</span>
                        <span>状态</span>
                        <span>积分</span>
                        <span>查看</span>
                    </div>
                    {history.data.items.map((item) => (
                        <HistoryRow key={item.id} item={item} />
                    ))}
                </div>
            ) : (
                <EmptyState icon={History} title="暂无操作记录" description={filters.type || filters.canvasId || filters.status ? "试试其他筛选条件。" : "外部 Agent 修改画布或申请生成后，记录会显示在这里。"} />
            )}
            {(filters.page > 1 || history.data?.hasMore) && (
                <div className="mcp-access-actions">
                    <Button disabled={filters.page === 1} onClick={() => setFilters({ ...filters, page: filters.page - 1 })}>
                        上一页
                    </Button>
                    <span>第 {filters.page} 页</span>
                    <Button disabled={!history.data?.hasMore} onClick={() => setFilters({ ...filters, page: filters.page + 1 })}>
                        下一页
                    </Button>
                </div>
            )}
        </div>
    );
}
