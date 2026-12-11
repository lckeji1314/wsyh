import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, App, Button, Form, Input, InputNumber } from "antd";
import type { ColumnsType } from "antd/es/table";
import { BarChart3, ExternalLink, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import { createInspirationSponsor, deleteInspirationSponsor, getInspirationSponsorStats, listAdminInspirationSponsors, updateInspirationSponsor, type InspirationSponsor, type InspirationSponsorDraft } from "@/services/api/inspiration-sponsors";
import { ApiError } from "@/services/api/request";
import { resolveResourceAccessURL } from "@/services/api/resources";
import { useUserStore } from "@/stores/use-user-store";
import { AdminPageFrame } from "../components/admin-shell";
import { AdminDataTable, AdminStatTile, AdminStatusBadge, AdminTableEmpty, PaginationBar, type AdminStatusTone } from "../components/admin-ui";
import { Switch } from "../ui/controls";
import { AdminDrawer } from "../ui/overlays";
import "./sponsors-page.css";

const MAX_CAMPAIGN_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

type SponsorFormValues = {
    title: string;
    sponsorName: string;
    description: string;
    coverUrl: string;
    targetUrl: string;
    inspirationId?: string;
    position: number;
    enabled: boolean;
    startsAt: string;
    endsAt: string;
};

function formatShanghaiDate(date: Date): string {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(date);
}

function shanghaiDateOffset(daysAgo: number): string {
    return formatShanghaiDate(new Date(Date.now() - daysAgo * DAY_MS));
}

function toDatetimeLocalValue(iso: string): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return "";
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function defaultSponsorFormValues(): SponsorFormValues {
    const now = new Date();
    const end = new Date(now.getTime() + 30 * DAY_MS);
    return {
        title: "",
        sponsorName: "",
        description: "",
        coverUrl: "",
        targetUrl: "",
        inspirationId: "",
        position: 4,
        enabled: true,
        startsAt: toDatetimeLocalValue(now.toISOString()),
        endsAt: toDatetimeLocalValue(end.toISOString()),
    };
}

function sponsorStatus(entry: InspirationSponsor): { label: string; tone: AdminStatusTone } {
    if (!entry.enabled) return { label: "已停用", tone: "neutral" };
    const now = Date.now();
    const start = Date.parse(entry.startsAt);
    const end = Date.parse(entry.endsAt);
    if (!Number.isNaN(start) && now < start) return { label: "待开始", tone: "info" };
    if (!Number.isNaN(end) && now > end) return { label: "已结束", tone: "warning" };
    return { label: "投放中", tone: "success" };
}

function formatDateTime(value: string): string {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString("zh-CN");
}

function formatCtr(impressions: number, clicks: number): string {
    if (impressions <= 0) return "-";
    return `${((clicks / impressions) * 100).toFixed(2)}%`;
}

function dateSpanDays(from: string, to: string): number {
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    if (Number.isNaN(start) || Number.isNaN(end)) return -1;
    return Math.floor((end - start) / DAY_MS) + 1;
}

export default function AdminInspirationSponsorsPage() {
    const { message, modal } = App.useApp();
    const queryClient = useQueryClient();
    const userId = useUserStore((state) => state.user?.id);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);

    const [editorOpen, setEditorOpen] = useState(false);
    const [editing, setEditing] = useState<InspirationSponsor | null>(null);
    const [saving, setSaving] = useState(false);
    const [form] = Form.useForm<SponsorFormValues>();
    const coverUrlWatch = Form.useWatch("coverUrl", form);

    const [statsTarget, setStatsTarget] = useState<InspirationSponsor | null>(null);
    const [statsFrom, setStatsFrom] = useState(() => shanghaiDateOffset(13));
    const [statsTo, setStatsTo] = useState(() => shanghaiDateOffset(0));

    const listQuery = useQuery({
        queryKey: ["admin-inspiration-sponsors", userId, page, pageSize],
        queryFn: ({ signal }) => listAdminInspirationSponsors({ page, pageSize }, signal),
    });

    const statsSpan = dateSpanDays(statsFrom, statsTo);
    const statsRangeValid = statsSpan >= 1 && statsSpan <= MAX_CAMPAIGN_DAYS;
    const statsQuery = useQuery({
        queryKey: ["admin-inspiration-sponsor-stats", userId, statsTarget?.id, statsFrom, statsTo],
        enabled: Boolean(statsTarget && statsRangeValid),
        queryFn: ({ signal }) => getInspirationSponsorStats(statsTarget!.id, statsFrom, statsTo, signal),
    });

    const statsSummary = useMemo(() => {
        const days = statsQuery.data?.days ?? [];
        let impressions = 0;
        let clicks = 0;
        for (const day of days) {
            impressions += day.impressions;
            clicks += day.clicks;
        }
        return { impressions, clicks, ctr: formatCtr(impressions, clicks) };
    }, [statsQuery.data?.days]);

    const openCreate = () => {
        setEditing(null);
        form.setFieldsValue(defaultSponsorFormValues());
        setEditorOpen(true);
    };

    const openEdit = (entry: InspirationSponsor) => {
        setEditing(entry);
        form.setFieldsValue({
            title: entry.title,
            sponsorName: entry.sponsorName,
            description: entry.description ?? "",
            coverUrl: entry.coverUrl,
            targetUrl: entry.targetUrl,
            inspirationId: entry.inspirationId ?? "",
            position: entry.position,
            enabled: entry.enabled,
            startsAt: toDatetimeLocalValue(entry.startsAt),
            endsAt: toDatetimeLocalValue(entry.endsAt),
        });
        setEditorOpen(true);
    };

    const closeEditor = () => {
        if (saving) return;
        setEditorOpen(false);
        setEditing(null);
    };

    const handleSave = async () => {
        if (saving) return;
        let values: SponsorFormValues;
        try {
            values = await form.validateFields();
        } catch {
            return;
        }

        const startMs = Date.parse(values.startsAt);
        const endMs = Date.parse(values.endsAt);
        if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
            message.error("请选择有效的投放开始和结束时间");
            return;
        }
        if (endMs <= startMs) {
            message.error("结束时间必须晚于开始时间");
            return;
        }
        if (endMs - startMs > MAX_CAMPAIGN_DAYS * DAY_MS) {
            message.error(`单次投放时长不能超过 ${MAX_CAMPAIGN_DAYS} 天`);
            return;
        }

        const inspirationId = values.inspirationId?.trim();
        const draft: InspirationSponsorDraft = {
            title: values.title.trim(),
            sponsorName: values.sponsorName.trim(),
            description: (values.description ?? "").trim(),
            coverUrl: values.coverUrl.trim(),
            targetUrl: values.targetUrl.trim(),
            ...(inspirationId ? { inspirationId } : {}),
            position: Math.max(1, Math.floor(Number(values.position) || 1)),
            enabled: Boolean(values.enabled),
            startsAt: new Date(startMs).toISOString(),
            endsAt: new Date(endMs).toISOString(),
        };

        setSaving(true);
        try {
            if (editing) {
                await updateInspirationSponsor(editing.id, { ...draft, revision: editing.revision });
                message.success("赞助配置已更新");
            } else {
                await createInspirationSponsor(draft);
                message.success("赞助卡片已创建");
            }
            setEditorOpen(false);
            setEditing(null);
            void queryClient.invalidateQueries({ queryKey: ["admin-inspiration-sponsors"] });
            void queryClient.invalidateQueries({ queryKey: ["inspiration-sponsors"] });
        } catch (error) {
            if (error instanceof ApiError && (error.status === 409 || error.code === 409)) {
                message.error("赞助配置已被更新，请刷新列表后重新编辑");
                void queryClient.invalidateQueries({ queryKey: ["admin-inspiration-sponsors"] });
            } else {
                message.error(error instanceof Error ? error.message : "保存失败，请重试");
            }
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = (entry: InspirationSponsor) => {
        modal.confirm({
            title: `下线赞助「${entry.title}」？`,
            content: "下线后前台灵感列表将立即停止展示该卡片，历史曝光与点击统计会继续保留。",
            okText: "确认下线",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await deleteInspirationSponsor(entry.id, entry.revision);
                    message.success("已下线该赞助卡片");
                    if (statsTarget?.id === entry.id) setStatsTarget(null);
                    void queryClient.invalidateQueries({ queryKey: ["admin-inspiration-sponsors"] });
                    void queryClient.invalidateQueries({ queryKey: ["inspiration-sponsors"] });
                } catch (error) {
                    if (error instanceof ApiError && (error.status === 409 || error.code === 409)) {
                        message.error("赞助配置版本已变化，请刷新列表后重试");
                        void queryClient.invalidateQueries({ queryKey: ["admin-inspiration-sponsors"] });
                    } else {
                        message.error(error instanceof Error ? error.message : "下线失败，请重试");
                    }
                }
            },
        });
    };

    const columns: ColumnsType<InspirationSponsor> = [
        {
            title: "赞助内容",
            key: "content",
            render: (_, row) => (
                <div className="admin-sponsor-cell">
                    {row.coverUrl ? <img className="admin-sponsor-cover" src={resolveResourceAccessURL(row.coverUrl)} alt="" loading="lazy" /> : null}
                    <div className="admin-sponsor-meta">
                        <strong>{row.title}</strong>
                        <small>{row.sponsorName}</small>
                    </div>
                </div>
            ),
        },
        {
            title: "建议位置",
            dataIndex: "position",
            width: 96,
            render: (value: number) => `第 ${value} 位`,
        },
        {
            title: "投放时段",
            key: "window",
            width: 210,
            render: (_, row) => (
                <div className="admin-sponsor-window">
                    <span>起：{formatDateTime(row.startsAt)}</span>
                    <span>止：{formatDateTime(row.endsAt)}</span>
                </div>
            ),
        },
        {
            title: "状态",
            key: "status",
            width: 96,
            render: (_, row) => {
                const badge = sponsorStatus(row);
                return <AdminStatusBadge label={badge.label} tone={badge.tone} />;
            },
        },
        {
            title: "目标链接",
            dataIndex: "targetUrl",
            width: 120,
            render: (value: string) => (
                <a href={value} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1">
                    <span>打开链接</span>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                </a>
            ),
        },
        {
            title: "操作",
            key: "actions",
            width: 220,
            render: (_, row) => (
                <div className="admin-sponsor-actions">
                    <Button size="small" icon={<BarChart3 className="size-3.5" />} onClick={() => setStatsTarget(row)}>
                        统计
                    </Button>
                    <Button size="small" icon={<Pencil className="size-3.5" />} onClick={() => openEdit(row)}>
                        编辑
                    </Button>
                    <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => handleDelete(row)}>
                        下线
                    </Button>
                </div>
            ),
        },
    ];

    const statsColumns: ColumnsType<{ sponsorId: string; day: string; impressions: number; clicks: number }> = [
        { title: "日期（Asia/Shanghai）", dataIndex: "day", key: "day" },
        { title: "曝光", dataIndex: "impressions", key: "impressions", width: 100 },
        { title: "点击", dataIndex: "clicks", key: "clicks", width: 100 },
        { title: "参考点击率", key: "ctr", width: 110, render: (_, row) => formatCtr(row.impressions, row.clicks) },
    ];

    return (
        <AdminPageFrame
            title="灵感赞助"
            description="管理灵感列表中的少量赞助卡片投放（前台最多展示 3 条有效投放），并查看匿名去重的曝光与点击统计。"
            actions={
                <div className="admin-sponsor-actions">
                    <Button icon={<RefreshCw className="size-4" />} loading={listQuery.isFetching} onClick={() => void listQuery.refetch()}>
                        刷新
                    </Button>
                    <Button type="primary" icon={<Plus className="size-4" />} onClick={openCreate}>
                        新建赞助
                    </Button>
                </div>
            }
        >
            {listQuery.isError ? <Alert type="error" showIcon className="mb-4" title="赞助列表加载失败" description={listQuery.error.message} action={<Button onClick={() => void listQuery.refetch()}>重试</Button>} /> : null}
            <AdminDataTable
                table={{
                    rowKey: "id",
                    columns,
                    dataSource: listQuery.data?.entries ?? [],
                    loading: listQuery.isLoading,
                    pagination: false,
                }}
                empty={<AdminTableEmpty title="暂无赞助配置" description="前台没有有效投放时不会显示空广告位；可点击右上角新建赞助卡片。" />}
                footer={
                    <PaginationBar
                        current={page}
                        pageSize={pageSize}
                        total={listQuery.data?.total ?? 0}
                        onChange={(nextPage, nextSize) => {
                            setPage(nextPage);
                            setPageSize(nextSize);
                        }}
                    />
                }
            />

            <AdminDrawer
                open={editorOpen}
                title={editing ? `编辑赞助 · ${editing.title}` : "新建灵感赞助"}
                onClose={closeEditor}
                footer={
                    <div className="admin-sponsor-drawer-footer">
                        <Button disabled={saving} onClick={closeEditor}>
                            取消
                        </Button>
                        <Button type="primary" loading={saving} onClick={() => void handleSave()}>
                            {editing ? "保存修改" : "创建赞助"}
                        </Button>
                    </div>
                }
            >
                <Form form={form} layout="vertical" disabled={saving}>
                    <Form.Item name="title" label="卡片标题" rules={[{ required: true, whitespace: true, message: "请填写卡片标题" }]}>
                        <Input maxLength={80} showCount placeholder="例如：春季短剧创作工具限时福利" />
                    </Form.Item>
                    <Form.Item name="sponsorName" label="赞助方名称" rules={[{ required: true, whitespace: true, message: "请填写赞助方名称" }]}>
                        <Input maxLength={60} showCount placeholder="明确标示合作方或品牌名称" />
                    </Form.Item>
                    <Form.Item name="description" label="简短说明（可选）">
                        <Input.TextArea rows={2} maxLength={200} showCount placeholder="补充合作亮点或活动说明" />
                    </Form.Item>
                    <Form.Item name="coverUrl" label="封面图片地址" rules={[{ required: true, whitespace: true, message: "请填写封面图片地址" }]}>
                        <Input inputMode="url" placeholder="https://... 或站内资源地址" />
                    </Form.Item>
                    {coverUrlWatch?.trim() ? (
                        <div className="admin-sponsor-cover-preview">
                            <img src={resolveResourceAccessURL(coverUrlWatch.trim())} alt="封面预览" />
                        </div>
                    ) : null}
                    <Form.Item name="targetUrl" label="跳转目标链接" rules={[{ required: true, whitespace: true, message: "请填写目标链接" }]}>
                        <Input inputMode="url" placeholder="https://... 或 /inspirations/<id>" />
                    </Form.Item>
                    <Form.Item name="inspirationId" label="关联灵感 ID（可选）" extra="填写后目标链接须为该灵感详情页；关联灵感未通过审核时前台不会展示。">
                        <Input maxLength={80} placeholder="留空表示普通外部合作卡片" />
                    </Form.Item>
                    <div className="admin-sponsor-form-grid">
                        <Form.Item name="position" label="建议插入位置" rules={[{ required: true, message: "请填写位置" }]}>
                            <InputNumber min={1} max={100} precision={0} style={{ width: "100%" }} />
                        </Form.Item>
                        <Form.Item name="enabled" label="投放状态" valuePropName="checked">
                            <Switch />
                        </Form.Item>
                    </div>
                    <div className="admin-sponsor-form-grid">
                        <Form.Item name="startsAt" label="开始时间" rules={[{ required: true, message: "请选择开始时间" }]}>
                            <input type="datetime-local" className="admin-sponsor-datetime" />
                        </Form.Item>
                        <Form.Item name="endsAt" label="结束时间" rules={[{ required: true, message: "请选择结束时间" }]} extra={`单次投放不超过 ${MAX_CAMPAIGN_DAYS} 天`}>
                            <input type="datetime-local" className="admin-sponsor-datetime" />
                        </Form.Item>
                    </div>
                </Form>
            </AdminDrawer>

            <AdminDrawer
                open={Boolean(statsTarget)}
                title={statsTarget ? `投放统计 · ${statsTarget.title}` : "投放统计"}
                onClose={() => setStatsTarget(null)}
                footer={
                    <div className="admin-sponsor-drawer-footer">
                        <Button onClick={() => setStatsTarget(null)}>关闭</Button>
                    </div>
                }
            >
                <Alert type="info" showIcon className="admin-sponsor-stats-notice" title="匿名去重运营参考" description="按 Asia/Shanghai 自然日及匿名访客 Cookie 去重统计，仅作投放效果参考，不作为实际人数、成交、收入或计费凭据。" />
                <div className="admin-sponsor-stats-toolbar">
                    <div className="admin-sponsor-stats-dates">
                        <label>
                            <span>开始日期</span>
                            <input type="date" className="admin-sponsor-datetime" value={statsFrom} onChange={(event) => setStatsFrom(event.target.value)} />
                        </label>
                        <label>
                            <span>结束日期</span>
                            <input type="date" className="admin-sponsor-datetime" value={statsTo} onChange={(event) => setStatsTo(event.target.value)} />
                        </label>
                    </div>
                    <div className="admin-sponsor-stats-presets">
                        <Button
                            size="small"
                            onClick={() => {
                                setStatsFrom(shanghaiDateOffset(6));
                                setStatsTo(shanghaiDateOffset(0));
                            }}
                        >
                            近 7 天
                        </Button>
                        <Button
                            size="small"
                            onClick={() => {
                                setStatsFrom(shanghaiDateOffset(13));
                                setStatsTo(shanghaiDateOffset(0));
                            }}
                        >
                            近 14 天
                        </Button>
                        <Button
                            size="small"
                            onClick={() => {
                                setStatsFrom(shanghaiDateOffset(29));
                                setStatsTo(shanghaiDateOffset(0));
                            }}
                        >
                            近 30 天
                        </Button>
                    </div>
                </div>
                {!statsRangeValid ? (
                    <Alert type="warning" showIcon className="mb-4" title={`日期范围无效，请选择 1 至 ${MAX_CAMPAIGN_DAYS} 天内的有效区间`} />
                ) : statsQuery.isError ? (
                    <Alert type="error" showIcon className="mb-4" title="统计加载失败" description={statsQuery.error.message} action={<Button onClick={() => void statsQuery.refetch()}>重试</Button>} />
                ) : (
                    <>
                        <div className="admin-sponsor-stats-tiles">
                            <AdminStatTile label="区间总曝光" value={statsSummary.impressions} />
                            <AdminStatTile label="区间总点击" value={statsSummary.clicks} />
                            <AdminStatTile label="参考点击率" value={statsSummary.ctr} />
                        </div>
                        <AdminDataTable
                            table={{
                                rowKey: "day",
                                columns: statsColumns,
                                dataSource: statsQuery.data?.days ?? [],
                                loading: statsQuery.isLoading,
                                pagination: false,
                            }}
                            skeletonColumns={4}
                            skeletonRows={5}
                            empty={<AdminTableEmpty title="暂无统计数据" description="所选日期范围内没有曝光或点击记录（无事件日期不返回行）。" />}
                        />
                    </>
                )}
            </AdminDrawer>
        </AdminPageFrame>
    );
}
