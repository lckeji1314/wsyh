import { useEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, App, Button, Skeleton } from "antd";
import { Clock3, MonitorCheck, RefreshCw } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { currentLocale } from "@/i18n";
import type { MCPAccessScope } from "@/services/api/mcp-server";
import { decideMCPTrust, getMCPClientTrust, revokeMCPTrustClient, revokeMCPTrustGrant, type MCPClientConsent, type MCPTrustClient, type MCPTrustDecision } from "@/services/api/mcp-trust";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";
import "./client-trust.css";

const trustKey = (userId: string) => ["mcp-access", userId, "trust"] as const;

const featureNames: Record<string, string> = {
    connection: "基础接入",
    account: "账户与余额",
    projects: "项目",
    memory: "记忆",
    ecommerce: "电商",
    drama: "短剧工坊",
    remake: "智能复刻",
    digital_human: "数字人",
    transfer: "画布转交",
    bridge: "本地设备",
};

const capabilities: Record<MCPAccessScope, string> = {
    read: "读取画布",
    write: "编辑画布",
    generate: "申请生成媒体",
    skills: "读取技能",
    resources: "读取素材",
    projects: "读取项目",
    memory: "读取记忆",
    ecommerce: "读取电商",
    account: "读取账户与余额",
    drama_read: "读取短剧",
    drama_write: "编辑短剧",
    remake_read: "读取智能复刻",
    remake_write: "编辑智能复刻",
    digital_human_read: "读取数字人",
    digital_human_write: "编辑数字人",
    transfer: "画布转交",
    team_transfer: "团队转交",
    bridge_read: "读取本地设备",
    bridge_run: "运行本地任务",
};

function formatDate(value: string) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString(currentLocale(), { dateStyle: "medium", timeStyle: "short" }) : "时间不可用";
}

function installation(credentialId: string) {
    return "安装编号 " + credentialId.slice(-8);
}

function scopeText(count: number) {
    return count === 0 ? "我的全部画布" : `仅限指定的 ${count} 张画布`;
}

function isPending(item: MCPClientConsent) {
    return item.status === "pending" && Date.parse(item.expiresAt) > Date.now();
}

function requestKey(item: MCPClientConsent) {
    return JSON.stringify([item.id, item.tokenId, item.tokenRevision, item.credentialId]);
}

// 只有用户壳负责轮询。页签、列表和弹窗共用同一份按账号隔离的响应。
export function useClientTrust(userId: string, watch: "mcp" | "workspace" | false = false) {
    const current = useUserStore((state) => state.user?.id);
    return useQuery({
        queryKey: trustKey(userId),
        queryFn: ({ signal }) => getMCPClientTrust(signal),
        enabled: !!userId && userId === current,
        retry: false,
        staleTime: 4000,
        refetchOnWindowFocus: true,
        refetchIntervalInBackground: false,
        refetchInterval: watch
            ? ({ state }) => {
                  if (state.error instanceof ApiError && [401, 403, 404].includes(state.error.status ?? 0)) return false;
                  if (state.error) return Math.max(30000, state.error instanceof ApiError ? (state.error.retryAfterMs ?? 0) : 0);
                  if (watch === "mcp" || state.data?.pending?.length) return 5000;
                  return state.data?.clients?.some((item) => item.trustMode) ? 15000 : 60000;
              }
            : false,
    });
}

function useTrustWrite(userId: string) {
    const cache = useQueryClient();
    const { message } = App.useApp();
    const guard = useRef(false);
    const alive = useRef(false);
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    async function run(key: string, write: () => Promise<{ ok: true }>, complete: () => void, success: string) {
        const active = () => alive.current && useUserStore.getState().user?.id === userId;
        if (guard.current || !active()) return;
        guard.current = true;
        setBusy(key);
        setError("");
        try {
            const result = await write();
            if (!active()) return;
            if (result?.ok !== true) throw new Error("未收到确认结果，请刷新核对。");
            complete();
            message.success(success);
        } catch (cause) {
            if (active()) setError(cause instanceof Error ? cause.message : "操作未完成，请刷新后重试。");
        } finally {
            if (active()) {
                await cache.invalidateQueries({ queryKey: trustKey(userId) });
                if (active()) setBusy("");
            }
            guard.current = false;
        }
    }

    return { run, busy, error, clear: () => setError("") };
}

