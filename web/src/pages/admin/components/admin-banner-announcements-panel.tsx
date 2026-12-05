import { App, Button, ColorPicker, DatePicker, Form, Input, InputNumber, Popconfirm, Radio, Select, Switch } from "antd";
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
    BANNER_STYLE_DEFAULT_PRESET,
    BANNER_STYLE_PRESET_GROUPS,
    BANNER_STYLE_PRESETS,
    bannerNoticeTypeLabel,
    bannerPaletteContrast,
    bannerStylePresetMeta,
    isBannerPalette,
    normalizeBannerNoticeType,
    type BannerCountdownMode,
    type BannerNoticeType,
    type BannerPalette,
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
    link?: string;
    status: boolean;
    sortOrder?: number;
    dateRange?: [Dayjs | null, Dayjs | null] | null;
};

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
                countdownAt: values.countdownMode === "none" ? null : values.countdownAt!.toISOString(),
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
        countdownAt: countdownMode !== "none" && countdownAt?.isValid() ? countdownAt.toISOString() : null,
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
                <Form
                    form={form}
                    layout="vertical"
                    className="admin-banner-form"
                    disabled={submitting}
                    // 表单比弹窗高时在表单内部滚动，底部按钮始终可见；下拉层由 AntD 挂到 body，不会被裁剪。
                    style={{ maxHeight: "68vh", overflowY: "auto", paddingRight: 4 }}
                    onFinish={(values) => void handleSubmit(values)}
                    onValuesChange={(changed) => {
                        setDirty(true);
                        if (changed.countdownMode === "none") form.setFieldValue("countdownAt", null);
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
                            help={titleMissing ? "请输入常驻通知标题" : titleTooLong ? `已超出 ${BANNER_TITLE_MAX_CHARS} 个字符上限` : "支持选区样式与 emoji 素材，窄屏自动适配标题空间"}
                        >
                            <BannerTitleEditor
                                key={dialog?.mode === "edit" ? dialog.banner.id : "create"}
                                value={titleRuns}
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
                        <Form.Item name="link" label="跳转链接（可选）" extra="支持 https:// 外链或以 / 开头的站内路径（如 /projects）；留空表示不可点击" rules={[{ max: 500, message: "链接最多 500 字符" }]}>
                            <Input maxLength={500} placeholder="https://… 或 /projects" />
                        </Form.Item>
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
                                                    <span className="announcement-banner admin-banner-preset-swatch" data-preset={preset.key} style={bannerAnnouncementBarStyle({ stylePreset: preset.key, palette: null })} aria-hidden="true">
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
                            <Form.Item name="countdownMode" label="倒计时" extra="倒计时放在公告最前方，与展示有效期独立" rules={[{ required: true }]}>
                                <Select
                                    options={[
                                        { value: "none", label: "不显示" },
                                        { value: "start", label: "距开始" },
                                        { value: "end", label: "距结束" },
                                    ]}
                                    aria-label="倒计时模式"
                                />
                            </Form.Item>
                            {countdownMode !== "none" ? (
                                <Form.Item
                                    name="countdownAt"
                                    label={countdownMode === "start" ? "开始时刻" : "结束时刻"}
                                    rules={[{ required: true, message: "请选择倒计时目标时间" }]}
                                    extra={countdownMode === "start" ? "到时后显示已开始" : "到时后停止展示本条公告"}
                                >
                                    <DatePicker showTime format="YYYY-MM-DD HH:mm" className="w-full" />
                                </Form.Item>
                            ) : null}
                        </div>

                        <Form.Item name="status" label="发布状态" valuePropName="checked">
                            <Switch checkedChildren="启用" unCheckedChildren="禁用" />
                        </Form.Item>
                        <Form.Item name="sortOrder" label="展示顺序" extra="数字越小越靠前；相同顺序按创建时间倒序">
                            <InputNumber min={0} max={999999} precision={0} className="w-full" />
                        </Form.Item>

                        <Form.Item name="dateRange" label="有效期（可选）" extra="留空表示长期有效；设置时间段后仅在有效期内于前台展示">
                            <DatePicker.RangePicker showTime format="YYYY-MM-DD HH:mm" className="w-full" />
                        </Form.Item>
                    </section>

                    <section className="admin-banner-form-section" aria-labelledby="banner-preview-heading">
                        <h3 id="banner-preview-heading">前台效果预览</h3>
                        <BannerNoticePreview banner={previewBanner} />
                    </section>
                </Form>
            </AdminModal>
        </div>
    );
}
