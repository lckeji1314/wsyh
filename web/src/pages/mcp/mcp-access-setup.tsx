import { App, Button, Checkbox, DatePicker, Form, Input, Popconfirm, Radio, Select, Skeleton, Switch } from "antd";
import { Check, ChevronDown, ChevronRight, ChevronUp, Clapperboard, Clock3, ContactRound, Copy, Globe, KeyRound, Layers, type LucideIcon, MonitorSmartphone, Pencil, Plus, ShieldCheck, Sparkles, Terminal } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import dayjs, { type Dayjs } from "dayjs";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AppDrawer } from "@/components/ui/product/app-drawer";
import { EmptyState } from "@/components/ui/product/empty-state";
import { currentLocale } from "@/i18n";
import { ApiError } from "@/services/api/request";
import { listRemoteCanvasProjectsPage } from "@/services/api/user-data";
import {
    createMCPAccessToken,
    createMCPInstallation,
    getMCPAccessNetwork,
    getMCPInstallation,
    listMCPAccessTokens,
    previewMCPAccess,
    revokeMCPAccessToken,
    updateMCPAccessToken,
    type MCPAccessScope,
    type MCPAccessToken,
    type MCPAccessTokenInput,
    type MCPAccessTokenUpdateInput,
    type MCPInstallationCreated,
} from "@/services/api/mcp-server";
import { type FeatureAvailability, useUserStore } from "@/stores/use-user-store";

const CANVAS_EDIT_SCOPES: MCPAccessScope[] = ["read", "write", "resources"];
const SCOPES: Record<MCPAccessScope, { label: string; description: string; requires?: MCPAccessScope[] }> = {
    read: { label: "读取画布", description: "查看画布、节点与任务状态" },
    write: { label: "编辑画布", description: "创建和修改节点、连线及布局" },
    generate: { label: "生成媒体", description: "申请生成媒体，经你审批后提交", requires: CANVAS_EDIT_SCOPES },
    skills: { label: "读取技能", description: "查找和查看可用技能" },
    resources: { label: "读取素材", description: "查找和查看可用素材" },
    projects: { label: "读取项目", description: "查看项目及创作上下文" },
    memory: { label: "读取记忆", description: "读取你的助手记忆与偏好" },
    ecommerce: { label: "读取电商", description: "查看全部商品资料、策划、已同步分镜和作品摘要，含后续更新" },
    account: { label: "读取账户与余额", description: "查看账户、用户组、可用与冻结积分" },
    drama_read: { label: "读取短剧", description: "查看短剧项目、内容和制作进度" },
    drama_write: { label: "编辑短剧", description: "创建草稿、暂停制作，申请开工、恢复或重试", requires: ["drama_read"] },
    remake_read: { label: "读取智能复刻", description: "查看复刻记录、模板和拆镜结果" },
    remake_write: { label: "编辑智能复刻", description: "拆镜、改编、套用模板并申请制作", requires: ["remake_read"] },
    digital_human_read: { label: "读取数字人", description: "查看数字人档案、音色和表演记录" },
    digital_human_write: { label: "编辑数字人", description: "导入角色、编辑档案和申请制作，须确认肖像、声音与动作使用权", requires: ["digital_human_read"] },
    transfer: { label: "画布转交", description: "申请导入或导出画布包，可能包含素材原件", requires: CANVAS_EDIT_SCOPES },
    team_transfer: { label: "团队转交", description: "查看你拥有的团队及画布目录，申请跨空间复制画布或发布素材，占用接收方容量", requires: ["transfer"] },
    bridge_read: { label: "读取本地设备", description: "查看已配对设备、功能、产物摘要及本授权的任务" },
    bridge_run: { label: "运行本地任务", description: "申请媒体质检、剪映草稿或 ComfyUI 文生图，可直接请求取消本授权的设备任务", requires: ["bridge_read"] },
};
// 画布范围独立于界面分组。调换显示顺序不会把账号级权限带入指定画布。
const CANVAS_SCOPES: MCPAccessScope[] = ["read", "write", "generate", "skills", "resources", "projects", "memory"];
const SCOPE_GROUPS: Array<{ label: string; icon: LucideIcon; scopes: MCPAccessScope[] }> = [
    { label: "画布与素材", icon: Layers, scopes: ["read", "write", "resources", "generate"] },
    { label: "专项创作", icon: Clapperboard, scopes: ["drama_read", "drama_write", "remake_read", "remake_write", "digital_human_read", "digital_human_write"] },
    { label: "转交与设备", icon: MonitorSmartphone, scopes: ["transfer", "team_transfer", "bridge_read", "bridge_run"] },
    { label: "资料与账户", icon: ContactRound, scopes: ["skills", "projects", "memory", "account", "ecommerce"] },
];
const DEFAULT_SCOPES: MCPAccessScope[] = ["read", "skills", "resources"];

// 新建的按需授权只把当前开放的功能列入申请上限。已有授权保留原范围，关闭的功能仍可撤销。
function requestableScope(scope: MCPAccessScope, features: FeatureAvailability) {
    switch (scope) {
        case "ecommerce":
            return features.ecommerceEnabled;
        case "bridge_read":
        case "bridge_run":
            return features.localBridgeEnabled;
        case "drama_read":
        case "drama_write":
            return features.shortDramaEnabled;
        case "team_transfer":
            return features.teamsEnabled;
        default:
            return true;
    }
}

function canvasOnlyScopes(scopes: MCPAccessScope[]) {
    return scopes.filter((scope) => CANVAS_SCOPES.includes(scope));
}

function changeScopes(values: MCPAccessScope[], previous: MCPAccessScope[]) {
    const selected = new Set(values);
    // 仅保留原有的画布生成联动。新增权限必须逐项选择，撤销前置权限时一并撤销依赖项。
    if (selected.has("generate") && !previous.includes("generate")) {
        for (const scope of CANVAS_EDIT_SCOPES) selected.add(scope);
    }
    const allowed = (scope: MCPAccessScope): boolean => selected.has(scope) && (SCOPES[scope].requires?.every(allowed) ?? true);
    return [...selected].filter(allowed);
}