function DecisionDialog({ userId, request, disabled, onClose }: { userId: string; request: MCPClientConsent; disabled: boolean; onClose: (decided: boolean) => void }) {
    const { run, busy, error } = useTrustWrite(userId);
    const connection = request.feature === "connection";
    const expired = !isPending(request);
    function decide(decision: MCPTrustDecision) {
        if (!isPending(request) || disabled) return;
        const notice = decision === "reject" ? "已拒绝请求" : decision === "once" ? "已允许本次调用" : "已在本次安装中记住选择";
        void run(
            decision,
            () => decideMCPTrust(request, decision),
            () => onClose(true),
            notice,
        );
    }
    return (
        <AppModal
            open
            centered
            width={500}
            title={<span className="mcp-trust-title">{request.title}</span>}
            onCancel={() => onClose(false)}
            closable={!busy}
            keyboard={!busy}
            mask={{ closable: !busy }}
            footer={
                <div className="mcp-trust-actions">
                    <Button danger disabled={!!busy || expired || disabled} loading={busy === "reject"} onClick={() => decide("reject")}>
                        拒绝
                    </Button>
                    <Button disabled={!!busy || expired || disabled} loading={busy === "once"} onClick={() => decide("once")}>
                        仅本次允许
                    </Button>
                    <Button type="primary" disabled={!!busy || expired || disabled} loading={busy === "always"} onClick={() => decide("always")}>
                        始终允许
                    </Button>
                </div>
            }
        >
            <div className="mcp-trust-review thin-scrollbar">
                <p>{request.description}</p>
                <dl className="mcp-trust-facts">
                    <dt>远程客户端</dt>
                    <dd>
                        {request.clientName} · {installation(request.credentialId)}
                    </dd>
                    <dt>授权备注</dt>
                    <dd>{request.tokenName}</dd>
                    <dt>画布范围</dt>
                    <dd>{scopeText(request.canvasCount)}</dd>
                    {!!request.scopes?.length && (
                        <>
                            <dt>本次权限</dt>
                            <dd>{request.scopes.map((scope) => capabilities[scope] || scope).join("、")}</dd>
                        </>
                    )}
                    {request.toolName && (
                        <>
                            <dt>申请工具</dt>
                            <dd>{request.toolName}</dd>
                        </>
                    )}
                    <dt>请求截止</dt>
                    <dd>{formatDate(request.expiresAt)}</dd>
                </dl>
                <div className="mcp-trust-hints">
                    <p>
                        <strong>仅本次允许</strong>　{request.onceHint}
                    </p>
                    <p>
                        <strong>始终允许</strong>　{request.alwaysHint}
                    </p>
                </div>
                <p className="mcp-trust-note">
                    客户端名称由申请方填写，请核对授权备注和安装编号。{connection ? "拒绝后，当前授权版本内此安装不能再连接，重新安装或修改授权后须重新确认。" : "拒绝后 15 分钟内不会再次申请此功能。"}生成费用和素材使用权仍需本人确认。
                </p>
                {(error || expired || disabled) && <Alert type="error" title={error || (expired ? "请求已过期" : "暂时无法核实请求，请刷新后再试。")} />}
            </div>
        </AppModal>
    );
}

// 只在自动打开前检查浮层。已打开的确认框和用户主动进入的审批链接不受影响。
function hasBlockingDialog() {
    if (document.visibilityState === "hidden") return true;
    const elements = document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"], [role="alertdialog"], .ant-modal-wrap, .ant-drawer-open, details.bridge-help[open]');
    return Array.from(elements).some((element) => {
        if (element.closest('[hidden], [inert], [aria-hidden="true"], .ant-drawer-content-wrapper-hidden')) return false;
        return element.checkVisibility ? element.checkVisibility({ visibilityProperty: true }) : element.getClientRects().length > 0;
    });
}

