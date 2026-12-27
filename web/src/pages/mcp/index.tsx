import { Alert, App, Button, Checkbox, Skeleton, Tabs } from "antd";
import { ArrowRight, Check, Cloud, Copy, ExternalLink, MonitorSmartphone, Plug, RefreshCw, ShieldCheck, Terminal } from "lucide-react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Suspense, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { EmptyState } from "@/components/ui/product/empty-state";
import { currentLocale } from "@/i18n";
import { workspaceRoutePages } from "@/lib/workspace-route-modules";
import { getFeatureAvailability } from "@/services/api/auth";
import { listMCPWorks } from "@/services/api/mcp-work";
import { decideMCPAccessOperation, decideMCPBatch, getMCPBatchPreview, getMCPAccessOperation, listMCPAccessOperations, type MCPAccessOperation, type MCPOperationPage } from "@/services/api/mcp-server";
import { useUserStore } from "@/stores/use-user-store";
import { TrustedClients, useClientTrust } from "./client-trust";
import { MCPStatusPill, QuickConnect, TokenManager, type MCPStatusTone } from "./mcp-access-setup";
import { MCPOperationHistory } from "./mcp-operation-history";
import { WorkApprovals } from "./work-approvals";
import "./mcp-page.css";
import "./mcp-connections.css";

const STATUS_LABELS: Record<string, string> = {
    pending_approval: "待授权",
    approved: "已授权，待提交",
    submitted: "已提交",
    completed: "已完成",
    failed: "失败",
    rejected: "已拒绝",
    expired: "已过期",
    cancelled: "已取消",
};

const STATUS_TONES: Record<string, MCPStatusTone> = {
    pending_approval: "warning",
    approved: "processing",
    submitted: "processing",
    completed: "active",
    failed: "danger",
    rejected: "danger",
    expired: "muted",
    cancelled: "muted",
};

const SUPPORTED_CLIENTS = ["Codex", "Claude Code", "Antigravity", "DeepSeek Harness"] as const;

function errorText(error: unknown) {
    return error instanceof Error ? error.message : "请求未完成，请重试。";
}
function formatDate(value?: string | null) {
    if (!value) return "未使用";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "时间不可用" : date.toLocaleString(currentLocale(), { dateStyle: "medium", timeStyle: "short" });
}
function credits(value?: number) {
    return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString(currentLocale(), { maximumFractionDigits: 6 }) : "未提供";
}
function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
    return (
        <div className="mcp-access-error" role="alert">
            <span>{errorText(error)}</span>
            {onRetry ? <Button onClick={onRetry}>重试</Button> : null}
        </div>
    );
}

function canApproveOperation(operation: MCPAccessOperation, now: number) {
    const { generation, quote, maxCredits } = operation;
    if (operation.status !== "pending_approval" || !generation || !quote || !(Date.parse(operation.expiresAt) > now && Date.parse(quote.expiresAt) > now)) return false;
    const hasInput = Boolean(
        generation.prompt?.trim() ||
        (generation.mode === "audio" && (generation.audioParameters || generation.referenceNodeIds?.length)) ||
        (generation.mode === "model" && generation.modelOperation !== "text_to_model" && generation.referenceNodeIds?.length),
    );
    return (
        hasInput &&
        Number.isSafeInteger(quote.amountMicrocredits) &&
        quote.amountMicrocredits >= 0 &&
        Number.isFinite(quote.amountCredits) &&
        quote.amountCredits >= 0 &&
        typeof maxCredits === "number" &&
        Number.isFinite(maxCredits) &&
        maxCredits >= quote.amountCredits &&
        (operation.maxChargeMicrocredits === undefined || operation.maxChargeMicrocredits >= quote.amountMicrocredits)
    );
}

const MODEL_OPERATIONS = { text_to_model: "文字生成 3D", image_to_model: "单图生成 3D", multiview_to_model: "多视图生成 3D" };
const MODEL_VIEWS = { front: "正面", left: "左侧", back: "背面", right: "右侧" };

