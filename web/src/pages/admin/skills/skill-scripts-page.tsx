import { App, Button, Grid, Input } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Check, Copy, FileJson, RefreshCw, Search, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";

import { Select } from "@/components/ui/base/select";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import {
    checkAdminSkillScriptSync,
    getAdminSkillScriptExecutorManifest,
    listAdminSkillScriptRuns,
    listAdminSkillScripts,
    reviewAdminSkillScript,
    type AdminSkillScriptExecutorManifest,
    type AdminSkillScriptItem,
    type AdminSkillScriptRunItem,
    type AdminSkillScriptSyncCheckResult,
} from "@/services/api/admin-governance";
import { AdminSearchInput } from "../components/admin-search-input";
import { AdminPageFrame } from "../components/admin-shell";
import { AdminDataTable, AdminRowActions, AdminStatusBadge, AdminTableEmpty, AdminViewTabs, PaginationBar, SettingsSectionCard, type AdminRowAction, type AdminStatusTone } from "../components/admin-ui";
import { AdminCallout } from "../ui/controls";
import { AdminModal } from "../ui/overlays";
import { AdminRecordCell, AdminRecordTime } from "../ui/record";

type ScriptTab = "scripts" | "runs";
type ReviewDecision = "approve" | "reject";

const statusOptions = [
    { value: "", label: "全部状态" },
    { value: "pending", label: "待审核" },
    { value: "approved", label: "已批准" },
    { value: "rejected", label: "已拒绝" },
];
const runStatusOptions = [
    { value: "", label: "全部状态" },
    { value: "preflight_denied", label: "预检拒绝" },
    { value: "rejected", label: "用户拒绝" },
    { value: "claimed", label: "执行中" },
    { value: "completed", label: "已完成" },
    { value: "failed", label: "失败" },
];
const runStatusMeta: Record<string, { label: string; tone: AdminStatusTone }> = {
    preflight_denied: { label: "预检拒绝", tone: "warning" },
    rejected: { label: "用户拒绝", tone: "neutral" },
    claimed: { label: "执行中", tone: "info" },
    completed: { label: "已完成", tone: "success" },
    failed: { label: "失败", tone: "error" },
};
const outputStatusLabels: Record<string, string> = { ok: "通过", warning: "有提醒", failed: "未通过", error: "脚本报错" };
const pageSizes = [20, 50, 100];
const imageStorageKey = "admin-skill-script-executor-image";
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const stageNames: Record<string, string> = {
    agent: "影策对话",
    ecommerce_plan: "电商商品图策划",
    ecommerce_video: "电商视频脚本",
    drama_prompt: "短剧视频提示词",
    remake_analysis: "复刻分析",
};

function scriptStages(item: AdminSkillScriptItem) {
    if (item.stages?.length) {
        const stages = item.stages.filter((stage) => (item.source === "ecommerce") === (stage === "ecommerce_plan" || stage === "ecommerce_video"));
        return stages.map((stage) => stageNames[stage] ?? stage).join("、") || "所声明的环节不适用于此目录";
    }
    if (item.source === "ecommerce") return "电商策划及视频脚本";
    return item.adapter === "h3_lint" ? "影策对话、短剧视频提示词" : "影策对话";
}

function scriptCondition(item: AdminSkillScriptItem) {
    if (item.when) return item.when;
    if (item.adapter === "h3_lint") return "选用 H3 导演技能后检查提示词";
    return "按本轮任务和技能手册判断";
}

function shortId(value?: string) {
    const text = (value || "").trim();
    return text ? text.slice(0, 12) : "";
}

function formatBytes(bytes: number) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number) {
    if (!Number.isFinite(ms) || ms <= 0) return "—";
    if (ms < 1000) return `${Math.round(ms)} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes} 分 ${seconds} 秒`;
}

