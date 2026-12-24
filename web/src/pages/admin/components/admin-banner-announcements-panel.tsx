import { App, Button, Checkbox, ColorPicker, DatePicker, Form, Input, InputNumber, Popconfirm, Radio, Select, Switch } from "antd";
import { AdminModal } from "@/pages/admin/ui/overlays";
import type { ColumnsType } from "antd/es/table";
import { Trash2, Edit3, Search } from "lucide-react";
import dayjs, { type Dayjs } from "dayjs";
import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BannerAnnouncementArtwork, BannerAnnouncementEmblem, bannerAnnouncementBarStyle } from "@/components/layout/banner-announcement-content";

import { createAdminBanner, deleteAdminBanner, listAdminBanners, updateAdminBanner, type AdminBannerPayload, type BannerAnnouncement } from "@/services/api/announcements";
import {
    BANNER_NOTICE_DEFAULT_TYPE,
    BANNER_QUICK_LINKS,
    BANNER_STYLE_DEFAULT_PRESET,
    BANNER_STYLE_PRESET_GROUPS,
    BANNER_STYLE_PRESETS,
    BANNER_WEEKDAY_OPTIONS,
    bannerNoticeTypeLabel,
    bannerPaletteContrast,
    bannerStylePresetMeta,
    isBannerPalette,
    normalizeBannerNoticeType,
    type BannerCountdownMode,
    type BannerNoticeType,
    type BannerPalette,
    type BannerRecurringSchedule,
    type BannerStylePreset,
} from "@/lib/announcements/banner-notice";
import { BANNER_TITLE_MAX_CHARS, bannerTitleCharCount, bannerTitlePlainText, normalizeBannerTitleRuns, type BannerTitleRun } from "@/lib/announcements/banner-title";
import { AdminDataTable } from "./admin-ui";
import { AdminFieldTag, AdminRecordCell, AdminRecordTime } from "../ui/record";
import { BannerNoticeTypeSelector } from "./banner-notice-type-selector";
import { BannerNoticePreview, BannerTitleEditor } from "./banner-title-editor";

type FormValues = {
    noticeType: BannerNoticeType;
    stylePreset: BannerStylePreset;
    palette?: BannerPalette;
    labelText?: string;
    ctaLabel?: string;
    countdownMode: BannerCountdownMode;
    countdownAt?: Dayjs | null;
    scheduleWeekdays?: number[];
    scheduleStartTime?: string;
    scheduleEndTime?: string;
    scheduleWarmupHours?: number;
    scheduleAdjacentContinuous?: boolean;
    link?: string;
    status: boolean;
    sortOrder?: number;
    dateRange?: [Dayjs | null, Dayjs | null] | null;
};

function formatMinuteOfDay(minutes: number): string {
    if (minutes >= 1440) return "24:00";
    const clamped = Math.max(0, Math.min(1439, Math.trunc(minutes)));
    const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
    const mm = String(clamped % 60).padStart(2, "0");
    return `${hh}:${mm}`;
}

function parseMinuteOfDay(value?: string, fallback = 0): number {
    const trimmed = (value || "").trim();
    if (trimmed === "24:00" || trimmed === "23:59") return trimmed === "24:00" ? 1440 : 1439;
    const matched = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(trimmed);
    if (!matched) return fallback;
    return Number(matched[1]) * 60 + Number(matched[2]);
}

const WEEKLY_TIME_OPTIONS = Array.from({ length: 49 }, (_, index) => {
    const minutes = index * 30;
    const label = formatMinuteOfDay(minutes);
    return { value: label, label: minutes === 1440 ? "24:00（当日结束）" : label };
});

type BannerDialog = { mode: "create" } | { mode: "edit"; banner: BannerAnnouncement };

