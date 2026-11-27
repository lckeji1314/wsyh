import { Alert, App, AutoComplete, Button, Form, Input, Radio, Select, Slider } from "antd";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, LibraryBig, Link2, LoaderCircle, Plus, Scissors, Trash2, Upload, X } from "lucide-react";

import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { AppModal } from "@/components/ui/product/app-modal";
import { assetCategoryLabel } from "@/lib/asset-category";
import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { MAX_INSPIRATION_REFERENCES, inspirationReferenceLabels, normalizeInspirationReferences, normalizeInspirationReferenceUrl } from "@/lib/inspirations/references";
import type { UserInspirationInput } from "@/services/api/inspirations";
import { resolveResourceAccessURL, resourceFileUrl, resourceIdFromStorageKey, uploadResourceFile } from "@/services/api/resources";
import { listRemoteCanvasProjectsPage } from "@/services/api/user-data";
import { loadAssetsForUse } from "@/services/user-data-sync";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { useUserStore } from "@/stores/use-user-store";

const AssetLibraryPickerModal = lazy(() => import("@/components/assets/asset-library-picker-modal").then((module) => ({ default: module.AssetLibraryPickerModal })));

export type InspirationCategoryChoice = { label: string; value: string };

type MediaKind = "image" | "video" | "audio";
type MediaValue = { resourceId?: string; url: string; previewUrl?: string; kind?: MediaKind };
type EditorReference = { kind: MediaKind; value: MediaValue };
type PickerSlot = { type: "work" | "cover"; kind: MediaKind } | { type: "reference"; index: number; kind: MediaKind };
type FormValues = {
    title: string;
    description?: string;
    mode: CreationInspiration["mode"];
    category?: string;
    prompt?: string;
    image?: string;
};

const EMPTY_MEDIA: MediaValue = { url: "" };

function mediaPreview(value: MediaValue) {
    const source = value.previewUrl?.trim() || (value.resourceId ? resourceFileUrl(value.resourceId) : value.url.trim());
    return source ? resolveResourceAccessURL(source) : "";
}

function mediaIsEmpty(value: MediaValue) {
    return !value.resourceId && !value.url.trim();
}