function scriptStatusMeta(item: AdminSkillScriptItem): { label: string; tone: AdminStatusTone; title: string } {
    if (item.status === "approved") {
        if (item.executable) return { label: "已批准", tone: "success", title: "已批准；导出并部署执行器清单后生效" };
        const reason = !item.sandboxReady ? "脚本声明了隔离沙箱之外的运行环境" : !item.available ? "脚本暂不可用" : !item.skillEnabled ? "技能未启用" : "尚未生效";
        return { label: "已批准（未生效）", tone: "info", title: `${reason}，不会进入执行器清单` };
    }
    if (item.status === "rejected") return { label: "已拒绝", tone: "neutral", title: "已拒绝，不进入执行器清单" };
    return { label: "待审核", tone: "warning", title: "尚未审核，脚本不会进入执行器清单" };
}

function scriptRowKey(item: AdminSkillScriptItem) {
    return `${item.skillId}:${item.versionId}:${item.path}:${item.sha256}`;
}

/** 技能脚本审核：逐个批准或拒绝技能包声明的脚本，并导出隔离执行器清单；脚本只在隔离沙箱内运行。 */
export default function AdminSkillScriptsPage() {
    const { message } = App.useApp();
    const screens = Grid.useBreakpoint();
    const [searchParams, setSearchParams] = useSearchParams();
    const tab: ScriptTab = searchParams.get("tab") === "runs" ? "runs" : "scripts";
    const status = searchParams.get("status") || "";
    const keyword = searchParams.get("keyword") || "";
    const debouncedKeyword = useDebouncedValue(keyword);
    const rawPage = Number(searchParams.get("page") || 1);
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const rawSize = Number(searchParams.get("pageSize") || 20);
    const pageSize = pageSizes.includes(rawSize) ? rawSize : 20;
    const runStatus = searchParams.get("runStatus") || "";
    const rawRunPage = Number(searchParams.get("runPage") || 1);
    const runPage = Number.isSafeInteger(rawRunPage) && rawRunPage > 0 ? rawRunPage : 1;
    const rawRunSize = Number(searchParams.get("runPageSize") || 20);
    const runPageSize = pageSizes.includes(rawRunSize) ? rawRunSize : 20;

    const update = useCallback(
        (patch: Record<string, string | number>, replace = false) => {
            setSearchParams(
                (current) => {
                    const next = new URLSearchParams(current);
                    for (const [key, value] of Object.entries(patch)) {
                        if (value === "" || (key === "tab" && value === "scripts") || (key === "page" && value === 1) || (key === "pageSize" && value === 20) || (key === "runPage" && value === 1) || (key === "runPageSize" && value === 20))
                            next.delete(key);
                        else next.set(key, String(value));
                    }
                    return next;
                },
                { replace },
            );
        },
        [setSearchParams],
    );

    // 脚本清单与审核状态
    const [items, setItems] = useState<AdminSkillScriptItem[]>([]);
    const [total, setTotal] = useState(0);
    const [pendingCount, setPendingCount] = useState(0);
    const [approvedCount, setApprovedCount] = useState(0);
    const [rejectedCount, setRejectedCount] = useState(0);
    const [sandboxEnabled, setSandboxEnabled] = useState(true);
    const [featureEnabled, setFeatureEnabled] = useState(true);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const filtered = Boolean(status || keyword);

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError("");
        listAdminSkillScripts({ status: status || undefined, keyword: debouncedKeyword || undefined, page, pageSize }, controller.signal)
            .then((data) => {
                if (controller.signal.aborted) return;
                setItems(data.items);
                setTotal(data.total);
                setPendingCount(data.pendingCount);
                setApprovedCount(data.approvedCount);
                setRejectedCount(data.rejectedCount);
                setSandboxEnabled(data.sandboxEnabled);
                setFeatureEnabled(data.featureEnabled);
                if (page > 1 && data.items.length === 0 && data.total > 0) update({ page: 1 }, true);
            })
            .catch((cause) => {
                if (controller.signal.aborted) return;
                setItems([]);
                setTotal(0);
                setError(cause instanceof Error ? cause.message : "读取技能脚本列表失败");
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [status, debouncedKeyword, page, pageSize, reloadKey, update]);

    // 运行记录
    const [runItems, setRunItems] = useState<AdminSkillScriptRunItem[]>([]);
    const [runTotal, setRunTotal] = useState(0);
    const [runLoading, setRunLoading] = useState(false);
    const [runError, setRunError] = useState("");
    const [runReloadKey, setRunReloadKey] = useState(0);
    const runFiltered = Boolean(runStatus);

    useEffect(() => {
        if (tab !== "runs") return;
        const controller = new AbortController();
        setRunLoading(true);
        setRunError("");
        listAdminSkillScriptRuns({ status: runStatus || undefined, page: runPage, pageSize: runPageSize }, controller.signal)
            .then((data) => {
                if (controller.signal.aborted) return;
                setRunItems(data.items);
                setRunTotal(data.total);
                if (runPage > 1 && data.items.length === 0 && data.total > 0) update({ runPage: 1 }, true);
            })
            .catch((cause) => {
                if (controller.signal.aborted) return;
                setRunItems([]);
                setRunTotal(0);
                setRunError(cause instanceof Error ? cause.message : "读取脚本运行记录失败");
            })
            .finally(() => {
                if (!controller.signal.aborted) setRunLoading(false);
            });
        return () => controller.abort();
    }, [tab, runStatus, runPage, runPageSize, runReloadKey, update]);

    const refresh = useCallback(() => {
        if (tab === "runs") setRunReloadKey((value) => value + 1);
        else setReloadKey((value) => value + 1);
    }, [tab]);

    // 审核弹窗
    const [reviewing, setReviewing] = useState<{ item: AdminSkillScriptItem; decision: ReviewDecision } | null>(null);
    const [reviewNote, setReviewNote] = useState("");
    const [reviewSaving, setReviewSaving] = useState(false);

    const openReview = useCallback((item: AdminSkillScriptItem, decision: ReviewDecision) => {
        setReviewNote("");
        setReviewing({ item, decision });
    }, []);

    const closeReview = useCallback(() => {
        if (!reviewSaving) setReviewing(null);
    }, [reviewSaving]);

    const submitReview = async () => {
        if (!reviewing || reviewSaving) return;
        const { item, decision } = reviewing;
        setReviewSaving(true);
        try {
            const result = await reviewAdminSkillScript({ skillId: item.skillId, versionId: item.versionId, path: item.path, sha256: item.sha256, decision, note: reviewNote });
            if (scriptRowKey(result.item) !== scriptRowKey(item) || result.item.source !== item.source || result.item.status !== (decision === "approve" ? "approved" : "rejected")) throw new Error("审核结果与所选脚本不符，请刷新后核对。");
            setSyncResult(null);
            setManifest(null);
            message.success(decision === "approve" ? `已批准「${item.title || item.path}」，导出并部署执行器清单后生效` : `已拒绝「${item.title || item.path}」`);
            setReviewing(null);
            setReloadKey((value) => value + 1);
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : "审核技能脚本失败");
            setReviewing(null);
            setReloadKey((value) => value + 1);
        } finally {
            setReviewSaving(false);
        }
    };

    // 执行器清单
    const [image, setImage] = useState(() => {
        try {
            return window.localStorage.getItem(imageStorageKey) || "";
        } catch {
            return "";
        }
    });
    const [manifest, setManifest] = useState<AdminSkillScriptExecutorManifest | null>(null);
    const [manifestOpen, setManifestOpen] = useState(false);
    const [manifestLoading, setManifestLoading] = useState(false);
    const [manifestError, setManifestError] = useState("");
    const [syncResult, setSyncResult] = useState<AdminSkillScriptSyncCheckResult | null>(null);
    const [syncLoading, setSyncLoading] = useState(false);

    const changeImage = useCallback((value: string) => {
        setImage(value);
        setManifest(null);
        setManifestError("");
        setSyncResult(null);
    }, []);

    const resolveImage = () => {
        const value = image.trim();
        if (!imagePattern.test(value)) {
            message.warning("请填写 sha256:<64位十六进制> 格式的执行器镜像摘要");
            return "";
        }
        try {
            window.localStorage.setItem(imageStorageKey, value);
        } catch {
            // 本地偏好写入失败不影响本次操作
        }
        return value;
    };

    const generateManifest = async () => {
        const value = resolveImage();
        if (!value) return;
        setManifestLoading(true);
        setManifestError("");
        try {
            const result = await getAdminSkillScriptExecutorManifest(value);
            setManifest(result);
            setManifestOpen(true);
        } catch (cause) {
            setManifest(null);
            setManifestError(cause instanceof Error ? cause.message : "生成执行器清单失败");
        } finally {
            setManifestLoading(false);
        }
    };

    const runSyncCheck = async () => {
        const value = resolveImage();
        if (!value) return;
        setSyncLoading(true);
        try {
            setSyncResult(await checkAdminSkillScriptSync(value));
        } catch (cause) {
            setSyncResult(null);
            message.error(cause instanceof Error ? cause.message : "检测执行器清单同步状态失败");
        } finally {
            setSyncLoading(false);
        }
    };

    const copyText = async (text: string, okMessage: string) => {
        try {
            await navigator.clipboard.writeText(text);
            message.success(okMessage);
        } catch {
            message.error("复制失败，请手动选择文本复制");
        }
    };

    const scriptColumns = useMemo<ColumnsType<AdminSkillScriptItem>>(
        () => [
            {
                key: "skill",
                title: "技能",
                width: 220,
                render: (_, item) => (
                    <AdminRecordCell
                        primary={
                            <span className="admin-table-primary-link truncate" title={`${item.skillName}（${item.skillId}）`}>
                                {item.skillName}
                            </span>
                        }
                        secondary={`${item.source === "ecommerce" ? "电商专用" : "通用技能库"} · 版本 ${item.versionLabel || shortId(item.versionId)}${item.skillEnabled ? "" : " · 未启用"}`}
                    />
                ),
            },
            {
                key: "script",
                title: "脚本",
                width: 280,
                render: (_, item) => <AdminRecordCell primary={item.title || item.path} secondary={`${item.path} · ${formatBytes(item.size)}${item.adapter ? ` · 适配器 ${item.adapter}` : ""}`} />,
            },
            {
                key: "type",
                title: "类型",
                width: 130,
                render: (_, item) => <span className="font-mono text-xs">{item.type || "—"}</span>,
            },
            {
                key: "conditions",
                title: "适用环节与运行条件",
                width: 238,
                render: (_, item) => <AdminRecordCell primary={scriptStages(item)} secondary={scriptCondition(item)} />,
            },
            {
                key: "deps",
                title: "依赖",
                width: 180,
                render: (_, item) => {
                    if (!item.requires.length && !item.readPackageFiles.length) return <span className="admin-record-secondary">—</span>;
                    return <AdminRecordCell primary={item.requires.length ? `需环境：${item.requires.join("、")}` : "无外部环境依赖"} secondary={item.readPackageFiles.length ? `读取 ${item.readPackageFiles.length} 个包内文件` : undefined} />;
                },
            },
            {
                key: "status",
                title: "状态",
                width: 130,
                render: (_, item) => {
                    const meta = scriptStatusMeta(item);
                    return <AdminStatusBadge label={meta.label} tone={meta.tone} title={meta.title} />;
                },
            },
            {
                key: "review",
                title: "审核信息",
                width: 200,
                render: (_, item) => {
                    if (!item.reviewedAt && !item.reviewNote) return <span className="admin-record-secondary">—</span>;
                    return <AdminRecordCell primary={item.reviewedAt ? <AdminRecordTime value={item.reviewedAt} /> : "已处理"} secondary={item.reviewNote || undefined} />;
                },
            },
            {
                key: "actions",
                title: "操作",
                width: 190,
                align: "right",
                fixed: screens.md ? "right" : undefined,
                render: (_, item) => {
                    if (!item.available && item.source !== "ecommerce") return <span className="admin-record-secondary">脚本文件不可用</span>;
                    const actions: AdminRowAction[] = [];
                    if (item.status !== "approved") {
                        actions.push({
                            key: "approve",
                            label: "批准",
                            icon: <Check className="size-3.5" />,
                            disabled: !item.sandboxReady || !item.available,
                            onClick: () => openReview(item, "approve"),
                        });
                    }
                    if (item.status !== "rejected") {
                        actions.push({
                            key: "reject",
                            label: "拒绝",
                            icon: <X className="size-3.5" />,
                            danger: true,
                            onClick: () => openReview(item, "reject"),
                        });
                    }
                    if (!actions.length) return <span className="admin-record-secondary">—</span>;
                    return (
                        <div className="flex flex-col items-end gap-1">
                            <AdminRowActions actions={actions} />
                            {!item.available ? <span className="admin-record-secondary">请检查手册引用及电商环节</span> : item.status !== "approved" && !item.sandboxReady ? <span className="admin-record-secondary">沙箱外依赖，不可批准</span> : null}
                        </div>
                    );
                },
            },
        ],
        [openReview, screens.md],
    );

    const runColumns = useMemo<ColumnsType<AdminSkillScriptRunItem>>(
        () => [
            { key: "createdAt", title: "时间", width: 116, render: (_, item) => <AdminRecordTime value={item.createdAt} /> },
            {
                key: "script",
                title: "脚本",
                width: 280,
                render: (_, item) => <AdminRecordCell primary={item.skillId} secondary={`${item.path || "—"}${item.adapter ? ` · 适配器 ${item.adapter}` : ""}`} />,
            },
            {
                key: "status",
                title: "状态",
                width: 140,
                render: (_, item) => {
                    const meta = runStatusMeta[item.status] || { label: item.status || "未知", tone: "neutral" as AdminStatusTone };
                    return <AdminRecordCell primary={<AdminStatusBadge label={meta.label} tone={meta.tone} />} secondary={item.errorCode || undefined} />;
                },
            },
            {
                key: "output",
                title: "输出",
                width: 170,
                render: (_, item) => {
                    if (!item.outputStatus) return <span className="admin-record-secondary">{item.outputBytes > 0 ? formatBytes(item.outputBytes) : "—"}</span>;
                    return <AdminRecordCell primary={`${outputStatusLabels[item.outputStatus] || item.outputStatus} · 问题 ${item.issueCount} 个`} secondary={item.outputBytes > 0 ? formatBytes(item.outputBytes) : undefined} />;
                },
            },
            { key: "duration", title: "耗时", width: 100, render: (_, item) => <span className="tabular-nums">{formatDuration(item.durationMs)}</span> },
            {
                key: "run",
                title: "运行记录",
                width: 200,
                render: (_, item) => <AdminRecordCell primary={<span className="font-mono text-xs">{shortId(item.runId) || shortId(item.id)}</span>} secondary={`用户 ${shortId(item.userId) || "—"}`} />,
            },
        ],
        [],
    );

    return (
        <AdminPageFrame
            title="脚本审核"
            description="审核通用和电商专用技能的脚本。影策按会话权限执行，业务页面按本次任务和技能说明自动调用。"
            actions={
                <Button icon={<RefreshCw className="size-4" />} loading={tab === "runs" ? runLoading : loading} onClick={refresh}>
                    刷新
                </Button>
            }
        >
            {tab === "scripts" ? (
                <>
                    {!sandboxEnabled ? (
                        <AdminCallout tone="warning" title="隔离执行器未启用" className="mb-3">
                            当前后端未启用技能隔离执行器连接（CANVAS_SKILL_PYTHON_ENABLED），脚本无法执行，但仍可提前审核。
                        </AdminCallout>
                    ) : null}
                    {!featureEnabled ? (
                        <AdminCallout tone="warning" title="技能脚本功能未开放" className="mb-3">
                            功能开关 skillScript 已关闭，审核结果暂不会生效。
                        </AdminCallout>
                    ) : null}
                    <SettingsSectionCard
                        layout="stacked"
                        icon={<ShieldCheck className="size-4" />}
                        title="执行器清单"
                        description="批准结果不会自动下发：先生成清单，写入隔离执行器的策略文件并重启执行器，再检测同步状态。"
                        status={syncResult ? <AdminStatusBadge label={syncResult.synced ? "已同步" : "待同步"} tone={syncResult.synced ? "success" : "warning"} /> : undefined}
                        className="mb-3"
                    >
                        <div className="flex flex-wrap items-center gap-2">
                            <Input
                                className="min-w-[280px] flex-1"
                                value={image}
                                onChange={(event) => changeImage(event.target.value)}
                                onPressEnter={() => void generateManifest()}
                                placeholder="sha256:<64位十六进制镜像摘要>"
                                aria-label="执行器镜像摘要"
                                spellCheck={false}
                                autoComplete="off"
                            />
                            <Button type="primary" icon={<FileJson className="size-4" />} loading={manifestLoading} onClick={() => void generateManifest()}>
                                生成清单
                            </Button>
                            <Button icon={<RefreshCw className="size-4" />} loading={syncLoading} onClick={() => void runSyncCheck()}>
                                检测同步
                            </Button>
                        </div>
                        {manifestError ? (
                            <p role="alert" className="mt-2 text-sm text-destructive">
                                {manifestError}
                            </p>
                        ) : null}
                        {manifest ? (
                            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
                                <span>
                                    已生成 {manifest.allowCount} 条批准项，清单摘要{" "}
                                    <code className="font-mono text-xs" title={manifest.digest}>
                                        {shortId(manifest.digest)}…
                                    </code>
                                </span>
                                <Button size="small" onClick={() => setManifestOpen(true)}>
                                    查看清单
                                </Button>
                                <Button size="small" icon={<Copy className="size-3.5" />} onClick={() => void copyText(manifest.manifestJson, "已复制执行器清单")}>
                                    复制清单
                                </Button>
                            </div>
                        ) : null}
                        {syncResult ? (
                            <div className="mt-2 space-y-1 text-sm">
                                <div>{syncResult.message}</div>
                                <div className="text-[var(--admin-text-muted)]">
                                    清单包含 {syncResult.allowCount} 个已批准脚本 · 期望摘要{" "}
                                    <code className="font-mono text-xs" title={syncResult.expectedDigest}>
                                        {shortId(syncResult.expectedDigest)}…
                                    </code>
                                    {syncResult.workerDigest ? (
                                        <>
                                            {" "}
                                            · 执行器摘要{" "}
                                            <code className="font-mono text-xs" title={syncResult.workerDigest}>
                                                {shortId(syncResult.workerDigest)}…
                                            </code>
                                        </>
                                    ) : null}
                                </div>
                            </div>
                        ) : null}
                    </SettingsSectionCard>
                    <AdminDataTable<AdminSkillScriptItem>
                        toolbar={
                            <>
                                <AdminViewTabs<ScriptTab>
                                    ariaLabel="技能脚本视图"
                                    value={tab}
                                    onChange={(next) => update({ tab: next, page: 1, runPage: 1 }, true)}
                                    options={[
                                        { value: "scripts", label: "脚本审核", count: pendingCount },
                                        { value: "runs", label: "运行记录" },
                                    ]}
                                />
                                <AdminSearchInput
                                    allowClear
                                    className="app-list-search"
                                    prefix={<Search className="size-4 text-foreground/40" />}
                                    value={keyword}
                                    placeholder="搜索技能、脚本路径、标题或类型"
                                    aria-label="搜索技能脚本"
                                    onValueChange={(value) => update({ keyword: value, page: 1 }, true)}
                                />
                            </>
                        }
                        toolbarActive={filtered}
                        onReset={() => update({ status: "", keyword: "", page: 1 })}
                        toolbarFilters={<Select className="w-32" ariaLabel="审核状态" value={status} options={statusOptions} onChange={(value) => update({ status: value, page: 1 })} />}
                        trailing={
                            <span className="text-sm text-[var(--admin-text-muted)]">
                                待审核 <strong className="tabular-nums text-[var(--admin-text)]">{pendingCount}</strong> · 已批准 <strong className="tabular-nums text-[var(--admin-text)]">{approvedCount}</strong> · 已拒绝{" "}
                                <strong className="tabular-nums text-[var(--admin-text)]">{rejectedCount}</strong>
                            </span>
                        }
                        empty={
                            error ? (
                                <div className="admin-inline-load-error" role="status">
                                    <span>技能脚本列表暂不可用：{error}</span>
                                    <Button size="small" onClick={() => setReloadKey((value) => value + 1)}>
                                        重试
                                    </Button>
                                </div>
                            ) : (
                                <AdminTableEmpty
                                    filtered={filtered}
                                    title={filtered ? "没有符合条件的脚本" : "暂无待审核脚本"}
                                    description={filtered ? "调整筛选条件后重试。" : "技能包通过 scripts/manifest.json 声明可执行脚本后，会在这里列出并等待管理员审核。"}
                                />
                            )
                        }
                        footer={<PaginationBar alwaysShow current={page} pageSize={pageSize} total={total} pageSizeOptions={pageSizes} onChange={(next, size) => update({ page: next, pageSize: size })} />}
                        skeletonColumns={scriptColumns.length}
                        table={{ className: "app-data-table", size: "small", rowKey: scriptRowKey, loading, columns: scriptColumns, dataSource: items, pagination: false, scroll: { x: 1568 } }}
                    />
                </>
            ) : (
                <AdminDataTable<AdminSkillScriptRunItem>
                    toolbar={
                        <AdminViewTabs<ScriptTab>
                            ariaLabel="技能脚本视图"
                            value={tab}
                            onChange={(next) => update({ tab: next, page: 1, runPage: 1 }, true)}
                            options={[
                                { value: "scripts", label: "脚本审核", count: pendingCount },
                                { value: "runs", label: "运行记录" },
                            ]}
                        />
                    }
                    toolbarActive={runFiltered}
                    onReset={() => update({ runStatus: "", runPage: 1 })}
                    toolbarFilters={<Select className="w-32" ariaLabel="运行状态" value={runStatus} options={runStatusOptions} onChange={(value) => update({ runStatus: value, runPage: 1 })} />}
                    empty={
                        runError ? (
                            <div className="admin-inline-load-error" role="status">
                                <span>脚本运行记录暂不可用：{runError}</span>
                                <Button size="small" onClick={() => setRunReloadKey((value) => value + 1)}>
                                    重试
                                </Button>
                            </div>
                        ) : (
                            <AdminTableEmpty filtered={runFiltered} title={runFiltered ? "没有符合条件的运行记录" : "暂无运行记录"} description={runFiltered ? "调整筛选条件后重试。" : "影策或业务页面调用脚本后，会在这里记录运行结果和耗时。"} />
                        )
                    }
                    footer={<PaginationBar alwaysShow current={runPage} pageSize={runPageSize} total={runTotal} pageSizeOptions={pageSizes} onChange={(next, size) => update({ runPage: next, runPageSize: size })} />}
                    skeletonColumns={runColumns.length}
                    table={{ className: "app-data-table", size: "small", rowKey: "id", loading: runLoading, columns: runColumns, dataSource: runItems, pagination: false, scroll: { x: 1080 } }}
                />
            )}

            <AdminModal
                open={Boolean(reviewing)}
                title={reviewing?.decision === "reject" ? "拒绝技能脚本" : "批准技能脚本"}
                width={600}
                onCancel={closeReview}
                footer={
                    <>
                        <Button onClick={closeReview} disabled={reviewSaving}>
                            取消
                        </Button>
                        <Button type="primary" danger={reviewing?.decision === "reject"} loading={reviewSaving} onClick={() => void submitReview()}>
                            {reviewing?.decision === "reject" ? "确认拒绝" : "确认批准"}
                        </Button>
                    </>
                }
            >
                {reviewing ? (
                    <div className="flex min-w-0 flex-col gap-3 break-words text-sm">
                        <div>
                            <div className="text-[var(--admin-text-muted)]">脚本</div>
                            <div className="font-medium">{reviewing.item.title || reviewing.item.path}</div>
                            <div className="break-all font-mono text-xs text-[var(--admin-text-muted)]">{reviewing.item.path}</div>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <div className="text-[var(--admin-text-muted)]">{reviewing.item.source === "ecommerce" ? "电商专用技能" : "通用技能库"}</div>
                                <div>
                                    {reviewing.item.skillName} <span className="text-[var(--admin-text-muted)]">· {reviewing.item.skillId}</span>
                                </div>
                            </div>
                            <div>
                                <div className="text-[var(--admin-text-muted)]">版本</div>
                                <div>{reviewing.item.versionLabel || shortId(reviewing.item.versionId)}</div>
                            </div>
                            <div>
                                <div className="text-[var(--admin-text-muted)]">类型</div>
                                <div className="font-mono text-xs">
                                    {reviewing.item.type || "—"}
                                    {reviewing.item.adapter ? ` · ${reviewing.item.adapter}` : ""}
                                </div>
                            </div>
                            <div>
                                <div className="text-[var(--admin-text-muted)]">脚本摘要</div>
                                <div className="font-mono text-xs" title={reviewing.item.sha256}>
                                    {shortId(reviewing.item.sha256)}…
                                </div>
                            </div>
                        </div>
                        <div>
                            <div className="text-[var(--admin-text-muted)]">适用环节</div>
                            <div>{scriptStages(reviewing.item)}</div>
                        </div>
                        <div>
                            <div className="text-[var(--admin-text-muted)]">运行条件</div>
                            <div className="whitespace-pre-wrap">{scriptCondition(reviewing.item)}</div>
                        </div>
                        {reviewing.item.readPackageFiles.length > 0 && (
                            <div>
                                <div className="text-[var(--admin-text-muted)]">允许读取的包内文件</div>
                                <div className="break-all">{reviewing.item.readPackageFiles.join("、")}</div>
                            </div>
                        )}
                        <AdminCallout tone={reviewing.decision === "reject" ? "warning" : "info"}>
                            {reviewing.decision === "reject"
                                ? "拒绝后影策和业务页面均无法调用该脚本。请及时更新执行器清单。"
                                : reviewing.item.source === "ecommerce"
                                  ? "批准并同步执行器清单后，电商页面选中本技能并符合条件时可自动运行，无需用户逐次确认。变更版本须重新审核。"
                                  : "批准并同步执行器清单后，影策遵循会话权限。适用的业务页面可按需自动执行，无需用户逐次确认。变更版本须重新审核。"}
                        </AdminCallout>
                        <div>
                            <label htmlFor="skill-script-review-note" className="text-[var(--admin-text-muted)]">
                                审核备注（可选，最多 500 字）
                            </label>
                            <Input.TextArea id="skill-script-review-note" className="mt-1" value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} maxLength={500} showCount rows={3} placeholder="记录批准或拒绝的原因，便于后续审计" />
                        </div>
                    </div>
                ) : null}
            </AdminModal>

            {manifest ? (
                <AdminModal
                    open={manifestOpen}
                    title="执行器清单"
                    width={720}
                    onCancel={() => setManifestOpen(false)}
                    footer={
                        <>
                            <Button icon={<Copy className="size-4" />} onClick={() => void copyText(manifest.manifestJson, "已复制执行器清单")}>
                                复制清单
                            </Button>
                            <Button type="primary" onClick={() => setManifestOpen(false)}>
                                关闭
                            </Button>
                        </>
                    }
                >
                    <div className="space-y-3 text-sm">
                        <p>将下方清单写入隔离执行器的策略文件 /etc/yingce/skill-sandbox.json（仅 root 可写，权限 0644），随后重启执行器。执行器只放行清单中列出的脚本摘要。</p>
                        <div className="break-all">
                            镜像：<code className="font-mono text-xs">{manifest.image}</code>
                        </div>
                        <div className="break-all">
                            清单摘要：<code className="font-mono text-xs">{manifest.digest}</code>
                        </div>
                        <pre className="max-h-[420px] overflow-auto rounded-[var(--radius-md)] border border-[var(--admin-border)] bg-[var(--admin-surface-2)] p-3 font-mono text-xs leading-relaxed" tabIndex={0} aria-label="执行器清单 JSON">
                            {manifest.manifestJson}
                        </pre>
                    </div>
                </AdminModal>
            ) : null}
        </AdminPageFrame>
    );
}
