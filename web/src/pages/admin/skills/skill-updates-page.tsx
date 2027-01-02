import { useQuery } from "@tanstack/react-query";
import { App, Button, Grid } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Check, History, RefreshCw, RotateCcw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { Select } from "@/components/ui/base/select";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { approveAdminSkillUpdate, listAdminSkillUpdates, rejectAdminSkillUpdate, type AdminSkillUpdateItem, type AdminSkillUpdateSummary } from "@/services/api/admin-governance";
import { checkAdminSkillUpdates, getAdminSkill, listAdminSkillVersions, rollbackAdminSkillVersion, type AdminSkillVersion } from "@/services/api/admin-skills";
import { listEcommerceManagedSkills, listEcommerceSkillVersions, rollbackEcommerceSkillVersion } from "@/services/api/ecommerce-skills";
import { useUserStore } from "@/stores/use-user-store";
import { AdminPageFrame } from "../components/admin-shell";
import { notifyAdminNotificationsChanged } from "../components/admin-notification-button";
import { AdminDataTable, AdminRowActions, AdminStatusBadge, AdminTableEmpty, PaginationBar, type AdminRowAction, type AdminStatusTone } from "../components/admin-ui";
import { AdminRecordCell, AdminRecordTime } from "../ui/record";

const statusOptions = [
    { value: "", label: "全部状态" },
    { value: "pending", label: "待审核" },
    { value: "applying", label: "审核中" },
    { value: "applied", label: "已通过" },
    { value: "rejected", label: "已拒绝" },
    { value: "superseded", label: "已取代" },
];
const sourceOptions = [
    { value: "", label: "全部来源" },
    { value: "github", label: "GitHub 技能" },
    { value: "builtin", label: "内置技能包" },
    { value: "ecommerce_curated", label: "电商内置技能" },
    { value: "ecommerce_installed", label: "电商已安装技能" },
];
const statusMeta: Record<string, { label: string; tone: AdminStatusTone; title?: string }> = {
    pending: { label: "待审核", tone: "warning", title: "审核通过后才会切换在线版本" },
    applying: { label: "审核中", tone: "info", title: "其他管理员正在处理该更新" },
    applied: { label: "已通过", tone: "success", title: "候选版本已切换为在线版本" },
    rejected: { label: "已拒绝", tone: "neutral", title: "已拒绝并清理暂存版本，在线版本保持不变" },
    superseded: { label: "已取代", tone: "neutral", title: "来源又检测到更新的版本，该候选不再处理" },
};
const pageSizes = [20, 50, 100];

function shortHash(value?: string) {
    const text = (value || "").trim();
    return text ? text.slice(0, 12) : "";
}

function formatBytes(bytes: number) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function changeSummary(summary: AdminSkillUpdateSummary) {
    const parts: string[] = [];
    if (summary.addedCount) parts.push(`新增 ${summary.addedCount}`);
    if (summary.modifiedCount) parts.push(`修改 ${summary.modifiedCount}`);
    if (summary.removedCount) parts.push(`删除 ${summary.removedCount}`);
    return parts.join(" · ");
}

function changePaths(summary: AdminSkillUpdateSummary) {
    return [...(summary.added || []), ...(summary.modified || []), ...(summary.removed || [])];
}

