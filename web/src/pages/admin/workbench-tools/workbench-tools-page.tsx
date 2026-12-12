import { createClientUUID } from "@/lib/client-id";
import { validateWorkbenchTemplateDefinition } from "@/lib/workbench-template";
import { App, Button, Form, Input, InputNumber, Select, Switch, Upload } from "antd";
import { AdminModal } from "@/pages/admin/ui/overlays";
import { AdminFieldTag, AdminRecordCell } from "@/pages/admin/ui/record";
import type { ColumnsType } from "antd/es/table";
import { CloudUpload, Edit3, Plus, RefreshCw, Search, Trash2, Shapes } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { AdminPageFrame } from "@/pages/admin/components/admin-shell";
import { AdminDataTable, AdminStatusBadge } from "@/pages/admin/components/admin-ui";
import { workbenchCategories, workbenchCategoryLabel, workbenchModeOptions } from "@/pages/workbench/workbench-catalog";
import { uploadResourceFile } from "@/services/api/resources";
import { listRequestProtocols } from "@/services/api/request-protocols";
import { listWorkbenchDefinitions } from "@/services/api/workbench-runs";
import {
    capabilitySupportedModes,
    listWorkbenchTools,
    normalizeWorkbenchGuide,
    resolveWorkbenchResourceURL,
    saveAdminWorkbenchTool,
    setAdminWorkbenchToolEnabled,
    type WorkbenchInputContract,
    type WorkbenchKind,
    type WorkbenchReferenceSlot,
    type WorkbenchTool,
    type WorkbenchPromptPreset,
    type WorkbenchResultExample,
    type WorkbenchExecutionMode,
} from "@/services/api/workbench";

import "./workbench-tools.css";
import { WorkbenchPresetEditor } from "./workbench-preset-editor";

type ToolDraft = {
    id?: string;
    kind: WorkbenchKind;
    executionMode: WorkbenchExecutionMode;
    executionDefinitionId: string;
    categoryId: string;
    name: string;
    subtitle: string;
    description: string;
    guideText: string;
    inputHint: string;
    iconResourceId?: string;
    iconUrl?: string;
    coverResourceId?: string;
    coverUrl?: string;
    sortOrder: number;
    enabled: boolean;
    supportedModes: string[];
    searchKeywords: string[];
    surfaces: string[];
    recommended: boolean;
    recommendationOrder: number;
    capability: Record<string, unknown>;
    requiredOperation: string;
    requiredOutput: string;
    requiredProtocols: string[];
    guideConfig: Record<string, unknown>;
    inputContract: WorkbenchInputContract;
    resultExample: WorkbenchResultExample;
    presets: WorkbenchPromptPreset[];
    savedPresetIds: string[];
};

type MediaValue = { id?: string; url?: string };
type UploadMedia = (file: File, kind: "image" | "video" | "audio") => Promise<MediaValue>;

const kindOptions = [
    { label: "图片", value: "image" },
    { label: "视频", value: "video" },
    { label: "音频", value: "audio" },
    { label: "3D", value: "model" },
];
const mediaLabels = { image: "图片", video: "视频", audio: "音频" };
const referenceRoleLabels = { reference: "普通参考", first_frame: "首帧", last_frame: "尾帧", front: "正面", left: "左侧", back: "背面", right: "右侧" };

const emptyDraft = (kind: WorkbenchKind = "image"): ToolDraft => ({
    kind,
    executionMode: "direct",
    executionDefinitionId: "",
    categoryId: "recommended",
    name: "",
    subtitle: "",
    description: "",
    guideText: "",
    inputHint: "",
    sortOrder: 0,
    enabled: false,
    supportedModes: [kind],
    searchKeywords: [],
    surfaces: ["workbench"],
    recommended: false,
    recommendationOrder: 0,
    capability: {},
    requiredOperation: "",
    requiredOutput: "",
    requiredProtocols: [],
    guideConfig: {},
    inputContract: { promptRequired: true, minTextReferences: 0, slots: [] },
    resultExample: { imageResourceIds: [], imageUrls: [] },
    presets: [],
    savedPresetIds: [],
});