function CapabilityPreview({ userId, scopes, restricted, trustMode }: { userId: string; scopes: MCPAccessScope[]; restricted: boolean; trustMode: boolean }) {
    const preview = useQuery({
        queryKey: ["mcp-access", userId, "capabilities", [...scopes].sort(), restricted],
        queryFn: ({ signal }) => previewMCPAccess(scopes, restricted, signal),
        enabled: scopes.length > 0,
        staleTime: 60_000,
        retry: false,
    });
    if (!scopes.length) return null;
    if (preview.error) return <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} />;
    if (!preview.data) return <p className="mcp-access-muted">正在核对工具范围…</p>;
    const tools = preview.data.items;
    const names = new Set(tools.map((tool) => tool.name));
    return (
        <div className="mcp-capabilities">
            {trustMode ? (
                <p>清单只表示允许申请的范围。客户端须经你确认后，才能使用相应功能。</p>
            ) : (
                <p>
                    {names.has("canvas_apply_ops") ? "可编辑画布" : names.has("canvas_get_state") ? "可查看画布" : "未授权画布读取"} · {names.has("generate_media") ? "可申请画布生成，需审批" : "不可提交画布生成"}
                </p>
            )}
            <p className="mcp-access-muted">{restricted ? "仅限选中的画布。无法新建画布、搜索全部素材、读取全局项目或助手记忆。" : "工具范围由服务器根据授权设置和网站功能开关确定。"}</p>
            {names.has("ecommerce_project_list") && <p className="mcp-access-muted">电商仅供读取。{names.has("ecommerce_script_read") ? "分镜编辑后自动同步，取消「读取电商」即可停止该授权的访问。" : "当前未开放商品视频。"}</p>}
            <details>
                <summary>
                    查看 {tools.length} 项{trustMode ? "可申请工具" : "可用工具"}
                </summary>
                <ul className="thin-scrollbar">
                    {tools.map((tool) => (
                        <li key={tool.name}>
                            <strong>{tool.name}</strong> · {tool.readOnly ? "读取" : "操作"}
                            <p className="mcp-access-muted">{tool.description}</p>
                        </li>
                    ))}
                </ul>
            </details>
        </div>
    );
}

type AuthorizationValues = MCPAccessTokenInput & { expiresAt: string };
type FormValues = Omit<MCPAccessTokenInput, "allowedIPs"> & { canvasScope: "all" | "selected"; ipRestricted: boolean; ipLines: string; expiry: Dayjs };

export type MCPStatusTone = "active" | "warning" | "processing" | "danger" | "muted";

export function MCPStatusPill({ tone, children }: { tone: MCPStatusTone; children: string }) {
    return <span className={`mcp-status-pill mcp-status-pill--${tone}`}>{children}</span>;
}

function errorText(error: unknown) {
    return error instanceof Error ? error.message : "请求未完成，请重试。";
}
function formatDate(value?: string | null) {
    if (!value) return "未使用";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "时间不可用" : date.toLocaleString(currentLocale(), { dateStyle: "medium", timeStyle: "short" });
}
export function isActiveMCPToken(token: MCPAccessToken) {
    return !token.revokedAt && Date.parse(token.expiresAt) > Date.now();
}
function scopeLabel(scope: MCPAccessScope) {
    return SCOPES[scope]?.label || scope;
}
function scopeSummary(token: MCPAccessToken) {
    return token.scopes.map(scopeLabel).join("、");
}
function splitIPs(value: string) {
    return Array.from(
        new Set(
            value
                .split(/[\n,，;；\s]+/)
                .map((line) => line.trim())
                .filter(Boolean),
        ),
    );
}
function useCurrentSession(userId: string) {
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    return () => mounted.current && useUserStore.getState().user?.id === userId;
}
function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
    return (
        <div className="mcp-access-error" role="alert">
            <span>{errorText(error)}</span>
            {onRetry ? <Button onClick={onRetry}>重试</Button> : null}
        </div>
    );
}

function ScopePills({ scopes, trustMode = false }: { scopes: MCPAccessScope[]; trustMode?: boolean }) {
    return (
        <div className="mcp-scope-pills" aria-label={trustMode ? "可申请的功能" : "已授权功能"}>
            {scopes.map((scope) => (
                <span key={scope} className={`mcp-scope-pill${scope === "generate" ? " is-generate" : ""}`}>
                    {scope === "generate" ? <ShieldCheck aria-hidden className="size-3.5" /> : null}
                    {scopeLabel(scope)}
                </span>
            ))}
        </div>
    );
}

function ScopeNotice({ scopes }: { scopes: MCPAccessScope[] }) {
    const creative = scopes.some((scope) => scope === "drama_write" || scope === "remake_write" || scope === "digital_human_write");
    const notices: string[] = [];
    if (scopes.includes("generate")) notices.push("勾选「生成媒体」会同时勾选读取画布、编辑画布和读取素材。每次画布生成须在「审批中心」的「画布生成」核对内容和费用。");
    if (creative) notices.push("短剧制作、复刻分析与生成、数字人生成还需「生成媒体」权限。请在「审批中心」的「创作与协作」逐次审批。");
    if (scopes.includes("transfer")) notices.push("画布转交须在网站逐次审批。站内包可由持有者领取，完整包包含实际文件。导出后需在网站下载，导入时需在网站选包。");
    if (scopes.includes("bridge_run")) notices.push("每次运行本地任务须经网站审批，设备可能再次要求确认。任务会占用设备资源，可能将媒体传至目标电脑并写入文件。取消任务无法撤销已有结果。");
    if (!notices.length) return null;
    return (
        <div className="mcp-access-note">
            <ShieldCheck aria-hidden className="size-4" />
            <div>
                {notices.map((notice) => (
                    <p key={notice}>{notice}</p>
                ))}
            </div>
        </div>
    );
}

function TokenSummary({ token, showLastUsed = false }: { token: MCPAccessToken; showLastUsed?: boolean }) {
    return (
        <div className="mcp-access-authorization-summary">
            {token.trustMode ? (
                <details className="mcp-access-advanced">
                    <summary>按需确认 · 最多可申请 {token.scopes.length} 项功能</summary>
                    <ScopePills scopes={token.scopes} trustMode />
                </details>
            ) : (
                <>
                    <p className="mcp-access-muted">手动授权 · 使用此授权的客户端可直接使用以下功能，费用等操作仍需审批。</p>
                    <ScopePills scopes={token.scopes} />
                </>
            )}
            <div className="mcp-token-meta-row">
                <span className="mcp-token-meta-item">
                    <Layers aria-hidden className="size-3.5" />
                    {token.canvasIds.length ? `限定 ${token.canvasIds.length} 个画布` : "我的全部画布"}
                </span>
                <span className="mcp-token-meta-item">
                    <Globe aria-hidden className="size-3.5" />
                    {token.allowedIPs.length ? `${token.allowedIPs.length} 条 IP 白名单` : "不限访问 IP"}
                </span>
                <span className="mcp-token-meta-item">
                    <Clock3 aria-hidden className="size-3.5" />
                    到期 {formatDate(token.expiresAt)}
                </span>
                {showLastUsed ? <span className="mcp-token-meta-item">最近使用：{formatDate(token.lastUsedAt)}</span> : null}
            </div>
            {token.needsReinstall ? <p className="mcp-access-muted">旧版密钥已停用；已安装的新客户端凭据继续有效，旧客户端请重新接入。</p> : null}
        </div>
    );
}