function OperationDetail({ operation, busy, error, now, onDecision }: { operation: MCPAccessOperation; busy?: "approve" | "reject"; error?: unknown; now: number; onDecision?: (decision: "approve" | "reject") => void }) {
    const generation = operation.generation;
    const quote = operation.quote;
    const isGeneration = Boolean(generation);
    const isPending = isGeneration && operation.status === "pending_approval";
    const isExpired = !Number.isFinite(Date.parse(operation.expiresAt)) || Date.parse(operation.expiresAt) <= now;
    const canApprove = canApproveOperation(operation, now);
    const referenceLabel = (id?: string) => {
        if (!id) return undefined;
        const reference = operation.references?.find((item) => item.nodeId === id);
        return reference?.title ? `${reference.title}（${id}）` : id;
    };
    const flagLabel = (value?: boolean | null) => (typeof value === "boolean" ? (value ? "开启" : "关闭") : undefined);
    const fields = generation
        ? [
              ["生成类型", ({ image: "图片", video: "视频", audio: "音频", text: "文本", model: "3D 模型" } as Record<string, string>)[generation.mode] || generation.mode],
              ["模型", operation.modelName || generation.logicalModelId || generation.channelModelKey || "未提供"],
              ["模型标识", generation.logicalModelId],
              ["渠道模型", generation.channelModelKey],
              ["渠道", generation.channelId],
              ["节点", generation.title ? `${generation.title}（${generation.nodeId}）` : generation.nodeId],
              ["尺寸 / 画幅", generation.size],
              ["画质", generation.quality],
              ["分辨率", generation.imageResolution],
              ["时长", generation.durationSeconds ? `${generation.durationSeconds} 秒` : undefined],
              ["生成音轨", flagLabel(generation.videoGenerateAudio)],
              ["提示词优化", flagLabel(generation.videoPromptOptimization)],
              ["视频水印", flagLabel(generation.videoWatermark)],
              ["上传私有素材", flagLabel(generation.videoArkPrivateAssetUpload)],
              ["来源节点", referenceLabel(generation.sourceNodeId)],
              ["参考节点", generation.referenceNodeIds?.map(referenceLabel).join("、") || "无"],
              ["首帧节点", referenceLabel(generation.videoStartFrameNodeId)],
              ["尾帧节点", referenceLabel(generation.videoEndFrameNodeId)],
              ["音频模式", generation.audioMode],
              ["3D 生成方式", generation.modelOperation && (MODEL_OPERATIONS[generation.modelOperation] || generation.modelOperation)],
              [
                  "参考图视角",
                  generation.modelReferenceViews &&
                      Object.entries(generation.modelReferenceViews)
                          .map(([nodeId, view]) => `${MODEL_VIEWS[view] || view} · ${referenceLabel(nodeId)}`)
                          .join("、"),
              ],
          ].filter(([, value]) => value !== undefined && value !== "")
        : [];
    return (
        <section className="mcp-access-operation-detail" aria-label="操作详情">
            <div className="mcp-access-section-header">
                <div>
                    <h3>{generation?.title || operation.title || operation.toolName}</h3>
                    <p>提交于 {formatDate(operation.createdAt)}</p>
                </div>
                <MCPStatusPill tone={STATUS_TONES[operation.status] || "muted"}>{STATUS_LABELS[operation.status] || operation.status}</MCPStatusPill>
            </div>

            {operation.archived ? <p className="mcp-access-note">已归档。保留了报价和操作回执，生成参数已清理。</p> : null}
            {operation.status === "failed" && typeof operation.result?.message === "string" ? (
                <p className="mcp-access-error" role="status">
                    {operation.result.message}
                </p>
            ) : null}
            {isGeneration || quote ? (
                <div className="mcp-quote-banner" aria-label="费用核对">
                    <div className="mcp-quote-metric">
                        <span>{quote?.estimated ? "预估费用" : "本次报价"}</span>
                        <strong>{credits(quote?.amountCredits)} 积分</strong>
                    </div>
                    <div className="mcp-quote-metric">
                        <span>授权费用上限</span>
                        <strong>{credits(operation.maxCredits)} 积分</strong>
                    </div>
                    {quote ? (
                        <div className="mcp-quote-metric">
                            <span>报价到期</span>
                            <strong>{formatDate(quote.expiresAt)}</strong>
                        </div>
                    ) : null}
                    <div className="mcp-quote-metric">
                        <span>授权请求到期</span>
                        <strong>{formatDate(operation.expiresAt)}</strong>
                    </div>
                </div>
            ) : null}

            <dl className="mcp-access-facts">
                {operation.canvasId ? (
                    <div>
                        <dt>画布</dt>
                        <dd>
                            <a href={`/canvas/${encodeURIComponent(operation.canvasId)}`} target="_blank" rel="noreferrer">
                                {operation.canvasId}
                                <ExternalLink aria-hidden className="size-3.5" />
                            </a>
                        </dd>
                    </div>
                ) : null}
                <div>
                    <dt>请求编号</dt>
                    <dd>
                        <code>{operation.id}</code>
                    </dd>
                </div>
                {quote ? (
                    <div>
                        <dt>计费方式</dt>
                        <dd>{quote.billingMode}</dd>
                    </div>
                ) : null}
                {fields.map(([label, value]) => (
                    <div key={label}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                    </div>
                ))}
            </dl>

            {generation ? (
                <>
                    <h4>完整提示词</h4>
                    <pre className="mcp-access-prompt" tabIndex={0}>
                        {generation.prompt || "未提供提示词"}
                    </pre>
                    {generation.modelParameters ? (
                        <>
                            <h4>3D 模型参数</h4>
                            <pre className="mcp-access-prompt" tabIndex={0}>
                                {generation.modelParameters}
                            </pre>
                        </>
                    ) : null}
                    {generation.imageParameters ? (
                        <>
                            <h4>图片参数</h4>
                            <pre className="mcp-access-prompt" tabIndex={0}>
                                {generation.imageParameters}
                            </pre>
                        </>
                    ) : null}
                    {generation.audioParameters ? (
                        <>
                            <h4>音频参数</h4>
                            <pre className="mcp-access-prompt" tabIndex={0}>
                                {generation.audioParameters}
                            </pre>
                        </>
                    ) : null}
                    {generation.audioVoiceBindings ? (
                        <>
                            <h4>声音绑定</h4>
                            <pre className="mcp-access-prompt" tabIndex={0}>
                                {JSON.stringify(generation.audioVoiceBindings, null, 2)}
                            </pre>
                        </>
                    ) : null}
                </>
            ) : null}

            {isPending && onDecision ? (
                <div className="mcp-access-stack" style={{ marginTop: "var(--space-4)" }}>
                    <p className="mcp-access-note">
                        <ShieldCheck aria-hidden className="size-4" />
                        授权仅用于上述内容与费用上限；授权后，由外部 Agent 继续提交生成。修改内容需要重新申请。
                    </p>
                    {!canApprove ? (
                        <p className="mcp-access-error" role="status">
                            {isExpired ? "请求已过期，请让 Agent 重新准备。" : "报价已过期或请求资料不完整，请让 Agent 重新准备。"}
                        </p>
                    ) : null}
                    {error ? <ErrorNotice error={error} /> : null}
                    <div className="mcp-access-actions">
                        <Button danger disabled={Boolean(busy)} loading={busy === "reject"} onClick={() => onDecision("reject")}>
                            拒绝请求
                        </Button>
                        <Button type="primary" disabled={!canApprove || Boolean(busy)} loading={busy === "approve"} onClick={() => onDecision("approve")}>
                            授权此请求
                        </Button>
                    </div>
                </div>
            ) : null}

            {isGeneration && operation.status === "approved" ? (
                <>
                    <p className="mcp-access-note" style={{ marginTop: "var(--space-4)" }} role="status">
                        <ShieldCheck aria-hidden className="size-4" />
                        此请求已获授权。请回到外部 Agent 继续提交生成，任务尚未因此自动启动。
                    </p>
                    {error ? <ErrorNotice error={error} /> : null}
                    {onDecision ? (
                        <div className="mcp-access-actions">
                            <Button danger disabled={Boolean(busy)} loading={busy === "reject"} onClick={() => onDecision("reject")}>
                                撤回授权
                            </Button>
                        </div>
                    ) : null}
                </>
            ) : null}

            {operation.taskIds?.length ? (
                <div>
                    <h4>生成任务</h4>
                    <ul className="mcp-access-task-list">
                        {operation.taskIds.map((taskId) => (
                            <li key={taskId}>
                                <code>{taskId}</code>
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}

            {operation.result && Object.keys(operation.result).length ? (
                <details className="mcp-access-result">
                    <summary>查看操作结果</summary>
                    <pre tabIndex={0}>{JSON.stringify(operation.result, null, 2)}</pre>
                </details>
            ) : null}
        </section>
    );
}

function BatchReview({ userId, ids, onClose }: { userId: string; ids: string; onClose: () => void }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [selected, setSelected] = useState<string[]>([]);
    const [busy, setBusy] = useState<"approve" | "reject">();
    const [error, setError] = useState<unknown>();
    const guard = useRef(false);
    const [now, setNow] = useState(Date.now());
    const preview = useQuery({ queryKey: ["mcp-access", userId, "operations", "batch", ids], queryFn: ({ signal }) => getMCPBatchPreview(ids, signal), retry: false, refetchInterval: 15000 });
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 5000);
        return () => window.clearInterval(timer);
    }, []);
    const items = preview.data?.items ?? [];
    const chosen = items.filter((item) => selected.includes(item.id));
    const total = chosen.reduce((sum, item) => sum + (item.quote?.amountMicrocredits ?? 0), 0);
    const ready = chosen.length > 0 && chosen.length === selected.length && !preview.error && !busy;
    const canApprove = ready && Number.isSafeInteger(total) && chosen.every((item) => canApproveOperation(item, now));
    const canReject = ready && chosen.every((item) => ["approved", "pending_approval"].includes(item.status));
    const decide = async (decision: "approve" | "reject") => {
        if (guard.current || (decision === "approve" ? !canApprove : !canReject)) return;
        guard.current = true;
        setBusy(decision);
        setError(undefined);
        try {
            const result = await decideMCPBatch(selected, decision, decision === "approve" ? total : undefined);
            if (useUserStore.getState().user?.id !== userId) return;
            setSelected([]);
            message.success(decision === "approve" ? `已授权 ${result.count} 项，请回到外部 Agent 提交。` : `已拒绝或撤回 ${result.count} 项。`);
        } catch (reason) {
            setError(reason);
        } finally {
            await queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "operations"] });
            setBusy(undefined);
            guard.current = false;
        }
    };
    return (
        <div className="mcp-access-stack">
            <div className="mcp-access-section-header">
                <div>
                    <h3>批量审批</h3>
                    <p>展开核对每项的参数和报价。只处理选中的请求，其他请求保留原状态。</p>
                </div>
                <Button disabled={Boolean(busy)} onClick={onClose}>
                    返回列表
                </Button>
            </div>
            {preview.isPending ? <Skeleton active={false} paragraph={{ rows: 3 }} /> : null}
            {preview.error ? <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} /> : null}
            {items.map((item) => (
                <div className="mcp-batch-row" key={item.id}>
                    <Checkbox
                        aria-label={`选择${item.generation?.title || item.id}`}
                        checked={selected.includes(item.id)}
                        disabled={Boolean(busy) || (!selected.includes(item.id) && !["pending_approval", "approved"].includes(item.status))}
                        onChange={(event) => setSelected(event.target.checked ? [...selected, item.id] : selected.filter((id) => id !== item.id))}
                    />
                    <details>
                        <summary>
                            <strong>{item.generation?.title || item.title || item.id}</strong> · {credits(item.quote?.amountCredits)} 积分 · {STATUS_LABELS[item.status] || item.status}
                            {item.status === "pending_approval" && !canApproveOperation(item, now) ? "（已过期或资料不完整）" : ""}
                        </summary>
                        <OperationDetail operation={item} now={now} />
                    </details>
                </div>
            ))}
            {error ? <ErrorNotice error={error} /> : null}
            {items.length ? (
                <div className="mcp-access-actions">
                    <strong role="status">
                        已选 {chosen.length} 项，报价合计 {Number.isSafeInteger(total) ? credits(total / 1_000_000) : "超出范围"} 积分
                    </strong>
                    <Button danger disabled={!canReject} loading={busy === "reject"} onClick={() => void decide("reject")}>
                        拒绝或撤回所选
                    </Button>
                    <Button type="primary" disabled={!canApprove} loading={busy === "approve"} onClick={() => void decide("approve")}>
                        授权所选
                    </Button>
                </div>
            ) : null}
        </div>
    );
}

