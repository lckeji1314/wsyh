import { Alert, App, Button, Form, Input, Slider } from "antd";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Check, Film, Image as ImageIcon, LibraryBig, Link2, LoaderCircle, Music2, Plus, Scissors, Trash2, Upload, Video, Workflow, X } from "lucide-react";

import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { Select } from "@/components/ui/base/select";
import { AppModal } from "@/components/ui/product/app-modal";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { currentLocale } from "@/i18n";
import { assetCategoryLabel } from "@/lib/asset-category";
import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { MAX_INSPIRATION_REFERENCES, inspirationReferenceLabels, normalizeInspirationReferences, normalizeInspirationReferenceUrl } from "@/lib/inspirations/references";
import type { UserInspirationInput } from "@/services/api/inspirations";
import { getResourceAccess, resolveResourceAccessURL, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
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
type InitialCanvas = { id: string; title: string };

const EMPTY_MEDIA: MediaValue = { url: "" };

const ENTRY_MODES: { value: EntryMode; labelKey: string; icon: typeof ImageIcon }[] = [
    { value: "image", labelKey: "create.publish.image", icon: ImageIcon },
    { value: "video", labelKey: "create.publish.video", icon: Film },
    { value: "canvas", labelKey: "create.publish.canvas", icon: Workflow },
];

function mediaPreview(value: MediaValue) {
    const source = value.previewUrl?.trim() || value.url.trim();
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

function referencedMedia(reference: NonNullable<CreationInspiration["references"]>[number]): MediaValue {
    const resourceId = reference.resourceId || platformResourceId(reference.url);
    return { resourceId, url: resourceId ? "" : reference.url, previewUrl: reference.url, kind: reference.kind };
}

function resolveInitialEntryMode(item: CreationInspiration | null, initialCanvas?: InitialCanvas): EntryMode | undefined {
    if (!item) return initialCanvas ? "canvas" : "image";
    if (item.mode === "canvas" || item.canvasId) return "canvas";
    if (item.mode === "image" || item.mode === "video") return item.mode;
    return undefined;
}

function resolveInitialCanvasWorkKind(item: CreationInspiration | null): "none" | "video" | "image" {
    if (!item || (item.mode !== "canvas" && !item.canvasId)) return "none";
    if (item.workFromCanvas || (!item.workResourceId && !item.workUrl)) return "none";
    if (item.workKind === "video" || item.workKind === "image") return item.workKind;
    return /\.(?:mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(item.workUrl ?? "") ? "video" : "image";
}

function toFormValues(item: CreationInspiration | null, categoryOptions: InspirationCategoryChoice[], initialCanvas?: InitialCanvas): FormValues {
    const rawCategory = item?.category ?? "";
    const matchedLabel = categoryOptions.find((option) => option.value === rawCategory)?.label ?? rawCategory;
    return { title: item?.title ?? initialCanvas?.title ?? "", category: matchedLabel, prompt: item?.prompt ?? "" };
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
        if (item.coverFromCanvas || (!item.coverResourceId && !item.image)) return EMPTY_MEDIA;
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
    variant,
    leadingControl,
    trailingAction,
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
    variant?: "stage" | "cover" | "reference";
    leadingControl?: React.ReactNode;
    trailingAction?: React.ReactNode;
    disabled: boolean;
    frameAction?: { onClick: () => void; disabled?: boolean };
    onChange: (value: MediaValue) => void;
    onPickLibrary: () => void;
    onBusyChange: (delta: number) => void;
}) {
    const { t } = useTranslation();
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
            const actualMB = (file.size / (1024 * 1024)).toLocaleString(currentLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 });
            message.error(t("create.publish.fileTooLarge", { size: actualMB, limit: effectiveMaxMB.toLocaleString(currentLocale()) }));
            return;
        }
        uploadingRef.current = true;
        setUploading(true);
        onBusyChange(1);
        try {
            const resource = await uploadResourceFile(file, kind, { fileName: file.name });
            const access = await getResourceAccess(resourceStorageKey(resource.id));
            onChange({ resourceId: resource.id, url: "", previewUrl: access.url, kind, label: file.name });
            setLinkMode(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.picker.uploadFailed"));
        } finally {
            uploadingRef.current = false;
            setUploading(false);
            onBusyChange(-1);
        }
    };

    const resolvedVariant = variant ?? (compact ? "cover" : "stage");
    const isCompact = resolvedVariant !== "stage";

    return (
        <>
            <div className={`inspiration-media-field is-${resolvedVariant}${isCompact ? " is-compact" : ""}${hasMedia ? " has-media" : ""}`}>
                <button
                    type="button"
                    className="inspiration-media-preview"
                    disabled={disabled}
                    aria-label={preview ? t("canvasB.mention.previewLabel", { label }) : t("create.publish.uploadLabel", { label })}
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
                            {!isCompact ? <small>{t("create.publish.clickUpload")}</small> : null}
                        </span>
                    )}
                </button>
                <div className="inspiration-media-body">
                    <div className="inspiration-media-source">
                        {leadingControl}
                        <span className={hasMedia ? "is-filled" : undefined} title={value.label || value.url}>
                            {value.label || (value.resourceId ? t("create.publish.cloudSelected") : value.url || emptyHint || t("create.publish.notSelected", { label: inspirationReferenceLabels[kind] }))}
                        </span>
                        {hasMedia ? (
                            <button
                                type="button"
                                className="inspiration-media-clear"
                                aria-label={t("create.publish.clearLabel", { label })}
                                disabled={disabled || uploading}
                                onClick={() => {
                                    setLinkMode(false);
                                    onChange(EMPTY_MEDIA);
                                }}
                            >
                                <X aria-hidden="true" />
                            </button>
                        ) : null}
                        {trailingAction}
                    </div>
                    <div className={`inspiration-media-actions${frameAction ? " has-four" : ""}`}>
                        <Button size="small" icon={<Upload className="size-3.5" />} loading={uploading} disabled={disabled} onClick={() => inputRef.current?.click()}>
                            {t("create.publish.uploadLocal")}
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
                            {t("library.picker.title")}
                        </Button>
                        <Button size="small" icon={<Link2 className="size-3.5" />} disabled={disabled} aria-pressed={linkMode || Boolean(value.url && !value.resourceId)} onClick={() => setLinkMode((current) => !current)}>
                            {t("create.publish.publicLink")}
                        </Button>
                        {frameAction ? (
                            <Button size="small" icon={<Scissors className="size-3.5" />} disabled={disabled || frameAction.disabled} onClick={frameAction.onClick}>
                                {t("create.publish.selectFrame")}
                            </Button>
                        ) : null}
                    </div>
                    {linkMode || (value.url && !value.resourceId) ? (
                        <Input
                            className="inspiration-media-link"
                            value={value.url}
                            maxLength={2000}
                            disabled={disabled}
                            aria-label={t("create.publish.publicLinkLabel", { label })}
                            placeholder={t("create.publish.publicLinkHint")}
                            onChange={(event) => onChange({ url: event.target.value, kind })}
                        />
                    ) : null}
                    {uploading ? (
                        <span className="inspiration-media-status" role="status">
                            <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                            {t("library.assets.form.uploading")}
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
    const { t } = useTranslation();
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
            <Input allowClear disabled={disabled} maxLength={40} value={value} placeholder={t("create.publish.categoryHint")} onChange={(event) => onChange?.(event.target.value)} />
            {quickChoices.length ? (
                <div className="inspiration-category-chips" role="group" aria-label={t("create.publish.chooseCategory")}>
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
    initialCanvas,
    categoryOptions,
    onClose,
    onSubmit,
}: {
    open: boolean;
    item: CreationInspiration | null;
    initialCanvas?: InitialCanvas;
    categoryOptions: InspirationCategoryChoice[];
    onClose: () => void;
    onSubmit: (draft: UserInspirationInput) => Promise<void>;
}) {
    const { t } = useTranslation();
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
    const [entryMode, setEntryMode] = useState<EntryMode | undefined>(() => resolveInitialEntryMode(item, initialCanvas));
    const [canvasWorkKind, setCanvasWorkKind] = useState<"none" | "video" | "image">(() => resolveInitialCanvasWorkKind(item));
    const [work, setWork] = useState<MediaValue>(EMPTY_MEDIA);
    const [cover, setCover] = useState<MediaValue>(EMPTY_MEDIA);
    const [references, setReferences] = useState<EditorReference[]>([]);
    const [canvasId, setCanvasId] = useState(() => item?.canvasId || item?.canvas?.id || initialCanvas?.id || "");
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
        const options = (canvasQuery.data?.projects ?? []).map((project) => ({ value: project.id, label: project.title || t("create.recent.untitledCanvas") }));
        const selected = item?.canvas ?? (!item ? initialCanvas : undefined);
        if (selected && !options.some((option) => option.value === selected.id)) options.unshift({ value: selected.id, label: selected.title });
        return options;
    }, [canvasQuery.data, item, initialCanvas, t]);

    const categoryLabels = useMemo(() => Object.fromEntries([...new Set(assets.map((asset) => asset.category || "other"))].map((category) => [category, assetCategoryLabel(category)])), [assets, t]);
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
                        disabledReason: asset.status === "archived" ? t("create.publish.assetArchived") : undefined,
                    },
                ];
            }),
        [assets, t],
    );

    const resetMedia = (source: CreationInspiration | null) => {
        setEntryMode(resolveInitialEntryMode(source, initialCanvas));
        setCanvasWorkKind(resolveInitialCanvasWorkKind(source));
        setWork(toWorkValue(source));
        setCover(toCoverValue(source));
        setReferences((source?.references ?? []).map((reference) => ({ kind: reference.kind, value: referencedMedia(reference) })));
        setCanvasId(source?.canvasId || source?.canvas?.id || (!source ? initialCanvas?.id : "") || "");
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
            if (!asset) throw new Error(t("create.publish.assetUnavailable"));
            if (asset.status === "archived" || asset.kind !== slot.kind) throw new Error(t("create.publish.assetMismatch"));
            const resourceId = assetResourceId(asset, picked);
            if (!resourceId) throw new Error(t("create.publish.assetNotSynced"));
            const access = await getResourceAccess(resourceStorageKey(resourceId));
            const value: MediaValue = { resourceId, url: "", previewUrl: access.url, kind: slot.kind, label: asset.title };
            if (slot.type === "reference") setReferences((current) => current.map((reference, index) => (index === slot.index ? { ...reference, value } : reference)));
            else if (slot.type === "cover") setCover(value);
            else setWork(value);
        } catch (pickError) {
            message.error(pickError instanceof Error ? pickError.message : t("create.publish.assetUnavailable"));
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
            setFrameError(t("create.publish.videoNotReady"));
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
            if (!context) throw new Error(t("create.publish.captureUnsupported"));
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error(t("create.publish.chooseDifferentFrame")))), "image/jpeg", 0.92));
            const resource = await uploadResourceFile(blob, "image", { fileName: `inspiration-cover-${Date.now()}.jpg` });
            const access = await getResourceAccess(resourceStorageKey(resource.id));
            setCover({ resourceId: resource.id, url: "", previewUrl: access.url, kind: "image", label: t("create.publish.frameCover") });
            setFrameOpen(false);
        } catch (captureError) {
            setFrameError(captureError instanceof Error && captureError.name === "SecurityError" ? t("create.publish.captureDenied") : captureError instanceof Error ? captureError.message : t("create.publish.captureFailed"));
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
                if (!canvasId) throw new Error(t("create.publish.canvasRequired"));
                draft = { ...base, mode: "canvas", canvasId };
                if (canvasWorkKind !== "none" && !mediaIsEmpty(work)) {
                    if (work.kind && work.kind !== canvasWorkKind) throw new Error(t("create.publish.showcaseChanged"));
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
                if (entryMode !== "image" && entryMode !== "video") throw new Error(t("create.publish.modeRequired"));
                if (mediaIsEmpty(work)) throw new Error(entryMode === "video" ? t("create.publish.videoRequired") : t("create.publish.imageRequired"));
                if (work.kind && work.kind !== entryMode) throw new Error(t("create.publish.modeChanged"));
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
                    if (mediaIsEmpty(cover)) throw new Error(t("create.publish.videoCoverRequired"));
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
            setError(submitError instanceof Error ? submitError.message : t("create.publish.submitFailed"));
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
                width="min(840px, calc(100vw - 32px))"
                className="workspace-modal inspiration-editor-modal"
                mask={{ closable: !busy }}
                keyboard={!busy}
                onCancel={close}
                afterOpenChange={(visible) => {
                    if (visible) {
                        form.setFieldsValue(toFormValues(item, categoryOptions, initialCanvas));
                        resetMedia(item);
                        setError("");
                    }
                }}
            >
                <div className="inspiration-editor-shell">
                    <header className="inspiration-editor-header">
                        <div className="inspiration-editor-heading">
                            <h2>{item ? t("create.publish.editTitle") : t("create.publish.publishTitle")}</h2>
                        </div>
                        <div className="inspiration-editor-header-controls">
                            <div className="inspiration-editor-modes" role="group" aria-label={t("create.publish.chooseType")}>
                                {ENTRY_MODES.map((option) => {
                                    const Icon = option.icon;
                                    const active = entryMode === option.value;
                                    return (
                                        <button key={option.value} type="button" className="inspiration-editor-mode-tab" disabled={busy} aria-pressed={active} onClick={() => switchEntryMode(option.value)}>
                                            <Icon className="size-3.5" aria-hidden="true" />
                                            <span>{t(option.labelKey)}</span>
                                        </button>
                                    );
                                })}
                            </div>
                            <button type="button" className="inspiration-editor-close" disabled={busy} aria-label={t("common.close")} onClick={close}>
                                <X aria-hidden="true" />
                            </button>
                        </div>
                    </header>

                    <div className="inspiration-editor-scroll">
                        {error ? <Alert className="inspiration-editor-alert" type="error" showIcon title={error} /> : null}
                        {item?.reviewNote ? <Alert className="inspiration-editor-alert" type="info" showIcon title={t("create.publish.reviewFeedback")} description={item.reviewNote} /> : null}
                        {item?.mode === "text" && !entryMode ? <Alert className="inspiration-editor-alert" type="info" showIcon title={t("create.publish.legacyTitle")} description={t("create.publish.legacyDescription")} /> : null}

                        <Form className="inspiration-editor-form" form={form} layout="vertical" initialValues={toFormValues(item, categoryOptions, initialCanvas)} disabled={busy}>
                            <div className={`inspiration-editor-columns${!entryMode ? " is-single" : ""}`}>
                                {entryMode === "canvas" ? (
                                    <div className="inspiration-editor-stage-col">
                                        <Form.Item label={t("create.publish.canvasWorkflow")} required extra={<span className="inspiration-editor-hint">{t("create.publish.canvasWorkflowHelp")}</span>}>
                                            <Select
                                                appearance="field"
                                                allowClear
                                                showSearch
                                                filterOption={false}
                                                onSearch={setCanvasSearch}
                                                loading={canvasQuery.isFetching}
                                                value={canvasId || undefined}
                                                placeholder={t("create.publish.canvasSearch")}
                                                options={canvasOptions}
                                                onChange={(value?: string) => {
                                                    setCanvasId(value ?? "");
                                                    setPickerSlot(null);
                                                    setFrameOpen(false);
                                                }}
                                            />
                                            {canvasQuery.isError ? (
                                                <div className="inspiration-editor-canvas-error" role="alert">
                                                    {t("create.publish.canvasLoadFailed")}
                                                    <Button type="link" size="small" onClick={() => void canvasQuery.refetch()}>
                                                        {t("common.retry")}
                                                    </Button>
                                                </div>
                                            ) : null}
                                        </Form.Item>

                                        <div className="inspiration-canvas-showcase-box">
                                            <div className="inspiration-canvas-showcase-head">
                                                <div>
                                                    <strong>{t("create.publish.showcaseTitle")}</strong>
                                                    <p>{t("create.publish.showcaseHint")}</p>
                                                </div>
                                                <div className="inspiration-canvas-work-tabs" role="group" aria-label={t("create.publish.showcaseType")}>
                                                    {(
                                                        [
                                                            { key: "none", label: t("create.publish.autoExtract") },
                                                            { key: "video", label: t("create.kind.video") },
                                                            { key: "image", label: t("create.kind.image") },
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
                                                <Form.Item label={canvasWorkKind === "video" ? t("create.publish.canvasVideo") : t("create.publish.canvasImage")}>
                                                    <MediaField
                                                        key={`canvas-work-${canvasWorkKind}`}
                                                        value={work}
                                                        kind={canvasWorkKind}
                                                        label={canvasWorkKind === "video" ? t("create.publish.canvasVideo") : t("create.publish.canvasImage")}
                                                        emptyHint={canvasWorkKind === "video" ? t("create.publish.canvasVideoHint", { limit: INSPIRATION_MAX_UPLOAD_MB }) : t("create.publish.canvasImageHint")}
                                                        disabled={busy}
                                                        onChange={setWork}
                                                        onPickLibrary={() => setPickerSlot({ type: "work", kind: canvasWorkKind })}
                                                        onBusyChange={onMediaBusy}
                                                    />
                                                </Form.Item>
                                            ) : null}

                                            <Form.Item label={t("create.publish.customCover")} className="mb-0">
                                                <MediaField
                                                    compact={canvasWorkKind !== "none"}
                                                    value={cover}
                                                    kind="image"
                                                    label={t("create.publish.galleryCover")}
                                                    emptyHint={t("create.publish.coverHint")}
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
                                    <div className="inspiration-editor-stage-col">
                                        <Form.Item label={entryMode === "video" ? t("create.thread.videoResult") : t("create.publish.image")} required className={entryMode === "image" ? "mb-0" : undefined}>
                                            <MediaField
                                                key={entryMode}
                                                value={work}
                                                kind={entryMode}
                                                label={entryMode === "video" ? t("create.thread.videoResult") : t("create.publish.image")}
                                                emptyHint={entryMode === "video" ? t("create.publish.videoFormats", { limit: INSPIRATION_MAX_UPLOAD_MB }) : t("create.publish.imageFormats", { limit: INSPIRATION_MAX_UPLOAD_MB })}
                                                disabled={busy}
                                                onChange={setWork}
                                                onPickLibrary={() => setPickerSlot({ type: "work", kind: entryMode })}
                                                onBusyChange={onMediaBusy}
                                            />
                                        </Form.Item>
                                        {entryMode === "video" ? (
                                            <Form.Item label={t("create.publish.videoCover")} required className="mb-0">
                                                <MediaField
                                                    compact
                                                    value={cover}
                                                    kind="image"
                                                    label={t("create.publish.videoCover")}
                                                    emptyHint={t("create.publish.videoCoverHint")}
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
                                ) : null}

                                <div className="inspiration-editor-meta-col">
                                    <Form.Item name="title" label={t("create.publish.title")} rules={[{ required: true, whitespace: true, message: t("create.publish.titleRequired") }]}>
                                        <Input placeholder={t("create.publish.titleHint")} maxLength={80} showCount />
                                    </Form.Item>
                                    <Form.Item name="category" label={t("create.publish.category")}>
                                        <CategoryFieldInput options={categoryOptions} disabled={busy} />
                                    </Form.Item>

                                    {entryMode && entryMode !== "canvas" ? (
                                        <>
                                            <Form.Item name="prompt" label={t("create.publish.prompt")}>
                                                <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} placeholder={t("create.publish.promptHint")} />
                                            </Form.Item>

                                            <Form.Item label={t("create.publish.references")} className="mb-0">
                                                <div className="inspiration-reference-editor">
                                                    {references.map((reference, index) => (
                                                        <div className="inspiration-reference-row" key={index}>
                                                            <MediaField
                                                                variant="reference"
                                                                value={reference.value}
                                                                kind={reference.kind}
                                                                label={t("create.publish.referenceLabel", { index: index + 1 })}
                                                                disabled={busy}
                                                                onBusyChange={onMediaBusy}
                                                                onChange={(value) => setReferences((current) => current.map((entry, currentIndex) => (currentIndex === index ? { ...entry, value } : entry)))}
                                                                onPickLibrary={() => setPickerSlot({ type: "reference", index, kind: reference.kind })}
                                                                leadingControl={
                                                                    <Select
                                                                        size="small"
                                                                        appearance="field"
                                                                        className="inspiration-reference-type-select"
                                                                        ariaLabel={t("create.publish.referenceType", { index: index + 1 })}
                                                                        value={reference.kind}
                                                                        options={Object.entries(inspirationReferenceLabels).map(([value, label]) => ({ value, label }))}
                                                                        onChange={(kind: MediaKind) =>
                                                                            setReferences((current) => current.map((entry, currentIndex) => (currentIndex === index ? { kind, value: entry.kind === kind ? entry.value : EMPTY_MEDIA } : entry)))
                                                                        }
                                                                    />
                                                                }
                                                                trailingAction={
                                                                    <Button
                                                                        type="text"
                                                                        size="small"
                                                                        className="inspiration-reference-remove"
                                                                        disabled={busy}
                                                                        aria-label={t("create.publish.removeReference", { index: index + 1 })}
                                                                        icon={<Trash2 className="size-3.5" />}
                                                                        onClick={() => setReferences((current) => current.filter((_, currentIndex) => currentIndex !== index))}
                                                                    />
                                                                }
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
                                                            {t("create.publish.addReference")}
                                                        </Button>
                                                        <span>{t("create.publish.referenceHint", { limit: MAX_INSPIRATION_REFERENCES })}</span>
                                                    </div>
                                                </div>
                                            </Form.Item>
                                        </>
                                    ) : entryMode === "canvas" ? (
                                        <div className="inspiration-canvas-spec-note">
                                            <strong>{t("create.publish.templateInfo")}</strong>
                                            <ul>
                                                <li>{t("create.publish.snapshotInfo")}</li>
                                                <li>{t("create.publish.privacyInfo")}</li>
                                            </ul>
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        </Form>
                    </div>

                    <footer className="inspiration-editor-footer">
                        <span>{t("create.publish.reviewNotice")}</span>
                        <div className="inspiration-editor-footer-actions">
                            <Button disabled={busy} onClick={close}>
                                {t("common.cancel")}
                            </Button>
                            <Button type="primary" loading={saving} disabled={mediaBusy || uploadingFrame} onClick={() => void handleOk()}>
                                {item ? t("create.publish.resubmit") : t("create.publish.submit")}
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
                        title={t("library.ark.group.fromLibrary")}
                        eyebrow={t("create.publish.libraryHint")}
                        onClose={() => {
                            if (!pendingMedia.current) setPickerSlot(null);
                        }}
                        onConfirm={(ids, pickedItems) => applyPickedAsset(pickerSlot, ids, pickedItems)}
                    />
                </Suspense>
            ) : null}
            <AppModal
                open={frameOpen}
                title={t("create.publish.captureTitle")}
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
                            {t("common.cancel")}
                        </Button>
                        <Button type="primary" loading={uploadingFrame} disabled={!workPreview || !frameDuration} onClick={() => void handleFrameCapture()}>
                            {t("create.publish.useFrame")}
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
                            onError={() => setFrameError(t("create.publish.videoLoadFailed"))}
                        />
                    ) : (
                        <p className="inspiration-editor-hint">{t("create.publish.videoFirst")}</p>
                    )}
                    {workPreview ? (
                        <Slider
                            min={0}
                            max={Math.max(frameDuration, 0.1)}
                            step={0.1}
                            value={frameTime}
                            disabled={uploadingFrame}
                            tooltip={{ formatter: (value) => t("library.tasks.params.seconds", { seconds: Number(value ?? 0).toLocaleString(currentLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) }) }}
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