function ScopePicker({ scopes, restricted, busy, trustMode }: { scopes: MCPAccessScope[]; restricted: boolean; busy: boolean; trustMode: boolean }) {
    const id = useId();
    const features = useUserStore((state) => state.features);
    const [tab, setTab] = useState(SCOPE_GROUPS[0].label);
    const [review, setReview] = useState(false);
    const activeTab = useRef<HTMLButtonElement>(null);
    const focusOnSwitch = useRef(false);
    const visibleScope = (scope: MCPAccessScope) => {
        if (scopes.includes(scope)) return true;
        return trustMode ? requestableScope(scope, features) : scope !== "ecommerce" || features.ecommerceEnabled;
    };
    const groups = SCOPE_GROUPS.map((group) => {
        const visible = restricted ? canvasOnlyScopes(group.scopes) : group.scopes.filter(visibleScope);
        return { ...group, scopes: visible, selected: visible.filter((scope) => scopes.includes(scope)) };
    }).filter((group) => group.scopes.length > 0);
    const total = groups.reduce((sum, group) => sum + group.scopes.length, 0);
    const current = groups.find((group) => group.label === tab) ?? groups[0];

    useLayoutEffect(() => {
        if (focusOnSwitch.current && !review) {
            activeTab.current?.focus();
            focusOnSwitch.current = false;
        }
    }, [current.label, review]);

    const selectTab = (label: string) => {
        focusOnSwitch.current = review || label !== current.label;
        setTab(label);
        setReview(false);
    };
    const navigateTabs = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
        const last = groups.length - 1;
        let next: number;
        switch (event.key) {
            case "Home":
                next = 0;
                break;
            case "End":
                next = last;
                break;
            case "ArrowLeft":
                next = index === 0 ? last : index - 1;
                break;
            case "ArrowRight":
                next = index === last ? 0 : index + 1;
                break;
            default:
                return;
        }
        event.preventDefault();
        selectTab(groups[next].label);
    };

    const renderScope = (scope: MCPAccessScope) => {
        const { label, description, requires } = SCOPES[scope];
        const missing = scope === "generate" ? [] : (requires?.filter((value) => !scopes.includes(value)) ?? []);
        return (
            <Checkbox value={scope} key={scope} disabled={busy || (missing.length > 0 && !scopes.includes(scope))}>
                <span className="mcp-access-scope-label">{label}</span>
                <span className="mcp-access-scope-description">{description}</span>
                {missing.length > 0 && <span className="mcp-access-scope-requires">请先勾选{missing.map((value) => `「${scopeLabel(value)}」`).join("、")}</span>}
            </Checkbox>
        );
    };
    return (
        <>
            <div className="mcp-access-scope-heading">
                <span>
                    <span className="mcp-access-scope-required" aria-hidden>
                        *
                    </span>
                    {trustMode ? "可申请的功能" : "允许的功能"}
                </span>
                <button type="button" className="mcp-access-scope-total" aria-expanded={review} aria-controls={`${id}-summary`} onClick={() => setReview(!review)}>
                    <span aria-live="polite" aria-atomic="true">
                        已选 {scopes.length} / {total}
                    </span>
                    <span>{review ? "返回分组" : "查看清单"}</span>
                    {review ? <ChevronUp aria-hidden className="size-3.5" /> : <ChevronDown aria-hidden className="size-3.5" />}
                </button>
            </div>
            <div className="mcp-access-scope-summary" id={`${id}-summary`} hidden={!review}>
                {review &&
                    (scopes.length ? (
                        groups.map(
                            ({ label, selected, icon: Icon }) =>
                                selected.length > 0 && (
                                    <button key={label} type="button" onClick={() => selectTab(label)}>
                                        <Icon aria-hidden className="size-3.5" />
                                        <strong>{label}</strong>
                                        <span>{selected.map(scopeLabel).join("、")}</span>
                                        <ChevronRight aria-hidden className="size-3.5" />
                                    </button>
                                ),
                        )
                    ) : (
                        <p className="mcp-access-scope-hint">尚未勾选功能</p>
                    ))}
            </div>
            <div className="mcp-access-scope-tabs" role="tablist" aria-label="功能分组" hidden={review}>
                {groups.map(({ label, selected }, index) => (
                    <button
                        key={label}
                        type="button"
                        ref={label === current.label ? activeTab : undefined}
                        role="tab"
                        id={`${id}-tab-${index}`}
                        aria-label={`${label}，已选 ${selected.length} 项`}
                        aria-selected={label === current.label}
                        aria-controls={`${id}-panel-${index}`}
                        tabIndex={label === current.label ? 0 : -1}
                        onKeyDown={(event) => navigateTabs(event, index)}
                        onClick={() => selectTab(label)}
                    >
                        {label}
                        <span className="mcp-tab-badge mcp-access-scope-count" aria-hidden>
                            {selected.length}
                        </span>
                    </button>
                ))}
            </div>
            {/* Checkbox.Group 只保留已注册的值。切换标签时隐藏面板，保留其他组的勾选项。 */}
            {groups.map(({ label, scopes: items }, index) => (
                <div key={label} role="tabpanel" id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} hidden={review || label !== current.label}>
                    <div className="mcp-access-scope-grid">{items.map(renderScope)}</div>
                </div>
            ))}
            <p className="mcp-access-scope-hint">{restricted ? "指定画布时，专项创作、转交、设备、账户和电商权限不可用。切回全部画布后需重新勾选。" : "取消某项权限时，也会取消依赖它的权限。"}</p>
            {(scopes.includes("remake_read") || scopes.includes("digital_human_read")) && !scopes.includes("resources") && <p className="mcp-access-scope-hint">读写含素材的复刻或数字人记录还需勾选「读取素材」。</p>}
        </>
    );
}

