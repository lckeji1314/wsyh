import { Alert, App, AutoComplete, Button, Form, Input, Radio, Select, Slider } from "antd";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, LibraryBig, Link2, LoaderCircle, Music2, Plus, Scissors, Trash2, Upload, Video, X } from "lucide-react";

import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { AppModal } from "@/components/ui/product/app-modal";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { assetCategoryLabel } from "@/lib/asset-category";
import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { MAX_INSPIRATION_REFERENCES, inspirationReferenceLabels, normalizeInspirationReferences, normalizeInspirationReferenceUrl } from "@/lib/inspirations/references";
import type { UserInspirationInput } from "@/services/api/inspirations";
import { resolveResourceAccessURL, resourceFileUrl, resourceIdFromStorageKey, uploadResourceFile } from "@/services/api/resources";
import { listRemoteCanvasProjectsPage } from "@/services/api/user-data";
import { loadAssetsForUse } from "@/services/user-data-sync";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { useUserStore } from "@/stores/use-user-store";

import "./inspiration-editor.css";

const AssetLibraryPickerModal = lazy(() => import("@/components/assets/asset-library-picker-modal").then((module) => ({ default: module.AssetLibraryPickerModal })));

export type InspirationCategoryChoice = { label: string; value: string };

type MediaKind = "image" | "video" | "audio";
type MediaValue = { resourceId?: string; url: string; previewUrl?: string; kind?: MediaKind; label?: string };
type EditorReference = { kind: MediaKind; value: MediaValue };
type PickerSlot = { type: "work" | "cover"; kind: MediaKind } | { type: "reference"; index: number; kind: MediaKind };
type FormValues = { title: string; mode?: "image" | "video"; category?: string; prompt?: string };

const EMPTY_MEDIA: MediaValue = { url: "" };

function mediaPreview(value: MediaValue) {
    const source = value.previewUrl?.trim() || (value.resourceId ? resourceFileUrl(value.resourceId) : value.url.trim());
    return source ? resolveResourceAccessURL(source) : "";
}

function mediaIsEmpty(value: MediaValue) {
    return !value.resourceId && !value.url.trim();
}