function OperationManager({ userId, operationId, onSelect, operations, page, onPage }: { userId: string; operationId: string; onSelect: (id: string) => void; operations: UseQueryResult<MCPOperationPage>; page: number; onPage: (page: number) => void }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState<"approve" | "reject">();
    const [decisionError, setDecisionError] = useState<unknown>();
    const [now, setNow] = useState(Date.now());
    const decisionGuard = useRef(false);
    const activeOperation = useRef(operationId);
    const mounted = useRef(true);
    activeOperation.current = operationId;
    const listKey = ["mcp-access", userId, "operations"];
    const detailKey = [...listKey, operationId];
    const detail = useQuery({
        queryKey: detailKey,
        queryFn: ({ signal }) => getMCPAccessOperation(operationId, signal),
        enabled: Boolean(operationId),
        retry: false,
        refetchInterval: (query) => (["pending_approval", "approved", "submitted"].includes(query.state.data?.status || "") ? 10_000 : false),
    });
    useEffect(() => {
        setDecisionError(undefined);
    }, [operationId]);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 10_000);
        return () => window.clearInterval(timer);
    }, []);
    const decide = async (decision: "approve" | "reject") => {
        if (!operationId || decisionGuard.current) return;
        decisionGuard.current = true;
        setBusy(decision);
        setDecisionError(undefined);
        try {
            const operation = await decideMCPAccessOperation(operationId, decision);
            if (!mounted.current || useUserStore.getState().user?.id !== userId) return;
            queryClient.setQueryData(detailKey, operation);
            void queryClient.invalidateQueries({ queryKey: listKey });
            message.success(decision === "approve" ? "已授权，请回到外部 Agent 继续提交。" : operation.generation && operation.result?.reason === "withdrawn" ? "已撤回授权。" : "已拒绝此请求。");
        } catch (error) {
            if (mounted.current && activeOperation.current === operationId && useUserStore.getState().user?.id === userId) {
                setDecisionError(error);
                void detail.refetch();
            }
        } finally {
            decisionGuard.current = false;
            if (mounted.current) setBusy(undefined);
        }
    };
    return (
        <div className="mcp-access-stack">
            <div className="mcp-access-section-header">
                <div>
                    <h3>画布生成</h3>
                    <p>核对外部 Agent 准备的媒体生成请求。授权后需回到外部 Agent 提交任务。</p>
                </div>
                <Button
                    icon={<RefreshCw aria-hidden className="size-4" />}
                    loading={operations.isFetching || detail.isFetching}
                    onClick={() => {
                        void operations.refetch();
                        if (operationId) void detail.refetch();
                    }}
                >
                    刷新
                </Button>
            </div>
            {operations.error ? <ErrorNotice error={operations.error} onRetry={() => void operations.refetch()} /> : null}
            {operations.isPending ? (
                <Skeleton active={false} paragraph={{ rows: 3 }} />
            ) : !operations.data?.items.length && !operationId && page === 1 ? (
                <EmptyState icon={ShieldCheck} title="暂无待处理请求" description="外部 Agent 准备媒体生成后，请求会出现在这里。你也可以通过 Agent 提供的链接直接打开审批详情。" />
            ) : (
                <div className="mcp-access-operations-layout">
                    <div className="mcp-access-stack">
                        <ul className="mcp-access-operation-list" aria-label="生成请求">
                            {operations.data?.items.map((operation) => (
                                <li key={operation.id}>
                                    <button type="button" disabled={Boolean(busy)} aria-pressed={operation.id === operationId} className="mcp-access-operation-choice" onClick={() => onSelect(operation.id)}>
                                        <div className="mcp-access-operation-choice-top">
                                            <strong>{operation.title || operation.toolName}</strong>
                                            <MCPStatusPill tone={STATUS_TONES[operation.status] || "muted"}>{STATUS_LABELS[operation.status] || operation.status}</MCPStatusPill>
                                        </div>
                                        <time dateTime={operation.createdAt}>{formatDate(operation.createdAt)}</time>
                                    </button>
                                </li>
                            ))}
                        </ul>
                        {page > 1 || operations.data?.hasMore ? (
                            <nav className="mcp-access-actions" aria-label="生成请求分页">
                                <Button size="small" disabled={page === 1 || Boolean(busy)} onClick={() => onPage(page - 1)}>
                                    上一页
                                </Button>
                                <span>第 {page} 页</span>
                                <Button size="small" disabled={!operations.data?.hasMore || Boolean(busy)} onClick={() => onPage(page + 1)}>
                                    下一页
                                </Button>
                            </nav>
                        ) : null}
                    </div>
                    <div className="mcp-access-detail-region">
                        {!operationId ? (
                            <div className="mcp-access-operation-empty">
                                <EmptyState size="compact" title="选择一个请求" description="从左侧选择请求，核对完整提示词和报价后再决定是否授权。" />
                            </div>
                        ) : detail.isPending ? (
                            <div className="mcp-access-operation-detail">
                                <Skeleton active={false} paragraph={{ rows: 6 }} />
                            </div>
                        ) : detail.error ? (
                            <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />
                        ) : detail.data ? (
                            <OperationDetail operation={detail.data} busy={busy} error={decisionError} now={now} onDecision={(decision) => void decide(decision)} />
                        ) : null}
                    </div>
                </div>
            )}
        </div>
    );
}