function AuthorizationForm({
    userId,
    token,
    busy,
    submitLabel,
    onSubmit,
    onChange,
    onCancel,
}: {
    userId: string;
    token?: MCPAccessToken;
    busy: boolean;
    submitLabel: string;
    onSubmit: (values: AuthorizationValues) => Promise<void>;
    onChange?: () => void;
    onCancel?: () => void;
}) {
    const [form] = Form.useForm<FormValues>();
    const features = useUserStore((state) => state.features);
    const [trustMode, setTrustMode] = useState(token ? token.trustMode === true : true);
    const fixedEditor = !!token && !trustMode;
    const [advancedOpen, setAdvancedOpen] = useState(false);
    // 申请上限和直接授予的权限分别保存。切换模式时不能将全部上限当成固定授权。
    const [initialScopes] = useState(() => (token ? (token.canvasIds.length ? canvasOnlyScopes(token.scopes) : token.scopes) : SCOPE_GROUPS.flatMap((group) => group.scopes).filter((scope) => requestableScope(scope, features))));
    const drafts = useRef({ confirm: initialScopes, manual: DEFAULT_SCOPES });
    const [search, setSearch] = useState("");
    const [searchTerm, setSearchTerm] = useState("");
    const [selectedLabels, setSelectedLabels] = useState<Array<{ value: string; label: string }>>((token?.canvasIds || []).map((id) => ({ value: id, label: id })));
    const scopes: MCPAccessScope[] = Form.useWatch("scopes", form) ?? [];
    const canvasScope = Form.useWatch("canvasScope", form) ?? (token?.canvasIds.length ? "selected" : "all");
    const ipRestricted = Form.useWatch("ipRestricted", form);
    const canvases = useQuery({
        queryKey: ["mcp-access", userId, "canvases", searchTerm],
        queryFn: ({ signal }) => listRemoteCanvasProjectsPage({ page: 1, pageSize: 50, query: searchTerm, signal }),
        enabled: canvasScope === "selected",
        retry: false,
    });
    const network = useQuery({ queryKey: ["mcp-access", userId, "network"], queryFn: ({ signal }) => getMCPAccessNetwork(signal), enabled: Boolean(ipRestricted), retry: false, staleTime: 30_000 });
    const canvasOptions = useMemo(
        () => Array.from(new Map([...selectedLabels, ...(canvases.data?.projects || []).map((canvas) => ({ value: canvas.id, label: canvas.title || canvas.id }))].map((option) => [option.value, option])).values()),
        [canvases.data, selectedLabels],
    );
    useEffect(() => {
        const timer = window.setTimeout(() => setSearchTerm(search), 250);
        return () => window.clearTimeout(timer);
    }, [search]);
    const settings = (
        <>
            {!token && (
                <Form.Item label="连接授权方式">
                    <Radio.Group
                        value={trustMode ? "confirm" : "manual"}
                        onChange={({ target }) => {
                            drafts.current[trustMode ? "confirm" : "manual"] = scopes;
                            const next = target.value === "confirm";
                            form.setFieldValue("scopes", [...(next ? drafts.current.confirm : drafts.current.manual)]);
                            setTrustMode(next);
                            onChange?.();
                        }}
                        options={[
                            { value: "confirm", label: "按需确认" },
                            { value: "manual", label: "手动授权" },
                        ]}
                    />
                </Form.Item>
            )}
            {trustMode && <p className="mcp-access-trust-limit">勾选的功能仅作为申请上限。每次安装单独确认，未勾选的功能无法申请。</p>}
            <Form.Item name="scopes" rules={[{ required: true, type: "array", min: 1, message: "至少选择一项功能。" }]} getValueFromEvent={(values: MCPAccessScope[]) => changeScopes(values, scopes)}>
                <Checkbox.Group className="mcp-access-scopes" aria-label={trustMode ? "可申请的功能" : "允许的功能"}>
                    <ScopePicker key={canvasScope} scopes={scopes} trustMode={trustMode} restricted={canvasScope === "selected"} busy={busy} />
                </Checkbox.Group>
            </Form.Item>
            <ScopeNotice scopes={scopes} />
            {(fixedEditor || advancedOpen) && <CapabilityPreview userId={userId} scopes={scopes} restricted={canvasScope === "selected"} trustMode={trustMode} />}
            <div className="mcp-access-ip-setting">
                <div className="mcp-access-inline-setting">
                    <div>
                        <label htmlFor="mcp-ip-restricted">限制访问 IP</label>
                        <p className="mcp-access-muted">只允许指定 IP 或网段使用此授权。</p>
                    </div>
                    <Form.Item name="ipRestricted" valuePropName="checked" noStyle>
                        <Switch id="mcp-ip-restricted" aria-label="限制访问 IP" />
                    </Form.Item>
                </div>
                {ipRestricted ? (
                    <div className="mcp-access-ip-fields">
                        <Form.Item
                            name="ipLines"
                            label="IP 白名单"
                            extra="每行一个 IPv4、IPv6 或 CIDR 网段。请填写 Agent 所在设备的出口 IP。"
                            rules={[{ validator: (_, value: string) => (splitIPs(value || "").length ? Promise.resolve() : Promise.reject(new Error("至少填写一个 IP 或网段，或关闭 IP 限制。"))) }]}
                        >
                            <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} placeholder={"203.0.113.8\n2001:db8::/64"} spellCheck={false} />
                        </Form.Item>
                        <div className="mcp-access-network-hint">
                            {network.data?.recognized && network.data.visitorIP ? (
                                <>
                                    <span className="mcp-access-muted">当前访问 IP：{network.data.visitorIP}</span>
                                    <Button
                                        size="small"
                                        onClick={() => {
                                            form.setFieldValue("ipLines", splitIPs(`${form.getFieldValue("ipLines") || ""}\n${network.data.visitorIP}`).join("\n"));
                                            onChange?.();
                                        }}
                                    >
                                        添加当前 IP
                                    </Button>
                                </>
                            ) : (
                                <span className="mcp-access-muted">{network.isFetching ? "正在识别当前访问 IP…" : "当前网络未提供可信访问 IP，请手动填写。"}</span>
                            )}
                            {network.error ? (
                                <Button size="small" onClick={() => void network.refetch()}>
                                    重新识别
                                </Button>
                            ) : null}
                        </div>
                    </div>
                ) : null}
            </div>
        </>
    );
    return (
        <Form<FormValues>
            form={form}
            layout="vertical"
            disabled={busy}
            className="mcp-access-authorization-form"
            initialValues={{
                name: token?.name || "我的 Agent",
                scopes: [...initialScopes],
                canvasScope: token?.canvasIds.length ? "selected" : "all",
                canvasIds: token?.canvasIds || [],
                expiresInDays: 30,
                expiry: token ? dayjs(token.expiresAt) : undefined,
                ipRestricted: Boolean(token?.allowedIPs.length),
                ipLines: token?.allowedIPs.join("\n") || "",
            }}
            onValuesChange={onChange}
            onFinishFailed={({ errorFields }) => {
                if (errorFields.some(({ name }) => name[0] === "scopes" || name[0] === "ipLines")) setAdvancedOpen(true);
            }}
            scrollToFirstError={{ focus: true }}
            onFinish={(values) =>
                void onSubmit({
                    name: values.name.trim(),
                    trustMode,
                    scopes: values.scopes,
                    canvasIds: values.canvasScope === "selected" ? values.canvasIds : [],
                    allowedIPs: values.ipRestricted ? splitIPs(values.ipLines) : [],
                    expiresInDays: values.expiresInDays,
                    expiresAt: token ? values.expiry.toISOString() : dayjs().add(values.expiresInDays, "day").toISOString(),
                })
            }
        >
            <div className="mcp-access-form-grid">
                <Form.Item
                    name="name"
                    label="授权备注"
                    rules={[
                        { required: true, whitespace: true, message: "请输入便于识别的备注。" },
                        { max: 80, message: "备注最多 80 个字符。" },
                    ]}
                >
                    <Input maxLength={80} placeholder="例如：我的创作 Agent" autoComplete="off" />
                </Form.Item>
                {token ? (
                    <Form.Item
                        name="expiry"
                        label="到期时间"
                        rules={[
                            { required: true, message: "请选择到期时间。" },
                            { validator: (_, value: Dayjs | undefined) => (value?.isValid() && value.isAfter(dayjs()) && !value.isAfter(dayjs().add(365, "day")) ? Promise.resolve() : Promise.reject(new Error("到期时间须晚于现在且不超过 365 天。"))) },
                        ]}
                    >
                        <DatePicker showTime format="YYYY-MM-DD HH:mm" className="mcp-access-full-width" />
                    </Form.Item>
                ) : (
                    <Form.Item name="expiresInDays" label="授权有效期" rules={[{ required: true }]}>
                        <Select options={[7, 30, 90, 365].map((days) => ({ value: days, label: `${days} 天` }))} />
                    </Form.Item>
                )}
            </div>
            <Form.Item name="canvasScope" label="画布范围">
                <Radio.Group
                    onChange={({ target }) => {
                        if (target.value === "selected") {
                            drafts.current.confirm = canvasOnlyScopes(drafts.current.confirm);
                            drafts.current.manual = canvasOnlyScopes(drafts.current.manual);
                            form.setFieldValue("scopes", canvasOnlyScopes(scopes));
                        }
                    }}
                    options={[
                        { value: "all", label: "我的全部画布" },
                        { value: "selected", label: "指定画布" },
                    ]}
                />
            </Form.Item>
            {canvasScope === "selected" ? (
                <>
                    <Form.Item name="canvasIds" label="选择画布" rules={[{ required: true, type: "array", min: 1, message: "请选择至少一个画布。" }]}>
                        <Select
                            mode="multiple"
                            showSearch
                            filterOption={false}
                            onSearch={setSearch}
                            loading={canvases.isFetching}
                            options={canvasOptions}
                            placeholder="按画布名称搜索"
                            onChange={(ids: string[]) => setSelectedLabels(canvasOptions.filter((option) => ids.includes(option.value)))}
                            notFoundContent={canvases.isFetching ? "正在读取画布…" : "没有匹配的画布"}
                        />
                    </Form.Item>
                    {canvases.error ? <ErrorNotice error={canvases.error} onRetry={() => void canvases.refetch()} /> : null}
                    {canvases.data?.hasMore ? <p className="mcp-access-muted">当前显示前 50 个结果，可输入名称缩小范围。</p> : null}
                </>
            ) : null}
            {fixedEditor ? (
                settings
            ) : (
                <>
                    <div className="mcp-access-note">
                        <ShieldCheck aria-hidden className="size-4" />
                        <p>{trustMode ? "按需确认。客户端首次连接或申请新功能时，由你在本站决定是否允许。生成费用和素材使用权仍需单独确认。" : "手动授权。完成安装后，客户端可直接使用你勾选的功能。涉及费用和素材使用权的操作仍需确认。"}</p>
                    </div>
                    <details className="mcp-access-advanced mcp-access-trust-settings" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
                        <summary>高级设置</summary>
                        {settings}
                    </details>
                </>
            )}
            <div className="mcp-access-actions" style={{ marginTop: "var(--space-4)" }}>
                {onCancel ? <Button onClick={onCancel}>取消</Button> : null}
                <Button type="primary" htmlType="submit" loading={busy}>
                    {submitLabel}
                </Button>
            </div>
        </Form>
    );
}