function SkillVersionDrawer({ skillId, ecommerce, onClose, onChanged }: { skillId: string; ecommerce: boolean; onClose: () => void; onChanged: () => void }) {
    const { message } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [busy, setBusy] = useState<"check" | "rollback" | null>(null);
    const versions = useQuery({
        queryKey: ["admin-skill-versions", userId, ecommerce, skillId, page, pageSize],
        queryFn: async ({ signal }) => {
            if (ecommerce) {
                const [catalog, history] = await Promise.all([listEcommerceManagedSkills(signal), listEcommerceSkillVersions(skillId, page, pageSize, signal)]);
                const item = catalog.skills.find((row) => row.id === skillId);
                if (!item || history.skillId !== skillId || item.currentVersionId !== history.currentVersionId) throw new Error("电商技能版本已变更，请重新加载。");
                return { skill: { skillName: item.name, contentHash: item.contentHash }, history, canCheck: false };
            }
            const [{ skill }, history] = await Promise.all([getAdminSkill(skillId, signal), listAdminSkillVersions(skillId, page, pageSize, signal)]);
            if (skill.skillId !== skillId || history.skillId !== skillId || skill.versionId !== history.currentVersionId) throw new Error("技能版本已变更，请重新加载。");
            return { skill, history, canCheck: skill.sourceType === "github" && skill.enabled };
        },
        enabled: Boolean(userId && skillId),
        gcTime: 0,
        retry: false,
    });
    const { skill, history } = versions.data ?? {};
    const disabled = !!busy || versions.isFetching || versions.isError;

    const check = async () => {
        if (!versions.data?.canCheck || disabled || !userId || userId !== useUserStore.getState().user?.id) return;
        setBusy("check");
        try {
            const result = await checkAdminSkillUpdates(skillId);
            if (userId !== useUserStore.getState().user?.id) return;
            message.success(result.pending ? "检测到候选版本，请在更新列表审核。" : "检查完成，暂无待审核版本。");
            onChanged();
        } catch (cause) {
            if (userId === useUserStore.getState().user?.id) message.error(cause instanceof Error ? cause.message : "检查更新失败");
        } finally {
            setBusy(null);
        }
    };

    const rollback = async (versionId: string) => {
        if (disabled || !userId || userId !== useUserStore.getState().user?.id || !history?.currentVersionId || !versionId || versionId === history.currentVersionId) return;
        setBusy("rollback");
        try {
            const restore = ecommerce ? rollbackEcommerceSkillVersion : rollbackAdminSkillVersion;
            const result = await restore(skillId, { versionId, currentVersionId: history.currentVersionId });
            if (result.skillId !== skillId || !result.versionId || result.versionId === history.currentVersionId || result.versionId === versionId) throw new Error("无法确认回滚结果，请重新加载版本记录。");
            if (userId !== useUserStore.getState().user?.id) return;
            message.success("已恢复该版本的内容。");
            setPage(1);
            onChanged();
        } catch (cause) {
            if (userId === useUserStore.getState().user?.id) message.error(cause instanceof Error ? cause.message : "回滚失败，请核对当前版本");
        } finally {
            setBusy(null);
            if (userId === useUserStore.getState().user?.id) void versions.refetch();
        }
    };

    const columns: ColumnsType<AdminSkillVersion> = [
        {
            title: "版本",
            key: "version",
            width: 162,
            render: (_, row) => <AdminRecordCell primary={row.versionLabel} secondary={shortHash(row.id)} />,
        },
        {
            title: "内容摘要",
            key: "hash",
            width: 178,
            render: (_, row) => <AdminRecordCell primary={<span title={row.contentHash}>{shortHash(row.contentHash)}</span>} secondary={`${row.fileCount} 个文件 · ${formatBytes(row.totalBytes)}`} />,
        },
        { title: "创建时间", key: "createdAt", width: 122, render: (_, row) => <AdminRecordTime value={row.createdAt} /> },
        {
            title: "操作",
            key: "action",
            width: 104,
            align: "right",
            render: (_, row) => {
                if (row.id === history?.currentVersionId) return <AdminStatusBadge label="当前版本" tone="success" />;
                if (row.contentHash === skill?.contentHash) return <span className="admin-record-secondary">内容相同</span>;
                return (
                    <AdminRowActions
                        actions={[
                            {
                                key: "rollback",
                                label: "回滚",
                                icon: <RotateCcw className="size-3.5" />,
                                disabled: disabled || !history?.currentVersionId,
                                confirm: {
                                    title: `将「${skill?.skillName}」恢复至 ${row.versionLabel}？`,
                                    description: `将按摘要 ${shortHash(row.contentHash)} 对应的内容创建新版本。待审核更新将失效。`,
                                    okText: "确认回滚",
                                },
                                onClick: () => rollback(row.id),
                            },
                        ]}
                    />
                );
            },
        },
    ];
    return (
        <AppDrawer
            open
            title={skill ? `${ecommerce ? "电商技能" : "通用技能"}版本 · ${skill.skillName}` : "版本管理"}
            size={720}
            className="library-drawer admin-drawer-panel"
            rootClassName="admin-drawer"
            onClose={() => {
                if (!busy) onClose();
            }}
            closable={!busy}
            extra={
                versions.data?.canCheck ? (
                    <Button onClick={() => void check()} disabled={disabled} loading={busy === "check"} icon={<RefreshCw className="size-4" />}>
                        检查更新
                    </Button>
                ) : undefined
            }
        >
            <div className="flex flex-col gap-4">
                <p className="m-0 text-sm text-[var(--admin-text-muted)]">{ecommerce ? "回滚会将选定的电商方法保存为新版本。" : "回滚会将选定内容保存为新版本，保留已有购买与安装记录。"}</p>
                {versions.isError ? (
                    <div role="alert" className="admin-inline-load-error">
                        <span>{versions.error.message || "读取历史版本失败"}</span>
                        <Button size="small" onClick={() => void versions.refetch()}>
                            重试
                        </Button>
                    </div>
                ) : (
                    <AdminDataTable<AdminSkillVersion>
                        empty={<AdminTableEmpty title="暂无历史版本" />}
                        footer={
                            <PaginationBar
                                current={page}
                                pageSize={pageSize}
                                total={history?.total ?? 0}
                                pageSizeOptions={pageSizes}
                                onChange={(next, size) => {
                                    setPage(next);
                                    setPageSize(size);
                                }}
                            />
                        }
                        table={{ className: "app-data-table", size: "small", rowKey: "id", loading: versions.isFetching || busy === "rollback", columns, dataSource: history?.items ?? [], pagination: false, scroll: { x: 566 } }}
                    />
                )}
            </div>
        </AppDrawer>
    );
}