/** 服务端签名的平台素材地址不能再提交，编辑时还原成资源标识。 */
function platformResourceId(url?: string) {
    return /\/api\/(?:public\/)?resources\/([A-Za-z0-9_-]{1,80})\/file(?:[?#]|$)/.exec(url ?? "")?.[1] ?? "";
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
    return {
        resourceId,
        url: resourceId ? "" : reference.url,
        previewUrl: reference.url || (resourceId ? resourceFileUrl(resourceId) : ""),
        kind: reference.kind,
    };
}

function toFormValues(item: CreationInspiration | null): FormValues {
    return {
        title: item?.title ?? "",
        description: item?.description ?? "",
        mode: item?.mode ?? "image",
        category: item?.category ?? "",
        prompt: item?.prompt ?? "",
        image: item?.image ?? "",
    };
}

function toWorkValue(item: CreationInspiration | null): MediaValue {
    if (!item || (!item.workUrl && !item.workResourceId)) return EMPTY_MEDIA;
    const resourceId = item.workResourceId || platformResourceId(item.workUrl);
    return { resourceId, url: resourceId ? "" : (item.workUrl ?? ""), previewUrl: item.workUrl, kind: item.mode === "video" ? "video" : "image" };
}

function toCoverValue(item: CreationInspiration | null): MediaValue {
    if (!item) return EMPTY_MEDIA;
    if (item.coverResourceId) return { resourceId: item.coverResourceId, url: "", previewUrl: item.image, kind: "image" };
    if (item.mode === "image" && (!item.image || item.image === item.workUrl)) return { url: "", previewUrl: item.image, kind: "image" };
    const resourceId = platformResourceId(item.image);
    return { resourceId, url: resourceId ? "" : (item.image ?? ""), previewUrl: item.image, kind: "image" };
}

function toReferences(item: CreationInspiration | null): EditorReference[] {
    return (item?.references ?? []).map((reference) => ({ kind: reference.kind, value: referencedMedia(reference) }));
}

/** 媒体来源控件：上传、资产库、外链三选一，保持同一个预览位置。 */
function MediaField({
    value,
    kind,
    compact = false,
    frameAction,
    disabled,
    onChange,
    onPickLibrary,
}: {
    value: MediaValue;
    kind: MediaKind;
    compact?: boolean;
    frameAction?: { label: string; onClick: () => void; disabled?: boolean };
    disabled?: boolean;
    onChange: (value: MediaValue) => void;
    onPickLibrary: () => void;
}) {
    const { message } = App.useApp();
    const inputRef = useRef<HTMLInputElement>(null);
    const [uploading, setUploading] = useState(false);
    const [linkMode, setLinkMode] = useState(false);
    const preview = mediaPreview(value);
    const accept = kind === "image" ? "image/*" : kind === "video" ? "video/*" : "audio/*";

    async function upload(file: File) {
        setUploading(true);
        try {
            const resource = await uploadResourceFile(file, kind, { fileName: file.name });
            onChange({ resourceId: resource.id, url: "", previewUrl: resourceFileUrl(resource.id), kind });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "素材上传失败，请稍后重试");
        } finally {
            setUploading(false);
        }
    }

    return (
        <div className={compact ? "inspiration-media-field inspiration-media-field-compact" : "inspiration-media-field"}>
            <div className="inspiration-media-preview">
                {kind === "image" && preview ? <img src={preview} alt="" loading="lazy" /> : null}
                {kind === "video" && preview ? <video src={preview} muted playsInline preload="metadata" controls /> : null}
                {kind === "audio" && preview ? <audio src={preview} controls /> : null}
                {!preview ? (
                    <div className="inspiration-media-empty">
                        {kind === "audio" ? <Link2 className="size-5" /> : <ImageIcon className="size-5" />}
                        <span>{kind === "image" ? "尚未选择图片" : kind === "video" ? "尚未选择视频" : "尚未选择音频"}</span>
                    </div>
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
                <Button size="small" icon={<LibraryBig className="size-3.5" />} disabled={disabled || uploading} onClick={onPickLibrary}>
                    资产库
                </Button>
                <Button
                    size="small"
                    icon={<Link2 className="size-3.5" />}
                    type={linkMode || (value.url && !value.resourceId) ? "primary" : "default"}
                    ghost={linkMode || Boolean(value.url && !value.resourceId)}
                    disabled={disabled}
                    onClick={() => {
                        setLinkMode((current) => !current);
                        if (value.resourceId) onChange(EMPTY_MEDIA);
                        else if (!value.url) onChange(EMPTY_MEDIA);
                    }}
                >
                    链接
                </Button>
                {frameAction ? (
                    <Button size="small" icon={<Scissors className="size-3.5" />} disabled={disabled || frameAction.disabled} onClick={frameAction.onClick}>
                        {frameAction.label}
                    </Button>
                ) : null}
                {!mediaIsEmpty(value) ? (
                    <Button
                        size="small"
                        type="text"
                        icon={<X className="size-3.5" />}
                        disabled={disabled || uploading}
                        onClick={() => {
                            setLinkMode(false);
                            onChange(EMPTY_MEDIA);
                        }}
                    >
                        清除
                    </Button>
                ) : null}
            </div>
            {linkMode || (value.url && !value.resourceId) ? (
                <Input
                    className="inspiration-media-link"
                    value={value.url}
                    maxLength={2000}
                    disabled={disabled}
                    placeholder={kind === "video" ? "https://… 公开视频地址" : kind === "audio" ? "https://… 公开音频地址" : "https://… 公开图片地址，或 /inspirations/ 静态图片"}
                    onChange={(event) => onChange({ url: event.target.value, kind })}
                />
            ) : null}
            {uploading ? (
                <span className="inspiration-media-status">
                    <LoaderCircle className="size-3.5 animate-spin" /> 正在上传素材
                </span>
            ) : null}
        </div>
    );
}

export function InspirationEditorModal({
    open,
    item,
    categoryOptions,
    serverSave,
    onClose,
    onSubmit,
}: {
    open: boolean;
    item: CreationInspiration | null;
    categoryOptions: InspirationCategoryChoice[];
    serverSave: boolean;
    onClose: () => void;
    onSubmit: (draft: UserInspirationInput) => Promise<void>;
}) {
    const { message } = App.useApp();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const userId = useUserStore((state) => state.user?.id);
    const assets = useAssetStore((state) => state.assets);
    const [form] = Form.useForm<FormValues>();
    const [saving, setSaving] = useState(false);
    const [uploadingFrame, setUploadingFrame] = useState(false);
    const [error, setError] = useState("");
    const submitting = useRef(false);
    const mode = Form.useWatch("mode", form) ?? "image";
    const [work, setWork] = useState<MediaValue>(EMPTY_MEDIA);
    const [cover, setCover] = useState<MediaValue>(EMPTY_MEDIA);
    const [references, setReferences] = useState<EditorReference[]>([]);
    const [canvasId, setCanvasId] = useState("");
    const [pickerSlot, setPickerSlot] = useState<PickerSlot | null>(null);
    const [frameOpen, setFrameOpen] = useState(false);
    const [frameTime, setFrameTime] = useState(0);
    const [frameDuration, setFrameDuration] = useState(0);
    const [frameError, setFrameError] = useState("");
    const frameVideoRef = useRef<HTMLVideoElement>(null);
    const canvasQuery = useQuery({
        queryKey: ["inspiration-canvas-options", userId],
        queryFn: ({ signal }) => listRemoteCanvasProjectsPage({ page: 1, pageSize: 100, sort: "updated", signal }),
        enabled: open && serverSave && Boolean(userId),
        staleTime: 30_000,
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
                        kindLabel: asset.kind === "video" ? "视频" : asset.kind === "audio" ? "音频" : "图片",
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
        setWork(serverSave ? toWorkValue(source) : EMPTY_MEDIA);
        setCover(serverSave ? toCoverValue(source) : EMPTY_MEDIA);
        setReferences(toReferences(source));
        setCanvasId(serverSave ? (source?.canvasId ?? "") : "");
        setFrameOpen(false);
        setFrameError("");
        setFrameTime(0);
        setFrameDuration(0);
        setPickerSlot(null);
    };

    const openPicker = (slot: PickerSlot) => setPickerSlot(slot);

    const applyPickedAsset = async (slot: PickerSlot, ids: string[], pickedItems?: AssetLibraryPickerItem[]) => {
        const selectedId = ids[0];
        if (!selectedId) return;
        try {
            let picked = pickedItems?.find((entry) => entry.id === selectedId);
            let asset = picked?.asset ?? useAssetStore.getState().assets.find((entry) => entry.id === selectedId);
            if (!asset) {
                await loadAssetsForUse([selectedId], { refresh: true });
                asset = useAssetStore.getState().assets.find((entry) => entry.id === selectedId);
            }
            if (!asset) throw new Error("未能读取这个素材，请重新选择");
            if (asset.status === "archived") throw new Error("已归档素材不可使用");
            const resourceId = assetResourceId(asset, picked);
            if (!resourceId) throw new Error("这个素材还没有同步到云端，请重新上传后再选择");
            const value: MediaValue = { resourceId, url: "", previewUrl: assetPreview(asset, picked) || resourceFileUrl(resourceId), kind: slot.kind };
            if (slot.type === "reference") {
                const referenceIndex = slot.index;
                setReferences((current) => current.map((reference, index) => (index === referenceIndex ? { ...reference, value } : reference)));
            } else if (slot.type === "cover") setCover(value);
            else setWork(value);
        } catch (pickError) {
            message.error(pickError instanceof Error ? pickError.message : "读取素材失败，请重新选择");
        } finally {
            setPickerSlot(null);
        }
    };

    const workPreview = mediaPreview(work);

    const handleFrameCapture = async () => {
        const video = frameVideoRef.current;
        if (!video || !video.videoWidth) {
            setFrameError("视频还没有准备好，请稍后再试");
            return;
        }
        setUploadingFrame(true);
        setFrameError("");
        try {
            const canvas = document.createElement("canvas");
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const context = canvas.getContext("2d");
            if (!context) throw new Error("当前浏览器无法截取视频画面");
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise<Blob>((resolve, reject) => {
                canvas.toBlob(
                    (value) => {
                        if (value) resolve(value);
                        else reject(new Error("截取失败，请换一帧"));
                    },
                    "image/jpeg",
                    0.92,
                );
            });
            const resource = await uploadResourceFile(blob, "image", { fileName: `inspiration-cover-${Date.now()}.jpg` });
            setCover({ resourceId: resource.id, url: "", previewUrl: resourceFileUrl(resource.id) });
            setFrameOpen(false);
        } catch (frameCaptureError) {
            const name = frameCaptureError instanceof Error ? frameCaptureError.name : "";
            setFrameError(name === "SecurityError" ? "该视频不允许跨域读取画面，请上传封面或填写封面链接。" : frameCaptureError instanceof Error ? frameCaptureError.message : "截取失败，请稍后重试");
        } finally {
            setUploadingFrame(false);
        }
    };

    const handleOk = async () => {
        if (submitting.current) return;
        submitting.current = true;
        const values = await form.validateFields().catch(() => null);
        if (!values) {
            submitting.current = false;
            return;
        }
        setSaving(true);
        setError("");
        try {
            const title = values.title.trim();
            const description = (values.description ?? "").trim();
            const category = (values.category ?? "").trim();
            const prompt = (values.prompt ?? "").trim();
            const normalizedReferences = normalizeInspirationReferences(
                references.map((reference) => ({
                    kind: reference.kind,
                    resourceId: reference.value.resourceId,
                    url: reference.value.resourceId ? "" : reference.value.url.trim(),
                })),
            );
            let image = "";
            let workUrl = "";
            let coverResourceId: string | undefined;
            let workResourceId: string | undefined;
            if (serverSave) {
                if (values.mode !== "text") {
                    if (mediaIsEmpty(work)) throw new Error(values.mode === "video" ? "请上传视频、从资产库选择或填写公开视频地址" : "请上传图片、从资产库选择或填写公开图片地址");
                    if (work.kind && work.kind !== values.mode) throw new Error("作品类型已切换，请重新选择作品");
                    workResourceId = work.resourceId;
                    workUrl = work.resourceId ? "" : normalizeInspirationReferenceUrl(work.url);
                }
                if (mediaIsEmpty(cover)) {
                    if (values.mode === "video" || values.mode === "text") throw new Error(values.mode === "video" ? "请选择视频封面" : "请选择封面图片");
                } else {
                    coverResourceId = cover.resourceId;
                    image = cover.resourceId ? "" : normalizeInspirationReferenceUrl(cover.url);
                }
            } else {
                image = (values.image ?? "").trim();
                if (!image) throw new Error("请填写封面图片地址");
            }
            await onSubmit({
                title,
                description,
                mode: values.mode,
                prompt,
                category,
                image,
                workUrl,
                references: normalizedReferences,
                ...(coverResourceId ? { coverResourceId } : {}),
                ...(workResourceId ? { workResourceId } : {}),
                ...(serverSave && canvasId ? { canvasId } : {}),
            });
            form.resetFields();
            resetMedia(item);
            onClose();
        } catch (submitError) {
            setError(submitError instanceof Error ? submitError.message : "保存失败，请稍后重试");
        } finally {
            submitting.current = false;
            setSaving(false);
        }
    };

    const close = () => {
        if (saving) return;
        form.resetFields();
        resetMedia(item);
        onClose();
    };

    const modalTitle = item ? (item.ownerId ? "编辑灵感" : "编辑本地改写") : `发布到${brandName || "影策"}，分享你的创意作品`;
    const coverRequired = mode === "video" || mode === "text";

    return (
        <>
            <AppModal
                open={open}
                title={modalTitle}
                width={780}
                closable={!saving}
                mask={{ closable: !saving }}
                keyboard={!saving}
                onCancel={close}
                afterOpenChange={(visible) => {
                    if (!visible) return;
                    form.setFieldsValue(toFormValues(item));
                    resetMedia(item);
                    setError("");
                }}
                footer={
                    <div className="flex justify-end gap-2">
                        <Button disabled={saving} onClick={close}>
                            取消
                        </Button>
                        <Button type="primary" loading={saving} onClick={() => void handleOk()}>
                            {!serverSave ? "保存本地改写" : item ? "保存修改" : "发布"}
                        </Button>
                    </div>
                }
            >
                {error ? (
                    <div className="mb-4" role="alert">
                        <Alert type="error" showIcon title={error} />
                    </div>
                ) : null}
                <Form
                    form={form}
                    layout="vertical"
                    initialValues={toFormValues(item)}
                    preserve={false}
                    disabled={saving}
                    onValuesChange={(changed) => {
                        if (changed.mode === "text" || (changed.mode && work.kind && work.kind !== changed.mode)) setWork(EMPTY_MEDIA);
                    }}
                >
                    <div className="max-h-[68vh] overflow-y-auto pr-1">
                        {!serverSave ? <p className="mb-4 text-sm text-foreground/70">外部目录的改写仅保存在当前浏览器，不会修改原始内容。</p> : null}
                        <div className="grid gap-x-4 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
                            <Form.Item name="title" label="标题" rules={[{ required: true, message: "请填写标题" }]}>
                                <Input placeholder="例如：雨夜霓虹 · 电影感开场" maxLength={80} />
                            </Form.Item>
                            <Form.Item name="description" label="一句话描述">
                                <Input placeholder="例如：宽银幕构图、环境反光与缓慢推进镜头" maxLength={120} />
                            </Form.Item>
                        </div>
                        <div className="grid gap-x-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                            <Form.Item name="mode" label="创作类型" rules={[{ required: true }]}>
                                <Radio.Group
                                    optionType="button"
                                    buttonStyle="solid"
                                    options={[
                                        { label: "图片", value: "image" },
                                        { label: "视频", value: "video" },
                                        { label: "文本", value: "text" },
                                    ]}
                                />
                            </Form.Item>
                            <Form.Item
                                name="category"
                                label="分类（可选）"
                                getValueProps={(value) => ({ value: categoryOptions.find((option) => option.value === value)?.label ?? value ?? "" })}
                                getValueFromEvent={(value: string) => categoryOptions.find((option) => option.label === value)?.value ?? value}
                            >
                                <AutoComplete
                                    allowClear
                                    placeholder="选择已有分类或输入新分类"
                                    styles={{ input: { color: "var(--user-ink)", caretColor: "var(--user-ink)" } }}
                                    options={categoryOptions}
                                    filterOption={(input, option) =>
                                        String(option?.label ?? option?.value ?? "")
                                            .toLowerCase()
                                            .includes(input.trim().toLowerCase())
                                    }
                                />
                            </Form.Item>
                        </div>
                        {serverSave ? (
                            <>
                                {mode !== "text" ? (
                                    <Form.Item label="作品地址" required extra={<span className="inspiration-editor-hint">上传{mode === "video" ? "视频" : "图片"}、从资产库选择，或填写公开链接。视频会直接作为作品播放。</span>}>
                                        <MediaField value={work} kind={mode} disabled={saving} onChange={setWork} onPickLibrary={() => openPicker({ type: "work", kind: mode })} />
                                    </Form.Item>
                                ) : null}
                                <Form.Item
                                    label={mode === "video" ? "视频封面" : "封面"}
                                    required={coverRequired}
                                    extra={
                                        <span className="inspiration-editor-hint">
                                            {mode === "image" ? "可选。留空时直接使用作品画面作为封面。" : mode === "video" ? "打开前展示这一帧；可以从上面的视频里截取，也可以上传或填写图片链接。" : "文本作品需要一张封面图。"}
                                        </span>
                                    }
                                >
                                    <MediaField
                                        value={cover}
                                        kind="image"
                                        disabled={saving}
                                        onChange={setCover}
                                        onPickLibrary={() => openPicker({ type: "cover", kind: "image" })}
                                        frameAction={
                                            mode === "video" && workPreview
                                                ? {
                                                      label: "从视频选帧",
                                                      disabled: saving || uploadingFrame,
                                                      onClick: () => {
                                                          setFrameError("");
                                                          setFrameOpen(true);
                                                      },
                                                  }
                                                : undefined
                                        }
                                    />
                                </Form.Item>
                            </>
                        ) : (
                            <Form.Item name="image" label="封面地址" rules={[{ required: true, message: "请填写封面图片地址" }]}>
                                <Input placeholder="https:// 开头的图片地址，或 /inspirations/ 下的静态图片路径" maxLength={1000} />
                            </Form.Item>
                        )}
                        <Form.Item label="参考素材（可选）" extra={<span className="inspiration-editor-hint">可以添加多张图片、多段视频或音频，最多 {MAX_INSPIRATION_REFERENCES} 条。</span>}>
                            <div className="inspiration-reference-editor">
                                {references.map((reference, index) => (
                                    <div key={index} className="inspiration-reference-row">
                                        <Select
                                            aria-label={`素材 ${index + 1} 类型`}
                                            value={reference.kind}
                                            options={Object.entries(inspirationReferenceLabels).map(([value, label]) => ({ value, label }))}
                                            onChange={(kind: MediaKind) => setReferences((current) => current.map((entry, entryIndex) => (entryIndex === index ? { kind, value: entry.kind === kind ? entry.value : EMPTY_MEDIA } : entry)))}
                                            style={{ width: 112 }}
                                        />
                                        <MediaField
                                            compact
                                            value={reference.value}
                                            kind={reference.kind}
                                            disabled={saving}
                                            onChange={(value) => setReferences((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, value } : entry)))}
                                            onPickLibrary={() => openPicker({ type: "reference", index, kind: reference.kind })}
                                        />
                                        <Button
                                            className="inspiration-reference-remove"
                                            aria-label={`移除素材 ${index + 1}`}
                                            icon={<Trash2 className="size-4" />}
                                            onClick={() => setReferences((current) => current.filter((_, entryIndex) => entryIndex !== index))}
                                        />
                                    </div>
                                ))}
                                <div className="flex flex-wrap gap-2">
                                    <Button icon={<Plus className="size-4" />} disabled={saving || references.length >= MAX_INSPIRATION_REFERENCES} onClick={() => setReferences((current) => [...current, { kind: "image", value: EMPTY_MEDIA }])}>
                                        添加参考素材
                                    </Button>
                                </div>
                            </div>
                        </Form.Item>
                        <Form.Item name="prompt" label="提示词正文（可选）" extra={<span className="inspiration-editor-hint">留空也可以发布。填写后，别人点「用这个创意创作」会直接带入创作台。</span>}>
                            <Input.TextArea rows={5} placeholder="粘贴完整提示词，或写清镜头、光线、动作和情绪" />
                        </Form.Item>
                        {serverSave ? (
                            <Form.Item label="关联画布（可选）" extra={<span className="inspiration-editor-hint">选择一个项目画布后，会生成只读公开分享；其他人可以先预览，再一键复制同款。</span>}>
                                <Select
                                    allowClear
                                    showSearch
                                    optionFilterProp="label"
                                    loading={canvasQuery.isLoading}
                                    value={canvasId || undefined}
                                    placeholder="不关联画布，只分享提示词和素材"
                                    options={canvasOptions}
                                    onChange={(value?: string) => setCanvasId(value ?? "")}
                                />
                            </Form.Item>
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
                        onClose={() => setPickerSlot(null)}
                        onConfirm={(ids, pickedItems) => applyPickedAsset(pickerSlot, ids, pickedItems)}
                    />
                </Suspense>
            ) : null}
            <AppModal
                open={frameOpen}
                title="从视频选择封面"
                width={680}
                destroyOnHidden
                onCancel={() => {
                    if (!uploadingFrame) setFrameOpen(false);
                }}
                afterOpenChange={(visible) => {
                    if (visible) {
                        setFrameTime(0);
                        setFrameDuration(0);
                        setFrameError("");
                    }
                }}
                footer={
                    <div className="flex justify-end gap-2">
                        <Button disabled={uploadingFrame} onClick={() => setFrameOpen(false)}>
                            取消
                        </Button>
                        <Button type="primary" icon={<Scissors className="size-4" />} loading={uploadingFrame} disabled={!workPreview} onClick={() => void handleFrameCapture()}>
                            截取当前帧
                        </Button>
                    </div>
                }
            >
                <div className="inspiration-frame-picker">
                    {workPreview ? (
                        <video
                            ref={frameVideoRef}
                            src={workPreview}
                            crossOrigin="anonymous"
                            controls
                            playsInline
                            preload="metadata"
                            onLoadedMetadata={(event) => {
                                const video = event.currentTarget;
                                setFrameDuration(Number.isFinite(video.duration) ? video.duration : 0);
                                setFrameTime(0);
                                setFrameError("");
                            }}
                            onTimeUpdate={(event) => setFrameTime(event.currentTarget.currentTime)}
                            onError={() => setFrameError("视频加载失败；外链视频需要允许跨域读取，或者直接上传封面。")}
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
