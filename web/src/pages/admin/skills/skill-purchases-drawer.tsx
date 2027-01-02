import { App, Button, Input, Select as AntSelect } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Gift, RefreshCw, Search, UserPlus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Select } from "@/components/ui/base/select";
import { Switch } from "@/components/ui/base/switch";
import { CreditStar } from "@/components/ui/credit-star";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { formatCredits } from "@/constant/credits";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { grantAdminSkill, listAdminSkillPurchases, type AdminSkill, type AdminSkillPurchaseRecord, type AdminSkillPurchaseSourceFilter, type AdminSkillPurchasesSummary } from "@/services/api/admin-skills";
import { listAdminUsers, type AdminUser } from "@/services/api/admin-users";
import { isSkillPaid, skillPriceMicrocredits } from "@/services/api/skills";
import { AdminSearchInput } from "../components/admin-search-input";
import { AdminDataTable, AdminStatTile, AdminStatusBadge, AdminTableEmpty, PaginationBar } from "../components/admin-ui";
import { AdminRecordCell, AdminRecordTime } from "../ui/record";

const sourceFilterOptions: Array<{ value: AdminSkillPurchaseSourceFilter; label: string }> = [
    { value: "", label: "全部来源" },
    { value: "purchase", label: "实付购买" },
    { value: "admin_grant", label: "手动授权" },
];

const pageSizes = [20, 50, 100];