function TokenEditor({ userId, token, trigger, onClose, onSaved }: { userId: string; token: MCPAccessToken; trigger: HTMLElement | null; onClose: () => void; onSaved: (token: MCPAccessToken) => void }) {
    const returnFocus = useRef(trigger);
    useEffect(
        () => () => {
            const target = returnFocus.current;
            requestAnimationFrame(() => {
                if (target?.isConnected) target.focus();
            });
        },
        [],
    );
    const [currentToken, setCurrentToken] = useState(token);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>();
    const current = useCurrentSession(userId);
    const queryClient = useQueryClient();
    const guard = useRef(false);
    const conflict = error instanceof ApiError && (error.status === 409 || error.reason === "mcp_token_revision_conflict");
    const save = async (values: AuthorizationValues) => {
        if (guard.current) return;
        guard.current = true;
        setBusy(true);
        setError(undefined);
        try {
            const input: MCPAccessTokenUpdateInput = { name: values.name, scopes: values.scopes, canvasIds: values.canvasIds, allowedIPs: values.allowedIPs, expiresAt: values.expiresAt, expectedRevision: currentToken.revision };
            const updated = await updateMCPAccessToken(currentToken.id, input);
            if (!current()) return;
            void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "tokens"] });
            void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "operations"] });
            void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "trust"] });
            onSaved(updated);
            onClose();
        } catch (failure) {
            if (current()) setError(failure);
        } finally {
            guard.current = false;
            if (current()) setBusy(false);
        }
    };
    return (
        <AppDrawer
            open
            title="编辑授权"
            width={620}
            onClose={() => {
                if (!busy) onClose();
            }}
            maskClosable={!busy}
            keyboard={!busy}
            className="mcp-access-drawer"
        >
            <div className="mcp-access-stack">
                <p className="mcp-access-muted">{currentToken.trustMode ? "保存后，使用这份授权的客户端需要重新确认连接和功能范围，旧安装提示词会失效。" : "此授权采用手动授权。修改会立即影响所有使用此授权的客户端，旧安装提示词会失效。"}</p>
                {error ? <ErrorNotice error={error} /> : null}
                {conflict ? (
                    <div className="mcp-access-stack">
                        <p className="mcp-access-muted">此授权已被其他操作修改。请重新载入最新设置后再编辑。</p>
                        <Button
                            disabled={busy}
                            onClick={async () => {
                                setBusy(true);
                                try {
                                    const result = await listMCPAccessTokens();
                                    const latest = result.items.find((item) => item.id === token.id);
                                    if (!current()) return;
                                    if (!latest || latest.revokedAt) throw new Error("此授权已被撤销或移除，请关闭后刷新列表。");
                                    setCurrentToken(latest);
                                    setError(undefined);
                                } catch (failure) {
                                    if (current()) setError(failure);
                                } finally {
                                    if (current()) setBusy(false);
                                }
                            }}
                        >
                            重新载入授权
                        </Button>
                    </div>
                ) : null}
                <AuthorizationForm key={currentToken.revision} userId={userId} token={currentToken} busy={busy || conflict} submitLabel="保存授权" onSubmit={save} onCancel={onClose} />
            </div>
        </AppDrawer>
    );
}

