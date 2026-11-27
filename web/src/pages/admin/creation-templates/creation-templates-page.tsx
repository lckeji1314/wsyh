import { App, Button, Input, InputNumber, Segmented, Select, Switch, Upload } from "antd";
import type { ColumnsType } from "antd/es/table";
import { CloudUpload, Edit3, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { AdminPageFrame } from "@/pages/admin/components/admin-shell";
import { AdminDataTable, AdminStatusBadge, type AdminStatusTone } from "@/pages/admin/components/admin-ui";
import { AdminModal } from "@/pages/admin/ui/overlays";
import { platforms } from "@/pages/ecommerce/catalog";
import {
    deleteAdminCreationTemplate,
    listAdminCreationTemplates,
    reviewAdminCreationTemplate,
    saveAdminCreationTemplate,
    setAdminCreationTemplateEnabled,
    type CreationTemplate,
    type CreationTemplateArea,
    type CreationTemplateConfig,
    type CreationTemplateStatus,
    type CreationTemplateTarget,
} from "@/services/api/creation-templates";
import { uploadResourceFile } from "@/services/api/resources";
import { listWorkbenchTools, resolveWorkbenchResourceURL, type WorkbenchTool } from "@/services/api/workbench";

import "./creation-templates-page.css";

type TemplateDraft = {
    id?: string;
    title: string;
    description: string;
    coverResourceId: string;
    coverUrl: string;
    area: CreationTemplateArea;
    launchTarget: CreationTemplateTarget;
    workbenchToolId: string;
    canvasShareToken: string;
    mode: "image" | "video" | "text";
    prompt: string;
    ratio: string;
    seconds: string;
    platform: string;
    category: string;
    instruction: string;
    count: number;
    homepageVisible: boolean;
    homepageOrder: number;
    sortOrder: number;
    enabled: boolean;
};

function emptyDraft(): TemplateDraft {
    return {
        title: "",
        description: "",
        coverResourceId: "",
        coverUrl: "",
        area: "image",
        launchTarget: "create",
        workbenchToolId: "",
        canvasShareToken: "",
        mode: "image",
        prompt: "",
        ratio: "",
        seconds: "",
        platform: "",
        category: "",
        instruction: "",
        count: 1,
        homepageVisible: false,
        homepageOrder: 0,
        sortOrder: 0,
        enabled: false,
    };
}

function draftFromTemplate(template: CreationTemplate): TemplateDraft {
    const config = template.config || {};
    return {
        id: template.id,
        title: template.title,
        description: template.description || "",
        coverResourceId: template.coverResourceId || "",
        coverUrl: template.coverUrl || "",
        area: template.area,
        launchTarget: template.launchTarget,
        workbenchToolId: template.workbenchToolId || "",
        canvasShareToken: template.canvasShareToken || "",
        mode: config.mode === "video" || config.mode === "text" ? config.mode : "image",
        prompt: config.prompt || "",
        ratio: config.ratio || "",
        seconds: config.seconds || "",
        platform: config.platform || "",
        category: config.category || "",
        instruction: config.instruction || "",
        count: config.count || 1,
        homepageVisible: template.homepageVisible,
        homepageOrder: template.homepageOrder,
        sortOrder: template.sortOrder,
        enabled: template.enabled,
    };
}

function configFromDraft(draft: TemplateDraft): CreationTemplateConfig {
    if (draft.launchTarget === "create") {
        return {
            mode: draft.mode,
            prompt: draft.prompt.trim(),
            ...(draft.ratio.trim() ? { ratio: draft.ratio.trim() } : {}),
            ...(draft.seconds.trim() ? { seconds: draft.seconds.trim() } : {}),
        };
    }
    if (draft.launchTarget === "ecommerce") {
        return {
            instruction: draft.instruction.trim(),
            ...(draft.platform ? { platform: draft.platform } : {}),
            ...(draft.category.trim() ? { category: draft.category.trim() } : {}),
            count: draft.count,
        };
    }
    return {};
}

const targetLabels: Record<CreationTemplateTarget, string> = {
    workbench: "工作台工具",
    create: "创作页默认值",
    canvas: "画布分享",
    ecommerce: "电商 Agent",
};

const areaLabels: Record<CreationTemplateArea, string> = {
    image: "图片",
    video: "视频",
    text: "文本",
    canvas: "画布",
    ecommerce: "电商",
};

const targetAreas: Record<CreationTemplateTarget, CreationTemplateArea[]> = {
    workbench: ["image", "video"],
    create: ["image", "video", "text"],
    canvas: ["canvas"],
    ecommerce: ["ecommerce"],
};

const statusMeta: Record<CreationTemplateStatus, { label: string; tone: AdminStatusTone }> = {
    draft: { label: "草稿", tone: "neutral" },
    pending: { label: "待审核", tone: "warning" },
    published: { label: "已发布", tone: "success" },
    rejected: { label: "未通过", tone: "error" },
    archived: { label: "已归档", tone: "neutral" },
};

function templateStatusMeta(template: CreationTemplate) {
    if (template.ownerType === "user") {
        if (template.visibility !== "public") return { label: "仅自己", tone: "neutral" as AdminStatusTone };
        return statusMeta[template.status || "pending"] || statusMeta.pending;
    }
    return template.enabled ? statusMeta.published : statusMeta.draft;
}

export default function CreationTemplatesAdminPage() {
    const { message, modal } = App.useApp();
    const [templates, setTemplates] = useState<CreationTemplate[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [query, setQuery] = useState("");
    const [scope, setScope] = useState<"all" | "pending">("all");
    const [editorOpen, setEditorOpen] = useState(false);
    const [draft, setDraft] = useState<TemplateDraft>(emptyDraft);
    const [workbenchTools, setWorkbenchTools] = useState<WorkbenchTool[]>([]);
    const [reviewingId, setReviewingId] = useState("");
    const [rejecting, setRejecting] = useState<CreationTemplate | null>(null);
    const [rejectNote, setRejectNote] = useState("");

    const reload = async () => {
        setLoading(true);
        try {
            setTemplates(await listAdminCreationTemplates());
        } catch (error) {
            message.error(error instanceof Error ? error.message : "模板加载失败");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void reload();
    }, []);

    useEffect(() => {
        if (!editorOpen || draft.launchTarget !== "workbench") return;
        const kind = draft.area === "video" ? "video" : "image";
        let cancelled = false;
        void listWorkbenchTools(kind, undefined, true)
            .then((response) => {
                if (!cancelled) setWorkbenchTools(response.tools);
            })
            .catch(() => {
                if (!cancelled) setWorkbenchTools([]);
            });
        return () => {
            cancelled = true;
        };
    }, [editorOpen, draft.launchTarget, draft.area]);

    const visible = useMemo(() => {
        const keyword = query.trim().toLowerCase();
        const scoped = scope === "pending" ? templates.filter((template) => template.ownerType === "user" && template.status === "pending") : templates;
        return keyword ? scoped.filter((template) => template.title.toLowerCase().includes(keyword)) : scoped;
    }, [query, scope, templates]);

    const pendingCount = useMemo(() => templates.filter((template) => template.ownerType === "user" && template.status === "pending").length, [templates]);

    const openEditor = (template?: CreationTemplate) => {
        setDraft(template ? draftFromTemplate(template) : emptyDraft());
        setWorkbenchTools([]);
        setEditorOpen(true);
    };

    const chooseTarget = (target: CreationTemplateTarget) => {
        setDraft((current) => ({
            ...current,
            launchTarget: target,
            area: targetAreas[target].includes(current.area) ? current.area : targetAreas[target][0],
            workbenchToolId: target === "workbench" ? current.workbenchToolId : "",
            canvasShareToken: target === "canvas" ? current.canvasShareToken : "",
        }));
    };

    const chooseArea = (area: CreationTemplateArea) => {
        setDraft((current) => ({
            ...current,
            area,
            workbenchToolId: current.launchTarget === "workbench" ? "" : current.workbenchToolId,
            mode: area === "video" ? "video" : area === "text" ? "text" : "image",
        }));
    };

    const save = async () => {
        if (!draft.title.trim()) {
            message.error("请填写模板标题");
            return;
        }
        if (draft.enabled && !draft.coverResourceId && !draft.coverUrl.trim()) {
            message.error("发布模板前必须设置封面");
            return;
        }
        if (draft.launchTarget === "workbench" && !draft.workbenchToolId) {
            message.error("请选择工作台工具");
            return;
        }
        if (draft.launchTarget === "canvas" && !draft.canvasShareToken.trim()) {
            message.error("请填写画布公开分享 Token");
            return;
        }
        setSaving(true);
        try {
            await saveAdminCreationTemplate({
                id: draft.id,
                title: draft.title.trim(),
                description: draft.description.trim(),
                coverResourceId: draft.coverResourceId,
                coverUrl: draft.coverResourceId ? "" : draft.coverUrl.trim(),
                area: draft.area,
                launchTarget: draft.launchTarget,
                workbenchToolId: draft.workbenchToolId,
                canvasShareToken: draft.canvasShareToken.trim(),
                config: configFromDraft(draft),
                homepageVisible: draft.homepageVisible,
                homepageOrder: draft.homepageOrder,
                sortOrder: draft.sortOrder,
                enabled: draft.enabled,
            });
            message.success(draft.id ? "模板已更新" : "模板已创建");
            setEditorOpen(false);
            await reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "模板保存失败");
        } finally {
            setSaving(false);
        }
    };

    const toggle = async (template: CreationTemplate, enabled: boolean) => {
        try {
            await setAdminCreationTemplateEnabled(template.id, enabled);
            message.success(enabled ? "模板已发布" : "模板已下线");
            await reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "模板状态更新失败");
        }
    };

    const approve = async (template: CreationTemplate) => {
        setReviewingId(template.id);
        try {
            await reviewAdminCreationTemplate(template.id, true);
            message.success("模板已通过审核");
            await reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "模板审核失败");
        } finally {
            setReviewingId("");
        }
    };

    const reject = async () => {
        if (!rejecting) return;
        setReviewingId(rejecting.id);
        try {
            await reviewAdminCreationTemplate(rejecting.id, false, rejectNote.trim());
            message.success(rejecting.status === "published" ? "模板已下架" : "模板已拒绝");
            setRejecting(null);
            setRejectNote("");
            await reload();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "模板审核失败");
        } finally {
            setReviewingId("");
        }
    };

    const remove = (template: CreationTemplate) => {
        modal.confirm({
            title: "删除模板",
            content: `确定删除「${template.title}」？首页和模板中心将不再显示。`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await deleteAdminCreationTemplate(template.id);
                    message.success("模板已删除");
                    await reload();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "模板删除失败");
                }
            },
        });
    };

    const columns: ColumnsType<CreationTemplate> = [
        {
            title: "模板",
            dataIndex: "title",
            render: (_, template) => (
                <div className="admin-creation-template-main">
                    <span className="admin-creation-template-cover">{template.coverUrl ? <img src={template.coverUrl} alt="" /> : null}</span>
                    <strong>{template.title}</strong>
                </div>
            ),
        },
        { title: "来源", dataIndex: "ownerType", width: 96, align: "center", render: (value: string | undefined) => (value === "user" ? "用户投稿" : "官方") },
        { title: "类型", dataIndex: "area", width: 90, align: "center", render: (value: CreationTemplateArea) => areaLabels[value] },
        { title: "打开方式", dataIndex: "launchTarget", width: 130, align: "center", render: (value: CreationTemplateTarget) => targetLabels[value] },
        {
            title: "首页",
            dataIndex: "homepageVisible",
            width: 90,
            align: "center",
            render: (value: boolean, template) => (template.ownerType === "user" ? "—" : value ? `第 ${template.homepageOrder || 1} 位` : "不展示"),
        },
        { title: "排序", dataIndex: "sortOrder", width: 80, align: "center", render: (value: number, template) => (template.ownerType === "user" ? "—" : value) },
        {
            title: "状态",
            dataIndex: "status",
            width: 150,
            align: "center",
            render: (_, template) => {
                const meta = templateStatusMeta(template);
                return (
                    <div className="admin-creation-template-status">
                        <AdminStatusBadge label={meta.label} tone={meta.tone} title={template.reviewNote || undefined} />
                        {template.ownerType === "user" ? (
                            <span className="text-xs text-[var(--admin-text-muted)]">{template.visibility === "public" ? "公开" : "私有"}</span>
                        ) : (
                            <Switch checked={template.enabled} aria-label={`${template.enabled ? "下线" : "发布"}${template.title}`} onChange={(checked) => void toggle(template, checked)} />
                        )}
                    </div>
                );
            },
        },
        {
            title: "操作",
            width: 230,
            align: "center",
            render: (_, template) => (
                <div className="admin-creation-template-actions">
                    {template.ownerType === "user" ? (
                        <>
                            {template.visibility === "public" && (template.status === "pending" || template.status === "rejected") ? (
                                <Button size="small" type="primary" loading={reviewingId === template.id} onClick={() => void approve(template)}>
                                    {template.status === "rejected" ? "重新通过" : "通过"}
                                </Button>
                            ) : null}
                            {template.visibility === "public" && (template.status === "pending" || template.status === "published") ? (
                                <Button
                                    size="small"
                                    danger
                                    onClick={() => {
                                        setRejecting(template);
                                        setRejectNote("");
                                    }}
                                >
                                    {template.status === "pending" ? "拒绝" : "下架"}
                                </Button>
                            ) : null}
                        </>
                    ) : (
                        <Button size="small" icon={<Edit3 className="size-3.5" />} onClick={() => openEditor(template)}>
                            编辑
                        </Button>
                    )}
                    <Button size="small" danger icon={<Trash2 className="size-3.5" />} aria-label={`删除${template.title}`} onClick={() => remove(template)} />
                </div>
            ),
        },
    ];

    return (
        <AdminPageFrame
            title="创作模板"
            description="配置首页与模板中心，审核用户公开投稿"
            scroll
            actions={
                <Button type="primary" icon={<Plus className="size-4" />} onClick={() => openEditor()}>
                    新建模板
                </Button>
            }
        >
            <div className="admin-creation-templates">
                <div className="admin-creation-templates-toolbar">
                    <Input aria-label="搜索创作模板" prefix={<Search className="size-4" />} placeholder="搜索模板标题" value={query} onChange={(event) => setQuery(event.target.value)} allowClear />
                    <Segmented
                        size="small"
                        value={scope}
                        onChange={(value) => setScope(value as "all" | "pending")}
                        options={[
                            { label: "全部", value: "all" },
                            { label: pendingCount ? `待审核 ${pendingCount}` : "待审核", value: "pending" },
                        ]}
                    />
                    <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={() => void reload()}>
                        刷新
                    </Button>
                </div>
                <AdminDataTable
                    table={{ className: "app-data-table", rowKey: "id", loading, pagination: false, columns, dataSource: visible, scroll: { x: 1040 } }}
                    empty={<div className="admin-creation-templates-empty">{scope === "pending" ? "没有待审核的用户模板。" : "还没有创作模板，新建后即可在首页和模板中心展示。"}</div>}
                />
            </div>

            <AdminModal
                title={draft.id ? "编辑创作模板" : "新建创作模板"}
                open={editorOpen}
                onCancel={() => !saving && !uploading && setEditorOpen(false)}
                onOk={() => void save()}
                okText={uploading ? "等待上传完成" : "保存"}
                okButtonProps={{ disabled: uploading }}
                cancelButtonProps={{ disabled: saving }}
                confirmLoading={saving}
                maskClosable={!saving && !uploading}
                keyboard={!saving && !uploading}
                closable={!saving && !uploading}
                width={760}
                destroyOnHidden
            >
                <div className="admin-creation-template-form">
                    <label>
                        <span>标题</span>
                        <Input maxLength={80} value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} placeholder="例如：电影感人物海报" />
                    </label>

                    <label>
                        <span>描述</span>
                        <Input.TextArea
                            maxLength={200}
                            showCount
                            autoSize={{ minRows: 2, maxRows: 3 }}
                            value={draft.description}
                            onChange={(event) => setDraft((current) => ({ ...current, description: event.target.value }))}
                            placeholder="一句话说明模板适合什么场景，展示在首页卡片上"
                        />
                    </label>

                    <div className="admin-creation-template-cover-field">
                        <span>封面</span>
                        <div className="admin-creation-template-cover-row">
                            <div className="admin-creation-template-cover-preview">{draft.coverUrl ? <img src={draft.coverUrl} alt="" /> : <span>4:5</span>}</div>
                            <div className="admin-creation-template-cover-actions">
                                <Upload
                                    accept="image/*"
                                    showUploadList={false}
                                    beforeUpload={async (file) => {
                                        setUploading(true);
                                        try {
                                            const resource = await uploadResourceFile(file, "image", { fileName: file.name });
                                            const url = await resolveWorkbenchResourceURL(resource.id, "original");
                                            setDraft((current) => ({ ...current, coverResourceId: resource.id, coverUrl: url || "" }));
                                        } catch (error) {
                                            message.error(error instanceof Error ? error.message : "封面上传失败");
                                        } finally {
                                            setUploading(false);
                                        }
                                        return false;
                                    }}
                                >
                                    <Button icon={<CloudUpload className="size-4" />} loading={uploading}>
                                        上传封面
                                    </Button>
                                </Upload>
                                <Input value={draft.coverUrl} onChange={(event) => setDraft((current) => ({ ...current, coverUrl: event.target.value, coverResourceId: "" }))} placeholder="或填写站内路径 / 公开图片地址" />
                            </div>
                        </div>
                    </div>

                    <div className="admin-creation-template-grid">
                        <label>
                            <span>打开方式</span>
                            <Select value={draft.launchTarget} onChange={chooseTarget} options={Object.entries(targetLabels).map(([value, label]) => ({ value, label }))} />
                        </label>
                        <label>
                            <span>类型</span>
                            <Select value={draft.area} onChange={chooseArea} options={targetAreas[draft.launchTarget].map((value) => ({ value, label: areaLabels[value] }))} />
                        </label>
                    </div>

                    {draft.launchTarget === "workbench" ? (
                        <label>
                            <span>工作台工具</span>
                            <Select
                                value={draft.workbenchToolId || undefined}
                                onChange={(value: string) => setDraft((current) => ({ ...current, workbenchToolId: value }))}
                                placeholder={workbenchTools.length ? "选择工具" : "当前类型还没有可用工具"}
                                options={workbenchTools.map((tool) => ({ value: tool.id, label: tool.name }))}
                                showSearch
                                optionFilterProp="label"
                            />
                        </label>
                    ) : null}

                    {draft.launchTarget === "canvas" ? (
                        <label>
                            <span>画布公开分享 Token</span>
                            <Input value={draft.canvasShareToken} onChange={(event) => setDraft((current) => ({ ...current, canvasShareToken: event.target.value }))} placeholder="从公开画布分享链接中复制 Token" />
                            <small>使用时会复制该公开快照到用户自己的画布，不会带入作者私有素材。</small>
                        </label>
                    ) : null}

                    {draft.launchTarget === "create" ? (
                        <>
                            <div className="admin-creation-template-grid">
                                <label>
                                    <span>创作模式</span>
                                    <Select
                                        value={draft.mode}
                                        onChange={(value: "image" | "video" | "text") => setDraft((current) => ({ ...current, mode: value }))}
                                        options={[
                                            { value: "image", label: "图片" },
                                            { value: "video", label: "视频" },
                                            { value: "text", label: "文本" },
                                        ]}
                                    />
                                </label>
                                <label>
                                    <span>画幅（可选）</span>
                                    <Input value={draft.ratio} onChange={(event) => setDraft((current) => ({ ...current, ratio: event.target.value }))} placeholder="例如 3:4 / 16:9" />
                                </label>
                                <label>
                                    <span>时长（视频，可选）</span>
                                    <Input value={draft.seconds} onChange={(event) => setDraft((current) => ({ ...current, seconds: event.target.value }))} placeholder="例如 5" />
                                </label>
                            </div>
                            <label>
                                <span>默认提示词</span>
                                <Input.TextArea autoSize={{ minRows: 5, maxRows: 10 }} maxLength={12000} value={draft.prompt} onChange={(event) => setDraft((current) => ({ ...current, prompt: event.target.value }))} />
                            </label>
                        </>
                    ) : null}

                    {draft.launchTarget === "ecommerce" ? (
                        <>
                            <div className="admin-creation-template-grid">
                                <label>
                                    <span>平台（可选）</span>
                                    <Select
                                        value={draft.platform || undefined}
                                        onChange={(value: string) => setDraft((current) => ({ ...current, platform: value }))}
                                        options={platforms.map(([value, label]) => ({ value, label }))}
                                        allowClear
                                        showSearch
                                        optionFilterProp="label"
                                    />
                                </label>
                                <label>
                                    <span>品类（可选）</span>
                                    <Input value={draft.category} onChange={(event) => setDraft((current) => ({ ...current, category: event.target.value }))} placeholder="例如 美妆 / 服饰" />
                                </label>
                                <label>
                                    <span>默认张数</span>
                                    <InputNumber min={1} max={20} value={draft.count} onChange={(value) => setDraft((current) => ({ ...current, count: Number(value) || 1 }))} />
                                </label>
                            </div>
                            <label>
                                <span>默认指令</span>
                                <Input.TextArea autoSize={{ minRows: 4, maxRows: 8 }} maxLength={4000} value={draft.instruction} onChange={(event) => setDraft((current) => ({ ...current, instruction: event.target.value }))} />
                            </label>
                        </>
                    ) : null}

                    <div className="admin-creation-template-grid">
                        <label className="admin-creation-template-switch">
                            <span>首页展示</span>
                            <Switch checked={draft.homepageVisible} onChange={(value) => setDraft((current) => ({ ...current, homepageVisible: value }))} />
                        </label>
                        <label>
                            <span>首页顺序</span>
                            <InputNumber min={0} max={1000000} value={draft.homepageOrder} onChange={(value) => setDraft((current) => ({ ...current, homepageOrder: Number(value) || 0 }))} />
                        </label>
                        <label>
                            <span>模板中心排序</span>
                            <InputNumber min={0} max={1000000} value={draft.sortOrder} onChange={(value) => setDraft((current) => ({ ...current, sortOrder: Number(value) || 0 }))} />
                        </label>
                        <label className="admin-creation-template-switch">
                            <span>发布</span>
                            <Switch checked={draft.enabled} onChange={(value) => setDraft((current) => ({ ...current, enabled: value }))} />
                        </label>
                    </div>
                </div>
            </AdminModal>

            <AdminModal
                title={rejecting?.status === "published" ? "下架模板" : "拒绝模板"}
                open={Boolean(rejecting)}
                onCancel={() => !reviewingId && setRejecting(null)}
                onOk={() => void reject()}
                okText={rejecting?.status === "published" ? "确认下架" : "确认拒绝"}
                okButtonProps={{ danger: true, loading: Boolean(rejecting && reviewingId === rejecting.id) }}
                cancelButtonProps={{ disabled: Boolean(reviewingId) }}
                maskClosable={!reviewingId}
                keyboard={!reviewingId}
                closable={!reviewingId}
                destroyOnHidden
                width={520}
            >
                <div className="admin-creation-template-form">
                    <p className="m-0 text-sm text-[var(--admin-text-muted)]">处理后会从模板中心移除，作者仍可在「我的模板」看到审核备注。</p>
                    <label>
                        <span>审核备注（可选）</span>
                        <Input.TextArea maxLength={500} autoSize={{ minRows: 4, maxRows: 8 }} value={rejectNote} onChange={(event) => setRejectNote(event.target.value)} placeholder="说明需要调整的内容" />
                    </label>
                </div>
            </AdminModal>
        </AdminPageFrame>
    );
}