// 关闭时记住这批待处理请求。手动打开或从审批链接进入时，仍可逐一处理。
function TrustPromptSession({ userId }: { userId: string }) {
    const { pathname, hash } = useLocation();
    const [params, setParams] = useSearchParams();
    const onPage = pathname === "/mcp" || pathname === "/mcp/";
    const requestedId = onPage ? params.get("accessRequest") : null;
    const devices = onPage && params.get("tab") === "devices";
    const pairing = /^\/bridge(?:\/pair)?\/?$/.test(pathname) || (devices && (params.has("pair") || params.has("code")));
    const guide = devices && (params.has("guide") || /^#(?:bridge-guide|guide-step-|bridge-agent-docs|bridge-cli-ref)/.test(hash));
    const trust = useClientTrust(userId, onPage ? "mcp" : "workspace");
    const [automatic, setAutomatic] = useState("");
    const deferred = useRef(new Set<string>());
    const { data, dataUpdatedAt, isError, isFetching, refetch } = trust;
    const pending = data?.pending?.filter(isPending) ?? [];
    const request = pending.find((item) => (requestedId ? item.id === requestedId : requestKey(item) === automatic));

    useEffect(() => {
        if (requestedId) void refetch({ cancelRefetch: false });
    }, [requestedId, refetch]);

    useEffect(() => {
        if (!data || isFetching || isError || requestedId || request) return;
        const ready = (data.pending ?? []).filter(isPending);
        const existing = new Set(ready.map(requestKey));
        for (const key of deferred.current) if (!existing.has(key)) deferred.current.delete(key);
        const next = ready.find((item) => !deferred.current.has(requestKey(item)));
        // 等待浮层关闭后的下一轮刷新，不把暂缓的申请计入手动关闭的集合。
        if (next && (pairing || (guide && !document.getElementById("bridge-guide")) || hasBlockingDialog())) return;
        setAutomatic(next ? requestKey(next) : "");
    }, [data, dataUpdatedAt, isFetching, isError, requestedId, request, pairing, guide]);

    function close(decided: boolean) {
        // 主动关闭时暂缓当前批次，处理完一项后仍可继续处理其余申请。
        if (decided && request) deferred.current.add(requestKey(request));
        else deferred.current = new Set(pending.map(requestKey));
        setAutomatic("");
        if (requestedId) {
            const next = new URLSearchParams(params);
            next.delete("accessRequest");
            setParams(next, { replace: true });
        }
    }

    return request ? <DecisionDialog userId={userId} request={request} key={requestKey(request)} disabled={isError} onClose={close} /> : null;
}

export function MCPTrustPrompt({ userId }: { userId: string }) {
    const current = useUserStore((state) => state.user?.id);
    return current && userId === current ? <TrustPromptSession key={userId} userId={userId} /> : null;
}

interface RevokeTarget {
    client: MCPTrustClient;
    grant?: MCPClientConsent;
}

function ClientRow({ client, onRevoke }: { client: MCPTrustClient; onRevoke: (target: RevokeTarget) => void }) {
    const grants = (client.grants ?? []).filter((grant) => Date.parse(grant.expiresAt) > Date.now());
    const connection = grants.find((grant) => grant.feature === "connection");
    const modules = grants.filter((grant) => grant.feature !== "connection");
    const type = !client.trustMode ? "手动授权" : connection ? (connection.status === "always" ? "已信任" : "单次接入") : "未授权接入";
    return (
        <article className="mcp-trust-client">
            <div className="mcp-trust-row">
                <div>
                    <div className="mcp-trust-label">
                        <strong>{client.clientName}</strong>
                        <span>{type}</span>
                    </div>
                    <p>
                        {client.tokenName} · {installation(client.credentialId)} · {scopeText(client.canvasCount)}
                    </p>
                    <p>
                        {client.lastUsedAt ? `最近使用 ${formatDate(client.lastUsedAt)}` : `安装于 ${formatDate(client.createdAt)}`} · {formatDate(client.expiresAt)} 到期
                    </p>
                </div>
                <Button size="small" danger type="text" onClick={() => onRevoke({ client })}>
                    撤销连接
                </Button>
            </div>
            {!!modules.length && (
                <details>
                    <summary>已允许的功能（{modules.length}）</summary>
                    {modules.map((grant) => (
                        <div key={requestKey(grant)} className="mcp-trust-row">
                            <div>
                                <strong>{featureNames[grant.feature] || grant.title}</strong>
                                <p>
                                    {grant.status === "once" ? "仅本次允许" : "始终允许"} · {formatDate(grant.expiresAt)} 到期
                                </p>
                            </div>
                            <Button size="small" type="text" danger onClick={() => onRevoke({ client, grant })}>
                                撤销权限
                            </Button>
                        </div>
                    ))}
                </details>
            )}
        </article>
    );
}

export function TrustedClients({ userId }: { userId: string }) {
    const current = useUserStore((state) => state.user?.id);
    return current && userId === current ? <ClientDirectory key={userId} userId={userId} /> : null;
}

function ClientDirectory({ userId }: { userId: string }) {
    const [params, setParams] = useSearchParams();
    const requested = params.get("accessRequest");
    const trust = useClientTrust(userId);
    const [target, setTarget] = useState<RevokeTarget>();
    const { run, busy, error, clear } = useTrustWrite(userId);
    const clients = trust.data?.clients ?? [];
    const pending = trust.data?.pending?.filter(isPending) ?? [];

    function select(id?: string) {
        const next = new URLSearchParams(params);
        next.set("tab", "tokens");
        if (id) next.set("accessRequest", id);
        else next.delete("accessRequest");
        setParams(next, { replace: true });
    }

    function revoke({ client, grant }: RevokeTarget) {
        if (trust.isError || busy) return;
        void run(
            "revoke",
            () => (grant ? revokeMCPTrustGrant(grant) : revokeMCPTrustClient(client)),
            () => setTarget(undefined),
            grant ? "已撤销该功能权限" : "已撤销此客户端连接",
        );
    }

    return (
        <section className="mcp-trust-panel" aria-label="远程客户端">
            <div className="mcp-trust-row">
                <div className="mcp-trust-label">
                    <MonitorCheck aria-hidden className="size-4" />
                    <strong>远程客户端</strong>
                </div>
                <Button size="small" icon={<RefreshCw aria-hidden className="size-3.5" />} loading={trust.isFetching} onClick={() => void trust.refetch()}>
                    刷新
                </Button>
            </div>
            {trust.isError ? (
                <Alert type="error" title="无法读取远程连接，请刷新重试。" />
            ) : trust.isPending ? (
                <Skeleton active paragraph={{ rows: 1 }} />
            ) : (
                <>
                    {requested && !trust.isFetching && !pending.some((item) => item.id === requested) && (
                        <Alert
                            type="info"
                            title="此请求已处理、已过期或不属于当前账号。"
                            action={
                                <Button size="small" onClick={() => select()}>
                                    知道了
                                </Button>
                            }
                        />
                    )}
                    {pending.map((item) => (
                        <div key={requestKey(item)} className="mcp-trust-row mcp-trust-pending">
                            <div>
                                <div className="mcp-trust-label">
                                    <Clock3 aria-hidden className="size-3.5" />
                                    <strong>{item.title}</strong>
                                </div>
                                <p>
                                    {item.tokenName} · {installation(item.credentialId)} · {formatDate(item.expiresAt)} 截止
                                </p>
                            </div>
                            <Button size="small" onClick={() => select(item.id)}>
                                查看申请
                            </Button>
                        </div>
                    ))}
                    {clients.length === 0 && !pending.length ? <p className="mcp-trust-note">暂无远程连接。安装后可在这里核对客户端和管理访问权限。</p> : null}
                    {clients.map((client) => (
                        <ClientRow
                            key={client.credentialId}
                            client={client}
                            onRevoke={(next) => {
                                clear();
                                setTarget(next);
                            }}
                        />
                    ))}
                </>
            )}
            {target && (
                <AppModal
                    centered
                    open
                    title={target.grant ? "撤销功能权限" : "撤销远程连接"}
                    okText="确认撤销"
                    cancelText="取消"
                    okButtonProps={{ danger: true, disabled: trust.isError }}
                    confirmLoading={!!busy}
                    cancelButtonProps={{ disabled: !!busy }}
                    closable={!busy}
                    keyboard={!busy}
                    mask={{ closable: !busy }}
                    onCancel={() => setTarget(undefined)}
                    onOk={() => revoke(target)}
                >
                    <div className="mcp-trust-review">
                        <p>
                            {target.client.clientName} · {target.client.tokenName} · {installation(target.client.credentialId)}
                        </p>
                        <p>{target.grant ? `再次使用「${featureNames[target.grant.feature] || target.grant.title}」时需要重新申请，不影响其他功能。` : "本次安装将无法继续访问。共用此授权的其他客户端不受影响。"}</p>
                        <p className="mcp-trust-note">撤销不会取消已提交的任务。</p>
                        {error && <Alert type="error" title={error} />}
                    </div>
                </AppModal>
            )}
        </section>
    );
}