export default function AdminBannerAnnouncementsPanel({ createOpen, onCreateOpenChange }: { createOpen: boolean; onCreateOpenChange: (open: boolean) => void }) {
    const { message, modal } = App.useApp();
    const queryClient = useQueryClient();
    const [form] = Form.useForm<FormValues>();
    const linkValue = Form.useWatch("link", form);
    const stylePreset = Form.useWatch("stylePreset", form) || BANNER_STYLE_DEFAULT_PRESET;
    const paletteValue = Form.useWatch("palette", form);
    const labelText = Form.useWatch("labelText", form) || "";
    const ctaLabel = Form.useWatch("ctaLabel", form) || "";
    const countdownMode = Form.useWatch("countdownMode", form) || "none";
    const countdownAt = Form.useWatch("countdownAt", form);
    const dateRange = Form.useWatch("dateRange", form);
    const scheduleWeekdays = Form.useWatch("scheduleWeekdays", form);
    const scheduleStartTime = Form.useWatch("scheduleStartTime", form);
    const scheduleEndTime = Form.useWatch("scheduleEndTime", form);
    const scheduleWarmupHours = Form.useWatch("scheduleWarmupHours", form);
    const scheduleAdjacentContinuous = Form.useWatch("scheduleAdjacentContinuous", form);
    const [colorMode, setColorMode] = useState<"preset" | "solid" | "gradient">("preset");
    const [banners, setBanners] = useState<BannerAnnouncement[]>([]);
    const [keyword, setKeyword] = useState("");
    const [status, setStatus] = useState<string>("all");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [dialog, setDialog] = useState<BannerDialog | null>(null);
    const [titleRuns, setTitleRuns] = useState<BannerTitleRun[]>([]);
    const [noticeType, setNoticeType] = useState<BannerNoticeType>(BANNER_NOTICE_DEFAULT_TYPE);
    const [titleTouched, setTitleTouched] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    const reload = async (targetPage = page, targetPageSize = pageSize) => {
        setLoading(true);
        try {
            const data = await listAdminBanners({
                keyword: keyword.trim() || undefined,
                status: status === "all" ? undefined : status,
                page: targetPage,
                pageSize: targetPageSize,
            });
            setBanners(data.banners || []);
            setTotal(data.total || 0);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "读取常驻通知列表失败");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void reload(1, pageSize);
    }, [keyword, status]);

    const openCreate = useCallback(() => {
        setTitleRuns([]);
        setNoticeType(BANNER_NOTICE_DEFAULT_TYPE);
        setColorMode("preset");
        setTitleTouched(false);
        setDirty(false);
        form.resetFields();
        form.setFieldsValue({
            noticeType: BANNER_NOTICE_DEFAULT_TYPE,
            stylePreset: BANNER_STYLE_DEFAULT_PRESET,
            palette: { ...bannerStylePresetMeta(BANNER_STYLE_DEFAULT_PRESET).palette },
            labelText: "",
            ctaLabel: "",
            countdownMode: "none",
            countdownAt: null,
            scheduleWeekdays: [5],
            scheduleStartTime: "00:00",
            scheduleEndTime: "24:00",
            scheduleWarmupHours: 48,
            scheduleAdjacentContinuous: true,
            status: true,
            sortOrder: 0,
        });
        setDialog({ mode: "create" });
    }, [form]);

    // 父级的 createOpen 只是「请求新建」信号：消费后立即复位，避免它再次触发时把编辑中的内容重置掉。
    useEffect(() => {
        if (!createOpen) return;
        onCreateOpenChange(false);
        openCreate();
    }, [createOpen, onCreateOpenChange, openCreate]);

    const openEdit = (banner: BannerAnnouncement) => {
        const initialRuns = banner.titleRuns?.length ? banner.titleRuns : banner.title ? [{ text: banner.title }] : [];
        const type = normalizeBannerNoticeType(banner.noticeType);
        setTitleRuns(initialRuns);
        setNoticeType(type);
        setColorMode(banner.palette ? (banner.palette.background === banner.palette.gradient ? "solid" : "gradient") : "preset");
        setTitleTouched(false);
        setDirty(false);
        form.setFieldsValue({
            noticeType: type,
            stylePreset: banner.stylePreset,
            palette: { ...(banner.palette ?? bannerStylePresetMeta(banner.stylePreset).palette) },
            labelText: banner.labelText,
            ctaLabel: banner.ctaLabel,
            countdownMode: banner.countdownMode,
            countdownAt: banner.countdownAt ? dayjs(banner.countdownAt) : null,
            scheduleWeekdays: banner.schedule?.weekdays?.length ? banner.schedule.weekdays : [5],
            scheduleStartTime: banner.schedule ? formatMinuteOfDay(banner.schedule.startMinute) : "00:00",
            scheduleEndTime: banner.schedule ? formatMinuteOfDay(banner.schedule.endMinute) : "24:00",
            scheduleWarmupHours: banner.schedule?.warmupHours ?? 48,
            scheduleAdjacentContinuous: banner.schedule?.adjacentContinuous ?? true,
            link: banner.link || undefined,
            status: banner.status === "active",
            sortOrder: banner.sortOrder ?? 0,
            dateRange: banner.startsAt || banner.endsAt ? [banner.startsAt ? dayjs(banner.startsAt) : null, banner.endsAt ? dayjs(banner.endsAt) : null] : null,
        });
        setDialog({ mode: "edit", banner });
    };

    const requestClose = () => {
        if (submitting) return;
        if (!dirty) {
            setDialog(null);
            return;
        }
        modal.confirm({
            title: "放弃未保存的修改？",
            content: "关闭后本次编辑的内容不会保留。",
            okText: "放弃修改",
            cancelText: "继续编辑",
            okButtonProps: { danger: true },
            onOk: () => setDialog(null),
        });
    };

    const handleDelete = async (id: string) => {
        try {
            await deleteAdminBanner(id);
            message.success("常驻通知已删除");
            void queryClient.invalidateQueries({ queryKey: ["active-banner-announcements"] });
            void reload(page, pageSize);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        }
    };

    const handleToggleStatus = async (banner: BannerAnnouncement, nextStatus: boolean) => {
        try {
            await updateAdminBanner(banner.id, {
                title: banner.title,
                // 必须带上样式分段与通知类型：后端更新走显式字段表，漏传会把它们清空。
                titleRuns: banner.titleRuns,
                noticeType: normalizeBannerNoticeType(banner.noticeType),
                stylePreset: banner.stylePreset,
                palette: banner.palette,
                labelText: banner.labelText,
                ctaLabel: banner.ctaLabel,
                countdownMode: banner.countdownMode,
                countdownAt: banner.countdownAt,
                schedule: banner.schedule ?? null,
                link: banner.link,
                status: nextStatus ? "active" : "disabled",
                sortOrder: banner.sortOrder,
                startsAt: banner.startsAt,
                endsAt: banner.endsAt,
            });
            message.success(nextStatus ? "常驻通知已启用" : "常驻通知已禁用");
            void queryClient.invalidateQueries({ queryKey: ["active-banner-announcements"] });
            void reload(page, pageSize);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "更新状态失败");
        }
    };

    const handleSubmit = async (values: FormValues) => {
        setTitleTouched(true);
        const runs = normalizeBannerTitleRuns(titleRuns);
        const plain = bannerTitlePlainText(runs).trim();
        if (!plain || !runs.length) {
            message.error("请填写通知标题");
            return;
        }
        if (bannerTitleCharCount(runs) > BANNER_TITLE_MAX_CHARS) {
            message.error(`通知标题不能超过 ${BANNER_TITLE_MAX_CHARS} 个字符`);
            return;
        }
        const palette = colorMode === "preset" ? null : { ...values.palette!, ...(colorMode === "solid" ? { gradient: values.palette?.background || "" } : {}) };
        if (palette && !bannerPaletteContrast(palette).valid) {
            form.setFields([{ name: ["palette", "foreground"], errors: ["请调整文字或背景颜色，使两个背景端点的对比度均达到 4.5:1"] }]);
            form.scrollToField(["palette", "foreground"]);
            return;
        }
        setSubmitting(true);
        try {
            const startsAt = values.dateRange?.[0] ? values.dateRange[0].toISOString() : undefined;
            const endsAt = values.dateRange?.[1] ? values.dateRange[1].toISOString() : undefined;
            if (values.countdownMode === "auto") {
                if (!values.countdownAt || !endsAt || !dayjs(endsAt).isAfter(values.countdownAt)) {
                    message.error("选择「自动切换（距开始 → 距结束）」时，请同时填写活动开始时刻，以及晚于该时刻的有效期结束时间");
                    setSubmitting(false);
                    return;
                }
            }
            let schedule: BannerRecurringSchedule | null = null;
            if (values.countdownMode === "weekly") {
                const startMinute = parseMinuteOfDay(values.scheduleStartTime, 0);
                const endMinute = parseMinuteOfDay(values.scheduleEndTime, 1440);
                if (!values.scheduleWeekdays?.length) {
                    message.error("请至少勾选一个每周开启的星期");
                    setSubmitting(false);
                    return;
                }
                if (endMinute <= startMinute) {
                    message.error("每周活动的每日结束时间必须晚于开始时间");
                    setSubmitting(false);
                    return;
                }
                schedule = {
                    weekdays: [...values.scheduleWeekdays].sort((a, b) => a - b),
                    startMinute,
                    endMinute,
                    warmupHours: Math.max(0, Math.min(168, Math.trunc(values.scheduleWarmupHours ?? 48))),
                    adjacentContinuous: Boolean(values.scheduleAdjacentContinuous),
                };
            }
            const selectedNoticeType = values.noticeType || noticeType;
            const payload: AdminBannerPayload = {
                title: plain,
                titleRuns: runs,
                noticeType: selectedNoticeType,
                stylePreset: values.stylePreset,
                palette,
                labelText: values.labelText?.trim() || "",
                ctaLabel: values.ctaLabel?.trim() || "",
                countdownMode: values.countdownMode,
                countdownAt: values.countdownMode === "none" || values.countdownMode === "weekly" ? null : values.countdownAt!.toISOString(),
                schedule,
                link: values.link?.trim() || undefined,
                status: (values.status ? "active" : "disabled") as "active" | "disabled",
                sortOrder: values.sortOrder || 0,
                startsAt,
                endsAt,
            };

            if (dialog?.mode === "edit") {
                await updateAdminBanner(dialog.banner.id, payload);
                message.success("常驻通知已更新");
            } else {
                await createAdminBanner(payload);
                message.success("常驻通知已新建");
            }
            setDialog(null);
            form.resetFields();
            void queryClient.invalidateQueries({ queryKey: ["active-banner-announcements"] });
            void reload(1, pageSize);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存常驻通知失败");
        } finally {
            setSubmitting(false);
        }
    };

    const columns: ColumnsType<BannerAnnouncement> = [
        { title: "创建时间", dataIndex: "createdAt", key: "createdAt", width: 125, render: (date: string) => <AdminRecordTime value={date} /> },
        {
            title: "通知标题",
            dataIndex: "title",
            key: "title",
            render: (text: string, record) => <AdminRecordCell primary={text} secondary={record.link} />,
        },
        {
            title: "类型",
            key: "noticeType",
            width: 92,
            render: (_, record) => <AdminFieldTag>{bannerNoticeTypeLabel(record.noticeType)}</AdminFieldTag>,
        },
        {
            title: "外观",
            key: "stylePreset",
            width: 120,
            render: (_, record) => <AdminRecordCell primary={bannerStylePresetMeta(record.stylePreset).label} secondary={record.palette ? "自定义配色" : "模板配色"} />,
        },
        {
            title: "状态",
            dataIndex: "status",
            key: "status",
            width: 110,
            render: (value: string, record) => <Switch size="small" aria-label={`启用通知 ${record.title}`} checkedChildren="启用" unCheckedChildren="停用" checked={value === "active"} onChange={(checked) => void handleToggleStatus(record, checked)} />,
        },
        {
            title: "有效期",
            key: "validity",
            width: 280,
            render: (_, record) => {
                if (record.countdownMode === "weekly" && record.schedule?.weekdays?.length) {
                    const days = record.schedule.weekdays.map((wd) => BANNER_WEEKDAY_OPTIONS.find((opt) => opt.value === wd)?.shortLabel || `周${wd}`).join("、");
                    const range = `${formatMinuteOfDay(record.schedule.startMinute)}-${formatMinuteOfDay(record.schedule.endMinute)}`;
                    return <AdminRecordCell primary={`每${days} · ${range}`} secondary={record.schedule.warmupHours ? `提前 ${record.schedule.warmupHours}h 预告` : "仅活动期展示"} />;
                }
                if (!record.startsAt && !record.endsAt) {
                    return <AdminFieldTag>长期有效</AdminFieldTag>;
                }
                const startStr = record.startsAt ? dayjs(record.startsAt).format("YYYY-MM-DD HH:mm") : "不限";
                const endStr = record.endsAt ? dayjs(record.endsAt).format("YYYY-MM-DD HH:mm") : "不限";
                return <AdminRecordCell primary={`起 ${startStr}`} secondary={`止 ${endStr}`} />;
            },
        },
        {
            title: "操作",
            key: "action",
            width: 120,
            align: "right",
            render: (_, record) => (
                <div className="flex justify-end gap-1">
                    <Button type="text" size="small" icon={<Edit3 className="size-3.5" />} onClick={() => openEdit(record)}>
                        编辑
                    </Button>
                    <Popconfirm title="确认删除此常驻通知？" onConfirm={() => void handleDelete(record.id)}>
                        <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />}>
                            删除
                        </Button>
                    </Popconfirm>
                </div>
            ),
        },
    ];

    const hasFilters = Boolean(keyword.trim() || status !== "all");
    const titleMissing = titleTouched && (!titleRuns.length || !bannerTitlePlainText(titleRuns).trim());
    const titleTooLong = bannerTitleCharCount(titleRuns) > BANNER_TITLE_MAX_CHARS;
    const selectedPalette = paletteValue || bannerStylePresetMeta(stylePreset).palette;
    const previewPalette = colorMode === "preset" ? null : { ...selectedPalette, ...(colorMode === "solid" ? { gradient: selectedPalette.background } : {}) };
    const contrast = bannerPaletteContrast(previewPalette ?? bannerStylePresetMeta(stylePreset).palette);
    const previewSchedule: BannerRecurringSchedule | null =
        countdownMode === "weekly"
            ? {
                  weekdays: scheduleWeekdays?.length ? scheduleWeekdays : [5],
                  startMinute: parseMinuteOfDay(scheduleStartTime, 0),
                  endMinute: parseMinuteOfDay(scheduleEndTime, 1440),
                  warmupHours: scheduleWarmupHours ?? 48,
                  adjacentContinuous: Boolean(scheduleAdjacentContinuous),
              }
            : null;
    const previewBanner = {
        title: bannerTitlePlainText(titleRuns) || "通知标题预览",
        titleRuns,
        noticeType,
        stylePreset,
        palette: isBannerPalette(previewPalette) ? previewPalette : null,
        labelText,
        ctaLabel,
        link: linkValue?.trim() || "",
        countdownMode,
        countdownAt: countdownMode !== "none" && countdownMode !== "weekly" && countdownAt?.isValid() ? countdownAt.toISOString() : null,
        endsAt: dateRange?.[1]?.isValid() ? dateRange[1].toISOString() : undefined,
        schedule: previewSchedule,
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col pb-4">
            <AdminDataTable
                toolbar={
                    <Input
                        allowClear
                        aria-label="搜索常驻通知标题"
                        className="app-list-search"
                        prefix={<Search className="size-4 text-foreground/40" />}
                        value={keyword}
                        placeholder="搜索常驻通知标题"
                        onChange={(event) => {
                            setKeyword(event.target.value);
                            setPage(1);
                        }}
                    />
                }
                toolbarActive={hasFilters}
                toolbarFilters={
                    <Select
                        aria-label="按状态筛选常驻通知"
                        className="w-32"
                        value={status}
                        onChange={(value) => {
                            setStatus(value);
                            setPage(1);
                        }}
                        options={[
                            { label: "全部状态", value: "all" },
                            { label: "已启用", value: "active" },
                            { label: "已禁用", value: "disabled" },
                        ]}
                    />
                }
                onReset={() => {
                    setKeyword("");
                    setStatus("all");
                    setPage(1);
                }}
                table={{
                    rowKey: "id",
                    size: "small",
                    loading,
                    columns,
                    dataSource: banners,
                    tableLayout: "fixed",
                    scroll: { x: 960 },
                    pagination: {
                        current: page,
                        pageSize,
                        total,
                        onChange: (p, ps) => {
                            setPage(p);
                            setPageSize(ps);
                            void reload(p, ps);
                        },
                    },
                }}
            />

            <AdminModal
                title={dialog?.mode === "edit" ? "编辑常驻通知" : "新建常驻通知"}
                open={Boolean(dialog)}
                onCancel={requestClose}
                onOk={() => form.submit()}
                confirmLoading={submitting}
                centered
                destroyOnHidden
                width="min(880px, calc(100vw - 32px))"
            >
                <div className="admin-banner-sticky-preview" aria-label="前台效果实时预览">
                    <div className="admin-banner-sticky-preview-header">
                        <strong>前台效果实时预览</strong>
                        <span>修改任意选项即可在上方即时查看效果</span>
                    </div>
                    <BannerNoticePreview banner={previewBanner} />
                </div>

                <Form
                    form={form}
                    layout="vertical"
                    className="admin-banner-form"
                    disabled={submitting}
                    // 预览固定在上方，表单在下方独立滚动，底部按钮与顶部预览始终可见。
                    style={{ maxHeight: "56vh", overflowY: "auto", paddingRight: 4 }}
                    onFinish={(values) => void handleSubmit(values)}
                    onValuesChange={(changed) => {
                        setDirty(true);
                        if (changed.countdownMode === "none" || changed.countdownMode === "weekly") form.setFieldValue("countdownAt", null);
                        if (changed.stylePreset && colorMode === "preset") form.setFieldValue("palette", { ...bannerStylePresetMeta(changed.stylePreset).palette });
                    }}
                >
                    <section className="admin-banner-form-section" aria-labelledby="banner-content-heading">
                        <h3 id="banner-content-heading">通知内容</h3>
                        <Form.Item name="noticeType" label="内容分类" extra="用于区分公告用途，不影响样式和配色">
                            <BannerNoticeTypeSelector
                                value={noticeType}
                                onChange={(next) => {
                                    setNoticeType(next);
                                    form.setFieldValue("noticeType", next);
                                    setDirty(true);
                                }}
                            />
                        </Form.Item>

                        <Form.Item
                            label="通知标题"
                            required
                            validateStatus={titleMissing || titleTooLong ? "error" : undefined}
                            help={titleMissing ? "请输入常驻通知标题" : titleTooLong ? `已超出 ${BANNER_TITLE_MAX_CHARS} 个字符上限` : "支持选区样式与 emoji 素材，已根据当前模板自动推荐高对比重点文字配色"}
                        >
                            <BannerTitleEditor
                                key={dialog?.mode === "edit" ? dialog.banner.id : "create"}
                                value={titleRuns}
                                stylePreset={stylePreset}
                                palette={isBannerPalette(previewPalette) ? previewPalette : null}
                                onChange={(runs) => {
                                    setTitleRuns(runs);
                                    setDirty(true);
                                }}
                            />
                        </Form.Item>

                        <div className="admin-banner-form-columns">
                            <Form.Item name="labelText" label="小标签（可选）" rules={[{ max: 16, message: "小标签最多 16 个字符" }]}>
                                <Input maxLength={16} placeholder="例如：限时活动" />
                            </Form.Item>
                            <Form.Item name="ctaLabel" label="入口文字（可选）" extra="设置链接后展示；留空使用默认详情文字" rules={[{ max: 20, message: "入口文字最多 20 个字符" }]}>
                                <Input maxLength={20} placeholder="例如：了解活动" />
                            </Form.Item>
                        </div>
                        <Form.Item name="link" label="跳转链接或站内快捷动作（可选）" extra="支持一键点选打开充值弹窗 / 每日签到，或填写 https:// 外链与 / 站内路由" rules={[{ max: 500, message: "链接最多 500 字符" }]}>
                            <Input maxLength={500} placeholder="https://… 或 /wallet?tab=topup&category=credits 或 /projects" />
                        </Form.Item>
                        <div className="admin-banner-quick-links" role="group" aria-label="快捷动作预设">
                            <span className="admin-banner-quick-links-label">快捷动作：</span>
                            {BANNER_QUICK_LINKS.map((action) => {
                                const active = (linkValue || "").trim() === action.link;
                                return (
                                    <Button
                                        key={action.key}
                                        size="small"
                                        aria-pressed={active}
                                        className={active ? "is-active" : undefined}
                                        title={action.hint}
                                        onClick={() => {
                                            if (active) {
                                                form.setFieldValue("link", "");
                                            } else {
                                                form.setFieldValue("link", action.link);
                                                if (!form.getFieldValue("ctaLabel")?.trim()) {
                                                    form.setFieldValue("ctaLabel", action.defaultCta);
                                                }
                                            }
                                            setDirty(true);
                                        }}
                                    >
                                        {action.label}
                                    </Button>
                                );
                            })}
                        </div>
                    </section>

                    <section className="admin-banner-form-section" aria-labelledby="banner-style-heading">
                        <h3 id="banner-style-heading">外观样式</h3>
                        <Form.Item name="stylePreset" label="样式模板" rules={[{ required: true, message: "请选择样式模板" }]}>
                            <Radio.Group className="admin-banner-preset-groups" aria-label="样式模板">
                                {BANNER_STYLE_PRESET_GROUPS.map((group) => (
                                    <div key={group.key} className="admin-banner-preset-group">
                                        <span className="admin-banner-preset-group-title">{group.label}</span>
                                        <div className="admin-banner-preset-grid">
                                            {BANNER_STYLE_PRESETS.filter((preset) => preset.group === group.key).map((preset) => (
                                                <Radio key={preset.key} value={preset.key} className="admin-banner-preset-choice">
                                                    <span
                                                        className="announcement-banner admin-banner-preset-swatch"
                                                        data-preset={preset.key}
                                                        data-group={preset.group}
                                                        style={bannerAnnouncementBarStyle({ stylePreset: preset.key, palette: null })}
                                                        aria-hidden="true"
                                                    >
                                                        <BannerAnnouncementArtwork preset={preset.key} />
                                                        <BannerAnnouncementEmblem preset={preset.key} />
                                                        <span className="admin-banner-sample-lines">
                                                            <i />
                                                            <i />
                                                        </span>
                                                    </span>
                                                    <span>{preset.label}</span>
                                                </Radio>
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </Radio.Group>
                        </Form.Item>
                        <Form.Item label="配色方式" extra="自定义仅替换颜色，保留所选模板的装饰结构">
                            <Radio.Group
                                value={colorMode}
                                aria-label="配色方式"
                                onChange={(event) => {
                                    const next = event.target.value as typeof colorMode;
                                    if (colorMode === "preset" && next !== "preset") form.setFieldValue("palette", { ...bannerStylePresetMeta(stylePreset).palette });
                                    setColorMode(next);
                                    setDirty(true);
                                }}
                                options={[
                                    { label: "模板配色", value: "preset" },
                                    { label: "自定义纯色", value: "solid" },
                                    { label: "自定义渐变", value: "gradient" },
                                ]}
                            />
                        </Form.Item>
                        {colorMode !== "preset" ? (
                            <div className="admin-banner-colors">
                                {(
                                    [
                                        { key: "background", label: colorMode === "solid" ? "背景颜色" : "渐变起点" },
                                        ...(colorMode === "gradient" ? [{ key: "gradient", label: "渐变终点" }] : []),
                                        { key: "foreground", label: "文字颜色" },
                                        { key: "accent", label: "按钮与装饰" },
                                    ] as { key: keyof BannerPalette; label: string }[]
                                ).map((field) => (
                                    <Form.Item
                                        key={field.key}
                                        name={["palette", field.key]}
                                        label={field.label}
                                        getValueFromEvent={(color) => color.toHexString().toUpperCase()}
                                        rules={[{ required: true, pattern: /^#[0-9A-Fa-f]{6}$/, message: "请选择不透明的六位 HEX 颜色" }]}
                                    >
                                        <ColorPicker format="hex" disabledAlpha showText aria-label={field.label} />
                                    </Form.Item>
                                ))}
                            </div>
                        ) : null}
                        <p className={`admin-banner-contrast${contrast.valid ? "" : " is-error"}`} role={contrast.valid ? "status" : "alert"}>
                            {contrast.foreground === null ? "请选择完整的不透明配色" : `文字最低对比度 ${contrast.foreground.toFixed(2)}:1${contrast.valid ? "，符合 4.5:1 要求" : "，请调整文字或背景颜色达到 4.5:1"}`}
                        </p>
                    </section>

                    <section className="admin-banner-form-section" aria-labelledby="banner-time-heading">
                        <h3 id="banner-time-heading">时间与发布</h3>
                        <div className="admin-banner-form-columns">
                            <Form.Item name="countdownMode" label="倒计时模式" extra="倒计时排在公告最前方；支持自动切换「距开始 → 距结束」与每周循环" rules={[{ required: true }]}>
                                <Select
                                    options={[
                                        { value: "none", label: "不显示倒计时" },
                                        { value: "weekly", label: "每周周期活动（未开始显示距开始，开始后显示距结束）" },
                                        { value: "auto", label: "单次双阶段（未开始显示距开始，到点切为距结束）" },
                                        { value: "start", label: "仅倒计时距开始" },
                                        { value: "end", label: "仅倒计时距结束" },
                                    ]}
                                    aria-label="倒计时模式"
                                />
                            </Form.Item>
                            {countdownMode === "start" || countdownMode === "end" || countdownMode === "auto" ? (
                                <Form.Item
                                    name="countdownAt"
                                    label={countdownMode === "end" ? "结束时刻" : "活动开始时刻"}
                                    rules={[{ required: true, message: "请选择倒计时目标时间" }]}
                                    extra={countdownMode === "auto" ? "该时刻前显示「距开始」，到达该时刻后自动切换为「距结束」（搭配下方有效期结束时间）" : countdownMode === "start" ? "到时后显示已开始" : "到时后停止展示本条公告"}
                                >
                                    <DatePicker showTime format="YYYY-MM-DD HH:mm" className="w-full" />
                                </Form.Item>
                            ) : null}
                        </div>

                        {countdownMode === "weekly" ? (
                            <div className="admin-banner-weekly-box">
                                <Form.Item
                                    name="scheduleWeekdays"
                                    label="每周开启星期（按北京时间 UTC+8）"
                                    rules={[{ required: true, type: "array", min: 1, message: "请至少选择一个活动星期" }]}
                                    extra="例如勾选「周四、周五」，活动未到时自动显示「距开始」，开启后自动显示「距结束」"
                                >
                                    <Checkbox.Group options={BANNER_WEEKDAY_OPTIONS.map((item) => ({ label: item.shortLabel, value: item.value }))} />
                                </Form.Item>
                                <div className="admin-banner-form-columns">
                                    <Form.Item name="scheduleStartTime" label="每日开启时刻" rules={[{ required: true }]}>
                                        <Select options={WEEKLY_TIME_OPTIONS.slice(0, 48)} aria-label="每周活动开始时刻" />
                                    </Form.Item>
                                    <Form.Item name="scheduleEndTime" label="每日结束时刻" rules={[{ required: true }]}>
                                        <Select options={WEEKLY_TIME_OPTIONS.slice(1)} aria-label="每周活动结束时刻" />
                                    </Form.Item>
                                </div>
                                <div className="admin-banner-form-columns">
                                    <Form.Item name="scheduleWarmupHours" label="提前多久展示「距开始」预告" extra="选「全周常驻」则平时一直倒数距开始；选「仅活动期」则时间没到不显示">
                                        <Select
                                            options={[
                                                { value: 0, label: "仅活动期间展示（未开始时隐藏）" },
                                                { value: 12, label: "提前 12 小时显示「距开始」" },
                                                { value: 24, label: "提前 24 小时（1 天）显示「距开始」" },
                                                { value: 48, label: "提前 48 小时（2 天）显示「距开始」" },
                                                { value: 72, label: "提前 72 小时（3 天）显示「距开始」" },
                                                { value: 168, label: "全周常驻预告（随时显示距下次开始）" },
                                            ]}
                                        />
                                    </Form.Item>
                                    <Form.Item name="scheduleAdjacentContinuous" label="连续多日合并计时" valuePropName="checked" extra="全天活动（00:00-24:00）且勾选相邻日（如周四+周五）时，周四开启后直接倒数至周五 24:00 结束">
                                        <Switch checkedChildren="合并" unCheckedChildren="按天" />
                                    </Form.Item>
                                </div>
                            </div>
                        ) : null}

                        <Form.Item name="status" label="发布状态" valuePropName="checked">
                            <Switch checkedChildren="启用" unCheckedChildren="禁用" />
                        </Form.Item>
                        <Form.Item name="sortOrder" label="展示顺序" extra="数字越小越靠前；相同顺序按创建时间倒序">
                            <InputNumber min={0} max={999999} precision={0} className="w-full" />
                        </Form.Item>

                        <Form.Item
                            name="dateRange"
                            label={countdownMode === "auto" ? "总展示有效期（必填结束时间）" : "总展示有效期（可选）"}
                            extra={countdownMode === "auto" ? "起始时间留空则立即开始预热倒数；结束时间即为第二阶段「距结束」的目标时间" : "留空表示长期有效；设置时间段后仅在有效期内于前台展示"}
                        >
                            <DatePicker.RangePicker showTime format="YYYY-MM-DD HH:mm" className="w-full" />
                        </Form.Item>
                    </section>
                </Form>
            </AdminModal>
        </div>
    );
}