export function QuickConnect({ userId, modeSwitcher }: { userId: string; modeSwitcher?: ReactNode }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const current = useCurrentSession(userId);
    const tokens = useQuery({ queryKey: ["mcp-access", userId, "tokens"], queryFn: ({ signal }) => listMCPAccessTokens(signal), retry: false });
    const [selection, setSelection] = useState("new");
    const editTrigger = useRef<HTMLElement | null>(null);
    const [editing, setEditing] = useState<MCPAccessToken>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>();
    const [pollError, setPollError] = useState<unknown>();
    const [installation, setInstallation] = useState<MCPInstallationCreated>();
    const [installationRevision, setInstallationRevision] = useState<number>();
    const [copied, setCopied] = useState(false);
    const [pollVersion, setPollVersion] = useState(0);
    const endpoint = new URL("/api/mcp", window.location.origin).href;
    const hostname = window.location.hostname;
    const localAddress = hostname === "localhost" || hostname === "[::1]" || /^127\./.test(hostname);
    const initialized = useRef(false);
    const guard = useRef(false);
    const generation = useRef(0);
    const activeTokens = tokens.data?.items.filter(isActiveMCPToken) ?? [];
    const preferredId = (activeTokens.find((token) => token.trustMode) ?? activeTokens[0])?.id;
    const selected = activeTokens.find((token) => token.id === selection);
    const clearInstallation = () => {
        generation.current += 1;
        setInstallation(undefined);
        setInstallationRevision(undefined);
        setPollError(undefined);
        setCopied(false);
    };
    useEffect(() => {
        if (initialized.current || !tokens.data) return;
        initialized.current = true;
        if (preferredId) setSelection(preferredId);
    }, [tokens.data, preferredId]);
    useEffect(() => {
        if (tokens.data && selection !== "new" && !selected) setSelection("new");
        if (!installation || !tokens.data) return;
        const token = tokens.data.items.find((item) => item.id === installation.tokenId);
        if (!token || !isActiveMCPToken(token) || token.revision !== installationRevision) {
            generation.current += 1;
            setInstallation(undefined);
            setInstallationRevision(undefined);
            setCopied(false);
            setPollError(undefined);
            setError(new Error("授权已修改、撤销或过期，请确认设置后重新生成安装提示词。"));
        }
    }, [tokens.data, selection, selected, installation?.tokenId, installationRevision]);
    useEffect(() => {
        if (!installation || !["pending", "awaiting_trust", "claimed"].includes(installation.status)) return;
        const controller = new AbortController();
        let timer: number | undefined;
        const id = installation.id;
        const version = generation.current;
        const expiryTimer =
            installation.status === "pending"
                ? window.setTimeout(
                      () => {
                          setInstallation((previous) => (previous?.id === id ? { ...previous, prompt: "" } : previous));
                      },
                      Math.max(0, Date.parse(installation.expiresAt) - Date.now()),
                  )
                : undefined;
        const poll = async () => {
            try {
                const state = await getMCPInstallation(id, controller.signal);
                if (controller.signal.aborted || generation.current !== version || useUserStore.getState().user?.id !== userId) return;
                if (state.id !== id || state.tokenId !== installation.tokenId) throw new Error("安装回执与当前授权不一致，请重新核对。");
                setPollError(undefined);
                setInstallation((previous) => (previous?.id === id ? { ...previous, ...state, prompt: state.status === "pending" ? previous.prompt : "" } : previous));
                if (state.status !== installation.status && state.status !== "pending") void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "trust"] });
                if (["pending", "awaiting_trust", "claimed"].includes(state.status)) timer = window.setTimeout(() => void poll(), 3000);
                else if (state.status === "connected") void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "tokens"] });
            } catch (failure) {
                if (!controller.signal.aborted && generation.current === version && useUserStore.getState().user?.id === userId) {
                    setPollError(failure);
                    if (Date.parse(installation.expiresAt) <= Date.now()) setInstallation((previous) => (previous?.id === id ? { ...previous, prompt: "" } : previous));
                    timer = window.setTimeout(() => void poll(), 5000);
                }
            }
        };
        void poll();
        return () => {
            controller.abort();
            if (timer) window.clearTimeout(timer);
            if (expiryTimer !== undefined) window.clearTimeout(expiryTimer);
        };
    }, [installation?.id, installation?.status, pollVersion, userId, queryClient]);
    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 2000);
        return () => window.clearTimeout(timer);
    }, [copied]);
    const prepare = async (values?: AuthorizationValues) => {
        if (guard.current) return;
        guard.current = true;
        clearInstallation();
        const version = generation.current;
        setBusy(true);
        setError(undefined);
        try {
            const url = new URL(endpoint.trim());
            if (url.protocol !== "https:" && !(url.protocol === "http:" && localAddress)) throw new Error("外部接入需要 HTTPS。请用可访问的 HTTPS 地址打开本站，再生成安装提示词。");
            let token = selected;
            if (selection === "new" && values) {
                token = (await createMCPAccessToken({ name: values.name, trustMode: values.trustMode, scopes: values.scopes, canvasIds: values.canvasIds, allowedIPs: values.allowedIPs, expiresInDays: values.expiresInDays })).accessToken;
                if (values.trustMode && !token.trustMode) throw new Error("服务器未确认按需授权，已停止安装。请检查服务器版本和已创建的授权。");
                if (!current() || generation.current !== version) return;
                const createdToken = token;
                queryClient.setQueryData<{ items: MCPAccessToken[] }>(["mcp-access", userId, "tokens"], (previous) => ({ items: [createdToken, ...(previous?.items || []).filter((item) => item.id !== createdToken.id)] }));
                setSelection(token.id);
            }
            if (!token || !isActiveMCPToken(token)) throw new Error("请选择有效的授权，或新建授权后继续。");
            const result = await createMCPInstallation({ tokenId: token.id, expectedRevision: token.revision, endpoint: url.href });
            if (!current() || generation.current !== version) return;
            setInstallationRevision(token.revision);
            setInstallation(result);
        } catch (failure) {
            if (current() && generation.current === version) {
                setError(failure);
                void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "tokens"] });
            }
        } finally {
            guard.current = false;
            if (current()) setBusy(false);
        }
    };
    const copyPrompt = async () => {
        if (installation?.status !== "pending" || !installation.prompt || Date.parse(installation.expiresAt) <= Date.now()) return;
        const version = generation.current;
        try {
            await navigator.clipboard.writeText(installation.prompt);
            if (current() && generation.current === version) setCopied(true);
        } catch {
            if (current()) message.error("复制失败，请选中下方提示词手动复制。");
        }
    };
    const status = installation?.status;
    const statusLabel = {
        pending: "等待 Agent 安装",
        awaiting_trust: "等待本人确认",
        claimed: "已领取，等待连接验证",
        connected: "已验证连接",
        rejected: "已拒绝连接",
        expired: "安装提示词已过期",
        invalidated: "安装提示词已失效",
    }[status ?? "pending"];
    const statusTag = {
        pending: "待安装",
        awaiting_trust: "待确认",
        claimed: "已领取",
        connected: "已连接",
        rejected: "已拒绝",
        expired: "已过期",
        invalidated: "已失效",
    }[status ?? "pending"];
    const statusTone: MCPStatusTone = status === "connected" ? "active" : status === "claimed" ? "processing" : status === "expired" || status === "invalidated" || status === "rejected" ? "danger" : "warning";
    const step1Done = Boolean(installation);
    const step2Done = status === "claimed" || status === "connected" || status === "awaiting_trust" || status === "rejected";
    const step3Done = status === "connected";
    return (
        <div className="mcp-access-stack">
            <div className="mcp-inline-flow">
                <div className="mcp-inline-flow-main">
                    {modeSwitcher}
                    <ol className="mcp-access-steps" aria-label="接入流程">
                        <li aria-current={!step1Done ? "step" : undefined} data-done={step1Done ? "true" : undefined}>
                            <span>{step1Done ? <Check aria-hidden className="size-3" /> : "1"}</span>
                            <strong>配置授权范围</strong>
                        </li>
                        <li aria-current={step1Done && !step2Done ? "step" : undefined} data-done={step2Done ? "true" : undefined}>
                            <span>{step2Done ? <Check aria-hidden className="size-3" /> : "2"}</span>
                            <strong>复制安装提示词</strong>
                        </li>
                        <li aria-current={step2Done && !step3Done ? "step" : undefined} data-done={step3Done ? "true" : undefined}>
                            <span>{step3Done ? <Check aria-hidden className="size-3" /> : "3"}</span>
                            <strong>验证远程连接</strong>
                        </li>
                    </ol>
                </div>
                <span className="mcp-inline-clients">兼容 Codex · Claude Code · Antigravity · DeepSeek</span>
            </div>

            {tokens.isPending ? (
                <Skeleton active={false} paragraph={{ rows: 4 }} />
            ) : tokens.error ? (
                <ErrorNotice error={tokens.error} onRetry={() => void tokens.refetch()} />
            ) : (
                <div className="mcp-connect-workbench">
                    <section className="mcp-access-setup-card" aria-label="授权配置">
                        <div className="mcp-card-heading">
                            <h3>1. 远程接入授权</h3>
                            {selection !== "new" ? (
                                <Button
                                    size="small"
                                    icon={<Plus aria-hidden className="size-3.5" />}
                                    disabled={busy}
                                    onClick={() => {
                                        clearInstallation();
                                        setSelection("new");
                                        setError(undefined);
                                    }}
                                >
                                    新建授权
                                </Button>
                            ) : preferredId ? (
                                <Button
                                    size="small"
                                    disabled={busy}
                                    onClick={() => {
                                        clearInstallation();
                                        setSelection(preferredId);
                                        setError(undefined);
                                    }}
                                >
                                    使用已有授权
                                </Button>
                            ) : null}
                        </div>

                        {activeTokens.length > 0 && (
                            <div className="mcp-access-setup-selection">
                                <label htmlFor="mcp-install-token">使用的授权</label>
                                <Select
                                    id="mcp-install-token"
                                    disabled={busy}
                                    value={selection}
                                    showSearch
                                    optionLabelProp="title"
                                    optionFilterProp="searchText"
                                    onChange={(value) => {
                                        clearInstallation();
                                        setSelection(value);
                                        setError(undefined);
                                    }}
                                    options={[
                                        { value: "new", label: "新建授权", title: "新建授权", searchText: "新建授权" },
                                        ...activeTokens.map((token) => ({
                                            value: token.id,
                                            title: `${token.name} · ${token.tokenPrefix}…`,
                                            label: (
                                                <div className="mcp-access-token-option">
                                                    <strong>
                                                        {token.name} · {token.tokenPrefix}…
                                                    </strong>
                                                    <span>{token.trustMode ? `按需确认 · 最多可申请 ${token.scopes.length} 项功能` : `手动授权 · ${scopeSummary(token)}`}</span>
                                                </div>
                                            ),
                                            searchText: `${token.name} ${token.tokenPrefix} ${scopeSummary(token)}`,
                                        })),
                                    ]}
                                />
                            </div>
                        )}

                        {selected ? (
                            <div className="mcp-access-selected-token">
                                <div className="mcp-access-stack" style={{ gap: "var(--space-2)" }}>
                                    <div className="mcp-access-row-title">
                                        <strong>{selected.name}</strong>
                                        <MCPStatusPill tone="active">有效</MCPStatusPill>
                                        <code className="mcp-token-prefix">{selected.tokenPrefix}…</code>
                                    </div>
                                    <TokenSummary token={selected} />
                                    {selected.trustMode ? <p className="mcp-access-muted">每次安装都需确认。客户端只能申请上限内的功能，不能沿用其他客户端的信任。</p> : <ScopeNotice scopes={selected.scopes} />}
                                </div>
                                <Button
                                    disabled={busy}
                                    icon={<Pencil aria-hidden className="size-4" />}
                                    onClick={(event) => {
                                        editTrigger.current = event.currentTarget;
                                        clearInstallation();
                                        setEditing(selected);
                                    }}
                                >
                                    编辑授权
                                </Button>
                            </div>
                        ) : null}

                        {selection === "new" ? (
                            <>
                                {localAddress ? <p className="mcp-access-note">当前使用本机地址。在另一台设备接入时，请用可访问的 HTTPS 地址打开本站再生成。</p> : null}
                                <AuthorizationForm
                                    userId={userId}
                                    busy={busy}
                                    submitLabel="生成安装提示词"
                                    onSubmit={prepare}
                                    onChange={() => {
                                        clearInstallation();
                                        setError(undefined);
                                    }}
                                />
                            </>
                        ) : (
                            <div className="mcp-setup-footer">
                                {localAddress ? <p className="mcp-setup-footer-hint">当前使用本机地址。在另一台设备接入时，请用可访问的 HTTPS 地址打开本站再生成。</p> : null}
                                <Button type={installation?.prompt ? "default" : "primary"} loading={busy} disabled={!selected || !isActiveMCPToken(selected)} onClick={() => void prepare()}>
                                    {installation ? "重新生成安装提示词" : "生成安装提示词"}
                                </Button>
                            </div>
                        )}
                        {error ? <ErrorNotice error={error} /> : null}
                    </section>

                    <div className="mcp-access-dock">
                        {installation ? (
                            <section className={`mcp-access-installation${status === "connected" ? " is-connected" : ""}`} aria-labelledby="mcp-install-status">
                                <div className="mcp-access-installation-header">
                                    <div>
                                        <div className="mcp-access-row-title">
                                            <h3 id="mcp-install-status" className={status === "connected" ? "mcp-access-connected" : undefined}>
                                                {status === "connected" ? <Check aria-hidden className="size-4" /> : null}
                                                {statusLabel}
                                            </h3>
                                            <MCPStatusPill tone={statusTone}>{statusTag}</MCPStatusPill>
                                        </div>
                                        <p className="mcp-access-muted" style={{ marginTop: "var(--space-1)" }} role="status">
                                            {status === "connected" && `${installation.clientName || "Agent"} 已成功调用 MCP · ${formatDate(installation.connectedAt)}`}
                                            {status === "awaiting_trust" && `${installation.clientName || "客户端"} 已领取资料。请确认这是你刚发起的安装，再决定是否信任该客户端。`}
                                            {status === "claimed" && "Agent 已领取安装资料，完成配置并实际调用 MCP 后才会显示连接成功。"}
                                            {status === "rejected" && "本次安装未获允许。请确认客户端来源，再决定是否重新安装。"}
                                            {(status === "expired" || status === "invalidated") && "请重新生成提示词后发送给 Agent。"}
                                            {status === "pending" && `将下方完整提示词粘贴到 Agent 对话中 · 到期 ${formatDate(installation.expiresAt)}`}
                                        </p>
                                        {status === "awaiting_trust" && (
                                            <Link className="mcp-access-trust-link" to={installation.accessRequestId ? `/mcp?tab=tokens&accessRequest=${encodeURIComponent(installation.accessRequestId)}` : "/mcp?tab=tokens"}>
                                                查看连接请求
                                            </Link>
                                        )}
                                    </div>
                                    {installation.prompt ? (
                                        <Button type="primary" icon={copied ? <Check aria-hidden className="size-4" /> : <Copy aria-hidden className="size-4" />} onClick={() => void copyPrompt()}>
                                            {copied ? "已复制" : "复制安装提示词"}
                                        </Button>
                                    ) : null}
                                </div>
                                {installation.prompt ? (
                                    <>
                                        <Input.TextArea className="mcp-access-install-prompt" value={installation.prompt} readOnly autoSize={{ minRows: 9, maxRows: 16 }} aria-label="安装提示词" spellCheck={false} />
                                        <p className="mcp-access-muted">提示词包含 15 分钟有效的一次性安装凭据，只发给你信任的 Agent。</p>
                                        <details className="mcp-access-advanced">
                                            <summary>安装指南与校验信息</summary>
                                            <dl className="mcp-access-facts">
                                                <div>
                                                    <dt>安装指南</dt>
                                                    <dd>
                                                        <a href={installation.guideURL} target="_blank" rel="noreferrer">
                                                            打开安装指南
                                                        </a>
                                                    </dd>
                                                </div>
                                                <div>
                                                    <dt>SHA-256</dt>
                                                    <dd>
                                                        <code>{installation.guideSHA256}</code>
                                                    </dd>
                                                </div>
                                            </dl>
                                        </details>
                                    </>
                                ) : null}
                                {pollError ? <ErrorNotice error={new Error(`暂时无法验证连接：${errorText(pollError)}`)} onRetry={() => setPollVersion((value) => value + 1)} /> : null}
                            </section>
                        ) : (
                            <aside className="mcp-access-dock-placeholder" aria-label="接入说明">
                                <div className="mcp-card-heading">
                                    <h3>2. 发送安装提示词</h3>
                                    <MCPStatusPill tone="muted">15 分钟有效</MCPStatusPill>
                                </div>
                                <p className="mcp-access-muted">将生成的安装提示词粘贴到你信任的外部 Agent 对话框。</p>
                                <ul className="mcp-dock-guide-list">
                                    <li>
                                        <Terminal aria-hidden className="size-4" />
                                        <div>
                                            <strong>免手写本地配置</strong>
                                            Agent 会核对安装指南，自动配置远程连接。无需安装本地连接器。
                                        </div>
                                    </li>
                                    <li>
                                        <Sparkles aria-hidden className="size-4" />
                                        <div>
                                            <strong>实时连接回执</strong>
                                            如有连接请求，请先回到本站确认。Agent 首次调用成功后显示「已验证连接」。
                                        </div>
                                    </li>
                                    <li>
                                        <ShieldCheck aria-hidden className="size-4" />
                                        <div>
                                            <strong>独立权限与费用把关</strong>
                                            可在「已信任连接」查看和撤销客户端。涉及积分的生成任务仍需你到「审批中心」确认。
                                        </div>
                                    </li>
                                </ul>
                            </aside>
                        )}
                    </div>
                </div>
            )}

            {editing ? (
                <TokenEditor
                    key={editing.id}
                    userId={userId}
                    token={editing}
                    trigger={editTrigger.current}
                    onClose={() => setEditing(undefined)}
                    onSaved={() => {
                        clearInstallation();
                        message.success("授权已更新。");
                    }}
                />
            ) : null}
        </div>
    );
}