function record(value: unknown): Record<string, unknown> {
    if (typeof value === "string") {
        try {
            return record(JSON.parse(value));
        } catch {
            return {};
        }
    }
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function makeDraft(tool: WorkbenchTool): ToolDraft {
    const capability = record(tool.capability);
    const requirements = record(tool.capabilityRequirements || capability.capabilityRequirements);
    const contract = tool.inputContract || { promptRequired: true, minTextReferences: 0, slots: [] };
    return {
        ...emptyDraft(tool.kind),
        ...tool,
        capability,
        executionMode: tool.executionMode || "direct",
        executionDefinitionId: tool.executionDefinitionId || "",
        requiredOperation: typeof requirements.operation === "string" ? requirements.operation : "",
        requiredOutput: typeof requirements.output === "string" ? requirements.output : "",
        requiredProtocols: Array.isArray(requirements.protocolIds) ? requirements.protocolIds.filter((value): value is string => typeof value === "string") : [],
        guideConfig: record(tool.guide),
        guideText: normalizeWorkbenchGuide(tool.guide),
        inputHint: tool.inputHint || "",
        supportedModes: capabilitySupportedModes(tool).length ? capabilitySupportedModes(tool) : [tool.kind],
        searchKeywords: tool.searchKeywords || [],
        surfaces: tool.surfaces?.length ? tool.surfaces : ["workbench"],
        recommended: Boolean(tool.recommended),
        recommendationOrder: tool.recommendationOrder || 0,
        inputContract: { ...contract, slots: contract.slots.map((slot) => ({ ...slot })) },
        resultExample: { ...tool.resultExample, imageResourceIds: tool.resultExample?.imageResourceIds || [] },
        presets: tool.presets.map((preset) => ({
            ...preset,
            fields: preset.fields?.map((field) => ({ ...field, options: field.options?.map((option) => ({ ...option })), defaultValue: Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue })),
        })),
        savedPresetIds: tool.presets.map((preset) => preset.id),
    };
}

function ResourceUpload({ label, value, kind = "image", disabled, upload, onChange }: { label: string; value: MediaValue; kind?: "image" | "video" | "audio"; disabled: boolean; upload: UploadMedia; onChange: (value: MediaValue) => void }) {
    const [uploading, setUploading] = useState(false);
    return (
        <div className="admin-workbench-resource-upload">
            {kind !== "audio" && <div className="admin-workbench-resource-preview">{value.url ? kind === "video" ? <video src={value.url} controls preload="metadata" /> : <img src={value.url} alt={label} /> : <Shapes className="size-5" />}</div>}
            <div className="admin-workbench-resource-actions">
                <strong>{label}</strong>
                {kind === "audio" && value.url && <audio src={value.url} controls preload="metadata" aria-label={label} />}
                <small>{value.id ? (value.url ? "已上传" : "已上传，预览暂不可用") : "选择文件上传"}</small>
                <div>
                    <Upload
                        disabled={disabled}
                        accept={`${kind}/*`}
                        showUploadList={false}
                        beforeUpload={async (file) => {
                            setUploading(true);
                            try {
                                onChange(await upload(file, kind));
                            } catch {
                                /* Upload errors are reported by the shared uploader. */
                            } finally {
                                setUploading(false);
                            }
                            return false;
                        }}
                    >
                        <Button size="small" disabled={disabled} loading={uploading} icon={<CloudUpload className="size-3.5" />}>
                            {value.id ? "替换文件" : "上传文件"}
                        </Button>
                    </Upload>
                    {value.id && (
                        <Button size="small" disabled={disabled} type="text" danger aria-label={`移除${label}`} icon={<Trash2 className="size-3.5" />} onClick={() => onChange({})}>
                            移除
                        </Button>
                    )}
                </div>
            </div>
        </div>
    );
}

function SlotEditor({
    slot,
    index,
    kind,
    disabled,
    upload,
    onChange,
    onRemove,
}: {
    slot: WorkbenchReferenceSlot;
    index: number;
    kind: WorkbenchKind;
    disabled: boolean;
    upload: UploadMedia;
    onChange: (patch: Partial<WorkbenchReferenceSlot>) => void;
    onRemove: () => void;
}) {
    return (
        <div className="admin-workbench-slot-row">
            <div className="admin-workbench-slot-fields">
                <label>
                    输入名称
                    <Input aria-label={`输入 ${index + 1} 名称`} value={slot.name} placeholder="如模特、人脸、商品" onChange={(event) => onChange({ name: event.target.value })} />
                </label>
                <label>
                    媒体类型
                    <Select
                        mode="multiple"
                        aria-label={`输入 ${index + 1} 媒体类型`}
                        value={slot.mediaTypes}
                        options={(kind === "image" || kind === "model" ? ["image"] : ["image", "video", "audio"]).map((value) => ({ value, label: value === "image" ? "图片" : value === "video" ? "视频" : "音频" }))}
                        onChange={(mediaTypes) => onChange({ mediaTypes, role: undefined, sampleResourceId: undefined, sampleUrl: undefined })}
                    />
                </label>
                <label>
                    素材用途
                    <Select
                        aria-label={`输入 ${index + 1} 素材用途`}
                        value={slot.role || "reference"}
                        options={(
                            ["reference", ...(slot.mediaTypes.length === 1 && slot.mediaTypes[0] === "image" ? (kind === "video" ? ["first_frame", "last_frame"] : kind === "model" ? ["front", "left", "back", "right"] : []) : [])] as Array<
                                keyof typeof referenceRoleLabels
                            >
                        ).map((value) => ({ value, label: referenceRoleLabels[value] }))}
                        onChange={(role: NonNullable<WorkbenchReferenceSlot["role"]>) => onChange({ role, ...(role !== "reference" ? { maxCount: 1, minCount: Math.min(slot.minCount, 1) } : {}) })}
                    />
                </label>
                <label>
                    最少数量
                    <InputNumber min={0} max={slot.maxCount} aria-label={`输入 ${index + 1} 最少数量`} value={slot.minCount} onChange={(value) => onChange({ minCount: value || 0, required: Boolean(value) })} />
                </label>
                <label>
                    最多数量
                    <InputNumber min={Math.max(1, slot.minCount)} max={slot.role && slot.role !== "reference" ? 1 : 20} aria-label={`输入 ${index + 1} 最多数量`} value={slot.maxCount} onChange={(value) => onChange({ maxCount: value || 1 })} />
                </label>
                <label>
                    必填
                    <Switch aria-label={`输入 ${index + 1} 必填`} checked={slot.required} onChange={(required) => onChange({ required, minCount: required ? Math.max(1, slot.minCount) : 0 })} />
                </label>
                <Button disabled={disabled} danger type="text" size="small" onClick={onRemove}>
                    移除输入
                </Button>
            </div>
            <div className="admin-workbench-resource-grid">
                <ResourceUpload label={`${slot.name || "输入"}封面`} value={{ id: slot.coverResourceId, url: slot.coverUrl }} disabled={disabled} upload={upload} onChange={(value) => onChange({ coverResourceId: value.id, coverUrl: value.url })} />
                <ResourceUpload
                    label={`${slot.name || "输入"}示例`}
                    kind={slot.mediaTypes[0] || "image"}
                    value={{ id: slot.sampleResourceId, url: slot.sampleUrl }}
                    disabled={disabled}
                    upload={upload}
                    onChange={(value) => onChange({ sampleResourceId: value.id, sampleUrl: value.url })}
                />
            </div>
        </div>
    );
}

export default function WorkbenchToolsPage() {
    const { message } = App.useApp();
    const [kind, setKind] = useState<WorkbenchKind>("image");
    const [tools, setTools] = useState<WorkbenchTool[]>([]);
    const [loading, setLoading] = useState(true);
    const [query, setQuery] = useState("");
    const [editorOpen, setEditorOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [uploadCount, setUploadCount] = useState(0);
    const [draft, setDraft] = useState<ToolDraft>(emptyDraft());
    const [form] = Form.useForm();
    const editorBusy = saving || uploadCount > 0;
    const protocolCatalog = useQuery({ queryKey: ["admin-workbench-protocols"], queryFn: listRequestProtocols, enabled: editorOpen, staleTime: 60_000 });
    const definitions = useQuery({ queryKey: ["workbench-definitions"], queryFn: ({ signal }) => listWorkbenchDefinitions(signal), enabled: editorOpen && draft.kind === "video", staleTime: 60_000 });
    const selectedDefinition = definitions.data?.definitions.find((item) => item.id === draft.executionDefinitionId);
    const protocolOptions = (protocolCatalog.data || [])
        .filter((item) => item.enabled && item.manifest.contributes.providers.some((provider) => provider.capabilities.includes(draft.kind)))
        .map((item) => ({ value: item.providerId, label: `${item.manifest.name} · ${item.providerId}` }));

    const reload = useCallback(async () => {
        setLoading(true);
        try {
            const result = await listWorkbenchTools(kind, undefined, true);
            setTools(result.tools.sort((a, b) => a.sortOrder - b.sortOrder));
        } catch (error) {
            message.error(error instanceof Error ? error.message : "工作台工具加载失败");
        } finally {
            setLoading(false);
        }
    }, [kind, message]);
    useEffect(() => {
        void reload();
    }, [reload]);
    const visibleTools = useMemo(() => tools.filter((item) => !query.trim() || `${item.name} ${item.subtitle} ${item.description}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())), [query, tools]);

    const openEditor = async (tool?: WorkbenchTool) => {
        const next = tool ? makeDraft(tool) : emptyDraft(kind);
        if (tool) {
            [next.iconUrl, next.coverUrl] = await Promise.all([resolveWorkbenchResourceURL(next.iconResourceId), resolveWorkbenchResourceURL(next.coverResourceId)]);
            next.inputContract.slots = await Promise.all(
                next.inputContract.slots.map(async (slot) => ({
                    ...slot,
                    coverUrl: await resolveWorkbenchResourceURL(slot.coverResourceId),
                    sampleUrl: await resolveWorkbenchResourceURL(slot.sampleResourceId, slot.mediaTypes[0] === "image" ? "thumbnail" : "original"),
                })),
            );
            next.resultExample.imageUrls = await Promise.all((next.resultExample.imageResourceIds || []).map(async (id) => (await resolveWorkbenchResourceURL(id)) || ""));
            next.resultExample.videoUrl = await resolveWorkbenchResourceURL(next.resultExample.videoResourceId);
            next.resultExample.audioUrl = await resolveWorkbenchResourceURL(next.resultExample.audioResourceId, "original");
        }
        setDraft(next);
        form.resetFields();
        form.setFieldsValue({ ...next, resultTitle: next.resultExample.title || "", resultDescription: next.resultExample.description || "" });
        setEditorOpen(true);
    };

    const upload: UploadMedia = async (file, mediaKind) => {
        if (!file.type.startsWith(`${mediaKind}/`)) {
            message.error(`请选择${mediaLabels[mediaKind]}文件`);
            throw new Error("文件类型不匹配");
        }
        setUploadCount((count) => count + 1);
        try {
            const resource = await uploadResourceFile(file, mediaKind, { fileName: file.name });
            const url = await resolveWorkbenchResourceURL(resource.id, mediaKind === "image" ? "thumbnail" : "original");
            message.success("文件已上传");
            return { id: resource.id, url };
        } catch (error) {
            message.error(error instanceof Error ? error.message : "文件上传失败");
            throw error;
        } finally {
            setUploadCount((count) => count - 1);
        }
    };

    const save = async () => {
        if (editorBusy) return;
        let values: ToolDraft & { resultTitle?: string; resultDescription?: string };
        try {
            values = await form.validateFields();
        } catch {
            return;
        }
        const slots = draft.inputContract.slots;
        if (draft.executionMode !== "direct" && (!selectedDefinition?.available || selectedDefinition.executionMode !== draft.executionMode)) {
            message.warning(selectedDefinition?.unavailableReason || "请选择已开放的制作流程");
            return;
        }
        if (draft.executionMode !== "direct" && draft.presets.length) {
            message.warning("多步工具使用制作需求与方案，不支持直接生成预设，请另建工具保留原有预设");
            return;
        }
        if (slots.some((slot) => !slot.name.trim() || !slot.mediaTypes.length || slot.minCount > slot.maxCount)) {
            message.warning("请补齐输入名称、媒体类型和有效数量范围");
            return;
        }
        if (draft.presets.some((preset) => !preset.name.trim() || !preset.promptTemplate.trim())) {
            message.warning("请补齐预设名称和提示词");
            return;
        }
        for (const preset of draft.presets) {
            const issues = validateWorkbenchTemplateDefinition(preset.promptTemplate, preset.fields || [], slots);
            if (issues.length) {
                message.warning(`预设“${preset.name}”：${issues[0]}`);
                return;
            }
        }
        setSaving(true);
        try {
            const saved = await saveAdminWorkbenchTool({
                id: draft.id,
                kind: draft.kind,
                categoryId: values.categoryId,
                name: values.name.trim(),
                subtitle: values.subtitle?.trim() || "",
                description: values.description.trim(),
                iconResourceId: draft.iconResourceId || "",
                coverResourceId: draft.coverResourceId || "",
                sortOrder: values.sortOrder || 0,
                enabled: values.enabled,
                capability: {
                    ...draft.capability,
                    executionMode: draft.executionMode,
                    executionDefinitionId: draft.executionMode === "direct" ? "" : draft.executionDefinitionId,
                    supportedModes: values.supportedModes,
                    searchKeywords: values.searchKeywords,
                    surfaces: values.surfaces,
                    recommended: values.recommended,
                    recommendationOrder: values.recommendationOrder || 0,
                    capabilityRequirements:
                        draft.executionMode === "direct"
                            ? {
                                  ...Object.fromEntries(Object.entries(record(draft.capability.capabilityRequirements)).filter(([key]) => !["operation", "output", "protocolIds"].includes(key))),
                                  ...(values.requiredOperation?.trim() ? { operation: values.requiredOperation.trim() } : {}),
                                  ...(draft.kind === "audio" && values.requiredOutput ? { output: values.requiredOutput } : {}),
                                  ...(values.requiredProtocols?.length ? { protocolIds: values.requiredProtocols.map((value) => value.trim()).filter(Boolean) } : {}),
                              }
                            : {},
                    inputContract: { ...draft.inputContract, slots: slots.map(({ coverUrl: _coverURL, sampleUrl: _sampleURL, ...slot }) => slot) },
                },
                guide: {
                    ...draft.guideConfig,
                    lines: values.guideText.trim().split("\n").filter(Boolean),
                    inputHint: values.inputHint.trim(),
                    resultExample: {
                        title: values.resultTitle?.trim() || "",
                        description: values.resultDescription?.trim() || "",
                        imageResourceIds: draft.resultExample.imageResourceIds || [],
                        videoResourceId: draft.resultExample.videoResourceId || "",
                        audioResourceId: draft.resultExample.audioResourceId || "",
                    },
                },
                presets: draft.presets.map((preset, index) => ({ ...preset, id: draft.savedPresetIds.includes(preset.id) ? preset.id : "", sortOrder: index })),
            });
            setEditorOpen(false);
            await reload();
            message.success(saved.enabled ? "工具已保存并开放" : "工具已保存为未开放");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "工具保存失败");
        } finally {
            setSaving(false);
        }
    };

    const toggle = async (tool: WorkbenchTool, enabled: boolean) => {
        try {
            await setAdminWorkbenchToolEnabled(tool.id, enabled);
            await reload();
            message.success(enabled ? "工具已开放" : "工具已下线");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "工具状态更新失败");
        }
    };
    const updateSlot = (key: string, patch: Partial<WorkbenchReferenceSlot>) =>
        setDraft((current) => ({ ...current, inputContract: { ...current.inputContract, slots: current.inputContract.slots.map((slot) => (slot.key === key ? { ...slot, ...patch } : slot)) } }));
    const updatePreset = (id: string, patch: Partial<WorkbenchPromptPreset>) => setDraft((current) => ({ ...current, presets: current.presets.map((preset) => (preset.id === id ? { ...preset, ...patch } : preset)) }));
    const columns: ColumnsType<WorkbenchTool> = [
        {
            title: "工具",
            dataIndex: "name",
            render: (_, tool) => (
                <div className="admin-workbench-tool-main">
                    <span className="admin-workbench-tool-icon">{tool.iconUrl ? <img src={tool.iconUrl} alt="" /> : <Shapes className="size-4" />}</span>
                    <AdminRecordCell primary={tool.name} secondary={tool.subtitle || tool.description} />
                </div>
            ),
        },
        { title: "分类", dataIndex: "categoryId", width: 140, align: "center", render: (categoryId: string) => <AdminFieldTag>{workbenchCategoryLabel(categoryId)}</AdminFieldTag> },
        { title: "预设", dataIndex: "presets", width: 90, align: "center", render: (value: WorkbenchPromptPreset[]) => `${value.filter((item) => item.enabled).length} 项启用` },
        { title: "排序", dataIndex: "sortOrder", width: 80, align: "center" },
        {
            title: "状态",
            dataIndex: "enabled",
            width: 120,
            align: "center",
            render: (enabled: boolean, tool) => (
                <div className="admin-workbench-tool-status">
                    <AdminStatusBadge label={enabled ? "已开放" : "未开放"} tone={enabled ? "success" : "neutral"} />
                    <Switch checked={enabled} aria-label={`${enabled ? "下线" : "开放"}${tool.name}`} onChange={(checked) => void toggle(tool, checked)} />
                </div>
            ),
        },
        {
            title: "操作",
            width: 120,
            align: "center",
            render: (_, tool) => (
                <Button size="small" icon={<Edit3 className="size-3.5" />} onClick={() => void openEditor(tool)}>
                    编辑
                </Button>
            ),
        },
    ];

    return (
        <AdminPageFrame
            title="工具管理"
            description="管理图片、视频、音频与 3D 工具的输入、适用入口和示例"
            scroll
            actions={
                <Button type="primary" icon={<Plus className="size-4" />} onClick={() => void openEditor()}>
                    新建工具
                </Button>
            }
        >
            <div className="admin-workbench-tools">
                <div className="admin-workbench-tools-toolbar">
                    <Select aria-label="创作类别" value={kind} onChange={setKind} options={kindOptions} />
                    <Input aria-label="搜索工作台工具" prefix={<Search className="size-4" />} placeholder="搜索名称或说明" value={query} onChange={(event) => setQuery(event.target.value)} allowClear />
                    <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={() => void reload()}>
                        刷新
                    </Button>
                </div>
                <AdminDataTable
                    table={{ className: "app-data-table", rowKey: "id", loading, pagination: false, columns, dataSource: visibleTools, tableLayout: "fixed", scroll: { x: 900 } }}
                    empty={<div className="admin-workbench-tools-empty">当前类型还没有工具，使用“新建工具”创建首个目录项。</div>}
                />
            </div>
            <AdminModal
                title={draft.id ? "编辑创作工具" : "新建创作工具"}
                open={editorOpen}
                onCancel={() => !editorBusy && setEditorOpen(false)}
                onOk={() => void save()}
                okText={uploadCount ? "等待上传完成" : "保存"}
                okButtonProps={{ disabled: uploadCount > 0 }}
                cancelButtonProps={{ disabled: editorBusy }}
                confirmLoading={saving}
                maskClosable={!editorBusy}
                keyboard={!editorBusy}
                closable={!editorBusy}
                width={1080}
                destroyOnHidden
                className="admin-workbench-tool-editor"
            >
                <Form form={form} layout="vertical" disabled={editorBusy} className="admin-workbench-tool-form">
                    <div className="admin-workbench-tool-grid">
                        <Form.Item label="创作类别">
                            <Select
                                value={draft.kind}
                                disabled={Boolean(draft.id) || editorBusy}
                                options={kindOptions}
                                onChange={(value: WorkbenchKind) => {
                                    setDraft((current) => ({
                                        ...current,
                                        kind: value,
                                        executionMode: "direct",
                                        executionDefinitionId: "",
                                        inputContract: {
                                            ...current.inputContract,
                                            slots: current.inputContract.slots.map((slot) => ({
                                                ...slot,
                                                role: undefined,
                                                mediaTypes: value === "audio" ? ["audio"] : value === "video" ? slot.mediaTypes : ["image"],
                                                sampleResourceId: undefined,
                                                sampleUrl: undefined,
                                            })),
                                        },
                                        resultExample: { ...current.resultExample, videoResourceId: undefined, videoUrl: undefined, audioResourceId: undefined, audioUrl: undefined },
                                    }));
                                    form.setFieldValue("supportedModes", [value]);
                                    form.setFieldValue("surfaces", ["workbench"]);
                                    form.setFieldValue("requiredOperation", "");
                                    form.setFieldValue("requiredOutput", "");
                                    form.setFieldValue("requiredProtocols", []);
                                }}
                            />
                        </Form.Item>
                        <Form.Item name="categoryId" label="业务分类" rules={[{ required: true }]}>
                            <Select options={workbenchCategories} />
                        </Form.Item>
                        <Form.Item label="执行方式" extra="分类描述创作内容；执行方式决定任务如何完成。已有工具保持原执行方式。">
                            <Select
                                value={draft.executionMode}
                                disabled={Boolean(draft.id) || editorBusy || draft.presets.length > 0 || draft.inputContract.slots.length > 0}
                                options={[
                                    { value: "direct", label: "直接生成" },
                                    ...(draft.kind === "video"
                                        ? [
                                              { value: "pipeline", label: "分步制作" },
                                              { value: "agent", label: "Agent 辅助制作" },
                                          ]
                                        : []),
                                ]}
                                onChange={(executionMode: WorkbenchExecutionMode) => {
                                    setDraft((current) => ({ ...current, executionMode, executionDefinitionId: "" }));
                                    if (executionMode !== "direct") form.setFieldValue("surfaces", ["workbench"]);
                                }}
                            />
                        </Form.Item>
                        {draft.executionMode !== "direct" ? (
                            <Form.Item label="制作流程" required extra={definitions.error ? "流程目录加载失败，请重试后选择。" : selectedDefinition?.description || "仅可选择服务器已注册并可执行的流程。"}>
                                <Select
                                    value={draft.executionDefinitionId || undefined}
                                    loading={definitions.isFetching}
                                    options={(definitions.data?.definitions || [])
                                        .filter((item) => item.executionMode === draft.executionMode)
                                        .map((item) => ({ value: item.id, label: item.available ? item.label : `${item.label} · ${item.unavailableReason || "暂不可用"}`, disabled: !item.available }))}
                                    onChange={(executionDefinitionId) => setDraft((current) => ({ ...current, executionDefinitionId }))}
                                />
                                {definitions.error ? (
                                    <Button size="small" onClick={() => void definitions.refetch()}>
                                        重新加载流程
                                    </Button>
                                ) : null}
                            </Form.Item>
                        ) : null}
                        <Form.Item name="name" label="工具名称" rules={[{ required: true, whitespace: true, max: 80 }]}>
                            <Input maxLength={80} />
                        </Form.Item>
                        <Form.Item name="subtitle" label="副标题">
                            <Input maxLength={160} />
                        </Form.Item>
                        <Form.Item name="sortOrder" label="排序">
                            <InputNumber min={0} max={1000000} />
                        </Form.Item>
                        <Form.Item name="enabled" label="用户端开放" valuePropName="checked">
                            <Switch />
                        </Form.Item>
                    </div>
                    <Form.Item name="description" label="简短说明" rules={[{ required: true, whitespace: true, max: 500 }]}>
                        <Input.TextArea rows={2} maxLength={500} />
                    </Form.Item>
                    <div className="admin-workbench-resource-grid">
                        <ResourceUpload
                            label="工具图标"
                            value={{ id: draft.iconResourceId, url: draft.iconUrl }}
                            disabled={editorBusy}
                            upload={upload}
                            onChange={(value) => setDraft((current) => ({ ...current, iconResourceId: value.id, iconUrl: value.url }))}
                        />
                        <ResourceUpload
                            label="工具封面"
                            value={{ id: draft.coverResourceId, url: draft.coverUrl }}
                            disabled={editorBusy}
                            upload={upload}
                            onChange={(value) => setDraft((current) => ({ ...current, coverResourceId: value.id, coverUrl: value.url }))}
                        />
                    </div>
                    {draft.executionMode === "direct" ? (
                        <>
                            <div className="admin-workbench-section-title">
                                <strong>用户需要提供什么</strong>
                                <small>配置模特、人脸、商品等输入，用户端按媒体类型和数量展示上传入口。</small>
                            </div>
                            <div className="admin-workbench-contract-toolbar">
                                <label>
                                    提示词必填{" "}
                                    <Switch
                                        checked={draft.inputContract.promptRequired || draft.inputContract.minTextReferences > 0}
                                        onChange={(promptRequired) => setDraft((current) => ({ ...current, inputContract: { ...current.inputContract, promptRequired, minTextReferences: 0 } }))}
                                    />
                                </label>
                                <Button
                                    size="small"
                                    disabled={draft.inputContract.slots.length >= 20}
                                    icon={<Plus className="size-3.5" />}
                                    onClick={() =>
                                        setDraft((current) => ({
                                            ...current,
                                            inputContract: {
                                                ...current.inputContract,
                                                slots: [...current.inputContract.slots, { key: createClientUUID(), name: "", mediaTypes: [current.kind === "audio" ? "audio" : "image"], resourceKind: "asset", minCount: 0, maxCount: 1, required: false }],
                                            },
                                        }))
                                    }
                                >
                                    添加输入
                                </Button>
                            </div>
                            <div className="admin-workbench-slots">
                                {draft.inputContract.slots.map((slot, index) => (
                                    <SlotEditor
                                        key={slot.key}
                                        slot={slot}
                                        index={index}
                                        kind={draft.kind}
                                        disabled={editorBusy}
                                        upload={upload}
                                        onChange={(patch) => updateSlot(slot.key, patch)}
                                        onRemove={() => setDraft((current) => ({ ...current, inputContract: { ...current.inputContract, slots: current.inputContract.slots.filter((item) => item.key !== slot.key) } }))}
                                    />
                                ))}
                            </div>
                        </>
                    ) : (
                        <p>多步工具使用流程定义的固定素材输入，参考改编需视频素材，Agent 分镜可选图片。具体数量与类型会在制作时校验。</p>
                    )}
                    <div className="admin-workbench-section-title">
                        <strong>使用说明与展示</strong>
                    </div>
                    <div className="admin-workbench-tool-grid">
                        <Form.Item name="inputHint" label="输入提示">
                            <Input.TextArea rows={2} maxLength={500} />
                        </Form.Item>
                        <Form.Item name="guideText" label="使用说明">
                            <Input.TextArea rows={2} maxLength={5000} />
                        </Form.Item>
                        <Form.Item name="supportedModes" label="创作方式" rules={[{ required: true }]}>
                            <Select mode="multiple" options={workbenchModeOptions(draft.kind)} />
                        </Form.Item>
                        <Form.Item name="searchKeywords" label="搜索关键词">
                            <Select mode="tags" tokenSeparators={[",", "，"]} placeholder="输入关键词后按回车" />
                        </Form.Item>
                        <Form.Item name="surfaces" label="适用入口" rules={[{ required: true, type: "array", min: 1, message: "请选择至少一个适用入口" }]}>
                            <Select mode="multiple" options={[{ value: "workbench", label: "创作工具" }, ...(draft.kind === "video" ? [{ value: "ecommerce_video", label: "电商商品视频" }] : [])]} />
                        </Form.Item>
                        {draft.executionMode === "direct" ? (
                            <>
                                <Form.Item name="requiredOperation" label="所需模型操作" extra="填写模型声明的操作标识；留空时按素材和所选模型确定。">
                                    {draft.kind === "model" ? (
                                        <Select
                                            allowClear
                                            options={[
                                                { value: "text_to_model", label: "文字建模" },
                                                { value: "image_to_model", label: "单图建模" },
                                                { value: "multiview_to_model", label: "多视图建模" },
                                            ]}
                                        />
                                    ) : (
                                        <Input maxLength={80} placeholder="使用模型能力中声明的操作标识" />
                                    )}
                                </Form.Item>
                                {draft.kind === "audio" && (
                                    <Form.Item name="requiredOutput" label="所需音频结果类型" extra="仅筛选匹配的输出；分轨、转写等仍需对应操作能力。">
                                        <Select
                                            allowClear
                                            options={[
                                                { value: "audio", label: "音频" },
                                                { value: "text", label: "文本" },
                                                { value: "mixed", label: "音频与文本" },
                                                { value: "data", label: "结构化资料" },
                                                { value: "file", label: "文件" },
                                            ]}
                                        />
                                    </Form.Item>
                                )}
                                <Form.Item
                                    name="requiredProtocols"
                                    label="已核验的请求协议"
                                    extra={protocolCatalog.isError ? "协议目录暂不可用，可重新打开编辑器重试，或填写已核验的协议标识。" : "可选。限制到已确认支持此场景的协议；留空不限制协议，仍校验操作、输入和输出。"}
                                >
                                    <Select mode="tags" options={protocolOptions} loading={protocolCatalog.isFetching} tokenSeparators={[",", "，"]} placeholder="选择或输入请求协议标识" />
                                </Form.Item>
                            </>
                        ) : null}
                        <Form.Item name="recommendationOrder" label="推荐排序">
                            <InputNumber min={0} max={1000000} />
                        </Form.Item>
                        <Form.Item name="recommended" label="推荐工具" valuePropName="checked">
                            <Switch />
                        </Form.Item>
                    </div>
                    <div className="admin-workbench-section-title">
                        <strong>结果示例</strong>
                        <small>上传真实效果图片、视频或音频，帮助用户了解工具用途。</small>
                    </div>
                    <div className="admin-workbench-tool-grid">
                        <Form.Item name="resultTitle" label="示例标题">
                            <Input maxLength={120} />
                        </Form.Item>
                        <Form.Item name="resultDescription" label="示例说明">
                            <Input.TextArea rows={2} maxLength={500} />
                        </Form.Item>
                    </div>
                    <div className="admin-workbench-example-previews">
                        {draft.resultExample.imageResourceIds?.map((id, index) => (
                            <ResourceUpload
                                key={id}
                                label={`图片示例 ${index + 1}`}
                                value={{ id, url: draft.resultExample.imageUrls?.[index] }}
                                disabled={editorBusy}
                                upload={upload}
                                onChange={(value) =>
                                    setDraft((current) => ({
                                        ...current,
                                        resultExample: {
                                            ...current.resultExample,
                                            imageResourceIds: current.resultExample.imageResourceIds?.flatMap((item, i) => (i === index ? (value.id ? [value.id] : []) : [item])),
                                            imageUrls: current.resultExample.imageResourceIds?.flatMap((_, i) => (i === index ? (value.id ? [value.url || ""] : []) : [current.resultExample.imageUrls?.[i] || ""])),
                                        },
                                    }))
                                }
                            />
                        ))}
                    </div>
                    <div className="admin-workbench-resource-grid">
                        {(draft.resultExample.imageResourceIds?.length || 0) < 8 && (
                            <ResourceUpload
                                label="添加图片示例"
                                value={{}}
                                disabled={editorBusy}
                                upload={upload}
                                onChange={(value) =>
                                    value.id &&
                                    setDraft((current) => ({
                                        ...current,
                                        resultExample: { ...current.resultExample, imageResourceIds: [...(current.resultExample.imageResourceIds || []), value.id!], imageUrls: [...(current.resultExample.imageUrls || []), value.url || ""] },
                                    }))
                                }
                            />
                        )}
                        {draft.kind === "video" && (
                            <ResourceUpload
                                label="视频示例"
                                kind="video"
                                value={{ id: draft.resultExample.videoResourceId, url: draft.resultExample.videoUrl }}
                                disabled={editorBusy}
                                upload={upload}
                                onChange={(value) => setDraft((current) => ({ ...current, resultExample: { ...current.resultExample, videoResourceId: value.id, videoUrl: value.url } }))}
                            />
                        )}
                        {draft.kind === "audio" && (
                            <ResourceUpload
                                label="音频示例"
                                kind="audio"
                                value={{ id: draft.resultExample.audioResourceId, url: draft.resultExample.audioUrl }}
                                disabled={editorBusy}
                                upload={upload}
                                onChange={(value) => setDraft((current) => ({ ...current, resultExample: { ...current.resultExample, audioResourceId: value.id, audioUrl: value.url } }))}
                            />
                        )}
                    </div>
                    {draft.executionMode === "direct" ? (
                        <section className="admin-workbench-presets">
                            <header>
                                <div>
                                    <strong>预设提示词</strong>
                                    <small>提示词、填写字段和素材绑定与工具一起保存；已保存的预设可停用，历史记录保留。</small>
                                </div>
                                <Button
                                    size="small"
                                    disabled={draft.presets.length >= 50}
                                    icon={<Plus className="size-3.5" />}
                                    onClick={() => setDraft((current) => ({ ...current, presets: [...current.presets, { id: createClientUUID(), name: "", promptTemplate: "", summary: "", enabled: true, fields: [] }] }))}
                                >
                                    添加预设
                                </Button>
                            </header>
                            {draft.presets.map((preset, index) => (
                                <WorkbenchPresetEditor
                                    key={preset.id}
                                    preset={preset}
                                    index={index}
                                    slots={draft.inputContract.slots}
                                    disabled={editorBusy}
                                    removable={!draft.savedPresetIds.includes(preset.id)}
                                    onChange={(patch) => updatePreset(preset.id, patch)}
                                    onRemove={() => setDraft((current) => ({ ...current, presets: current.presets.filter((item) => item.id !== preset.id) }))}
                                />
                            ))}
                        </section>
                    ) : (
                        <p className="admin-workbench-note">此工具按制作需求、素材和可编辑分镜执行。模型选择、阶段报价与生成确认由实际制作流程提供。</p>
                    )}
                </Form>
            </AdminModal>
        </AdminPageFrame>
    );
}
