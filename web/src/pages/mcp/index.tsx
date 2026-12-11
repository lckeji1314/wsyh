import { App, Button, Skeleton, Tabs } from "antd";
import { Check, Copy, ExternalLink, Plug, RefreshCw, ShieldCheck, Terminal } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { EmptyState } from "@/components/ui/product/empty-state";
import { currentLocale } from "@/i18n";
import { decideMCPAccessOperation, getMCPAccessOperation, listMCPAccessOperations, listMCPAccessTokens, type MCPAccessOperation } from "@/services/api/mcp-server";
import { useUserStore } from "@/stores/use-user-store";
import { isActiveMCPToken, MCPStatusPill, QuickConnect, TokenManager, type MCPStatusTone } from "./mcp-access-setup";
import "./mcp-page.css";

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

function OperationDetail({ operation, busy, error, now, onDecision }: { operation: MCPAccessOperation; busy?: "approve" | "reject"; error?: unknown; now: number; onDecision: (decision: "approve" | "reject") => void }) {
    const generation = operation.generation;
    const quote = operation.quote;
    const isGeneration = Boolean(generation);
    const isPending = isGeneration && operation.status === "pending_approval";
    const isExpired = !Number.isFinite(Date.parse(operation.expiresAt)) || Date.parse(operation.expiresAt) <= now;
    const quoteValid =
        quote && Number.isFinite(quote.amountCredits) && quote.amountCredits >= 0 && typeof operation.maxCredits === "number" && Number.isFinite(operation.maxCredits) && operation.maxCredits >= quote.amountCredits && Date.parse(quote.expiresAt) > now;
    const hasGenerationInput = Boolean(generation?.prompt || (generation?.mode === "audio" && (generation.audioParameters || generation.referenceNodeIds?.length)));
    const canApprove = isPending && !isExpired && hasGenerationInput && Boolean(quoteValid);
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
          ].filter(([, value]) => value !== undefined && value !== "")
        : [];
    return (
        <section className="mcp-access-operation-detail" aria-label="操作详情">
            <div className="mcp-access-section-header">
                <div>
                    <h3>{generation?.title || operation.toolName}</h3>
                    <p>提交于 {formatDate(operation.createdAt)}</p>
                </div>
                <MCPStatusPill tone={STATUS_TONES[operation.status] || "muted"}>{STATUS_LABELS[operation.status] || operation.status}</MCPStatusPill>
            </div>

            {isGeneration ? (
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

            {isPending ? (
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
                <p className="mcp-access-note" style={{ marginTop: "var(--space-4)" }} role="status">
                    <ShieldCheck aria-hidden className="size-4" />
                    此请求已获授权。请回到外部 Agent 继续提交生成，任务尚未因此自动启动。
                </p>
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

function OperationManager({ userId, operationId, onSelect }: { userId: string; operationId: string; onSelect: (id: string) => void }) {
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
    const operations = useQuery({ queryKey: listKey, queryFn: ({ signal }) => listMCPAccessOperations(signal), retry: false, refetchInterval: 15_000 });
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
            message.success(decision === "approve" ? "已授权，请回到外部 Agent 继续提交。" : "已拒绝此请求。");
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
                    <h3>操作审批</h3>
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
            ) : !operations.data?.items.length && !operationId ? (
                <EmptyState icon={ShieldCheck} title="暂无待处理请求" description="外部 Agent 准备媒体生成后，请求会出现在这里。你也可以通过 Agent 提供的链接直接打开审批详情。" />
            ) : (
                <div className="mcp-access-operations-layout">
                    <ul className="mcp-access-operation-list" aria-label="生成请求">
                        {operations.data?.items.map((operation) => (
                            <li key={operation.id}>
                                <button type="button" disabled={Boolean(busy)} aria-pressed={operation.id === operationId} className="mcp-access-operation-choice" onClick={() => onSelect(operation.id)}>
                                    <div className="mcp-access-operation-choice-top">
                                        <strong>{operation.generation?.title || operation.toolName}</strong>
                                        <MCPStatusPill tone={STATUS_TONES[operation.status] || "muted"}>{STATUS_LABELS[operation.status] || operation.status}</MCPStatusPill>
                                    </div>
                                    <time dateTime={operation.createdAt}>{formatDate(operation.createdAt)}</time>
                                </button>
                            </li>
                        ))}
                    </ul>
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

export default function MCPAccessPage() {
    const { message } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const [searchParams, setSearchParams] = useSearchParams();
    const operationId = searchParams.get("operation") || "";
    const requestedTab = searchParams.get("tab");
    const [tab, setTab] = useState(operationId ? "operations" : requestedTab === "tokens" || requestedTab === "operations" ? requestedTab : "connect");
    const [endpointCopied, setEndpointCopied] = useState(false);

    const endpoint = typeof window === "undefined" ? "/api/mcp" : new URL("/api/mcp", window.location.origin).href;

    const tokensQuery = useQuery({
        queryKey: ["mcp-access", userId, "tokens"],
        queryFn: ({ signal }) => listMCPAccessTokens(signal),
        enabled: Boolean(userId),
        retry: false,
    });
    const operationsQuery = useQuery({
        queryKey: ["mcp-access", userId, "operations"],
        queryFn: ({ signal }) => listMCPAccessOperations(signal),
        enabled: Boolean(userId),
        retry: false,
        refetchInterval: 30_000,
    });

    const activeTokenCount = tokensQuery.data?.items.filter(isActiveMCPToken).length ?? 0;
    const pendingOperationCount = operationsQuery.data?.items.filter((item) => item.status === "pending_approval").length ?? 0;

    useEffect(() => {
        if (operationId) setTab("operations");
    }, [operationId]);

    useEffect(() => {
        if (!endpointCopied) return;
        const timer = window.setTimeout(() => setEndpointCopied(false), 1800);
        return () => window.clearTimeout(timer);
    }, [endpointCopied]);

    if (!userId) return null;

    const copyEndpoint = async () => {
        try {
            await navigator.clipboard.writeText(endpoint);
            setEndpointCopied(true);
        } catch {
            message.error("复制失败，请手动选中服务地址复制");
        }
    };

    const handleTabChange = (nextTab: string) => {
        setTab(nextTab);
        const next = new URLSearchParams(searchParams);
        if (nextTab === "connect") next.delete("tab");
        else next.set("tab", nextTab);
        if (nextTab !== "operations") next.delete("operation");
        setSearchParams(next, { replace: true });
    };

    return (
        <WorkspacePage className="studio-collection-page app-user-workspace mcp-workspace-page">
            <div className="mcp-access-pane">
                <header className="mcp-hero-banner">
                    <div className="mcp-hero-top">
                        <div className="mcp-hero-title-group">
                            <div className="mcp-hero-title-row">
                                <span className="mcp-hero-icon" aria-hidden>
                                    <Plug className="size-4.5" strokeWidth={1.9} />
                                </span>
                                <h1>MCP 接入</h1>
                            </div>
                            <p className="mcp-hero-description">让外部编程与创作 Agent 直接调用你授权的画布、技能库与素材能力，无需手动编写客户端配置文件。</p>
                        </div>
                        <div className="mcp-endpoint-box" aria-label="MCP 服务端点">
                            <span className="mcp-endpoint-label">服务端点</span>
                            <code className="mcp-endpoint-code" title={endpoint}>
                                {endpoint}
                            </code>
                            <Button type="text" size="small" aria-label="复制 MCP 服务端点" icon={endpointCopied ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />} onClick={() => void copyEndpoint()} />
                        </div>
                    </div>
                    <div className="mcp-hero-meta-bar">
                        <div className="mcp-client-chips" aria-label="支持客户端">
                            <span className="mcp-client-chips-label">支持一键接入：</span>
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
                </header>

                <Tabs
                    activeKey={tab}
                    onChange={handleTabChange}
                    destroyOnHidden
                    items={[
                        {
                            key: "connect",
                            label: "快速接入",
                            children: <QuickConnect key={userId} userId={userId} />,
                        },
                        {
                            key: "tokens",
                            label: (
                                <span className="mcp-tab-label">
                                    令牌管理
                                    {activeTokenCount > 0 ? <span className="mcp-tab-badge">{activeTokenCount}</span> : null}
                                </span>
                            ),
                            children: <TokenManager key={userId} userId={userId} onConnect={() => handleTabChange("connect")} />,
                        },
                        {
                            key: "operations",
                            label: (
                                <span className="mcp-tab-label">
                                    操作审批
                                    {pendingOperationCount > 0 ? <span className="mcp-tab-badge is-pending">{pendingOperationCount}</span> : null}
                                </span>
                            ),
                            children: (
                                <OperationManager
                                    key={userId}
                                    userId={userId}
                                    operationId={operationId}
                                    onSelect={(id) => {
                                        const next = new URLSearchParams(searchParams);
                                        next.set("tab", "operations");
                                        next.set("operation", id);
                                        setSearchParams(next, { replace: true });
                                    }}
                                />
                            ),
                        },
                    ]}
                />
            </div>
        </WorkspacePage>
    );
}