const BridgePage = workspaceRoutePages.bridge;
type ApprovalView = "operations" | "works";

function ConnectionChoices() {
    return (
        <div className="mcp-connection-choices" role="group" aria-label="接入方式">
            <div className="mcp-connection-choice" aria-current="true">
                <Cloud aria-hidden className="size-4" />
                <div>
                    <strong>远程接入</strong>
                    <p>让外部 AI 访问网站上的创作工具。无需安装连接器，按下方步骤操作。</p>
                </div>
            </div>
            <Link className="mcp-connection-choice" to="/mcp?tab=devices&guide=desktop">
                <MonitorSmartphone aria-hidden className="size-4" />
                <div>
                    <strong>本机连接</strong>
                    <p>安装创作连接器并配对电脑，可接入本机 AI 客户端，也可让网站调用剪映和 ComfyUI。</p>
                </div>
                <ArrowRight aria-hidden className="size-4" />
            </Link>
        </div>
    );
}

function PendingCount({ count }: { count: number }) {
    return count > 0 ? (
        <span className="mcp-tab-badge is-pending" aria-label={`${count} 项待处理`}>
            {count}
        </span>
    ) : null;
}

export default function MCPAccessPage() {
    const userId = useUserStore((state) => state.user?.id);
    return userId ? <MCPWorkspace key={userId} userId={userId} /> : null;
}