export function TokenManager({ userId, onConnect }: { userId: string; onConnect: () => void }) {
    const editTrigger = useRef<HTMLElement | null>(null);
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const current = useCurrentSession(userId);
    const tokens = useQuery({ queryKey: ["mcp-access", userId, "tokens"], queryFn: ({ signal }) => listMCPAccessTokens(signal), retry: false });
    const [editing, setEditing] = useState<MCPAccessToken>();
    const [revokeId, setRevokeId] = useState<string>();
    const guard = useRef(false);
    const revoke = async (token: MCPAccessToken) => {
        if (guard.current) return;
        guard.current = true;
        setRevokeId(token.id);
        try {
            await revokeMCPAccessToken(token.id);
            if (current()) {
                message.success(`已撤销「${token.name}」`);
                void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "tokens"] });
                void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "operations"] });
                void queryClient.invalidateQueries({ queryKey: ["mcp-access", userId, "trust"] });
            }
        } catch (failure) {
            if (current()) message.error(errorText(failure));
        } finally {
            guard.current = false;
            if (current()) setRevokeId(undefined);
        }
    };
    return (
        <div className="mcp-access-stack">
            <div className="mcp-access-section-header">
                <div>
                    <h3>接入授权</h3>
                    <p>每份授权可以用于多个客户端。修改或撤销授权会影响所有使用它的客户端。</p>
                </div>
                <Button type="primary" icon={<Plus aria-hidden className="size-4" />} onClick={onConnect}>
                    接入 Agent
                </Button>
            </div>
            {tokens.isPending ? (
                <Skeleton active={false} paragraph={{ rows: 3 }} />
            ) : tokens.error ? (
                <ErrorNotice error={tokens.error} onRetry={() => void tokens.refetch()} />
            ) : !tokens.data?.items.length ? (
                <EmptyState
                    icon={KeyRound}
                    title="还没有接入授权"
                    description="在「快速接入」中生成安装提示词，连接你的外部 Agent。"
                    action={
                        <Button type="primary" onClick={onConnect}>
                            快速接入
                        </Button>
                    }
                />
            ) : (
                <ul className="mcp-access-list">
                    {tokens.data.items.map((token) => {
                        const active = isActiveMCPToken(token);
                        const statusTone: MCPStatusTone = token.revokedAt ? "danger" : active ? "active" : "warning";
                        const statusText = token.revokedAt ? "已撤销" : active ? "有效" : "已过期";
                        return (
                            <li key={token.id} className={`mcp-access-token-row${!active ? " is-inactive" : ""}`}>
                                <div className="mcp-access-token-main">
                                    <div className="mcp-access-row-title">
                                        <strong className="mcp-token-name">{token.name}</strong>
                                        <MCPStatusPill tone={statusTone}>{statusText}</MCPStatusPill>
                                        <code className="mcp-token-prefix">{token.tokenPrefix}…</code>
                                    </div>
                                    <TokenSummary token={token} showLastUsed />
                                </div>
                                {!token.revokedAt ? (
                                    <div className="mcp-access-token-actions">
                                        <Button
                                            icon={<Pencil aria-hidden className="size-4" />}
                                            disabled={Boolean(revokeId)}
                                            onClick={(event) => {
                                                editTrigger.current = event.currentTarget;
                                                setEditing(token);
                                            }}
                                        >
                                            编辑
                                        </Button>
                                        <Popconfirm title={`撤销「${token.name}」？`} description="已安装的 Agent 与尚未使用的安装提示词都将失效。" okText="撤销授权" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => revoke(token)}>
                                            <Button danger disabled={Boolean(revokeId)} loading={revokeId === token.id}>
                                                撤销
                                            </Button>
                                        </Popconfirm>
                                    </div>
                                ) : null}
                            </li>
                        );
                    })}
                </ul>
            )}
            {editing ? <TokenEditor key={editing.id} userId={userId} token={editing} trigger={editTrigger.current} onClose={() => setEditing(undefined)} onSaved={() => message.success("授权设置已更新。")} /> : null}
        </div>
    );
}