/** 技能更新审核：自动检查只登记候选版本，管理员在这里审核通过或拒绝，在线版本保持不变直到通过。 */
export default function AdminSkillUpdatesPage() {
    const { message } = App.useApp();
    const screens = Grid.useBreakpoint();
    const [searchParams, setSearchParams] = useSearchParams();
    const versionSkillId = searchParams.get("skillId")?.trim() || "";
    const ecommerceVersions = searchParams.get("catalog") === "ecommerce";
    const status = searchParams.get("status") || "";
    const source = searchParams.get("source") || "";
    const rawPage = Number(searchParams.get("page") || 1);
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const rawSize = Number(searchParams.get("pageSize") || 20);
    const pageSize = pageSizes.includes(rawSize) ? rawSize : 20;

    const [items, setItems] = useState<AdminSkillUpdateItem[]>([]);
    const [total, setTotal] = useState(0);
    const [pendingCount, setPendingCount] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const [mutatingId, setMutatingId] = useState("");
    const filtered = Boolean(status || source);

    const update = useCallback(
        (patch: Record<string, string | number>, replace = false) => {
            setSearchParams(
                (current) => {
                    const next = new URLSearchParams(current);
                    for (const [key, value] of Object.entries(patch)) {
                        if (value === "" || (key === "page" && value === 1) || (key === "pageSize" && value === 20)) next.delete(key);
                        else next.set(key, String(value));
                    }
                    return next;
                },
                { replace },
            );
        },
        [setSearchParams],
    );

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError("");
        listAdminSkillUpdates({ status: status || undefined, source: source || undefined, page, pageSize }, controller.signal)
            .then((data) => {
                if (controller.signal.aborted) return;
                setItems(data.items);
                setTotal(data.total);
                setPendingCount(data.pendingCount);
                if (page > 1 && data.items.length === 0 && data.total > 0) update({ page: 1 }, true);
            })
            .catch((cause) => {
                if (controller.signal.aborted) return;
                setItems([]);
                setTotal(0);
                setError(cause instanceof Error ? cause.message : "读取技能更新列表失败");
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [status, source, page, pageSize, reloadKey, update]);

    const review = useCallback(
        async (item: AdminSkillUpdateItem, action: "approve" | "reject") => {
            setMutatingId(item.id);
            try {
                const result = action === "approve" ? await approveAdminSkillUpdate(item.id) : await rejectAdminSkillUpdate(item.id);
                setItems((rows) => rows.map((row) => (row.id === item.id ? result.candidate : row)));
                if (item.status === "pending" && result.candidate.status !== "pending") setPendingCount((count) => Math.max(0, count - 1));
                message.success(action === "approve" ? `已通过「${item.skillName}」的更新` : `已拒绝「${item.skillName}」的更新`);
                notifyAdminNotificationsChanged();
                setReloadKey((value) => value + 1);
            } catch (cause) {
                message.error(cause instanceof Error ? cause.message : "审核技能更新失败");
                setReloadKey((value) => value + 1);
                throw cause;
            } finally {
                setMutatingId("");
            }
        },
        [message],
    );

    const columns = useMemo<ColumnsType<AdminSkillUpdateItem>>(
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
                        secondary={`${item.sourceLabel} · ${item.skillId}`}
                    />
                ),
            },
            {
                key: "version",
                title: "候选版本",
                width: 190,
                render: (_, item) => {
                    const current = item.source === "ecommerce_curated" && !item.currentVersionId ? "" : shortHash(item.currentVersionId || item.currentContentHash);
                    const commit = shortHash(item.candidateCommit);
                    const secondary = [current ? `当前 ${current}` : "无在线版本", commit && commit !== item.candidateVersionLabel ? `提交 ${commit}` : ""].filter(Boolean).join(" · ");
                    return <AdminRecordCell primary={<span className="tabular-nums">{item.candidateVersionLabel}</span>} secondary={secondary} />;
                },
            },
            {
                key: "changes",
                title: "变更",
                width: 240,
                render: (_, item) => {
                    const summary = item.summary;
                    if (!summary) return <AdminRecordCell primary={`${item.fileCount} 个文件`} secondary={formatBytes(item.totalBytes)} />;
                    const counts = changeSummary(summary);
                    const paths = changePaths(summary);
                    const secondary = summary.note || (paths.length ? `${paths.slice(0, 3).join("、")}${paths.length > 3 ? " 等" : ""}` : formatBytes(item.totalBytes));
                    return <AdminRecordCell primary={counts || `${item.fileCount} 个文件`} secondary={secondary} />;
                },
            },
            { key: "detectedAt", title: "检测时间", width: 116, render: (_, item) => <AdminRecordTime value={item.detectedAt} /> },
            {
                key: "status",
                title: "状态",
                width: 96,
                render: (_, item) => {
                    const meta = statusMeta[item.status] || { label: item.status || "未知", tone: "neutral" as AdminStatusTone };
                    return <AdminStatusBadge label={meta.label} tone={meta.tone} title={meta.title} />;
                },
            },
            {
                key: "review",
                title: "审核信息",
                width: 200,
                render: (_, item) => {
                    if (!item.reviewedAt && !item.reviewNote && !item.appliedVersionId) return <span className="admin-record-secondary">—</span>;
                    const secondary = [item.reviewNote, item.appliedVersionId ? `版本 ${item.appliedVersionId}` : ""].filter(Boolean).join(" · ");
                    return <AdminRecordCell primary={item.reviewedAt ? <AdminRecordTime value={item.reviewedAt} /> : "已处理"} secondary={secondary || undefined} />;
                },
            },
            {
                key: "actions",
                title: "操作",
                width: 220,
                align: "right",
                fixed: screens.md ? "right" : undefined,
                render: (_, item) => {
                    const actions: AdminRowAction[] =
                        item.status !== "pending"
                            ? []
                            : [
                                  {
                                      key: "approve",
                                      label: "通过",
                                      icon: <Check className="size-3.5" />,
                                      disabled: mutatingId === item.id,
                                      confirm: {
                                          title: `通过「${item.skillName}」的更新？`,
                                          description: `通过后在线版本切换为候选版本 ${item.candidateVersionLabel}，后续任务和 Agent 使用新版本；已提交任务保留原快照。`,
                                          okText: "通过并切换",
                                      },
                                      onClick: () => review(item, "approve"),
                                  },
                                  {
                                      key: "reject",
                                      label: "拒绝",
                                      icon: <X className="size-3.5" />,
                                      danger: true,
                                      disabled: mutatingId === item.id,
                                      confirm: {
                                          title: `拒绝「${item.skillName}」的更新？`,
                                          description: "拒绝后暂存的新版本会被清理，在线版本保持不变；来源仍有新提交时，下次检查会重新登记候选。",
                                          okText: "拒绝更新",
                                      },
                                      onClick: () => review(item, "reject"),
                                  },
                              ];
                    const ecommerce = item.source === "ecommerce_curated" || item.source === "ecommerce_installed";
                    if ((ecommerce && (item.source === "ecommerce_installed" || item.currentVersionId || item.appliedVersionId)) || item.source === "github" || item.source === "builtin") {
                        actions.push({ key: "versions", label: "历史", icon: <History className="size-3.5" />, disabled: mutatingId === item.id, onClick: () => update({ skillId: item.skillId, catalog: ecommerce ? "ecommerce" : "" }) });
                    }
                    return actions.length ? <AdminRowActions actions={actions} /> : <span className="admin-record-secondary">—</span>;
                },
            },
        ],
        [mutatingId, review, screens.md, update],
    );

    return (
        <AdminPageFrame
            title="更新审核"
            description="发现新版本后通知管理员，审核通过后才会切换在线版本。"
            actions={
                <div className="flex flex-wrap items-center gap-2">
                    <Link to="/admin/skills" className="admin-table-primary-link">
                        通用技能
                    </Link>
                    <Link to="/admin/ecommerce/library/skills" className="admin-table-primary-link">
                        电商技能
                    </Link>
                    <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={() => setReloadKey((value) => value + 1)}>
                        刷新
                    </Button>
                </div>
            }
        >
            <AdminDataTable<AdminSkillUpdateItem>
                toolbar={
                    <div className="text-sm text-[var(--admin-text-muted)]">
                        待审核 <strong className="tabular-nums text-[var(--admin-text)]">{pendingCount}</strong> 项
                    </div>
                }
                toolbarActive={filtered}
                onReset={() => update({ status: "", source: "", page: 1 })}
                toolbarFilters={
                    <>
                        <Select className="w-32" ariaLabel="审核状态" value={status} options={statusOptions} onChange={(value) => update({ status: value, page: 1 })} />
                        <Select className="w-40" ariaLabel="更新来源" value={source} options={sourceOptions} onChange={(value) => update({ source: value, page: 1 })} />
                    </>
                }
                empty={
                    error ? (
                        <div className="admin-inline-load-error" role="status">
                            <span>更新审核列表暂不可用：{error}</span>
                            <Button size="small" onClick={() => setReloadKey((value) => value + 1)}>
                                重试
                            </Button>
                        </div>
                    ) : (
                        <AdminTableEmpty filtered={filtered} title={filtered ? "没有符合条件的更新" : "暂无更新候选"} description={filtered ? "调整筛选条件后重试。" : "后台每 6 小时检查一次来源分支，发现新版本时会在这里登记并提醒管理员审核。"} />
                    )
                }
                footer={<PaginationBar alwaysShow current={page} pageSize={pageSize} total={total} pageSizeOptions={pageSizes} onChange={(next, size) => update({ page: next, pageSize: size })} />}
                skeletonColumns={columns.length}
                table={{ className: "app-data-table", size: "small", rowKey: "id", loading, columns, dataSource: items, pagination: false, scroll: { x: 1350 } }}
            />
            {versionSkillId ? (
                <SkillVersionDrawer
                    key={`${ecommerceVersions ? "ecommerce" : "library"}:${versionSkillId}`}
                    skillId={versionSkillId}
                    ecommerce={ecommerceVersions}
                    onClose={() => update({ skillId: "", catalog: "" }, true)}
                    onChanged={() => {
                        notifyAdminNotificationsChanged();
                        setReloadKey((value) => value + 1);
                    }}
                />
            ) : null}
        </AdminPageFrame>
    );
}
