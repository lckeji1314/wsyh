import { Alert, App, Button, Form, Input, Slider } from "antd";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Check, Film, Image as ImageIcon, LibraryBig, Link2, LoaderCircle, Music2, Plus, Scissors, Sparkles, Trash2, Upload, Video, Workflow, X } from "lucide-react";

import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { Select } from "@/components/ui/base/select";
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

type EntryMode = "image" | "video" | "canvas";
type MediaKind = "image" | "video" | "audio";
type MediaValue = { resourceId?: string; url: string; previewUrl?: string; kind?: MediaKind; label?: string };
type EditorReference = { kind: MediaKind; value: MediaValue };
type PickerSlot = { type: "work" | "cover"; kind: MediaKind } | { type: "reference"; index: number; kind: MediaKind };
type FormValues = { title: string; category?: string; prompt?: string };

const EMPTY_MEDIA: MediaValue = { url: "" };

const ENTRY_MODES: { value: EntryMode; label: string; summary: string; icon: typeof ImageIcon }[] = [
    { value: "image", label: "图片作品", summary: "高清剧照、角色设定与提示词", icon: ImageIcon },
    { value: "video", label: "视频短片", summary: "动态镜头成片、封面截帧与提示词", icon: Film },
    { value: "canvas", label: "画布模板", summary: "冻结完整节点工作流供他人一键同款", icon: Workflow },
];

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