/** 平台素材地址还原为资源标识，避免把短期签名写回灵感。 */
function platformResourceId(url?: string) {
    return /\/api\/(?:public\/)?resources\/([A-Za-z0-9_-]{1,80})\/file(?:[?#]|$)/.exec(url ?? "")?.[1] ?? "";
}

function mediaInput(value: MediaValue): { resourceId?: string; url: string } {
    if (value.resourceId) return { resourceId: value.resourceId, url: "" };
    const url = normalizeInspirationReferenceUrl(value.url);
    const resourceId = platformResourceId(url);
    return resourceId ? { resourceId, url: "" } : { url };
}

function assetResourceId(asset: Asset, picked?: AssetLibraryPickerItem) {
    const storageKey = asset.kind === "image" || asset.kind === "video" || asset.kind === "audio" ? asset.data.storageKey : "";
    return resourceIdFromStorageKey(storageKey) || resourceIdFromStorageKey(picked?.imageStorageKey) || picked?.officialAsset?.resourceId || "";
}

function assetPreview(asset: Asset, picked?: AssetLibraryPickerItem) {
    if (asset.kind === "image") return asset.data.dataUrl || asset.coverUrl || picked?.imageUrl || "";
    if (asset.kind === "video" || asset.kind === "audio") return asset.data.url || asset.coverUrl || picked?.imageUrl || "";
    return picked?.imageUrl || "";
}

function referencedMedia(reference: NonNullable<CreationInspiration["references"]>[number]): MediaValue {
    const resourceId = reference.resourceId || platformResourceId(reference.url);
    return { resourceId, url: resourceId ? "" : reference.url, previewUrl: reference.url || (resourceId ? resourceFileUrl(resourceId) : ""), kind: reference.kind };
}

function toFormValues(item: CreationInspiration | null): FormValues {
    return { title: item?.title ?? "", mode: !item ? "image" : item.mode === "image" || item.mode === "video" ? item.mode : undefined, category: item?.category ?? "", prompt: item?.prompt ?? "" };
}

function toWorkValue(item: CreationInspiration | null): MediaValue {
    if (!item || (item.mode !== "image" && item.mode !== "video") || (!item.workUrl && !item.workResourceId)) return EMPTY_MEDIA;
    const resourceId = item.workResourceId || platformResourceId(item.workUrl);
    return { resourceId, url: resourceId ? "" : (item.workUrl ?? ""), previewUrl: item.workUrl, kind: item.mode };
}

function toCoverValue(item: CreationInspiration | null): MediaValue {
    if (!item || item.mode !== "video") return EMPTY_MEDIA;
    const resourceId = item.coverResourceId || platformResourceId(item.image);
    return { resourceId, url: resourceId ? "" : (item.image ?? ""), previewUrl: item.image, kind: "image" };
}

/** 上传、资产库和链接共享一行；完整播放与截帧留在独立预览中。 */
function MediaField({
    value,
    kind,
    label,
    disabled,
    frameAction,
    onChange,
    onPickLibrary,
    onBusyChange,
}: {
    value: MediaValue;
    kind: MediaKind;
    label: string;
    disabled: boolean;
    frameAction?: { onClick: () => void; disabled?: boolean };
    onChange: (value: MediaValue) => void;
    onPickLibrary: () => void;
    onBusyChange: (delta: number) => void;
}) {
    const { message } = App.useApp();
    const inputRef = useRef<HTMLInputElement>(null);
    const uploadingRef = useRef(false);
    const [uploading, setUploading] = useState(false);
    const [linkMode, setLinkMode] = useState(false);
    const [previewOpen, setPreviewOpen] = useState(false);
    const preview = mediaPreview(value);
    const accept = kind === "image" ? "image/*" : kind === "video" ? "video/*" : "audio/*";
    const Icon = kind === "video" ? Video : kind === "audio" ? Music2 : ImageIcon;

    const upload = async (file: File) => {
        if (disabled || uploadingRef.current) return;
        uploadingRef.current = true;
        setUploading(true);
        onBusyChange(1);
        try {
            const resource = await uploadResourceFile(file, kind, { fileName: file.name });
            onChange({ resourceId: resource.id, url: "", previewUrl: resourceFileUrl(resource.id), kind, label: file.name });
            setLinkMode(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "素材上传失败，请稍后重试");
        } finally {
            uploadingRef.current = false;
            setUploading(false);
            onBusyChange(-1);
        }
    };

    return (
        <>
            <div className="inspiration-media-field">
                <button type="button" className="inspiration-media-preview" disabled={!preview || disabled} aria-label={`预览${label}`} onClick={() => setPreviewOpen(true)}>
                    {kind === "image" && preview ? <img src={preview} alt="" loading="lazy" /> : kind === "video" && preview ? <video src={preview} muted playsInline preload="metadata" /> : <Icon aria-hidden="true" />}
                </button>
                <div className="inspiration-media-body">
                    <div className="inspiration-media-source">
                        <span title={value.label || value.url}>{value.label || (value.resourceId ? "已选择素材" : value.url || `选择${inspirationReferenceLabels[kind]}`)}</span>
                        {!mediaIsEmpty(value) ? (
                            <button
                                type="button"
                                className="inspiration-media-clear"
                                aria-label={`清除${label}`}
                                disabled={disabled || uploading}
                                onClick={() => {
                                    setLinkMode(false);
                                    onChange(EMPTY_MEDIA);
                                }}
                            >
                                <X aria-hidden="true" />
                            </button>
                        ) : null}
                    </div>
                    <div className="inspiration-media-actions">
                        <Button size="small" icon={<Upload className="size-3.5" />} loading={uploading} disabled={disabled} onClick={() => inputRef.current?.click()}>
                            上传
                        </Button>
                        <input
                            ref={inputRef}
                            type="file"
                            accept={accept}
                            hidden
                            onChange={(event) => {
                                const file = event.target.files?.[0];
                                event.target.value = "";
                                if (file) void upload(file);
                            }}
                        />
                        <Button size="small" icon={<LibraryBig className="size-3.5" />} disabled={disabled} onClick={onPickLibrary}>
                            资产库
                        </Button>
                        <Button size="small" icon={<Link2 className="size-3.5" />} disabled={disabled} aria-pressed={linkMode || Boolean(value.url && !value.resourceId)} onClick={() => setLinkMode((current) => !current)}>
                            链接
                        </Button>
                        {frameAction ? (
                            <Button size="small" icon={<Scissors className="size-3.5" />} disabled={disabled || frameAction.disabled} onClick={frameAction.onClick}>
                                从视频选帧
                            </Button>
                        ) : null}
                    </div>
                    {linkMode || (value.url && !value.resourceId) ? (
                        <Input
                            className="inspiration-media-link"
                            value={value.url}
                            maxLength={2000}
                            disabled={disabled}
                            aria-label={`${label}公开链接`}
                            placeholder="https://… 公开素材链接"
                            onChange={(event) => onChange({ url: event.target.value, kind })}
                        />
                    ) : null}
                    {uploading ? (
                        <span className="inspiration-media-status" role="status">
                            <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                            正在上传
                        </span>
                    ) : null}
                </div>
            </div>
            <AppModal open={previewOpen} title={label} footer={null} width={680} onCancel={() => setPreviewOpen(false)}>
                <div className="inspiration-editor-media-dialog">
                    {previewOpen && preview ? kind === "image" ? <img src={preview} alt={label} /> : kind === "video" ? <video src={preview} controls playsInline /> : <audio src={preview} controls /> : null}
                </div>
            </AppModal>
        </>
    );
}

export function InspirationEditorModal({
    open,
    item,
    categoryOptions,
    onClose,
    onSubmit,
}: {
    open: boolean;
    item: CreationInspiration | null;
    categoryOptions: InspirationCategoryChoice[];
    onClose: () => void;
    onSubmit: (draft: UserInspirationInput) => Promise<void>;
}) {
    const { message } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const assets = useAssetStore((state) => state.assets);
    const [form] = Form.useForm<FormValues>();
    const [saving, setSaving] = useState(false);
    const [mediaBusy, setMediaBusy] = useState(false);
    const pendingMedia = useRef(0);
    const onMediaBusy = useCallback((delta: number) => {
        pendingMedia.current = Math.max(0, pendingMedia.current + delta);
        setMediaBusy(pendingMedia.current > 0);
    }, []);
    const [uploadingFrame, setUploadingFrame] = useState(false);
    const [error, setError] = useState("");
    const submitting = useRef(false);
    const mode = Form.useWatch("mode", form) as FormValues["mode"];
    const [work, setWork] = useState<MediaValue>(EMPTY_MEDIA);
    const [cover, setCover] = useState<MediaValue>(EMPTY_MEDIA);
    const [references, setReferences] = useState<EditorReference[]>([]);
    const [canvasId, setCanvasId] = useState("");
    const [canvasSearch, setCanvasSearch] = useState("");
    const debouncedCanvasSearch = useDebouncedValue(canvasSearch.trim(), 250);
    const [pickerSlot, setPickerSlot] = useState<PickerSlot | null>(null);
    const [frameOpen, setFrameOpen] = useState(false);
    const [frameTime, setFrameTime] = useState(0);
    const [frameDuration, setFrameDuration] = useState(0);
    const [frameError, setFrameError] = useState("");
    const frameVideoRef = useRef<HTMLVideoElement>(null);
    const busy = saving || mediaBusy || uploadingFrame;
    const canvasQuery = useQuery({
        queryKey: ["inspiration-canvas-options", userId, debouncedCanvasSearch],
        queryFn: ({ signal }) => listRemoteCanvasProjectsPage({ page: 1, pageSize: 100, query: debouncedCanvasSearch || undefined, sort: "updated", signal }),
        enabled: open && Boolean(userId),
        staleTime: 30_000,
        retry: false,
    });
    const canvasOptions = useMemo(() => {
        const options = (canvasQuery.data?.projects ?? []).map((project) => ({ value: project.id, label: project.title || "未命名画布" }));
        if (item?.canvas && !options.some((option) => option.value === item.canvas?.id)) options.unshift({ value: item.canvas.id, label: item.canvas.title });
        return options;
    }, [canvasQuery.data, item?.canvas]);
    const categoryLabels = useMemo(() => Object.fromEntries([...new Set(assets.map((asset) => asset.category || "other"))].map((category) => [category, assetCategoryLabel(category)])), [assets]);
    const libraryItems = useMemo<AssetLibraryPickerItem[]>(
        () =>
            assets.flatMap((asset) => {
                if (asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio") return [];
                return [
                    {
                        id: asset.id,
                        title: asset.title,
                        category: asset.category || "other",
                        kindLabel: inspirationReferenceLabels[asset.kind],
                        mediaKind: asset.kind,
                        asset,
                        searchText: (asset.tags || []).join(" "),
                        disabledReason: asset.status === "archived" ? "已归档素材不可使用" : undefined,
                    },
                ];
            }),
        [assets],
    );

    const resetMedia = (source: CreationInspiration | null) => {
        setWork(toWorkValue(source));
        setCover(toCoverValue(source));
        setReferences((source?.references ?? []).map((reference) => ({ kind: reference.kind, value: referencedMedia(reference) })));
        setCanvasId(source?.canvasId || source?.canvas?.id || "");
        setCanvasSearch("");
        setFrameOpen(false);
        setFrameError("");
        setFrameTime(0);
        setFrameDuration(0);
        setPickerSlot(null);
    };

    const applyPickedAsset = async (slot: PickerSlot, ids: string[], pickedItems?: AssetLibraryPickerItem[]) => {
        const selectedId = ids[0];
        if (!selectedId || pendingMedia.current || submitting.current) return;
        onMediaBusy(1);
        try {
            const picked = pickedItems?.find((entry) => entry.id === selectedId);
            let asset = picked?.asset ?? useAssetStore.getState().assets.find((entry) => entry.id === selectedId);
            if (!asset) {
                await loadAssetsForUse([selectedId], { refresh: true });
                asset = useAssetStore.getState().assets.find((entry) => entry.id === selectedId);
            }
            if (!asset) throw new Error("未能读取这个素材，请重新选择");
            if (asset.status === "archived" || asset.kind !== slot.kind) throw new Error("素材已归档或与所选类型不符");
            const resourceId = assetResourceId(asset, picked);
            if (!resourceId) throw new Error("这个素材还没有同步到云端，请重新上传后再选择");
            const value: MediaValue = { resourceId, url: "", previewUrl: assetPreview(asset, picked) || resourceFileUrl(resourceId), kind: slot.kind, label: asset.title };
            if (slot.type === "reference") setReferences((current) => current.map((reference, index) => (index === slot.index ? { ...reference, value } : reference)));
            else if (slot.type === "cover") setCover(value);
            else setWork(value);
        } catch (pickError) {
            message.error(pickError instanceof Error ? pickError.message : "读取素材失败，请重新选择");
        } finally {
            setPickerSlot(null);
            onMediaBusy(-1);
        }
    };

    const workPreview = mediaPreview(work);
    const handleFrameCapture = async () => {
        const video = frameVideoRef.current;
        if (pendingMedia.current || submitting.current || !video?.videoWidth) {
            setFrameError("视频还没有准备好，请稍后再试");
            return;
        }
        onMediaBusy(1);
        setUploadingFrame(true);
        setFrameError("");
        try {
            const canvas = document.createElement("canvas");
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const context = canvas.getContext("2d");
            if (!context) throw new Error("当前浏览器无法截取视频画面");
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("截取失败，请换一帧"))), "image/jpeg", 0.92));
            const resource = await uploadResourceFile(blob, "image", { fileName: `inspiration-cover-${Date.now()}.jpg` });
            setCover({ resourceId: resource.id, url: "", previewUrl: resourceFileUrl(resource.id), kind: "image", label: "视频截帧" });
            setFrameOpen(false);
        } catch (captureError) {
            setFrameError(captureError instanceof Error && captureError.name === "SecurityError" ? "该视频不允许跨域读取画面，请上传封面或填写封面链接。" : captureError instanceof Error ? captureError.message : "截取失败，请稍后重试");
        } finally {
            setUploadingFrame(false);
            onMediaBusy(-1);
        }
    };

    const handleOk = async () => {
        if (submitting.current || pendingMedia.current) return;
        submitting.current = true;
        const values = await form.validateFields(canvasId ? ["title", "category"] : undefined).catch(() => null);
        if (!values) {
            submitting.current = false;
            return;
        }
        setSaving(true);
        setError("");
        try {
            const base = { title: values.title.trim(), category: (values.category ?? "").trim(), ...(item?.revision !== undefined ? { revision: item.revision } : {}) };
            let draft: UserInspirationInput;
            if (canvasId) {
                draft = { ...base, mode: "canvas", canvasId };
            } else {
                if (values.mode !== "image" && values.mode !== "video") throw new Error("请选择图片或视频，或关联一个画布模板");
                if (mediaIsEmpty(work)) throw new Error(values.mode === "video" ? "请选择视频作品" : "请选择图片作品");
                if (work.kind && work.kind !== values.mode) throw new Error("作品类型已切换，请重新选择作品");
                const workValue = mediaInput(work);
                const normalizedReferences = normalizeInspirationReferences(references.map((reference) => ({ kind: reference.kind, ...mediaInput(reference.value) })));
                draft = { ...base, mode: values.mode, ...(workValue.resourceId ? { workResourceId: workValue.resourceId } : { workUrl: workValue.url }), prompt: (values.prompt ?? "").trim(), references: normalizedReferences };
                if (values.mode === "video") {
                    if (mediaIsEmpty(cover)) throw new Error("请选择视频封面，或从视频截取一帧");
                    const coverValue = mediaInput(cover);
                    if (coverValue.resourceId) draft.coverResourceId = coverValue.resourceId;
                    else draft.image = coverValue.url;
                }
            }
            await onSubmit(draft);
            form.resetFields();
            resetMedia(null);
            onClose();
        } catch (submitError) {
            setError(submitError instanceof Error ? submitError.message : "提交失败，请稍后重试");
        } finally {
            submitting.current = false;
            setSaving(false);
        }
    };
    const close = () => {
        if (submitting.current || pendingMedia.current) return;
        form.resetFields();
        resetMedia(null);
        onClose();
    };

    return (
        <>
            <AppModal
                open={open}
                title={item ? "编辑灵感" : "新建灵感"}
                width={720}
                closable={!busy}
                mask={{ closable: !busy }}
                keyboard={!busy}
                onCancel={close}
                afterOpenChange={(visible) => {
                    if (visible) {
                        form.setFieldsValue(toFormValues(item));
                        resetMedia(item);
                        setError("");
                    }
                }}
                footer={
                    <div className="inspiration-editor-footer">
                        <span>提交后进入审核，通过后公开展示</span>
                        <div>
                            <Button disabled={busy} onClick={close}>
                                取消
                            </Button>
                            <Button type="primary" loading={saving} disabled={mediaBusy || uploadingFrame} onClick={() => void handleOk()}>
                                提交审核
                            </Button>
                        </div>
                    </div>
                }
            >
                {error ? <Alert className="inspiration-editor-alert" type="error" showIcon title={error} /> : null}
                {item?.reviewNote ? <Alert className="inspiration-editor-alert" type="info" showIcon title="审核反馈" description={item.reviewNote} /> : null}
                <Form
                    className="inspiration-editor-form"
                    form={form}
                    layout="vertical"
                    initialValues={toFormValues(item)}
                    disabled={busy}
                    onValuesChange={(changed) => {
                        if (changed.mode && work.kind && work.kind !== changed.mode) setWork(EMPTY_MEDIA);
                    }}
                >
                    <div className="inspiration-editor-scroll">
                        <div className="inspiration-editor-basics">
                            <Form.Item name="title" label="标题" rules={[{ required: true, whitespace: true, message: "请填写标题" }]}>
                                <Input placeholder="为这条灵感取一个名字" maxLength={80} />
                            </Form.Item>
                            <Form.Item
                                name="category"
                                label="分类（可选）"
                                getValueProps={(value) => ({ value: categoryOptions.find((option) => option.value === value)?.label ?? value ?? "" })}
                                getValueFromEvent={(value: string) => categoryOptions.find((option) => option.label === value)?.value ?? value}
                            >
                                <AutoComplete
                                    allowClear
                                    placeholder="选择或输入分类"
                                    options={categoryOptions}
                                    filterOption={(input, option) =>
                                        String(option?.label ?? option?.value ?? "")
                                            .toLowerCase()
                                            .includes(input.trim().toLowerCase())
                                    }
                                />
                            </Form.Item>
                        </div>
                        <Form.Item label="画布模板（可选）" extra={canvasId ? <span className="inspiration-editor-hint">提交时保存当前画布快照，审核通过后可预览并复制同款。</span> : undefined}>
                            <Select
                                allowClear
                                showSearch
                                filterOption={false}
                                onSearch={setCanvasSearch}
                                loading={canvasQuery.isFetching}
                                value={canvasId || undefined}
                                placeholder="选择画布，或继续添加图片 / 视频作品"
                                options={canvasOptions}
                                onChange={(value?: string) => {
                                    setCanvasId(value ?? "");
                                    setPickerSlot(null);
                                    setFrameOpen(false);
                                }}
                            />
                            {canvasQuery.isError ? (
                                <div className="inspiration-editor-canvas-error" role="alert">
                                    画布列表暂时无法读取
                                    <Button type="link" size="small" onClick={() => void canvasQuery.refetch()}>
                                        重试
                                    </Button>
                                </div>
                            ) : null}
                        </Form.Item>
                        {!canvasId ? (
                            <>
                                {item?.mode === "text" && !mode ? <Alert className="inspiration-editor-alert" type="info" showIcon title="此条目原为文本灵感" description="请选择图片或视频并补充作品，或选择上方的画布模板后重新提交。" /> : null}
                                <Form.Item name="mode" label="作品类型" rules={[{ required: true, message: "请选择图片或视频，或关联画布模板" }]}>
                                    <Radio.Group
                                        optionType="button"
                                        options={[
                                            { label: "图片", value: "image" },
                                            { label: "视频", value: "video" },
                                        ]}
                                    />
                                </Form.Item>
                                {mode ? (
                                    <Form.Item label={mode === "video" ? "视频作品" : "图片作品"} required>
                                        <MediaField key={mode} value={work} kind={mode} label="作品" disabled={busy} onChange={setWork} onPickLibrary={() => setPickerSlot({ type: "work", kind: mode })} onBusyChange={onMediaBusy} />
                                    </Form.Item>
                                ) : null}
                                {mode === "video" ? (
                                    <Form.Item label="视频封面" required>
                                        <MediaField
                                            value={cover}
                                            kind="image"
                                            label="视频封面"
                                            disabled={busy}
                                            onChange={setCover}
                                            onPickLibrary={() => setPickerSlot({ type: "cover", kind: "image" })}
                                            onBusyChange={onMediaBusy}
                                            frameAction={{
                                                disabled: !workPreview,
                                                onClick: () => {
                                                    setFrameError("");
                                                    setFrameOpen(true);
                                                },
                                            }}
                                        />
                                    </Form.Item>
                                ) : null}
                                <Form.Item label="参考素材（可选）">
                                    <div className="inspiration-reference-editor">
                                        {references.map((reference, index) => (
                                            <div className="inspiration-reference-row" key={index}>
                                                <Select
                                                    aria-label={`参考素材 ${index + 1} 类型`}
                                                    value={reference.kind}
                                                    options={Object.entries(inspirationReferenceLabels).map(([value, label]) => ({ value, label }))}
                                                    onChange={(kind: MediaKind) => setReferences((current) => current.map((entry, currentIndex) => (currentIndex === index ? { kind, value: entry.kind === kind ? entry.value : EMPTY_MEDIA } : entry)))}
                                                />
                                                <MediaField
                                                    value={reference.value}
                                                    kind={reference.kind}
                                                    label={`参考素材 ${index + 1}`}
                                                    disabled={busy}
                                                    onBusyChange={onMediaBusy}
                                                    onChange={(value) => setReferences((current) => current.map((entry, currentIndex) => (currentIndex === index ? { ...entry, value } : entry)))}
                                                    onPickLibrary={() => setPickerSlot({ type: "reference", index, kind: reference.kind })}
                                                />
                                                <Button
                                                    type="text"
                                                    className="inspiration-reference-remove"
                                                    disabled={busy}
                                                    aria-label={`移除参考素材 ${index + 1}`}
                                                    icon={<Trash2 className="size-4" />}
                                                    onClick={() => setReferences((current) => current.filter((_, currentIndex) => currentIndex !== index))}
                                                />
                                            </div>
                                        ))}
                                        <div className="inspiration-reference-add">
                                            <Button
                                                size="small"
                                                icon={<Plus className="size-3.5" />}
                                                disabled={busy || references.length >= MAX_INSPIRATION_REFERENCES}
                                                onClick={() => setReferences((current) => [...current, { kind: "image", value: EMPTY_MEDIA }])}
                                            >
                                                添加参考素材
                                            </Button>
                                            <span>最多 {MAX_INSPIRATION_REFERENCES} 条</span>
                                        </div>
                                    </div>
                                </Form.Item>
                                <Form.Item name="prompt" label="提示词（可选）">
                                    <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} placeholder="写下镜头、光线、动作，或粘贴完整提示词" />
                                </Form.Item>
                            </>
                        ) : null}
                    </div>
                </Form>
            </AppModal>
            {pickerSlot ? (
                <Suspense fallback={null}>
                    <AssetLibraryPickerModal
                        open
                        remoteLibrary
                        acceptRemoteItems
                        multiple={false}
                        mediaKinds={[pickerSlot.kind]}
                        items={libraryItems}
                        categoryLabels={categoryLabels}
                        initialSelectedIds={[]}
                        title="从资产库选择"
                        eyebrow="只展示你自己的图片、视频和音频"
                        onClose={() => {
                            if (!pendingMedia.current) setPickerSlot(null);
                        }}
                        onConfirm={(ids, pickedItems) => applyPickedAsset(pickerSlot, ids, pickedItems)}
                    />
                </Suspense>
            ) : null}
            <AppModal
                open={frameOpen}
                title="从视频截取封面"
                width={680}
                closable={!uploadingFrame}
                keyboard={!uploadingFrame}
                mask={{ closable: !uploadingFrame }}
                onCancel={() => {
                    if (!uploadingFrame) setFrameOpen(false);
                }}
                footer={
                    <div className="inspiration-editor-frame-footer">
                        <Button disabled={uploadingFrame} onClick={() => setFrameOpen(false)}>
                            取消
                        </Button>
                        <Button type="primary" loading={uploadingFrame} disabled={!workPreview || !frameDuration} onClick={() => void handleFrameCapture()}>
                            使用这一帧
                        </Button>
                    </div>
                }
            >
                <div className="inspiration-frame-picker">
                    {workPreview && frameOpen ? (
                        <video
                            ref={frameVideoRef}
                            src={workPreview}
                            crossOrigin="anonymous"
                            controls
                            muted
                            playsInline
                            onLoadedMetadata={(event) => {
                                const video = event.currentTarget;
                                setFrameDuration(Number.isFinite(video.duration) ? video.duration : 0);
                                setFrameTime(0);
                                setFrameError("");
                            }}
                            onTimeUpdate={(event) => setFrameTime(event.currentTarget.currentTime)}
                            onError={() => setFrameError("视频加载失败；外链视频需要允许跨域读取，或直接上传封面。")}
                        />
                    ) : (
                        <p className="inspiration-editor-hint">请先选择作品视频。</p>
                    )}
                    {workPreview ? (
                        <Slider
                            min={0}
                            max={Math.max(frameDuration, 0.1)}
                            step={0.1}
                            value={frameTime}
                            disabled={uploadingFrame}
                            tooltip={{ formatter: (value) => `${Number(value ?? 0).toFixed(1)}s` }}
                            onChange={(value) => {
                                const next = Number(value);
                                setFrameTime(next);
                                if (frameVideoRef.current) frameVideoRef.current.currentTime = next;
                            }}
                        />
                    ) : null}
                    {frameError ? <Alert type="warning" showIcon title={frameError} /> : null}
                </div>
            </AppModal>
        </>
    );
}