// 直达设备页时，先确认会话中的关闭状态，避免站点配置加载期间误报未开放。
function useDeviceEntryCheck(userId: string, required: boolean) {
    const [result, setResult] = useState<"closed" | "error">();
    useEffect(() => {
        if (!required) {
            setResult(undefined);
            return;
        }
        let current = true;
        getFeatureAvailability()
            .then(({ features }) => {
                const session = useUserStore.getState();
                if (!current || session.user?.id !== userId || session.features.localBridgeEnabled) return;
                if (features.localBridgeEnabled) session.setFeatures(features);
                else setResult("closed");
            })
            .catch(() => {
                if (current) setResult("error");
            });
        return () => {
            current = false;
        };
    }, [required, userId]);
    return required ? (result ?? "checking") : undefined;
}

function MCPWorkspace({ userId }: { userId: string }) {
    const { message } = App.useApp();
    const localEnabled = useUserStore((state) => state.features.localBridgeEnabled);
    const [searchParams, setSearchParams] = useSearchParams();
    const operationId = searchParams.get("operation") || "";
    const batchIds = searchParams.get("batch") || "";
    const workId = searchParams.get("work")?.trim() || "";
    const [page, setPage] = useState(1);
    const requestedTab = searchParams.get("tab");
    // 保留已有审批链接，工作单、画布单和连接授权各自绑定自己的详情。
    const target = workId ? "works" : operationId || batchIds ? "operations" : searchParams.has("accessRequest") ? "tokens" : requestedTab;
    const deviceCheck = useDeviceEntryCheck(userId, target === "devices" && !localEnabled);
    const approvalView: ApprovalView = target === "works" ? "works" : "operations";
    const tab = target === "operations" || target === "works" || target === "approvals" ? "approvals" : target === "tokens" || target === "history" || (target === "devices" && localEnabled) ? target : "connect";
    const showRemoteSetup = tab === "connect" && deviceCheck !== "checking";
    const [endpointCopied, setEndpointCopied] = useState(false);
    const endpoint = typeof window === "undefined" ? "/api/mcp" : new URL("/api/mcp", window.location.origin).href;

    const { data: trust } = useClientTrust(userId);
    const operationsQuery = useQuery({
        queryKey: ["mcp-access", userId, "operations", "list", page],
        queryFn: ({ signal }) => listMCPAccessOperations(page, signal),
        retry: false,
        refetchInterval: tab === "approvals" && approvalView === "operations" ? 15_000 : 30_000,
    });
    const pendingWorks = useQuery({
        queryKey: ["mcp-access", userId, "works", "list", 1, "pending"],
        queryFn: ({ signal }) => listMCPWorks(1, "pending", signal),
        select: (result) => result.total,
        retry: false,
        refetchInterval: 30_000,
    });
    const operationCount = operationsQuery.data?.pendingCount ?? 0;
    const workCount = pendingWorks.data ?? 0;

    useEffect(() => {
        if (!endpointCopied) return;
        const timer = window.setTimeout(() => setEndpointCopied(false), 1800);
        return () => window.clearTimeout(timer);
    }, [endpointCopied]);

    const copyEndpoint = async () => {
        try {
            await navigator.clipboard.writeText(endpoint);
            setEndpointCopied(true);
        } catch {
            message.error("复制失败，请手动选中服务地址复制");
        }
    };

    function openView(view: string, detail?: string) {
        // 新页签不沿用上一页签的配对码、授权或审批编号。以 URL 作为唯一导航状态。
        const next = new URLSearchParams(searchParams);
        for (const key of ["tab", "operation", "batch", "work", "accessRequest", "pair", "code", "guide"]) next.delete(key);
        if (view !== "connect") next.set("tab", view);
        if (detail) next.set(view === "works" ? "work" : "operation", detail);
        setSearchParams(next, { replace: detail !== undefined });
    }

    const approvals = (
        <div className="mcp-access-stack">
            <SegmentedControl<ApprovalView>
                ariaLabel="审批类型"
                className="mcp-approval-switch"
                value={approvalView}
                options={[
                    {
                        value: "operations",
                        label: (
                            <span className="mcp-tab-label">
                                画布生成
                                <PendingCount count={operationCount} />
                            </span>
                        ),
                    },
                    {
                        value: "works",
                        label: (
                            <span className="mcp-tab-label">
                                创作与协作
                                <PendingCount count={workCount} />
                            </span>
                        ),
                    },
                ]}
                onChange={(view) => {
                    if (view !== approvalView) openView(view);
                }}
            />
            {approvalView === "works" ? (
                <WorkApprovals userId={userId} workId={workId} onSelect={(id) => openView("works", id)} />
            ) : batchIds ? (
                <BatchReview key={batchIds} userId={userId} ids={batchIds} onClose={() => openView("operations", "")} />
            ) : (
                <OperationManager userId={userId} operationId={operationId} operations={operationsQuery} page={page} onPage={setPage} onSelect={(id) => openView("operations", id)} />
            )}
        </div>
    );

    return (
        <WorkspacePage className="studio-collection-page app-user-workspace mcp-workspace-page">
            <div className={tab === "devices" ? "mcp-devices-pane" : "mcp-access-pane"}>
                <header className="mcp-hero-banner">
                    <div className="mcp-hero-top">
                        <div className="mcp-hero-title-group">
                            <div className="mcp-hero-title-row">
                                <span className="mcp-hero-icon" aria-hidden>
                                    <Plug className="size-4.5" strokeWidth={1.9} />
                                </span>
                                <h1>MCP 接入</h1>
                            </div>
                            <p className="mcp-hero-description">{localEnabled ? "远程接入让外部 AI 使用网站功能，本机连接让网站使用你配对的电脑。两种连接分别授权。" : "让外部 AI 通过远程服务使用你授权的画布、技能和素材。"}</p>
                        </div>
                        {showRemoteSetup && (
                            <div className="mcp-endpoint-box" aria-label="MCP 服务端点">
                                <span className="mcp-endpoint-label">远程服务端点</span>
                                <code className="mcp-endpoint-code" title={endpoint}>
                                    {endpoint}
                                </code>
                                <Button type="text" size="small" aria-label="复制 MCP 服务端点" icon={endpointCopied ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />} onClick={() => void copyEndpoint()} />
                            </div>
                        )}
                    </div>
                    {showRemoteSetup && (
                        <div className="mcp-hero-meta-bar">
                            <div className="mcp-client-chips" aria-label="支持远程接入的客户端">
                                <span className="mcp-client-chips-label">支持远程接入</span>
                                {SUPPORTED_CLIENTS.map((client) => (
                                    <span key={client} className="mcp-client-chip">
                                        <Terminal aria-hidden className="size-3" />
                                        {client}
                                    </span>
                                ))}
                            </div>
                            <span className="mcp-hero-safety-hint">
                                <ShieldCheck aria-hidden className="size-3.5" />
                                媒体生成与积分扣费须经本站独立审批
                            </span>
                        </div>
                    )}
                </header>

                <Tabs
                    activeKey={tab}
                    onChange={(next) => openView(next === "approvals" ? (operationCount === 0 && workCount > 0 ? "works" : "operations") : next)}
                    destroyOnHidden
                    items={[
                        {
                            key: "connect",
                            label: "快速接入",
                            children: (
                                <div className="mcp-access-stack">
                                    {deviceCheck === "checking" ? (
                                        <div role="status">
                                            正在确认本地设备开放状态…
                                            <Skeleton active={false} paragraph={{ rows: 3 }} />
                                        </div>
                                    ) : (
                                        <>
                                            {deviceCheck === "closed" && <Alert showIcon type="info" title="本地设备暂未开放" description="如需配对电脑，请联系管理员开启本地连接。你仍可使用下方的远程接入。" />}
                                            {deviceCheck === "error" && <Alert showIcon type="warning" title="暂时无法确认本地设备开放状态" description="请刷新页面重试，或使用下方的远程接入。" />}
                                            {localEnabled && <ConnectionChoices />}
                                            <QuickConnect userId={userId} />
                                        </>
                                    )}
                                </div>
                            ),
                        },
                        {
                            key: "tokens",
                            label: (
                                <span className="mcp-tab-label">
                                    已信任连接
                                    <PendingCount count={trust?.pending?.length ?? 0} />
                                </span>
                            ),
                            children: (
                                <div className="mcp-access-stack">
                                    <TrustedClients userId={userId} />
                                    <TokenManager userId={userId} onConnect={() => openView("connect")} />
                                </div>
                            ),
                        },
                        ...(localEnabled
                            ? [
                                  {
                                      key: "devices",
                                      label: "本地设备",
                                      children: (
                                          <Suspense fallback={<Skeleton active={false} paragraph={{ rows: 5 }} />}>
                                              <BridgePage key={userId} />
                                          </Suspense>
                                      ),
                                  },
                              ]
                            : []),
                        {
                            key: "approvals",
                            label: (
                                <span className="mcp-tab-label">
                                    审批中心
                                    <PendingCount count={operationCount + workCount} />
                                </span>
                            ),
                            children: approvals,
                        },
                        {
                            key: "history",
                            label: "操作记录",
                            children: (
                                <div className="mcp-access-stack">
                                    <nav className="mcp-record-links" aria-label="其他操作记录">
                                        <Link to="/mcp?tab=works">
                                            创作与协作记录 <ArrowRight aria-hidden className="size-3.5" />
                                        </Link>
                                        {localEnabled && (
                                            <Link to="/mcp?tab=devices#bridge-jobs">
                                                本机任务记录 <ArrowRight aria-hidden className="size-3.5" />
                                            </Link>
                                        )}
                                    </nav>
                                    <MCPOperationHistory userId={userId} />
                                </div>
                            ),
                        },
                    ]}
                />
            </div>
        </WorkspacePage>
    );
}