export function AdminSkillPurchasesDrawer({ open, skill, defaultGrantOpen = false, onClose, onChanged }: { open: boolean; skill: AdminSkill | null; defaultGrantOpen?: boolean; onClose: () => void; onChanged?: () => void }) {
    const { message } = App.useApp();
    const [keyword, setKeyword] = useState("");
    const debouncedKeyword = useDebouncedValue(keyword);
    const [source, setSource] = useState<AdminSkillPurchaseSourceFilter>("");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [reloadKey, setReloadKey] = useState(0);

    const [summary, setSummary] = useState<AdminSkillPurchasesSummary | null>(null);
    const [records, setRecords] = useState<AdminSkillPurchaseRecord[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState("");

    const [grantOpen, setGrantOpen] = useState(false);
    const [userQuery, setUserQuery] = useState("");
    const debouncedUserQuery = useDebouncedValue(userQuery, 220);
    const [userOptions, setUserOptions] = useState<AdminUser[]>([]);
    const [usersLoading, setUsersLoading] = useState(false);
    const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
    const [autoInstall, setAutoInstall] = useState(true);
    const [grantNote, setGrantNote] = useState("");
    const [grantSubmitting, setGrantSubmitting] = useState(false);

    const skillId = skill?.skillId || "";
    const filtered = Boolean(keyword || source);

    useEffect(() => {
        if (!open) return;
        setKeyword("");
        setSource("");
        setPage(1);
        setSummary(null);
        setRecords([]);
        setTotal(0);
        setLoadError("");
        setGrantOpen(defaultGrantOpen);
        setSelectedUserIds([]);
        setUserQuery("");
        setAutoInstall(true);
        setGrantNote("");
    }, [defaultGrantOpen, open, skillId]);

    useEffect(() => {
        if (!open || !skillId) return;
        const controller = new AbortController();
        setLoading(true);
        setLoadError("");
        listAdminSkillPurchases(
            skillId,
            {
                keyword: debouncedKeyword || undefined,
                source: source || undefined,
                page,
                pageSize,
            },
            controller.signal,
        )
            .then((data) => {
                if (controller.signal.aborted) return;
                setSummary(data.summary);
                setRecords(data.records);
                setTotal(data.total);
            })
            .catch((cause) => {
                if (controller.signal.aborted) return;
                setRecords([]);
                setTotal(0);
                setLoadError(cause instanceof Error ? cause.message : "读取购买与授权记录失败");
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [debouncedKeyword, open, page, pageSize, reloadKey, skillId, source]);

    useEffect(() => {
        if (!open || !grantOpen) return;
        let active = true;
        setUsersLoading(true);
        listAdminUsers({ keyword: debouncedUserQuery || undefined, status: "active", page: 1, pageSize: 20 })
            .then((data) => {
                if (active) setUserOptions(data.users);
            })
            .catch(() => {
                if (active) setUserOptions([]);
            })
            .finally(() => {
                if (active) setUsersLoading(false);
            });
        return () => {
            active = false;
        };
    }, [debouncedUserQuery, grantOpen, open]);

    const submitGrant = useCallback(async () => {
        if (!skillId) return;
        if (!selectedUserIds.length) {
            message.warning("请至少选择一位要授权的用户");
            return;
        }
        setGrantSubmitting(true);
        try {
            const result = await grantAdminSkill(skillId, {
                userIds: selectedUserIds,
                autoInstall,
                note: grantNote.trim() || undefined,
            });
            const grantedCount = result.grantedUserIds.length;
            const existedCount = result.alreadyUnlockedUserIds.length;
            if (grantedCount > 0 && existedCount > 0) {
                message.success(`已免费授权 ${grantedCount} 位用户（另有 ${existedCount} 位此前已拥有权益）`);
            } else if (grantedCount > 0) {
                message.success(`已免费授权 ${grantedCount} 位用户永久解锁该技能`);
            } else {
                message.info("所选用户此前均已拥有该技能权益");
            }
            setSelectedUserIds([]);
            setGrantNote("");
            setPage(1);
            setReloadKey((value) => value + 1);
            onChanged?.();
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : "手动授权失败");
        } finally {
            setGrantSubmitting(false);
        }
    }, [autoInstall, grantNote, message, onChanged, selectedUserIds, skillId]);

    const effectivePaid = summary ? summary.isPaid && summary.priceMicrocredits > 0 : isSkillPaid(skill);
    const effectivePrice = summary ? summary.priceMicrocredits : skillPriceMicrocredits(skill);
    const purchaseCount = summary?.purchaseCount ?? skill?.purchaseCount ?? 0;
    const grantCount = summary?.grantCount ?? skill?.grantCount ?? 0;
    const revenueMicrocredits = summary?.revenueMicrocredits ?? skill?.revenueMicrocredits ?? 0;

    const columns = useMemo<ColumnsType<AdminSkillPurchaseRecord>>(
        () => [
            {
                key: "user",
                title: "用户",
                render: (_, record) => <AdminRecordCell primary={record.displayName || record.username || record.userId} secondary={[record.username ? `@${record.username}` : "", record.email || ""].filter(Boolean).join(" · ") || undefined} />,
            },
            {
                key: "source",
                title: "权益来源",
                width: 108,
                render: (_, record) => (record.source === "admin_grant" ? <AdminStatusBadge label="手动授权" tone="info" /> : <AdminStatusBadge label="实付购买" tone="success" />),
            },
            {
                key: "paid",
                title: "成交价格",
                width: 132,
                align: "right",
                render: (_, record) =>
                    record.source === "admin_grant" ? (
                        <span className="text-xs tabular-nums text-foreground/50">0 积分（赠送）</span>
                    ) : (
                        <span className="inline-flex items-center justify-end gap-1 font-medium tabular-nums">
                            <CreditStar className="size-3.5 text-[var(--user-studio-accent)]" aria-hidden="true" />
                            {formatCredits(record.paidMicrocredits, 2)} 积分
                        </span>
                    ),
            },
            {
                key: "note",
                title: "备注 / 凭据",
                render: (_, record) => (
                    <AdminRecordCell
                        primary={record.note || (record.source === "admin_grant" ? "管理员免费赠送" : "实付充值积分买断")}
                        secondary={record.grantedByName ? `授权人：${record.grantedByName}` : record.ledgerEntryId ? `账单流水：${record.ledgerEntryId}` : undefined}
                    />
                ),
            },
            {
                key: "createdAt",
                title: "解锁时间",
                width: 120,
                render: (_, record) => <AdminRecordTime value={record.createdAt} />,
            },
        ],
        [],
    );

    return (
        <AppDrawer
            className="library-drawer admin-drawer-panel"
            rootClassName="admin-drawer"
            open={open}
            size={780}
            title={skill ? `销售与授权 · ${skill.skillName}` : "销售与授权"}
            onClose={onClose}
            extra={
                <div className="flex items-center gap-2">
                    <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={() => setReloadKey((value) => value + 1)}>
                        刷新
                    </Button>
                    <Button type={grantOpen ? "default" : "primary"} icon={<UserPlus className="size-4" />} aria-expanded={grantOpen} onClick={() => setGrantOpen((current) => !current)}>
                        手动授权
                    </Button>
                </div>
            }
        >
            <div className="flex flex-col gap-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <AdminStatTile label="当前定价" value={effectivePaid ? `${formatCredits(effectivePrice, 2)} 积分` : "免费"} detail={effectivePaid ? "一次买断永久解锁" : "所有登录用户可用"} />
                    <AdminStatTile label="实付购买人数" value={`${purchaseCount} 人`} detail="仅计实付充值积分解锁" />
                    <AdminStatTile label="累计实付收入" value={`${formatCredits(revenueMicrocredits, 2)} 积分`} detail="平台自营买断收入" />
                    <AdminStatTile label="手动授权人数" value={`${grantCount} 人`} detail="管理员免费赠送权益" />
                </div>

                {grantOpen ? (
                    <section aria-labelledby="admin-skill-grant-heading" className="rounded-xl border bg-foreground/[.02] p-4">
                        <div className="mb-3 flex items-start justify-between gap-3">
                            <div>
                                <h3 id="admin-skill-grant-heading" className="m-0 flex items-center gap-2 text-sm font-semibold">
                                    <Gift className="size-4 text-foreground/70" aria-hidden="true" />
                                    免费赠送永久解锁权益
                                </h3>
                                <p className="mt-1 mb-0 text-xs text-foreground/55">被授权用户无需扣除积分即可永久使用并读取该技能包，卸载后重装同样免费。</p>
                            </div>
                        </div>
                        <div className="grid gap-3">
                            <div>
                                <label className="mb-1.5 block text-xs font-medium text-foreground/70" htmlFor="admin-skill-grant-users">
                                    目标用户（支持多选）
                                </label>
                                <AntSelect
                                    id="admin-skill-grant-users"
                                    mode="multiple"
                                    allowClear
                                    showSearch
                                    className="w-full"
                                    placeholder="搜索用户名、昵称或邮箱并选择用户"
                                    filterOption={false}
                                    value={selectedUserIds}
                                    loading={usersLoading}
                                    onSearch={setUserQuery}
                                    onChange={(next) => setSelectedUserIds(next)}
                                    notFoundContent={usersLoading ? "正在搜索用户…" : "未找到匹配用户"}
                                    options={userOptions.map((user) => ({
                                        value: user.id,
                                        label: `${user.displayName || user.username} (@${user.username})${user.email ? ` · ${user.email}` : ""}`,
                                    }))}
                                />
                            </div>
                            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                                <div>
                                    <label className="mb-1.5 block text-xs font-medium text-foreground/70" htmlFor="admin-skill-grant-note">
                                        授权备注（可选）
                                    </label>
                                    <Input id="admin-skill-grant-note" maxLength={120} value={grantNote} onChange={(event) => setGrantNote(event.target.value)} placeholder="例如：合作创作者赠送 / 内测福利" />
                                </div>
                                <label className="flex h-8 items-center gap-2 text-xs text-foreground/75">
                                    <Switch checked={autoInstall} onChange={setAutoInstall} checkedChildren="自动安装" unCheckedChildren="仅授权益" />
                                    <span>同时加入对方「我的技能」</span>
                                </label>
                            </div>
                            <div className="flex items-center justify-end gap-2 pt-1">
                                <Button disabled={grantSubmitting} onClick={() => setGrantOpen(false)}>
                                    收起
                                </Button>
                                <Button type="primary" loading={grantSubmitting} disabled={!selectedUserIds.length} onClick={() => void submitGrant()}>
                                    确认免费授权{selectedUserIds.length ? `（${selectedUserIds.length} 人）` : ""}
                                </Button>
                            </div>
                        </div>
                    </section>
                ) : null}

                <AdminDataTable<AdminSkillPurchaseRecord>
                    toolbar={
                        <AdminSearchInput
                            allowClear
                            className="app-list-search"
                            prefix={<Search className="size-4 text-foreground/40" />}
                            value={keyword}
                            placeholder="搜索用户名、昵称或邮箱"
                            aria-label="搜索购买与授权记录"
                            onValueChange={(value) => {
                                setKeyword(value);
                                setPage(1);
                            }}
                        />
                    }
                    toolbarActive={filtered}
                    onReset={() => {
                        setKeyword("");
                        setSource("");
                        setPage(1);
                    }}
                    toolbarFilters={
                        <Select
                            className="w-32"
                            ariaLabel="权益来源"
                            value={source}
                            options={sourceFilterOptions}
                            onChange={(value) => {
                                setSource(value as AdminSkillPurchaseSourceFilter);
                                setPage(1);
                            }}
                        />
                    }
                    empty={
                        loadError ? (
                            <div className="admin-inline-load-error" role="status">
                                <span>购买记录暂不可用：{loadError}</span>
                                <Button size="small" onClick={() => setReloadKey((value) => value + 1)}>
                                    重试
                                </Button>
                            </div>
                        ) : (
                            <AdminTableEmpty filtered={filtered} title={filtered ? "没有符合条件的记录" : "暂无购买或授权记录"} description={filtered ? "调整筛选条件后重试。" : "用户使用实付充值积分购买或管理员手动授权后会显示在这里。"} />
                        )
                    }
                    footer={
                        <PaginationBar
                            alwaysShow
                            current={page}
                            pageSize={pageSize}
                            total={total}
                            pageSizeOptions={pageSizes}
                            onChange={(next, size) => {
                                setPage(next);
                                setPageSize(size);
                            }}
                        />
                    }
                    skeletonColumns={columns.length}
                    skeletonRows={5}
                    table={{
                        className: "app-data-table",
                        size: "small",
                        rowKey: "id",
                        loading,
                        columns,
                        dataSource: records,
                        pagination: false,
                        scroll: { x: 640 },
                    }}
                />
            </div>
        </AppDrawer>
    );
}