/** 自己刚创建或已审核灵感里的版本代理地址（/api/inspirations/:id/revisions/:rev/resources/:rid）还原回底层资源 ID。 */
function inspirationRevisionResourceId(url?: string) {
    return /\/(?:api\/)?inspirations\/[^/]+\/revisions\/\d+\/resources\/([A-Za-z0-9_-]{1,80})(?:[?#]|$)/.exec(url ?? "")?.[1] ?? "";
}

function mediaInput(value: MediaValue): { resourceId?: string; url: string } {
    if (value.resourceId) return { resourceId: value.resourceId, url: "" };
    const revisionResource = inspirationRevisionResourceId(value.url);
    if (revisionResource) return { resourceId: revisionResource, url: "" };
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
    const resourceId = reference.resourceId || platformResourceId(reference.url) || inspirationRevisionResourceId(reference.url);
    return { resourceId, url: resourceId ? "" : reference.url, previewUrl: reference.url || (resourceId ? resourceFileUrl(resourceId) : ""), kind: reference.kind };
}

function resolveInitialEntryMode(item: CreationInspiration | null): EntryMode | undefined {
    if (!item) return "image";
    if (item.mode === "canvas" || item.canvasId) return "canvas";
    if (item.mode === "image" || item.mode === "video") return item.mode;
    return undefined;
}

function resolveInitialCanvasWorkKind(item: CreationInspiration | null): "none" | "video" | "image" {
    if (!item || (item.mode !== "canvas" && !item.canvasId)) return "none";
    if (!item.workResourceId && (!item.workUrl || Boolean(inspirationRevisionResourceId(item.workUrl) && !item.workResourceId))) {
        if (!item.workUrl) return "none";
        // 若是服务端从画布节点自动派生的回退地址（没有持久化的 workResourceId 且是修订资源路由），编辑态默认保持“自动从画布提取”。
        if (inspirationRevisionResourceId(item.workUrl)) return "none";
    }
    if (item.workKind === "video" || item.workKind === "image") return item.workKind;
    return /\.(?:mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(item.workUrl ?? "") ? "video" : "image";
}

function toFormValues(item: CreationInspiration | null, categoryOptions: InspirationCategoryChoice[]): FormValues {
    const rawCategory = item?.category ?? "";
    const matchedLabel = categoryOptions.find((option) => option.value === rawCategory)?.label ?? rawCategory;
    return { title: item?.title ?? "", category: matchedLabel, prompt: item?.prompt ?? "" };
}

function toWorkValue(item: CreationInspiration | null): MediaValue {
    if (!item) return EMPTY_MEDIA;
    if (item.mode === "canvas" || item.canvasId) {
        const kind = resolveInitialCanvasWorkKind(item);
        if (kind === "none") return EMPTY_MEDIA;
        const resourceId = item.workResourceId || platformResourceId(item.workUrl);
        return { resourceId, url: resourceId ? "" : (item.workUrl ?? ""), previewUrl: item.workUrl, kind };
    }
    if ((item.mode !== "image" && item.mode !== "video") || (!item.workUrl && !item.workResourceId)) return EMPTY_MEDIA;
    const resourceId = item.workResourceId || platformResourceId(item.workUrl);
    return { resourceId, url: resourceId ? "" : (item.workUrl ?? ""), previewUrl: item.workUrl, kind: item.mode };
}

function toCoverValue(item: CreationInspiration | null): MediaValue {
    if (!item) return EMPTY_MEDIA;
    if (item.mode === "canvas" || item.canvasId) {
        if (!item.coverResourceId && (!item.image || Boolean(inspirationRevisionResourceId(item.image)))) return EMPTY_MEDIA;
        const resourceId = item.coverResourceId || platformResourceId(item.image);
        return { resourceId, url: resourceId ? "" : (item.image ?? ""), previewUrl: item.image, kind: "image" };
    }
    if (item.mode !== "video") return EMPTY_MEDIA;
    const resourceId = item.coverResourceId || platformResourceId(item.image);
    return { resourceId, url: resourceId ? "" : (item.image ?? ""), previewUrl: item.image, kind: "image" };
}

const INSPIRATION_MAX_UPLOAD_MB = 200;

/** 上传、资产库和链接共享统一媒体上传舱；完整播放与截帧留在独立预览中。 */
function MediaField({
    value,
    kind,
    label,
    emptyHint,
    compact = false,
    disabled,
    frameAction,
    onChange,
    onPickLibrary,
    onBusyChange,
}: {
    value: MediaValue;
    kind: MediaKind;
    label: string;
    emptyHint?: string;
    compact?: boolean;
    disabled: boolean;
    frameAction?: { onClick: () => void; disabled?: boolean };
    onChange: (value: MediaValue) => void;
    onPickLibrary: () => void;
    onBusyChange: (delta: number) => void;
}) {
    const { message } = App.useApp();
    const runtimeUploadMB = useUserStore((state) => state.runtimeLimits.resourceUploadMB);
    const effectiveMaxMB = Math.min(INSPIRATION_MAX_UPLOAD_MB, runtimeUploadMB > 0 ? runtimeUploadMB : INSPIRATION_MAX_UPLOAD_MB);
    const inputRef = useRef<HTMLInputElement>(null);
    const uploadingRef = useRef(false);
    const [uploading, setUploading] = useState(false);
    const [linkMode, setLinkMode] = useState(false);
    const [previewOpen, setPreviewOpen] = useState(false);
    const preview = mediaPreview(value);
    const accept = kind === "image" ? "image/*" : kind === "video" ? "video/*" : "audio/*";
    const Icon = kind === "video" ? Video : kind === "audio" ? Music2 : ImageIcon;
    const hasMedia = !mediaIsEmpty(value);

    const upload = async (file: File) => {
        if (disabled || uploadingRef.current) return;
        if (file.size > effectiveMaxMB * 1024 * 1024) {
            const actualMB = (file.size / (1024 * 1024)).toFixed(1);
            message.error(`所选文件大小为 ${actualMB} MB，灵感上传限制不能超过 ${effectiveMaxMB} MB`);
            return;
        }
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
            <div className={`inspiration-media-field${compact ? " is-compact" : ""}${hasMedia ? " has-media" : ""}`}>
                <button
                    type="button"
                    className="inspiration-media-preview"
                    disabled={disabled}
                    aria-label={preview ? `预览${label}` : `上传${label}`}
                    onClick={() => {
                        if (preview) setPreviewOpen(true);
                        else inputRef.current?.click();
                    }}
                >
                    {kind === "image" && preview ? (
                        <img src={preview} alt="" loading="lazy" />
                    ) : kind === "video" && preview ? (
                        <video src={preview} muted playsInline preload="metadata" />
                    ) : (
                        <span className="inspiration-media-placeholder">
                            <Icon aria-hidden="true" />
                            {!compact ? <small>点击上传</small> : null}
                        </span>
                    )}
                </button>
                <div className="inspiration-media-body">
                    <div className="inspiration-media-source">
                        <span className={hasMedia ? "is-filled" : undefined} title={value.label || value.url}>
                            {value.label || (value.resourceId ? "已选择云端素材" : value.url || emptyHint || `未选择${inspirationReferenceLabels[kind]}`)}
                        </span>
                        {hasMedia ? (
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
                            本地上传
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
                            公开链接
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
                            placeholder="https://… 公开可访问的素材地址"
                            onChange={(event) => onChange({ url: event.target.value, kind })}
                        />
                    ) : null}
                    {uploading ? (
                        <span className="inspiration-media-status" role="status">
                            <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                            正在上传…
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

/** 分类输入框：原生高对比度 Input + 快捷已有分类胶囊点选，避免 AntD combobox 在明暗主题下搜索词变透明。 */
function CategoryFieldInput({ value = "", disabled, options, onChange }: { value?: string; disabled?: boolean; options: InspirationCategoryChoice[]; onChange?: (next: string) => void }) {
    const trimmed = value.trim();
    const quickChoices = useMemo(() => {
        if (!options.length) return [];
        if (!trimmed) return options.slice(0, 8);
        const keyword = trimmed.toLowerCase();
        const matched = options.filter((option) => option.label.toLowerCase().includes(keyword) || option.value.toLowerCase().includes(keyword));
        return (matched.length ? matched : options).slice(0, 8);
    }, [options, trimmed]);

    return (
        <div className="inspiration-category-field">
            <Input allowClear disabled={disabled} maxLength={40} value={value} placeholder="输入分类（如：短剧分镜、古风、科幻）或点选下方标签" onChange={(event) => onChange?.(event.target.value)} />
            {quickChoices.length ? (
                <div className="inspiration-category-chips" role="group" aria-label="快捷选择已有分类">
                    {quickChoices.map((choice) => {
                        const active = trimmed === choice.label || trimmed === choice.value;
                        return (
                            <button key={choice.value} type="button" className="inspiration-category-chip" disabled={disabled} aria-pressed={active} onClick={() => onChange?.(active ? "" : choice.label)}>
                                {active ? <Check aria-hidden="true" /> : null}
                                <span>{choice.label}</span>
                            </button>
                        );
                    })}
                </div>
            ) : null}
        </div>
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
    const [entryMode, setEntryMode] = useState<EntryMode | undefined>(() => resolveInitialEntryMode(item));
    const [canvasWorkKind, setCanvasWorkKind] = useState<"none" | "video" | "image">(() => resolveInitialCanvasWorkKind(item));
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
        enabled: open && Boolean(userId) && entryMode === "canvas",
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
        setEntryMode(resolveInitialEntryMode(source));
        setCanvasWorkKind(resolveInitialCanvasWorkKind(source));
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

    const switchEntryMode = (nextMode: EntryMode) => {
        if (busy || entryMode === nextMode) return;
        setEntryMode(nextMode);
        setError("");
        if (nextMode === "image" || nextMode === "video") {
            if (work.kind && work.kind !== nextMode) setWork(EMPTY_MEDIA);
        } else if (nextMode === "canvas") {
            if (work.kind === "video") setCanvasWorkKind("video");
            else if (work.kind === "image") setCanvasWorkKind("image");
        }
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

    const activeWorkKind: "image" | "video" | undefined = entryMode === "canvas" ? (canvasWorkKind === "none" ? undefined : canvasWorkKind) : entryMode;
    const workPreview = activeWorkKind ? mediaPreview(work) : "";
    const canCaptureVideoFrame = activeWorkKind === "video" && Boolean(workPreview);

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
            setCover({ resourceId: resource.id, url: "", previewUrl: resourceFileUrl(resource.id), kind: "image", label: "视频截帧封面" });
            setFrameOpen(false);
        } catch (captureError) {
            setFrameError(captureError instanceof Error && captureError.name === "SecurityError" ? "该视频不允许跨域读取画面，请上传封面或填写封面链接。" : captureError instanceof Error ? captureError.message : "截取失败，请稍后重试");
        } finally {
            setUploadingFrame(false);
            onMediaBusy(-1);
        }
    };

    const resolveSubmittedCategory = (rawCategory?: string) => {
        const trimmed = (rawCategory ?? "").trim();
        if (!trimmed) return "";
        return categoryOptions.find((option) => option.label === trimmed || option.value === trimmed)?.value ?? trimmed;
    };

    const handleOk = async () => {
        if (submitting.current || pendingMedia.current) return;
        submitting.current = true;
        const values = await form.validateFields(["title", "category", ...(entryMode !== "canvas" ? ["prompt"] : [])]).catch(() => null);
        if (!values) {
            submitting.current = false;
            return;
        }
        setSaving(true);
        setError("");
        try {
            const base = {
                title: values.title.trim(),
                category: resolveSubmittedCategory(values.category),
                ...(item?.revision !== undefined ? { revision: item.revision } : {}),
            };
            let draft: UserInspirationInput;
            if (entryMode === "canvas") {
                if (!canvasId) throw new Error("请选择一个要关联分享的画布模板");
                draft = { ...base, mode: "canvas", canvasId };
                if (canvasWorkKind !== "none" && !mediaIsEmpty(work)) {
                    if (work.kind && work.kind !== canvasWorkKind) throw new Error("展示成片类型已变更，请重新选择成片");
                    const workValue = mediaInput(work);
                    if (workValue.resourceId) draft.workResourceId = workValue.resourceId;
                    else draft.workUrl = workValue.url;
                }
                if (!mediaIsEmpty(cover)) {
                    const coverValue = mediaInput(cover);
                    if (coverValue.resourceId) draft.coverResourceId = coverValue.resourceId;
                    else draft.image = coverValue.url;
                }
            } else {
                if (entryMode !== "image" && entryMode !== "video") throw new Error("请选择图片作品、视频短片或画布模板");
                if (mediaIsEmpty(work)) throw new Error(entryMode === "video" ? "请上传或选择视频作品" : "请上传或选择图片作品");
                if (work.kind && work.kind !== entryMode) throw new Error("作品类型已切换，请重新选择作品");
                const workValue = mediaInput(work);
                const normalizedReferences = normalizeInspirationReferences(references.map((reference) => ({ kind: reference.kind, ...mediaInput(reference.value) })));
                draft = {
                    ...base,
                    mode: entryMode,
                    ...(workValue.resourceId ? { workResourceId: workValue.resourceId } : { workUrl: workValue.url }),
                    prompt: (values.prompt ?? "").trim(),
                    references: normalizedReferences,
                };
                if (entryMode === "video") {
                    if (mediaIsEmpty(cover)) throw new Error("请选择视频封面，或点击“从视频选帧”截取封面");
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
                title={null}
                footer={null}
                closable={false}
                flush
                width="min(760px, calc(100vw - 32px))"
                className="workspace-modal inspiration-editor-modal"
                mask={{ closable: !busy }}
                keyboard={!busy}
                onCancel={close}
                afterOpenChange={(visible) => {
                    if (visible) {
                        form.setFieldsValue(toFormValues(item, categoryOptions));
                        resetMedia(item);
                        setError("");
                    }
                }}
            >
                <div className="inspiration-editor-shell">
                    <header className="inspiration-editor-header">
                        <div className="inspiration-editor-heading">
                            <span className="inspiration-editor-heading-icon" aria-hidden="true">
                                <Sparkles className="size-4" />
                            </span>
                            <div className="inspiration-editor-heading-copy">
                                <h2>{item ? "编辑灵感作品" : "发布灵感作品"}</h2>
                                <p>分享高清成片、提示词或画布工作流，通过审核后将展示在灵感大厅。</p>
                            </div>
                        </div>
                        <button type="button" className="inspiration-editor-close" disabled={busy} aria-label="关闭弹窗" onClick={close}>
                            <X aria-hidden="true" />
                        </button>
                    </header>

                    <div className="inspiration-editor-scroll">
                        {error ? <Alert className="inspiration-editor-alert" type="error" showIcon title={error} /> : null}
                        {item?.reviewNote ? <Alert className="inspiration-editor-alert" type="info" showIcon title="审核反馈" description={item.reviewNote} /> : null}
                        {item?.mode === "text" && !entryMode ? <Alert className="inspiration-editor-alert" type="info" showIcon title="此条目原为文本灵感" description="请选择图片作品、视频短片或画布模板并补充作品后重新提交。" /> : null}

                        <div className="inspiration-editor-modes" role="group" aria-label="选择灵感作品类型">
                            {ENTRY_MODES.map((option) => {
                                const Icon = option.icon;
                                const active = entryMode === option.value;
                                return (
                                    <button key={option.value} type="button" className="inspiration-editor-mode-card" disabled={busy} aria-pressed={active} onClick={() => switchEntryMode(option.value)}>
                                        <span className="inspiration-editor-mode-icon" aria-hidden="true">
                                            <Icon className="size-4" />
                                        </span>
                                        <span className="inspiration-editor-mode-text">
                                            <strong>{option.label}</strong>
                                            <small>{option.summary}</small>
                                        </span>
                                    </button>
                                );
                            })}
                        </div>

                        <Form className="inspiration-editor-form" form={form} layout="vertical" initialValues={toFormValues(item, categoryOptions)} disabled={busy}>
                            <div className="inspiration-editor-section">
                                <div className="inspiration-editor-basics">
                                    <Form.Item name="title" label="作品标题" rules={[{ required: true, whitespace: true, message: "请填写作品标题" }]}>
                                        <Input placeholder="为这条灵感起一个清晰吸引人的名字" maxLength={80} showCount />
                                    </Form.Item>
                                    <Form.Item name="category" label="所属分类（可选）">
                                        <CategoryFieldInput options={categoryOptions} disabled={busy} />
                                    </Form.Item>
                                </div>
                            </div>

                            {entryMode === "canvas" ? (
                                <div className="inspiration-editor-section">
                                    <Form.Item label="关联画布工作流" required extra={<span className="inspiration-editor-hint">提交时将自动保存当前画布的只读安全快照；审核通过后其他创作者可查看完整节点并一键复制同款。</span>}>
                                        <Select
                                            appearance="field"
                                            allowClear
                                            showSearch
                                            filterOption={false}
                                            onSearch={setCanvasSearch}
                                            loading={canvasQuery.isFetching}
                                            value={canvasId || undefined}
                                            placeholder="搜索并选择一个你的画布项目…"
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

                                    <div className="inspiration-canvas-showcase-box">
                                        <div className="inspiration-canvas-showcase-head">
                                            <div>
                                                <strong>展示成片与封面（可选，推荐配置）</strong>
                                                <p>为画布配置最终渲染出的视频或图片成片，大厅将直接支持视频悬停预览与全屏播放；未上传时系统会自动提取画布内的首个视频或图片节点。</p>
                                            </div>
                                            <div className="inspiration-canvas-work-tabs" role="group" aria-label="画布展示成片类型">
                                                {(
                                                    [
                                                        { key: "none", label: "自动提取" },
                                                        { key: "video", label: "指定视频成片" },
                                                        { key: "image", label: "指定图片成片" },
                                                    ] as const
                                                ).map((tab) => (
                                                    <button
                                                        key={tab.key}
                                                        type="button"
                                                        disabled={busy}
                                                        aria-pressed={canvasWorkKind === tab.key}
                                                        onClick={() => {
                                                            setCanvasWorkKind(tab.key);
                                                            if (tab.key === "none") {
                                                                setWork(EMPTY_MEDIA);
                                                            } else if (work.kind && work.kind !== tab.key) {
                                                                setWork(EMPTY_MEDIA);
                                                            }
                                                        }}
                                                    >
                                                        {tab.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>

                                        {canvasWorkKind !== "none" ? (
                                            <Form.Item label={canvasWorkKind === "video" ? "画布视频成片" : "画布图片成片"}>
                                                <MediaField
                                                    key={`canvas-work-${canvasWorkKind}`}
                                                    value={work}
                                                    kind={canvasWorkKind}
                                                    label={canvasWorkKind === "video" ? "画布视频成片" : "画布图片成片"}
                                                    emptyHint={canvasWorkKind === "video" ? "上传画布导出的成片视频，支持大厅悬停播放与详情全屏预览" : "上传画布导出的代表性高清成片图"}
                                                    disabled={busy}
                                                    onChange={setWork}
                                                    onPickLibrary={() => setPickerSlot({ type: "work", kind: canvasWorkKind })}
                                                    onBusyChange={onMediaBusy}
                                                />
                                            </Form.Item>
                                        ) : null}

                                        <Form.Item label="自定义大厅封面（可选）">
                                            <MediaField
                                                value={cover}
                                                kind="image"
                                                label="大厅封面"
                                                emptyHint="不传则自动使用画布内首张图片或视频画面作为封面"
                                                disabled={busy}
                                                onChange={setCover}
                                                onPickLibrary={() => setPickerSlot({ type: "cover", kind: "image" })}
                                                onBusyChange={onMediaBusy}
                                                frameAction={
                                                    canvasWorkKind === "video"
                                                        ? {
                                                              disabled: !canCaptureVideoFrame,
                                                              onClick: () => {
                                                                  setFrameError("");
                                                                  setFrameOpen(true);
                                                              },
                                                          }
                                                        : undefined
                                                }
                                            />
                                        </Form.Item>
                                    </div>
                                </div>
                            ) : entryMode ? (
                                <div className="inspiration-editor-section">
                                    <div className={entryMode === "video" ? "inspiration-editor-media-pair" : undefined}>
                                        <Form.Item label={entryMode === "video" ? "视频成片" : "图片作品"} required>
                                            <MediaField
                                                key={entryMode}
                                                value={work}
                                                kind={entryMode}
                                                label={entryMode === "video" ? "视频成片" : "图片作品"}
                                                emptyHint={entryMode === "video" ? "支持 MP4 / WebM / MOV 长视频（≤ 200 MB），悬停卡片即可预览" : "支持 JPG / PNG / WebP 高清作品图（≤ 200 MB）"}
                                                disabled={busy}
                                                onChange={setWork}
                                                onPickLibrary={() => setPickerSlot({ type: "work", kind: entryMode })}
                                                onBusyChange={onMediaBusy}
                                            />
                                        </Form.Item>
                                        {entryMode === "video" ? (
                                            <Form.Item label="视频封面" required>
                                                <MediaField
                                                    value={cover}
                                                    kind="image"
                                                    label="视频封面"
                                                    emptyHint="上传高清海报图，或直接从左侧视频截取精彩帧"
                                                    disabled={busy}
                                                    onChange={setCover}
                                                    onPickLibrary={() => setPickerSlot({ type: "cover", kind: "image" })}
                                                    onBusyChange={onMediaBusy}
                                                    frameAction={{
                                                        disabled: !canCaptureVideoFrame,
                                                        onClick: () => {
                                                            setFrameError("");
                                                            setFrameOpen(true);
                                                        },
                                                    }}
                                                />
                                            </Form.Item>
                                        ) : null}
                                    </div>

                                    <Form.Item name="prompt" label="创作提示词（可选）">
                                        <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} placeholder="写下镜头调度、光影氛围、角色动作，方便其他创作者一键做同款…" />
                                    </Form.Item>

                                    <Form.Item label="参考素材（可选）" className="mb-0">
                                        <div className="inspiration-reference-editor">
                                            {references.map((reference, index) => (
                                                <div className="inspiration-reference-row" key={index}>
                                                    <Select
                                                        appearance="field"
                                                        ariaLabel={`参考素材 ${index + 1} 类型`}
                                                        value={reference.kind}
                                                        options={Object.entries(inspirationReferenceLabels).map(([value, label]) => ({ value, label }))}
                                                        onChange={(kind: MediaKind) => setReferences((current) => current.map((entry, currentIndex) => (currentIndex === index ? { kind, value: entry.kind === kind ? entry.value : EMPTY_MEDIA } : entry)))}
                                                    />
                                                    <MediaField
                                                        compact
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
                                                    添加参考图 / 音视频
                                                </Button>
                                                <span>最多 {MAX_INSPIRATION_REFERENCES} 条，复刻同款时自动带入</span>
                                            </div>
                                        </div>
                                    </Form.Item>
                                </div>
                            ) : null}
                        </Form>
                    </div>

                    <footer className="inspiration-editor-footer">
                        <span>提交后进入人工审核，审核通过后公开展示</span>
                        <div className="inspiration-editor-footer-actions">
                            <Button disabled={busy} onClick={close}>
                                取消
                            </Button>
                            <Button type="primary" loading={saving} disabled={mediaBusy || uploadingFrame} onClick={() => void handleOk()}>
                                {item ? "保存并重新送审" : "提交审核"}
                            </Button>
                        </div>
                    </footer>
                </div>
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
                            使用这一帧作为封面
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
