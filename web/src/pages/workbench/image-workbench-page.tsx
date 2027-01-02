import { replaceEqualDeep } from "@tanstack/react-query";
import { App, Button, Popover } from "antd";
import { ChevronDown, RotateCcw, SlidersHorizontal } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type ClipboardEvent, type ReactNode, type RefObject } from "react";

import { CanvasResourceMentionTextarea } from "@/components/canvas/canvas-resource-mention-textarea";
import { DigitalHumanPicker } from "@/components/digital-human/picker";
import { VideoSeriesEntry } from "@/components/video-series";
import type { VideoSeriesSeed } from "@/services/api/video-series";
import { ImageSizePicker } from "@/components/image-size-picker";
import { ModelPicker } from "@/components/model-picker";
import { AntTooltip as Tooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { formatCredits } from "@/constant/credits";
import { normalizeCanvasNodeMentionTokens, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { audioUploadTitleFromFileName } from "@/lib/audio-upload-title";
import { createClientUUID } from "@/lib/client-id";
import { removeCommerceSkill } from "@/pages/ecommerce/skill-selection";
import type { VideoReviewContext } from "@/pages/ecommerce/video-quality-panel";
import { togglePromptPhrase } from "@/lib/prompt-phrases";
import { compileWorkbenchTemplate, mergeWorkbenchTemplateValues } from "@/lib/workbench-template";
import { imageQualityLabel } from "@/lib/image-quality";
import { imageResolutionUsesQuality } from "@/lib/image-size-presets";
import { modelCapabilityConfigFor, videoDurationAllowed } from "@/lib/model-capabilities";
import { preserveImageSettings as normalizeImageValue, preserveVideoSettings as normalizeVideoValue, mediaSettingIssues } from "@/lib/media-settings";
import { MediaSettingsNotice } from "@/components/media-settings-notice";
import { modelQuoteRequest, requestCreditCost } from "@/lib/model-pricing";
import { modelCompatibilityError, modelRequestOptions } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { creationVideoConfig } from "@/pages/create/creation-generation-config";
import { resolveBrowserMediaDownloadHref, startBrowserDownload } from "@/services/browser-download";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel } from "@/services/api/logical-models";
import { ApiError } from "@/services/api/request";
import { resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { cancelGenerationTask, createGenerationTask, queryGenerationTask, retryGenerationTask, type EcommerceVideoBinding, type GenerationTask } from "@/services/api/task-center";
import {
    capabilitySupportedModes,
    createWorkbenchTask,
    listWorkbenchTasks,
    listWorkbenchTools,
    resolveWorkbenchResourceURL,
    type WorkbenchKind,
    type WorkbenchPromptPreset,
    type WorkbenchReferenceSlot,
    type WorkbenchTool,
    type WorkbenchTemplateMode,
    type WorkbenchTemplateValues,
    type WorkbenchTemplateSelection,
} from "@/services/api/workbench";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { logicalModelIDForConfig, modelSelectionLabel, modelOptionName, resolveModelChannel, resolveModelRequestConfig, selectableModelsByCapability, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

import {
    aspectRatioOf,
    groupWorkbenchTasks,
    isActiveWorkbenchTask,
    planWorkbenchBatch,
    workbenchBatchLimit,
    workbenchDownloadName,
    workbenchParameterSummary,
    workbenchShotSettings,
    workbenchTaskOutputs,
    workbenchTaskSnapshot,
    type ProductShotRequest,
    type ProductShotSubmit,
    type WorkbenchOutput,
    type WorkbenchTaskGroup,
} from "./workbench-batches";
import { ChoiceChips, ComposerFooter, ComposerSection, CountStepper, ProductMaterials, PromptSection, ReferenceSection, SceneSection, SwitchRow, videoRatioOptions, type ProductVideoSource, type WorkbenchReference } from "./workbench-composer";
import { WorkbenchGallery, type GalleryActions, type GalleryBatch, type GalleryFilter, type GalleryTile } from "./workbench-gallery";
import { missingWorkbenchInput, workbenchPromptRequired, workbenchVideoOperation } from "./workbench-input";
import { WORKBENCH_INSPIRATIONS, WORKBENCH_SPEC_TIPS, workbenchQuickTools, workbenchRatioUsage } from "./workbench-presets";
import { SceneLibraryModal } from "./workbench-scene-library";
import { WorkbenchViewer } from "./workbench-viewer";
import { withSeriesAudioDuration, workbenchContinuationSeed, workbenchSeriesSeed } from "./workbench-video-series";
import { WorkbenchTemplateForm } from "./workbench-template-form";
import "./workbench.css";

export { filterWorkbenchTools } from "./workbench-presets";
export { workbenchTaskSnapshot } from "./workbench-batches";
export type { WorkbenchReference } from "./workbench-composer";

const WorkbenchAssetPicker = lazy(() => import("./workbench-asset-picker").then((module) => ({ default: module.WorkbenchAssetPicker })));

const BATCH_DOWNLOAD_INTERVAL_MS = 400;
const DETAIL_CONCURRENCY = 3;

type MediaKind = WorkbenchReference["kind"];

type ProductShot = Omit<ProductShotRequest, "resourceId">;
const VideoQualityEntry = lazy(() => import("@/pages/ecommerce/video-quality-panel").then((module) => ({ default: module.VideoQualityEntry })));
type ProductStudio = {
    videoReview?: VideoReviewContext;
    videoBinding?: EcommerceVideoBinding;
    onRestoreVideoBinding?: (binding?: EcommerceVideoBinding) => void;
    works: boolean;
    collapsed: boolean;
    sources: ProductVideoSource[];
    primaryResourceId?: string;
    product: ReactNode;
    onViewChange: (works: boolean) => void;
    onReturnShot?: (shotId: string) => void;
    onMakeVideo?: (resourceId: string) => void;
    onRemake?: (output: WorkbenchOutput) => void;
    onSoundtrack?: (output: WorkbenchOutput) => void;
    shotSubmitRef?: RefObject<ProductShotSubmit | null>;
    seriesSeedRef?: RefObject<((shots: ProductShotRequest[]) => VideoSeriesSeed) | null>;
    seriesPrefix?: string;
};

/** 提交那一刻冻结的请求；“继续提交剩余”使用同一份参数，不受之后编辑影响。 */
type BatchRequest = WorkbenchTemplateSelection & {
    kind: WorkbenchKind;
    ecommerceProjectId?: string;
    ecommerceVideoBinding?: EcommerceVideoBinding;
    route: "workbench" | "tasks";
    prompt: string;
    model: string;
    logicalModelId?: string;
    channelId?: string;
    toolId?: string;
    presetId?: string;
    parameters: Record<string, unknown>;
    references: WorkbenchReference[];
    generationConfig: ReturnType<typeof useEffectiveConfig>;
    videoOperation?: string;
};

type LocalBatch = {
    id: string;
    createdAt: string;
    prompt: string;
    toolName?: string;
    modelLabel: string;
    parameters: Record<string, unknown>;
    ratio?: number;
    plan: number[];
    states: Array<"pending" | "submitting" | "created" | "failed">;
    receipts: Record<number, GenerationTask>;
    submitting: boolean;
    error?: string;
    request: BatchRequest;
};

function revokeReferencePreview(reference: WorkbenchReference) {
    if (reference.previewUrl.startsWith("blob:")) URL.revokeObjectURL(reference.previewUrl);
}

function errorMessage(error: unknown, fallback: string) {
    return error instanceof Error && error.message ? error.message : fallback;
}

function mediaKindOfFile(file: File): MediaKind | null {
    if (file.type.startsWith("image/")) return "image";
    if (file.type.startsWith("video/")) return "video";
    if (file.type.startsWith("audio/")) return "audio";
    return null;
}

function mediaLabel(kind: MediaKind) {
    return kind === "image" ? "图片" : kind === "video" ? "视频" : "音频";
}

/** 视频的首帧、尾帧各只能有一个；新设为首帧/尾帧时把原来的降为普通参考。 */
function withUniqueFrameRole(references: WorkbenchReference[], targetId: string, role: WorkbenchReference["role"]) {
    return references.map((item) => {
        if (item.id === targetId) return { ...item, role };
        if (role !== "reference" && item.role === role) return { ...item, role: "reference" as const };
        return item;
    });
}

/** 视频图片素材的默认用途：首帧/尾帧槽位或无槽位时先占首帧，其余作为参考。 */
function defaultVideoRole(slot: WorkbenchReferenceSlot | undefined, existing: WorkbenchReference[]): WorkbenchReference["role"] {
    const name = slot?.name || "";
    if (name.includes("尾帧") && !existing.some((item) => item.role === "last_frame")) return "last_frame";
    if ((!slot || name.includes("首帧")) && !existing.some((item) => item.role === "first_frame")) return "first_frame";
    return "reference";
}

function receiptTask(raw: Partial<GenerationTask> & { id: string }, request: BatchRequest, batch: { id: string; index: number; count: number }): GenerationTask {
    const now = new Date().toISOString();
    return {
        type: request.kind === "image" ? "canvas_image" : "canvas_video",
        prompt: request.prompt,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
        ...raw,
        status: raw.status || "queued",
        clientContext: {
            ...(request.ecommerceVideoBinding ? { ecommerceVideoBinding: request.ecommerceVideoBinding } : {}),
            ...raw.clientContext,
            batchId: batch.id,
            batchIndex: batch.index,
            batchCount: batch.count,
        },
    } as GenerationTask;
}

function mergeTaskUpdate(previous: GenerationTask | undefined, next: GenerationTask): GenerationTask {
    return previous ? { ...previous, ...next, clientContext: next.clientContext || previous.clientContext } : next;
}

export function WorkbenchPage({
    kind,
    ecommerceProjectId,
    productHistoryOnly,
    active = true,
    initialParams,
    productStudio,
    firstFrameRequest,
}: {
    kind: WorkbenchKind;
    ecommerceProjectId?: string;
    productHistoryOnly?: boolean;
    active?: boolean;
    initialParams?: URLSearchParams;
    productStudio?: ProductStudio;
    firstFrameRequest?: { id: string; resourceId?: string; shot?: ProductShot };
}) {
    const { message, modal } = App.useApp();
    const config = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const activeTaskLimit = useUserStore((state) => state.runtimeLimits.activeTaskLimit);
    const [searchParams, setSearchParams] = useState(() => new URLSearchParams(initialParams));
    const currentEcommerceProject = useRef(ecommerceProjectId);
    const videoBinding = kind === "video" && ecommerceProjectId ? productStudio?.videoBinding : undefined;
    const currentBinding = useRef(videoBinding);
    currentBinding.current = videoBinding;
    const composerEpoch = useRef(0);
    if (currentEcommerceProject.current !== ecommerceProjectId) {
        currentEcommerceProject.current = ecommerceProjectId;
        composerEpoch.current += 1;
    }

    const [tools, setTools] = useState<WorkbenchTool[]>([]);
    const [directoryLoading, setDirectoryLoading] = useState(true);
    const [directoryError, setDirectoryError] = useState("");
    const [directoryProject, setDirectoryProject] = useState<string | undefined>();
    const [libraryOpen, setLibraryOpen] = useState(false);
    const [tool, setTool] = useState<WorkbenchTool | null>(null);
    const [preset, setPreset] = useState<WorkbenchPromptPreset | null>(null);
    const [presetPending, setPresetPending] = useState<WorkbenchPromptPreset | null>(null);
    const [freePrompt, setPrompt] = useState("");
    const [templateMode, setTemplateMode] = useState<WorkbenchTemplateMode>("free");
    const [templateValues, setTemplateValues] = useState<WorkbenchTemplateValues>({});
    const [restoredTemplateVersion, setRestoredTemplateVersion] = useState<{ toolVersion?: number; presetVersion?: number } | null>(null);
    const [templateRefreshRequired, setTemplateRefreshRequired] = useState(false);
    const selectedTemplateRef = useRef({ toolId: tool?.id, presetId: preset?.id, toolVersion: tool?.version, presetVersion: preset?.version });
    selectedTemplateRef.current = { toolId: tool?.id, presetId: preset?.id, toolVersion: tool?.version, presetVersion: preset?.version };
    const templateCarry = useRef<{ fields: WorkbenchPromptPreset["fields"]; values: WorkbenchTemplateValues }>({ fields: [], values: {} });
    const [references, setReferencesState] = useState<WorkbenchReference[]>([]);
    const referencesRef = useRef<WorkbenchReference[]>([]);
    const setReferences = useCallback((update: WorkbenchReference[] | ((current: WorkbenchReference[]) => WorkbenchReference[])) => {
        const next = typeof update === "function" ? update(referencesRef.current) : update;
        referencesRef.current = next;
        setReferencesState(next);
    }, []);
    const templateActive = templateMode === "template" && Boolean(preset?.fields?.length);
    const templateResult = useMemo(() => compileWorkbenchTemplate({ template: preset?.promptTemplate || "", fields: preset?.fields || [], values: templateValues, references }), [preset, references, templateValues]);
    const prompt = templateActive ? templateResult.prompt : freePrompt;
    const fileRef = useRef<HTMLInputElement>(null);
    const [uploadSlotKey, setUploadSlotKey] = useState<string | undefined>();
    const [assetPicker, setAssetPicker] = useState<{ slotKey?: string } | null>(null);
    const [specPopoverOpen, setSpecPopoverOpen] = useState(false);
    const specTriggerRef = useRef<HTMLButtonElement>(null);
    const specPanelRef = useRef<HTMLDivElement>(null);
    const specPanelId = useId();

    const preferencesHydrated = useCreationPreferencesStore((state) => state.hydrated);
    const rememberImageSettings = useCreationPreferencesStore((state) => state.rememberImageSettings);
    const rememberVideoSettings = useCreationPreferencesStore((state) => state.rememberVideoSettings);
    const [settingsReady, setSettingsReady] = useState(false);
    const [ratio, setRatio] = useState(kind === "image" ? "1:1" : "16:9");
    const [quality, setQuality] = useState("auto");
    const [imageResolution, setImageResolution] = useState("auto");
    const [count, setCount] = useState(1);
    const [seconds, setSeconds] = useState("6");
    const [videoQuality, setVideoQuality] = useState("720");
    const [loadedShot, setLoadedShot] = useState<ProductShot>();
    const [assigning, setAssigning] = useState(false);
    const [restorePending, setRestorePending] = useState<{ batch: GalleryBatch; task?: GenerationTask }>();
    const [restoring, setRestoring] = useState(false);

    const historyProjectId = productHistoryOnly ? ecommerceProjectId : undefined;
    const [historyTasks, setTasks] = useState<GenerationTask[]>([]);
    const tasks = useMemo(() => (historyProjectId ? historyTasks.filter((task) => task.projectId === historyProjectId) : historyTasks), [historyTasks, historyProjectId]);
    const [tasksLoading, setTasksLoading] = useState(true);
    const [allLocalBatches, setLocalBatchesState] = useState<LocalBatch[]>([]);
    // 仅筛选展示，切换商品时尚未提交完的批次仍使用原请求与回执。
    const localBatches = useMemo(() => (historyProjectId ? allLocalBatches.filter((batch) => batch.request.ecommerceProjectId === historyProjectId) : allLocalBatches), [allLocalBatches, historyProjectId]);
    const localBatchesRef = useRef<LocalBatch[]>([]);
    const setLocalBatches = useCallback((update: (current: LocalBatch[]) => LocalBatch[]) => {
        localBatchesRef.current = update(localBatchesRef.current);
        setLocalBatchesState(localBatchesRef.current);
    }, []);
    const updateLocalBatch = useCallback((id: string, update: (batch: LocalBatch) => LocalBatch) => setLocalBatches((current) => current.map((batch) => (batch.id === id ? update(batch) : batch))), [setLocalBatches]);
    const [details, setDetails] = useState<Record<string, GenerationTask>>({});
    const [detailErrors, setDetailErrors] = useState<ReadonlySet<string>>(() => new Set());
    const detailQueueRef = useRef<Array<{ id: string; version: string }>>([]);
    const detailInflightRef = useRef(new Set<string>());
    const detailFailedRef = useRef(new Map<string, string>());
    const detailActiveRef = useRef(0);
    const [visibleBatchKeys, setVisibleBatchKeys] = useState<ReadonlySet<string>>(() => new Set());
    const [measuredRatios, setMeasuredRatios] = useState<Record<string, number>>({});
    const [busy, setBusy] = useState(false);
    const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set());
    const [viewer, setViewer] = useState<{ batchKey: string; outputKey: string } | null>(null);
    const [filter, setFilter] = useState<GalleryFilter>("all");
    const [query, setQuery] = useState("");
    const [estimateState, setEstimateState] = useState<{ key?: string; credits: number | null; estimated: boolean; tone: "quote" | "local" | "usage" | "loading" | "unavailable" }>({ credits: null, estimated: false, tone: "unavailable" });

    const capability = kind;
    const configuredModel = kind === "image" ? config.imageModel || config.model : config.videoModel || config.model;
    // 与创作页同一份可选目录。系统渠道模型通常没有 logicalModelId，不能据此滤成空列表。
    const models = useMemo(() => selectableModelsByCapability(config, capability), [capability, config]);
    const selectedModel = models.includes(configuredModel) ? configuredModel : models[0] || "";
    const snapshotQuick = () => ({
        tool,
        preset,
        freePrompt,
        templateMode,
        templateValues,
        restoredTemplateVersion,
        templateRefreshRequired,
        carry: templateCarry.current,
        references: referencesRef.current,
        ratio,
        videoQuality,
        count,
        seconds,
        selectedModel,
        searchParams,
        audio: config.videoGenerateAudio,
        watermark: config.videoWatermark,
    });
    const quickDraft = useRef<ReturnType<typeof snapshotQuick> | null>(null);
    const captureQuick = useRef(snapshotQuick);
    captureQuick.current = snapshotQuick;
    const [quickSaved, setQuickSaved] = useState(false);
    useEffect(
        () => () => {
            referencesRef.current.forEach(revokeReferencePreview);
            quickDraft.current?.references.forEach(revokeReferencePreview);
            composerEpoch.current += 1;
        },
        [],
    );
    const profile = useMemo(() => modelCapabilityConfigFor(config, selectedModel), [config, selectedModel]);
    const imageProfile = profile.image;
    const videoProfile = profile.video;
    const maxOutputsPerTask = kind === "image" ? Math.max(1, imageProfile?.maxOutputs || 1) : 1;
    const batchLimit = workbenchBatchLimit(kind, maxOutputsPerTask, activeTaskLimit);
    const requestedCount = Math.min(batchLimit, Math.max(1, Math.floor(count) || 1));
    const plan = useMemo(() => planWorkbenchBatch(kind, requestedCount, maxOutputsPerTask), [kind, maxOutputsPerTask, requestedCount]);
    const promptMaxChars = kind === "image" ? imageProfile?.references.promptMaxChars || 32000 : videoProfile?.references.promptMaxChars || 8000;
    const unslottedLimit = kind === "image" ? imageProfile?.references.maxImages || 0 : (videoProfile?.references.maxImages || 0) + (videoProfile?.references.maxVideos || 0) + (videoProfile?.references.maxAudios || 0);
    const quickTools = useMemo(() => workbenchQuickTools(tools), [tools]);
    const promptRequired = workbenchPromptRequired(tool);
    const missingInput = missingWorkbenchInput(tool, references);
    const kindLabel = kind === "image" ? "图片" : "视频";

    const promptReferences = useMemo<CanvasResourceReference[]>(
        () =>
            references.map((reference) => ({
                id: reference.id,
                nodeId: reference.id,
                kind: reference.kind,
                label: reference.name,
                title: reference.name,
                previewUrl: reference.previewUrl,
                ...(reference.resourceId ? { storageKey: resourceStorageKey(reference.resourceId) } : {}),
                active: true,
            })),
        [references],
    );
    const composerConfig = useMemo(
        () =>
            kind === "video" && selectedModel
                ? creationVideoConfig(loadedShot?.independentVoice && videoProfile?.generateAudio.supported ? { ...config, videoGenerateAudio: "false" } : config, selectedModel, { ratio, seconds, videoQuality })
                : { ...config, model: selectedModel, imageModel: selectedModel, size: ratio, quality, imageResolution, count: String(plan[0] || 1) },
        [config, imageResolution, kind, loadedShot?.independentVoice, plan, quality, ratio, seconds, selectedModel, videoProfile?.generateAudio.supported, videoQuality],
    );

    const directoryRequest = useRef(0);
    const loadDirectory = useCallback(
        (signal?: AbortSignal) => {
            const requestId = ++directoryRequest.current;
            const isCurrent = () => !signal?.aborted && requestId === directoryRequest.current && currentEcommerceProject.current === ecommerceProjectId;
            setDirectoryLoading(true);
            setDirectoryError("");
            setDirectoryProject(undefined);
            listWorkbenchTools(kind, signal, false, ecommerceProjectId)
                .then((directory) => {
                    if (!isCurrent()) return;
                    setTools(directory.tools.filter((item) => item.kind === kind && item.enabled !== false && (!capabilitySupportedModes(item).length || capabilitySupportedModes(item).includes(kind))).sort((a, b) => a.sortOrder - b.sortOrder));
                })
                .catch((error) => {
                    if (isCurrent()) setDirectoryError(errorMessage(error, "场景目录加载失败"));
                })
                .finally(() => {
                    if (isCurrent()) {
                        setDirectoryLoading(false);
                        setDirectoryProject(ecommerceProjectId);
                    }
                });
        },
        [kind, ecommerceProjectId],
    );
    useEffect(() => {
        const controller = new AbortController();
        loadDirectory(controller.signal);
        const studioSpecSummary = (() => {
            if (kind === "image" && imageProfile) {
                const parts: string[] = [];
                if (imageProfile.size.parameter !== "none") parts.push(ratio === "auto" ? "自动比例" : ratio);
                if (imageProfile.resolution.supported) parts.push(imageResolution.toLowerCase() === "auto" ? "自动" : imageResolution.toUpperCase());
                else if (imageProfile.quality.supported) parts.push(imageQualityLabel(quality));
                parts.push(`${requestedCount} 张`);
                return parts.join(" · ");
            }
            if (videoProfile) {
                const parts: string[] = [];
                if (videoProfile.ratios.length) parts.push(ratio === "adaptive" ? "自适应" : ratio);
                if (videoProfile.durationSupported !== false && durationOptions.length) parts.push(`${seconds} 秒`);
                if (videoProfile.resolutions.length) parts.push(/p$/i.test(videoQuality) ? videoQuality : `${videoQuality}p`);
                if (videoProfile.generateAudio.supported && !loadedShot?.independentVoice && config.videoGenerateAudio === "true") parts.push("含音频");
                parts.push(`${requestedCount} 条`);
                return parts.join(" · ");
            }
            return `${requestedCount} ${unit}`;
        })();

        return () => controller.abort();
    }, [loadDirectory]);

    // ---------- 设置恢复：保留兼容值，按所选模型自动适配 ----------
    useEffect(() => {
        if (!preferencesHydrated || settingsReady || !imageProfile || !videoProfile) return;
        const saved = useCreationPreferencesStore.getState().preferences;
        if (kind === "image") {
            const normalized = normalizeImageValue(
                imageProfile,
                {
                    size: saved.image?.ratio || imageProfile.size.default,
                    quality: saved.image?.quality || imageProfile.quality.default,
                    imageResolution: saved.image?.imageResolution,
                    count: "1",
                },
                resolveModelRequestConfig(config, selectedModel).interfaceType,
            );
            setRatio(normalized.size);
            setQuality(normalized.quality);
            setImageResolution(normalized.imageResolution || imageProfile.resolution.default || "auto");
            // 批量数量可以超过模型单次张数（会拆成多个任务），不能用单任务上限收敛。
            setCount(Math.max(1, Math.floor(Number(saved.image?.count)) || 1));
        } else {
            const normalized = normalizeVideoValue(
                videoProfile,
                {
                    seconds: saved.video?.seconds || String(videoProfile.duration.default),
                    ratio: saved.video?.ratio || videoProfile.defaultRatio,
                    resolution: saved.video?.videoQuality || videoProfile.defaultResolution,
                },
                resolveModelRequestConfig(config, selectedModel).interfaceType,
            );
            setSeconds(normalized.seconds);
            setRatio(normalized.ratio);
            setVideoQuality(normalized.resolution.replace(/p$/i, ""));
        }
        setSettingsReady(true);
    }, [imageProfile, kind, preferencesHydrated, settingsReady, videoProfile]);

    useEffect(() => {
        if (!settingsReady || kind !== "image" || !imageProfile) return;
        const saved = useCreationPreferencesStore.getState().preferences.image;
        const normalized = normalizeImageValue(
            imageProfile,
            {
                size: saved?.ratio || imageProfile.size.default,
                quality: saved?.quality || imageProfile.quality.default,
                imageResolution: saved?.imageResolution,
                count: "1",
            },
            resolveModelRequestConfig(config, selectedModel).interfaceType,
        );
        setRatio(normalized.size);
        setQuality(normalized.quality);
        setImageResolution(normalized.imageResolution || imageProfile.resolution.default || "auto");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [imageProfile, kind, selectedModel, settingsReady]);

    useEffect(() => {
        if (!settingsReady || kind !== "video" || !videoProfile) return;
        const saved = useCreationPreferencesStore.getState().preferences.video;
        const normalized = normalizeVideoValue(
            videoProfile,
            {
                seconds: saved?.seconds || String(videoProfile.duration.default),
                ratio: saved?.ratio || videoProfile.defaultRatio,
                resolution: saved?.videoQuality || videoProfile.defaultResolution,
            },
            resolveModelRequestConfig(config, selectedModel).interfaceType,
        );
        setSeconds(normalized.seconds);
        setRatio(normalized.ratio);
        setVideoQuality(normalized.resolution.replace(/p$/i, ""));
    }, [kind, selectedModel, settingsReady, videoProfile]);

    // ---------- 报价：按拆分后的每个任务分别报价再求和 ----------
    const quoteRequirementsFor = useCallback(
        (outputs: number) => ({
            capability,
            input: {
                textCount: prompt.trim() ? 1 : 0,
                imageCount: references.filter((reference) => reference.kind === "image").length,
                referenceImageCount: references.filter((reference) => reference.kind === "image" && reference.role !== "first_frame" && reference.role !== "last_frame").length,
                videoCount: references.filter((reference) => reference.kind === "video").length,
                audioCount: references.filter((reference) => reference.kind === "audio").length,
                characterCount: 0,
            },
            ...(kind === "image"
                ? { imageSize: ratio, options: { size: ratio, quality, ...(imageProfile?.resolution.supported ? { imageResolution } : {}), count: outputs } }
                : { videoSeconds: seconds, options: { size: ratio, videoSeconds: Number(seconds), vquality: videoQuality } }),
        }),
        [capability, imageProfile, imageResolution, kind, prompt, quality, ratio, references, seconds, videoQuality],
    );
    const pickerRequirements = useMemo(() => quoteRequirementsFor(plan[0] || 1), [plan, quoteRequirementsFor]);
    const [quoteAttempt, setQuoteAttempt] = useState(0);
    const productPricing = Boolean(productStudio && creditsEnabled);
    const estimateKey = JSON.stringify([composerConfig.model, pickerRequirements, plan, composerConfig.videoGenerateAudio, composerConfig.videoWatermark, composerConfig.imageParameters, config.channels, productPricing, quoteAttempt]);
    const estimate = estimateState.key === estimateKey ? estimateState : { credits: null, estimated: false, tone: "loading" as const };

    useEffect(() => {
        const setEstimate = (value: Omit<typeof estimateState, "key">) => setEstimateState({ ...value, key: estimateKey });
        if (!creditsEnabled || !selectedModel || mediaSettingIssues(composerConfig, kind, selectedModel).length) {
            setEstimate({ credits: null, estimated: false, tone: "unavailable" });
            return;
        }
        const priceChannel = resolveModelChannel(config, selectedModel);
        const distinct = [...new Set(plan)];
        const localFor = (outputs: number) =>
            requestCreditCost({
                channelMode: priceChannel.scope === "system" ? "remote" : "local",
                modelCosts: priceChannel.modelCosts,
                model: modelOptionName(selectedModel),
                count: kind === "image" ? outputs : 1,
                seconds: kind === "video" ? Number(seconds) || 1 : 1,
                capability,
                config: composerConfig,
                requirements: quoteRequirementsFor(outputs),
            });
        const localAmounts = new Map(distinct.map((outputs) => [outputs, localFor(outputs)]));
        const localTotal = plan.every((outputs) => localAmounts.get(outputs) !== null) ? plan.reduce((sum, outputs) => sum + (localAmounts.get(outputs) || 0), 0) : null;
        const requests = distinct.map((outputs) => ({ outputs, request: modelQuoteRequest(kind === "image" ? { ...composerConfig, count: String(outputs) } : composerConfig, selectedModel, capability, quoteRequirementsFor(outputs)) }));
        if (requests.some((item) => !item.request)) {
            setEstimate({ credits: localTotal, estimated: false, tone: localTotal === null ? "usage" : "local" });
            return;
        }
        const controller = new AbortController();
        setEstimate(productPricing || localTotal === null ? { credits: null, estimated: false, tone: "loading" } : { credits: localTotal, estimated: false, tone: "local" });
        Promise.all(requests.map(async (item) => ({ outputs: item.outputs, quote: (await quoteModel(item.request!, controller.signal)).quote })))
            .then((quotes) => {
                if (controller.signal.aborted) return;
                if (productPricing && quotes.some(({ quote }) => !Number.isSafeInteger(quote?.amountMicrocredits) || quote.amountMicrocredits < 0)) throw new Error(`${kindLabel}报价无效`);
                const byOutputs = new Map(quotes.map((item) => [item.outputs, item.quote]));
                const total = plan.reduce((sum, outputs) => sum + (byOutputs.get(outputs)?.amountMicrocredits || 0), 0) / 1_000_000;
                setEstimate({ credits: total, estimated: quotes.some((item) => item.quote.estimated === true), tone: "quote" });
            })
            .catch(() => {
                if (controller.signal.aborted) return;
                setEstimate(productPricing ? { credits: null, estimated: false, tone: "unavailable" } : { credits: localTotal, estimated: false, tone: localTotal === null ? "unavailable" : "local" });
            });
        const studioSpecSummary = (() => {
            if (kind === "image" && imageProfile) {
                const parts: string[] = [];
                if (imageProfile.size.parameter !== "none") parts.push(ratio === "auto" ? "自动比例" : ratio);
                if (imageProfile.resolution.supported) parts.push(imageResolution.toLowerCase() === "auto" ? "自动" : imageResolution.toUpperCase());
                else if (imageProfile.quality.supported) parts.push(imageQualityLabel(quality));
                parts.push(`${requestedCount} 张`);
                return parts.join(" · ");
            }
            if (videoProfile) {
                const parts: string[] = [];
                if (videoProfile.ratios.length) parts.push(ratio === "adaptive" ? "自适应" : ratio);
                if (videoProfile.durationSupported !== false && durationOptions.length) parts.push(`${seconds} 秒`);
                if (videoProfile.resolutions.length) parts.push(/p$/i.test(videoQuality) ? videoQuality : `${videoQuality}p`);
                if (videoProfile.generateAudio.supported && !loadedShot?.independentVoice && config.videoGenerateAudio === "true") parts.push("含音频");
                parts.push(`${requestedCount} 条`);
                return parts.join(" · ");
            }
            return `${requestedCount} ${unit}`;
        })();

        return () => controller.abort();
    }, [capability, composerConfig, config, creditsEnabled, kind, plan, quoteRequirementsFor, seconds, selectedModel, estimateKey, productPricing]);

    // ---------- 任务列表轮询 ----------
    const lastHistoryProject = useRef(historyProjectId);
    useEffect(() => {
        if (historyProjectId === lastHistoryProject.current) return;
        lastHistoryProject.current = historyProjectId;
        setTasks([]);
        setTasksLoading(true);
        setViewer(null);
    }, [historyProjectId]);
    const taskIds = useMemo(() => new Set(tasks.map((task) => task.id)), [tasks]);
    const hasActiveWork = tasks.some(isActiveWorkbenchTask) || localBatches.some((batch) => batch.submitting || Object.values(batch.receipts).some((receipt) => !taskIds.has(receipt.id) && isActiveWorkbenchTask(receipt)));
    const hasActiveWorkRef = useRef(hasActiveWork);
    hasActiveWorkRef.current = hasActiveWork;
    const pollKickRef = useRef<(delay?: number) => void>(() => undefined);
    useEffect(() => {
        if (!active) return;
        let timer = 0;
        let request: AbortController | undefined;
        let failed = false;
        let refreshPending = false;
        const schedule = (delay = 600) => {
            window.clearTimeout(timer);
            if (document.hidden) return;
            timer = window.setTimeout(() => void poll(), delay);
        };
        const poll = async () => {
            if (document.hidden) return;
            if (request) {
                refreshPending = true;
                return;
            }
            const controller = new AbortController();
            request = controller;
            try {
                const result = await listWorkbenchTasks(kind, 100, false, controller.signal, historyProjectId);
                if (controller.signal.aborted) return;
                failed = false;
                setTasks((current) => replaceEqualDeep(current, result));
            } catch (error) {
                if (controller.signal.aborted) return;
                if (!failed) message.error(errorMessage(error, "作品列表加载失败"));
                failed = true;
            } finally {
                if (!controller.signal.aborted) {
                    request = undefined;
                    setTasksLoading(false);
                    schedule(refreshPending ? 0 : hasActiveWorkRef.current ? 4000 : 30000);
                    refreshPending = false;
                }
            }
        };
        // 只停止列表读取，已提交的生成任务和本地回执继续按原流程处理。
        const pause = () => {
            window.clearTimeout(timer);
            request?.abort();
            request = undefined;
            refreshPending = false;
        };
        const onVisible = () => (document.hidden ? pause() : schedule(0));
        pollKickRef.current = schedule;
        void poll();
        document.addEventListener("visibilitychange", onVisible);
        const studioSpecSummary = (() => {
            if (kind === "image" && imageProfile) {
                const parts: string[] = [];
                if (imageProfile.size.parameter !== "none") parts.push(ratio === "auto" ? "自动比例" : ratio);
                if (imageProfile.resolution.supported) parts.push(imageResolution.toLowerCase() === "auto" ? "自动" : imageResolution.toUpperCase());
                else if (imageProfile.quality.supported) parts.push(imageQualityLabel(quality));
                parts.push(`${requestedCount} 张`);
                return parts.join(" · ");
            }
            if (videoProfile) {
                const parts: string[] = [];
                if (videoProfile.ratios.length) parts.push(ratio === "adaptive" ? "自适应" : ratio);
                if (videoProfile.durationSupported !== false && durationOptions.length) parts.push(`${seconds} 秒`);
                if (videoProfile.resolutions.length) parts.push(/p$/i.test(videoQuality) ? videoQuality : `${videoQuality}p`);
                if (videoProfile.generateAudio.supported && !loadedShot?.independentVoice && config.videoGenerateAudio === "true") parts.push("含音频");
                parts.push(`${requestedCount} 条`);
                return parts.join(" · ");
            }
            return `${requestedCount} ${unit}`;
        })();

        return () => {
            pause();
            pollKickRef.current = () => undefined;
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [active, historyProjectId, kind, message]);
    useEffect(() => {
        if (hasActiveWork) pollKickRef.current();
    }, [hasActiveWork]);

    // ---------- 任务详情：列表只有首张预览，可见批次再按需取详情 ----------
    const pumpDetails = useCallback(() => {
        while (detailActiveRef.current < DETAIL_CONCURRENCY && detailQueueRef.current.length) {
            const { id, version } = detailQueueRef.current.shift()!;
            detailActiveRef.current += 1;
            detailInflightRef.current.add(id);
            queryGenerationTask(id)
                .then((task) => {
                    detailFailedRef.current.delete(id);
                    setDetails((current) => ({ ...current, [id]: task }));
                    setDetailErrors((current) => {
                        if (!current.has(id)) return current;
                        const next = new Set(current);
                        next.delete(id);
                        return next;
                    });
                })
                // 失败时记下当时的任务版本：同一版本不再重复请求，任务更新后再取；画廊不再为它保留加载占位。
                .catch(() => {
                    detailFailedRef.current.set(id, version);
                    setDetailErrors((current) => (current.has(id) ? current : new Set(current).add(id)));
                })
                .finally(() => {
                    detailActiveRef.current -= 1;
                    detailInflightRef.current.delete(id);
                    pumpDetails();
                });
        }
    }, []);
    const requestDetails = useCallback(
        (entries: Array<{ id: string; version?: string }>) => {
            for (const { id, version = "" } of entries) {
                if (!id || detailInflightRef.current.has(id) || detailQueueRef.current.some((entry) => entry.id === id)) continue;
                if (detailFailedRef.current.has(id) && detailFailedRef.current.get(id) === version) continue;
                detailQueueRef.current.push({ id, version });
            }
            pumpDetails();
        },
        [pumpDetails],
    );
    useEffect(
        () => () => {
            // 离开页面后不再继续排队读取详情。
            detailQueueRef.current = [];
        },
        [],
    );

    const receiptTasks = useMemo(() => localBatches.flatMap((batch) => Object.values(batch.receipts)).filter((receipt) => !taskIds.has(receipt.id)), [localBatches, taskIds]);
    const groups = useMemo(() => groupWorkbenchTasks([...tasks, ...receiptTasks]), [receiptTasks, tasks]);

    useEffect(() => {
        const wanted: Array<{ id: string; version: string }> = [];
        for (const group of groups) {
            if (!visibleBatchKeys.has(group.key)) continue;
            group.tasks.forEach((task, index) => {
                const detail = details[task.id];
                // 首个任务的详情提供场景与参数摘要；图片任务各自的张数不同（如 4 + 1），每个都要读一次；
                // 已完成任务的详情才有全部产物，运行中取到的旧详情完成后要刷新。
                const needsSummary = (index === 0 || kind === "image") && !detail;
                const needsOutputs = task.status === "succeeded" && (!detail || detail.status !== "succeeded");
                if (needsSummary || needsOutputs) wanted.push({ id: task.id, version: task.updatedAt });
            });
        }
        if (wanted.length) requestDetails(wanted);
    }, [details, groups, kind, requestDetails, visibleBatchKeys]);

    const taskModelLabel = useCallback(
        (task?: GenerationTask) => {
            const rawModel = task?.model?.trim() || "";
            if (!rawModel) return "";
            return modelSelectionLabel(config, rawModel);
        },
        [config],
    );

    // ---------- 组装画廊批次 ----------
    const previousBatches = useRef(new Map<string, GalleryBatch>());
    const galleryBatches = useMemo<GalleryBatch[]>(() => {
        const localById = new Map(localBatches.map((batch) => [batch.id, batch]));
        const used = new Set<string>();
        const toolNames = new Map(tools.map((item) => [item.id, item.name]));
        const build = (group: WorkbenchTaskGroup | null, local: LocalBatch | undefined): GalleryBatch => {
            const groupTasks = group?.tasks || [];
            const first = groupTasks[0];
            const snapshot = first ? workbenchTaskSnapshot(details[first.id] || first) : null;
            const parameters = local?.parameters || snapshot?.parameters || {};
            const key = group?.key || `batch:${local!.id}`;
            const ratioValue = local?.ratio ?? aspectRatioOf(kind === "image" ? parameters.size : parameters.ratio) ?? measuredRatios[key];
            const tiles: GalleryTile[] = [];
            const outputs: WorkbenchOutput[] = [];
            const counts = { done: 0, active: 0, failed: 0, pending: 0, total: 0 };
            const expectedFor = (task: GenerationTask, index: number) => {
                if (local) return local.plan[index] || 1;
                if (kind !== "image") return 1;
                const taskSnapshot = details[task.id] ? workbenchTaskSnapshot(details[task.id]) : task === first ? snapshot : null;
                return Math.max(1, Math.floor(Number(taskSnapshot?.parameters.count)) || 1);
            };
            const addTask = (task: GenerationTask, expected: number) => {
                counts.total += expected;
                if (task.status === "succeeded") {
                    const detail = details[task.id];
                    const taskOutputs = workbenchTaskOutputs(task, kind, detail);
                    for (const output of taskOutputs) {
                        tiles.push({ type: "output", key: output.key, output, task });
                        outputs.push(output);
                    }
                    counts.done += taskOutputs.length;
                    const detailLoaded = Boolean(detail?.resultJson);
                    const missing = detailLoaded || detailErrors.has(task.id) ? 0 : Math.max(0, expected - taskOutputs.length);
                    for (let slot = 0; slot < missing; slot += 1) tiles.push({ type: "loading", key: `${task.id}:loading:${slot}`, task });
                    if (detailLoaded && !taskOutputs.length) tiles.push({ type: "failed", key: `${task.id}:missing`, task: { ...task, status: "failed", error: "作品已生成，但暂时无法载入预览" } });
                    if (detailLoaded) counts.total += taskOutputs.length - expected;
                    return;
                }
                if (isActiveWorkbenchTask(task)) {
                    counts.active += expected;
                    for (let slot = 0; slot < expected; slot += 1) tiles.push({ type: "active", key: `${task.id}:active:${slot}`, task, slot });
                    return;
                }
                counts.failed += expected;
                tiles.push({ type: "failed", key: `${task.id}:failed`, task });
            };
            let resumable = 0;
            if (local) {
                local.plan.forEach((outputsForTask, index) => {
                    const task = groupTasks.find((item) => (item.clientContext?.batchIndex ?? 0) === index) || local.receipts[index];
                    if (task) {
                        addTask(task, outputsForTask);
                        return;
                    }
                    const state = local.states[index];
                    const submitting = state === "submitting" || (state === "pending" && local.submitting);
                    if (!submitting) resumable += 1;
                    counts.total += outputsForTask;
                    if (submitting) counts.active += outputsForTask;
                    else counts.pending += outputsForTask;
                    for (let slot = 0; slot < outputsForTask; slot += 1) tiles.push({ type: "pending", key: `${local.id}:${index}:${slot}`, state: submitting ? "submitting" : "unsubmitted" });
                });
            } else {
                groupTasks.forEach((task, index) => addTask(task, expectedFor(task, index)));
            }
            const toolName = local?.toolName || snapshot?.toolName || (snapshot?.toolId ? toolNames.get(snapshot.toolId) : undefined);
            return {
                key,
                createdAt: local?.createdAt || group?.createdAt || new Date().toISOString(),
                prompt: local?.prompt || first?.prompt || "",
                ...(toolName ? { toolName } : {}),
                modelLabel: local?.modelLabel || taskModelLabel(first),
                chips: workbenchParameterSummary(kind, parameters, counts.total),
                ...(ratioValue ? { ratio: ratioValue } : {}),
                tiles,
                tasks: groupTasks,
                outputs,
                counts,
                resumable,
                ...(local?.error ? { resumeError: local.error } : {}),
                submitting: Boolean(local?.submitting),
                localOnly: Boolean(local) && !groupTasks.length,
            };
        };
        const result: GalleryBatch[] = [];
        for (const group of groups) {
            const local = group.batchId ? localById.get(group.batchId) : undefined;
            if (local) used.add(local.id);
            result.push(build(group, local));
        }
        for (const local of localBatches) if (!used.has(local.id)) result.push(build(null, local));
        // 单条进度或预览更新时，其余卡片仍可命中 memo，插入新批次也不会打乱引用。
        return result.map((batch) => replaceEqualDeep(previousBatches.current.get(batch.key), batch)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }, [detailErrors, details, groups, kind, localBatches, measuredRatios, taskModelLabel, tools]);
    useEffect(() => {
        previousBatches.current = new Map(galleryBatches.map((batch) => [batch.key, batch]));
    }, [galleryBatches]);

    // ---------- 场景与提示词 ----------
    // 提示词为空，或仍是当前预设原文（用户没改过），切换时可以直接替换；改过的内容先确认再动。
    const promptReplaceable = () => templateActive || !prompt.trim() || (preset !== null && prompt.trim() === preset.promptTemplate.trim());

    const loadPreset = (next: WorkbenchPromptPreset | null) => {
        const previousFields = preset?.fields || templateCarry.current.fields || [];
        const previousValues = preset?.fields ? templateValues : templateCarry.current.values;
        setTemplateValues(mergeWorkbenchTemplateValues(previousFields, previousValues, next?.fields || []));
        setTemplateMode(next?.fields?.length ? "template" : "free");
        setPreset(next);
        setRestoredTemplateVersion(null);
        setTemplateRefreshRequired(false);
        templateCarry.current = { fields: [], values: {} };
        setPrompt(next?.fields?.length ? "" : next?.promptTemplate || "");
    };

    // 切换场景后提示词必须跟着新场景走：未改动的模板直接换成新场景的预设（新场景没有预设则清空），
    // 用户改过的内容弹出“替换 / 追加 / 返回”确认，不能静默保留上一个场景的模板。
    const switchToolPrompt = (next: WorkbenchTool | null, preferredPresetId?: string | null) => {
        const replaceable = promptReplaceable();
        const nextPreset = next?.presets.find((item) => item.id === preferredPresetId) || next?.presets[0] || null;
        setPresetPending(null);
        if (!nextPreset) {
            setPreset(null);
            setTemplateMode("free");
            setTemplateValues({});
            setRestoredTemplateVersion(null);
            setTemplateRefreshRequired(false);
            templateCarry.current = { fields: [], values: {} };
            if (replaceable) setPrompt("");
            return;
        }
        if (replaceable) {
            loadPreset(nextPreset);
            return;
        }
        templateCarry.current = { fields: preset?.fields || [], values: templateValues };
        setPreset(null);
        setTemplateMode("free");
        setRestoredTemplateVersion(null);
        setTemplateRefreshRequired(false);
        setPresetPending(nextPreset);
    };

    const referenceLimitFor = useCallback(
        (mediaKind: MediaKind) => {
            if (kind === "image") return mediaKind === "image" ? imageProfile?.references.maxImages || 0 : 0;
            if (mediaKind === "image") return videoProfile?.references.maxImages || 0;
            if (mediaKind === "video") return videoProfile?.references.maxVideos || 0;
            return videoProfile?.references.maxAudios || 0;
        },
        [imageProfile, kind, videoProfile],
    );

    /** 切换场景时保留兼容槽位，自由创作的商品图优先放入必填位置。 */
    const reassignReferences = (next: WorkbenchTool | null) => {
        const slots = next?.inputContract?.slots || [];
        const used = new Map<string, number>();
        const kept: WorkbenchReference[] = [];
        const dropped: WorkbenchReference[] = [];
        for (const reference of referencesRef.current) {
            if (!slots.length) {
                const sameKind = kept.filter((item) => item.kind === reference.kind).length;
                if (sameKind < referenceLimitFor(reference.kind)) kept.push({ ...reference, slotKey: undefined });
                else dropped.push(reference);
                continue;
            }
            const fits = (slot: WorkbenchReferenceSlot) => slot.mediaTypes.includes(reference.kind) && (used.get(slot.key) || 0) < slot.maxCount;
            const slot = reference.slotKey ? slots.find((item) => item.key === reference.slotKey && fits(item)) : slots.find((item) => item.required && fits(item)) || slots.find(fits);
            if (!slot) {
                dropped.push(reference);
                continue;
            }
            used.set(slot.key, (used.get(slot.key) || 0) + 1);
            kept.push({ ...reference, slotKey: slot.key });
        }
        dropped.forEach(revokeReferencePreview);
        setReferences(kept);
        if (dropped.length) message.info(`${dropped.length} 个素材不适用于${next ? `“${next.name}”` : "自由创作"}，已移除`);
    };

    const chooseTool = (next: WorkbenchTool | null) => {
        reassignReferences(next);
        setUploadSlotKey(undefined);
        setTool(next);
        setLibraryOpen(false);
        const params = new URLSearchParams(searchParams);
        if (next) params.set("tool", next.id);
        else params.delete("tool");
        params.delete("preset");
        setSearchParams(params);
        switchToolPrompt(next);
    };

    useEffect(() => {
        const toolId = searchParams.get("tool");
        if (!toolId || !tools.length) return;
        const next = tools.find((item) => item.id === toolId);
        // 页内选择和任务恢复已更新 tool，这里只处理从外部链接带入的场景。
        if (!next || next.id === tool?.id) return;
        reassignReferences(next);
        setTool(next);
        switchToolPrompt(next, searchParams.get("preset"));
        // 任务恢复也会更新场景，避免在同步参数前被上一个场景覆盖。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [searchParams, tools]);

    const choosePreset = (next: WorkbenchPromptPreset) => {
        if (tool) setTool(tools.find((item) => item.id === tool.id) || tool);
        if (promptReplaceable()) {
            loadPreset(next);
            return;
        }
        setPresetPending(next);
    };

    const applyPreset = (mode: "replace" | "append") => {
        if (!presetPending) return;
        if (tool) setTool(tools.find((item) => item.id === tool.id) || tool);
        if (mode === "replace") loadPreset(presetPending);
        else {
            setPrompt((current) => `${current.trimEnd()}\n${presetPending.promptTemplate}`);
            setPreset(presetPending);
            setTemplateMode("free");
            setTemplateValues({});
            setRestoredTemplateVersion(null);
            setTemplateRefreshRequired(false);
            templateCarry.current = { fields: [], values: {} };
        }
        setPresetPending(null);
    };

    // ---------- 参考素材 ----------
    const slots = tool?.inputContract?.slots || [];
    const referenceTarget = (slot?: WorkbenchReferenceSlot) => {
        const mediaTypes: MediaKind[] = slot?.mediaTypes || (kind === "image" ? ["image"] : ["image", "video", "audio"]);
        const remaining = (type: MediaKind) => referenceLimitFor(type) - references.filter((item) => item.kind === type).length;
        const accept = slot && !productStudio ? mediaTypes : mediaTypes.filter((type) => remaining(type) > 0);
        const available = slot ? slot.maxCount - references.filter((item) => item.slotKey === slot.key).length : unslottedLimit - references.length;
        const maxCount = productStudio
            ? Math.min(
                  available,
                  accept.reduce((sum, type) => sum + remaining(type), 0),
              )
            : available;
        return { slotKey: slot?.key, slotName: slot?.name, accept, maxCount: Math.max(0, maxCount) };
    };
    const targets = slots.length ? slots.map(referenceTarget) : [referenceTarget()];
    const pickerTarget = assetPicker && targets.find((target) => target.slotKey === assetPicker.slotKey);
    const openReferenceInput = (source: "library" | "local", slotKey?: string) => {
        if (productStudio && !targets.find((target) => target.slotKey === slotKey)?.maxCount) {
            message.warning("当前模型或场景没有可添加的素材位置");
            return;
        }
        if (source === "library") return setAssetPicker({ slotKey });
        setUploadSlotKey(slotKey);
        window.setTimeout(() => fileRef.current?.click(), 0);
    };
    const pickFiles = (slotKey?: string) => openReferenceInput("local", slotKey);
    const openLibrary = (slotKey?: string) => openReferenceInput("library", slotKey);

    const slotFor = (mediaKind: MediaKind, preferredKey: string | undefined, pending: WorkbenchReference[]) => {
        const occupancy = (key: string) => [...referencesRef.current, ...pending].filter((item) => item.slotKey === key).length;
        const fits = (slot: WorkbenchReferenceSlot) => slot.mediaTypes.includes(mediaKind) && occupancy(slot.key) < slot.maxCount;
        const preferred = slots.find((slot) => slot.key === preferredKey);
        if (preferred) return fits(preferred) ? preferred : null;
        return slots.find(fits) || null;
    };

    const appendReferences = (items: Array<{ kind: MediaKind; name: string; previewUrl: string; resourceId?: string; file?: File }>, preferredSlotKey?: string) => {
        const accepted: Array<{ reference: WorkbenchReference; file?: File }> = [];
        const rejected = new Set<string>();
        for (const item of items) {
            const pending = accepted.map((entry) => entry.reference);
            let slotKey: string | undefined;
            let slot: WorkbenchReferenceSlot | undefined;
            if (slots.length) {
                const target = slotFor(item.kind, preferredSlotKey, pending);
                if (!target) {
                    rejected.add(
                        preferredSlotKey
                            ? `“${slots.find((entry) => entry.key === preferredSlotKey)?.name || "该槽位"}”只接受${(slots.find((entry) => entry.key === preferredSlotKey)?.mediaTypes || []).map(mediaLabel).join("、")}或已满`
                            : `没有可以放${mediaLabel(item.kind)}的素材位置`,
                    );
                    if (item.previewUrl.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
                    continue;
                }
                slot = target;
                slotKey = target.key;
            }
            const existing = [...referencesRef.current, ...pending];
            if (productStudio && item.resourceId && existing.some((entry) => entry.slotKey === slotKey && entry.resourceId === item.resourceId)) continue;
            if (!slots.length || productStudio) {
                const sameKind = existing.filter((entry) => entry.kind === item.kind).length;
                const limit = referenceLimitFor(item.kind);
                if (sameKind >= limit) {
                    rejected.add(limit ? `${mediaLabel(item.kind)}最多 ${limit} 个` : `当前模型不支持参考${mediaLabel(item.kind)}`);
                    if (item.previewUrl.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
                    continue;
                }
            }
            const role = kind === "video" && item.kind === "image" ? defaultVideoRole(slot, existing) : "reference";
            accepted.push({
                file: item.file,
                reference: {
                    id: createClientUUID(),
                    name: item.name,
                    kind: item.kind,
                    previewUrl: item.previewUrl,
                    ...(item.resourceId ? { resourceId: item.resourceId } : {}),
                    progress: item.file ? 0 : 100,
                    uploading: Boolean(item.file),
                    role,
                    ...(slotKey ? { slotKey } : {}),
                },
            });
        }
        if (rejected.size) message.warning([...rejected].join("；"));
        if (accepted.length) setReferences((current) => [...current, ...accepted.map((entry) => entry.reference)]);
        return accepted;
    };

    const addFiles = async (files: FileList | File[], preferredSlotKey?: string) => {
        const ownerProject = ecommerceProjectId;
        const ownerEpoch = composerEpoch.current;
        const list = Array.from(files);
        const allowed = kind === "image" ? ["image"] : ["image", "video", "audio"];
        const typed = list.flatMap((file) => {
            const mediaKind = mediaKindOfFile(file);
            return mediaKind && allowed.includes(mediaKind) ? [{ file, mediaKind }] : [];
        });
        if (typed.length < list.length) message.warning(kind === "image" ? "只能上传图片" : "只能上传图片、视频或音频");
        const accepted = appendReferences(
            typed.map(({ file, mediaKind }) => ({ kind: mediaKind, name: mediaKind === "audio" ? audioUploadTitleFromFileName(file.name) : file.name, previewUrl: URL.createObjectURL(file), file })),
            preferredSlotKey,
        );
        await Promise.all(
            accepted.map(async ({ reference, file }) => {
                if (!file) return;
                try {
                    const resource = await uploadResourceFile(file, reference.kind, { fileName: file.name }, (uploaded, total) => {
                        if (currentEcommerceProject.current !== ownerProject || composerEpoch.current !== ownerEpoch) return;
                        setReferences((current) => current.map((item) => (item.id === reference.id ? { ...item, progress: total ? (uploaded / total) * 100 : 0 } : item)));
                    });
                    if (currentEcommerceProject.current !== ownerProject || composerEpoch.current !== ownerEpoch) return;
                    setReferences((current) => current.map((item) => (item.id === reference.id ? { ...item, resourceId: resource.id, uploading: false, progress: 100 } : item)));
                } catch (error) {
                    if (currentEcommerceProject.current !== ownerProject || composerEpoch.current !== ownerEpoch) return;
                    setReferences((current) => current.map((item) => (item.id === reference.id ? { ...item, uploading: false, error: errorMessage(error, "上传失败") } : item)));
                }
            }),
        );
    };

    /** 已在服务端的资源直接作为参考；换不到展示地址通常是资源已删除或不属于当前账号，不放进面板。 */
    const addResourceReferences = async (items: Array<{ resourceId: string; kind: MediaKind; name: string }>, preferredSlotKey?: string) => {
        const ownerProject = ecommerceProjectId;
        const ownerEpoch = composerEpoch.current;
        const resolved = await Promise.all(items.map(async (item) => ({ ...item, previewUrl: (await resolveWorkbenchResourceURL(item.resourceId, item.kind === "image" ? "thumbnail" : "original")) || "" })));
        if (currentEcommerceProject.current !== ownerProject || composerEpoch.current !== ownerEpoch) return [];
        const available = resolved.filter((item) => item.previewUrl);
        if (available.length < resolved.length) message.warning(`${resolved.length - available.length} 个素材已不存在或暂时无法读取，未添加`);
        return appendReferences(available, preferredSlotKey);
    };

    const removeReference = (reference: WorkbenchReference) => {
        revokeReferencePreview(reference);
        setReferences((current) => current.filter((item) => item.id !== reference.id));
    };

    const clearReferences = () => {
        referencesRef.current.forEach(revokeReferencePreview);
        setReferences([]);
    };

    const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
        const files = Array.from(event.clipboardData?.files || []).filter((file) => {
            const mediaKind = mediaKindOfFile(file);
            return mediaKind === "image" || (kind === "video" && mediaKind !== null);
        });
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void addFiles(files);
    };

    // ---------- 参数 ----------
    const updateImageSettings = (size: string, nextQuality?: string, nextResolution?: string) => {
        setRatio(size);
        rememberImageSettings({ ratio: size });
        if (nextQuality) {
            setQuality(nextQuality);
            rememberImageSettings({ quality: nextQuality });
        }
        if (nextResolution) {
            setImageResolution(nextResolution);
            rememberImageSettings({ imageResolution: nextResolution });
        }
    };

    const changeCount = (value: number) => {
        setCount(value);
        if (kind === "image") rememberImageSettings({ count: String(value) });
    };

    const [consumedFirstFrame, setConsumedFirstFrame] = useState("");
    const receivingFrame = Boolean(active && !productStudio?.works && ecommerceProjectId && firstFrameRequest && consumedFirstFrame !== firstFrameRequest.id);
    const applyProductImage = (resourceId: string, name: string, previewUrl: string, role: WorkbenchReference["role"]) => {
        const previous = referencesRef.current;
        const existing = previous.find((reference) => reference.resourceId === resourceId);
        if (existing?.role === role) return;
        const replaced = previous.filter((reference) => role !== "reference" && reference.role === role && reference !== existing);
        setReferences(previous.filter((reference) => !replaced.includes(reference)));
        const slot = kind === "image" ? undefined : tool?.inputContract?.slots.find((item) => item.name.includes(role === "first_frame" ? "首帧" : role === "last_frame" ? "尾帧" : "参考") && item.mediaTypes.includes("image"));
        const inserted = existing || appendReferences([{ resourceId, kind: "image", name, previewUrl }], slot?.key || replaced[0]?.slotKey)[0]?.reference;
        if (!inserted) {
            setReferences(previous);
            return;
        }
        replaced.forEach(revokeReferencePreview);
        setReferences((items) => withUniqueFrameRole(items, inserted.id, role));
        message.success(role === "first_frame" ? "已放入商品首帧，描述镜头后即可生成视频" : role === "last_frame" ? "已设为尾帧" : "已加入参考素材");
    };
    const assignProductImage = async (source: ProductVideoSource, role: WorkbenchReference["role"]) => {
        if (assigning || !active || receivingFrame) return;
        const epoch = composerEpoch.current;
        const before = referencesRef.current;
        const existing = before.find((item) => item.resourceId === source.resourceId);
        if (existing) {
            setReferences(withUniqueFrameRole(before, existing.id, role));
            return;
        }
        setAssigning(true);
        try {
            const url = await resolveWorkbenchResourceURL(source.resourceId);
            if (epoch !== composerEpoch.current || referencesRef.current !== before) return;
            if (!url) {
                message.warning("素材暂时无法读取，原参考已保留");
                return;
            }
            applyProductImage(source.resourceId, source.label, url, role);
        } finally {
            if (epoch === composerEpoch.current) setAssigning(false);
        }
    };
    // 只在首次进入创作时带入素材，用户移除后不再自动补回。
    const handoffRef = useRef(false);
    useEffect(() => {
        if (!active || productStudio?.works || directoryLoading || receivingFrame || handoffRef.current) return;
        const requestedTool = searchParams.get("tool");
        if (requestedTool && tools.some((item) => item.id === requestedTool) && tool?.id !== requestedTool) return;
        const fromLink = searchParams.get("ref")?.trim();
        const resourceId = fromLink || productStudio?.primaryResourceId;
        if (!resourceId || !referenceLimitFor("image")) return;
        handoffRef.current = true;
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(resourceId) || referencesRef.current.length) return;
        void assignProductImage({ resourceId, label: "商品图", group: "商品" }, kind === "video" ? "first_frame" : "reference");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active, productStudio?.works, productStudio?.primaryResourceId, directoryLoading, receivingFrame, referenceLimitFor, kind, searchParams, tool, tools]);
    const restoreQuick = () => {
        const saved = quickDraft.current;
        if (!saved || !active || receivingFrame || restoring || busy) return;
        composerEpoch.current += 1;
        quickDraft.current = null;
        setQuickSaved(false);
        setAssigning(false);
        setLoadedShot(undefined);
        referencesRef.current.forEach(revokeReferencePreview);
        setReferences(saved.references);
        setTool(saved.tool);
        setPreset(saved.preset);
        setPresetPending(null);
        setTemplateMode(saved.templateMode);
        setTemplateValues(saved.templateValues);
        setRestoredTemplateVersion(saved.restoredTemplateVersion);
        setTemplateRefreshRequired(saved.templateRefreshRequired);
        templateCarry.current = saved.carry;
        setPrompt(saved.freePrompt);
        setSearchParams(saved.searchParams);
        setCount(saved.count);
        setRatio(saved.ratio);
        setVideoQuality(saved.videoQuality);
        setSeconds(saved.seconds);
        rememberVideoSettings({ ratio: saved.ratio, seconds: saved.seconds, videoQuality: saved.videoQuality });
        if (models.includes(saved.selectedModel) && selectedModel !== saved.selectedModel) {
            updateConfig("videoModel", saved.selectedModel);
            updateConfig("model", saved.selectedModel);
        }
        if (saved.audio !== config.videoGenerateAudio) updateConfig("videoGenerateAudio", saved.audio);
        if (saved.watermark !== config.videoWatermark) updateConfig("videoWatermark", saved.watermark);
        productStudio?.onViewChange(false);
    };
    const resetComposer = (announce = true) => {
        composerEpoch.current += 1;
        setAssigning(false);
        setRestorePending(undefined);
        setRestoring(false);
        setLoadedShot(undefined);
        if (!announce) {
            quickDraft.current?.references.forEach(revokeReferencePreview);
            quickDraft.current = null;
            setQuickSaved(false);
        }
        if (announce && receivingFrame) setConsumedFirstFrame(firstFrameRequest!.id);
        referencesRef.current.forEach(revokeReferencePreview);
        setReferences([]);
        setUploadSlotKey(undefined);
        setAssetPicker(null);
        setTool(null);
        setPreset(null);
        setPresetPending(null);
        setTemplateMode("free");
        setTemplateValues({});
        setRestoredTemplateVersion(null);
        setTemplateRefreshRequired(false);
        templateCarry.current = { fields: [], values: {} };
        setPrompt("");
        setCount(1);
        if (kind === "image") rememberImageSettings({ count: "1" });
        setRatio(kind === "image" ? imageProfile?.size.default || "1:1" : videoProfile?.defaultRatio || "16:9");
        setQuality(imageProfile?.quality.default || "auto");
        setImageResolution(imageProfile?.resolution.default || "auto");
        setSeconds(String(videoProfile?.duration.default || 6));
        setVideoQuality((videoProfile?.defaultResolution || "720p").replace(/p$/i, ""));
        const params = new URLSearchParams(searchParams);
        params.delete("tool");
        params.delete("preset");
        setSearchParams(params);
        if (announce) message.success("创作面板已重置，作品不受影响");
    };

    const composerProject = useRef(ecommerceProjectId);
    useEffect(() => {
        if (composerProject.current === ecommerceProjectId) return;
        composerProject.current = ecommerceProjectId;
        resetComposer(false);
        // 批次保留冻结的原商品身份和回执，只清空新商品的编辑参数。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ecommerceProjectId]);

    useEffect(() => {
        if (!receivingFrame || directoryProject !== ecommerceProjectId || !firstFrameRequest || directoryLoading) return;
        const { id, resourceId, shot } = firstFrameRequest;
        if (shot && (!settingsReady || references.some((item) => item.uploading))) return;
        let current = true;
        const ownerEpoch = composerEpoch.current;
        const valid = () => current && currentEcommerceProject.current === ecommerceProjectId && composerEpoch.current === ownerEpoch;
        const receive = async () => {
            const previewUrl = resourceId ? await resolveWorkbenchResourceURL(resourceId) : undefined;
            if (!valid()) return;
            setConsumedFirstFrame(id);
            if (resourceId && !previewUrl) {
                message.warning(shot ? "首帧无法读取，未载入这个镜头，请重新选择素材" : "商品图暂时无法读取，原首帧已保留");
                return;
            }
            if (shot) {
                // 整个镜头一起交接，避免新文案套用上一镜的模板、首尾帧或附加素材。
                if (resourceId && !referenceLimitFor("image")) {
                    message.warning("当前模型不支持商品图，换用支持图片的模型后再载入镜头");
                    return;
                }
                composerEpoch.current += 1;
                setAssigning(false);
                setRestoring(false);
                // 只保留进入分镜前的自由创作，连续载入不同镜头时复用这份快照。
                if (productStudio && !quickDraft.current) {
                    quickDraft.current = captureQuick.current();
                    setQuickSaved(true);
                    setReferences([]);
                } else clearReferences();
                setLoadedShot(shot);
                chooseTool(null);
                setAssetPicker(null);
                setPrompt(productStudio && kind === "video" ? removeCommerceSkill(shot.prompt) : shot.prompt);
                setCount(1);
                if (resourceId && previewUrl) {
                    setReferences([{ id: createClientUUID(), kind: "image", name: "商品图", resourceId, previewUrl, progress: 100, uploading: false, role: "first_frame" }]);
                }
                if (videoProfile && videoProfile.durationSupported !== false && videoDurationAllowed(videoProfile, shot.seconds)) {
                    setSeconds(String(shot.seconds));
                    message.success("已载入镜头，请核对后生成");
                } else {
                    message.warning(`已载入镜头，模型不支持指定 ${shot.seconds} 秒，沿用当前视频时长`);
                }
                return;
            }
            if (resourceId && previewUrl) applyProductImage(resourceId, "商品图", previewUrl, "first_frame");
        };
        void receive();
        const studioSpecSummary = (() => {
            if (kind === "image" && imageProfile) {
                const parts: string[] = [];
                if (imageProfile.size.parameter !== "none") parts.push(ratio === "auto" ? "自动比例" : ratio);
                if (imageProfile.resolution.supported) parts.push(imageResolution.toLowerCase() === "auto" ? "自动" : imageResolution.toUpperCase());
                else if (imageProfile.quality.supported) parts.push(imageQualityLabel(quality));
                parts.push(`${requestedCount} 张`);
                return parts.join(" · ");
            }
            if (videoProfile) {
                const parts: string[] = [];
                if (videoProfile.ratios.length) parts.push(ratio === "adaptive" ? "自适应" : ratio);
                if (videoProfile.durationSupported !== false && durationOptions.length) parts.push(`${seconds} 秒`);
                if (videoProfile.resolutions.length) parts.push(/p$/i.test(videoQuality) ? videoQuality : `${videoQuality}p`);
                if (videoProfile.generateAudio.supported && !loadedShot?.independentVoice && config.videoGenerateAudio === "true") parts.push("含音频");
                parts.push(`${requestedCount} 条`);
                return parts.join(" · ");
            }
            return `${requestedCount} ${unit}`;
        })();

        return () => {
            current = false;
        };
        // 一个交接请求只消费一次，编辑参数和参考变化不能重新插入。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [receivingFrame, directoryLoading, directoryProject, ecommerceProjectId, firstFrameRequest, settingsReady, selectedModel, references.some((item) => item.uploading)]);

    const composerElement = useRef<HTMLElement>(null);
    useEffect(() => {
        if (!consumedFirstFrame || firstFrameRequest?.id !== consumedFirstFrame || !firstFrameRequest.resourceId) return;
        const frame = referencesRef.current.find((item) => item.role === "first_frame" && item.resourceId === firstFrameRequest.resourceId);
        if (!frame) return;
        const images = composerElement.current?.querySelectorAll<HTMLImageElement>(".wb-ref img");
        Array.from(images ?? [])
            .find((image) => image.getAttribute("src") === frame.previewUrl)
            ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [consumedFirstFrame, firstFrameRequest]);
    useEffect(() => {
        if (!active || productStudio?.works) {
            setSpecPopoverOpen(false);
        }
        if (!active) {
            setLibraryOpen(false);
            setViewer(null);
            setAssetPicker(null);
            setPresetPending(null);
            setRestorePending(undefined);
        }
    }, [active, productStudio?.works]);

    // ---------- 提交 ----------
    const settingsError = mediaSettingIssues(composerConfig, kind, selectedModel)
        .map((item) => item.message)
        .join("；");
    const currentTemplateTool = tool ? tools.find((item) => item.id === tool.id) : null;
    const currentTemplatePreset = currentTemplateTool?.presets.find((item) => item.id === preset?.id);
    const templateVersionChanged = Boolean(
        restoredTemplateVersion && (!currentTemplateTool || !currentTemplatePreset || currentTemplateTool.version !== restoredTemplateVersion.toolVersion || currentTemplatePreset.version !== restoredTemplateVersion.presetVersion),
    );
    const staleTemplate = templateRefreshRequired || templateVersionChanged;
    const quoteFailed = productPricing && !!selectedModel && !settingsError && estimate.tone === "unavailable";
    const disabledReason =
        receivingFrame || assigning || restoring
            ? `正在载入商品${kindLabel}素材`
            : staleTemplate
              ? "模板已更新或停用，请选择当前模板后再提交"
              : settingsError
                ? settingsError
                : !selectedModel
                  ? `先选择${kindLabel}模型`
                  : missingInput
                    ? `请上传“${missingInput.name || "必填素材"}”`
                    : references.some((reference) => reference.uploading)
                      ? "素材上传中，请稍候"
                      : references.some((reference) => reference.error)
                        ? "请移除上传失败的素材"
                        : templateActive && templateResult.issues.length
                          ? templateResult.issues[0]
                          : promptRequired && !prompt.trim()
                            ? "请填写画面描述"
                            : productPricing && estimate.tone === "loading"
                              ? `正在计算${kindLabel}积分`
                              : quoteFailed
                                ? `请重新获取${kindLabel}报价`
                                : undefined;

    const buildBatchRequest = (shot?: ProductShotRequest, forSeries = false): BatchRequest | string => {
        if (!shot && staleTemplate) return "模板已更新或停用，请选择当前模板后再提交";
        if (!shot && settingsError) return settingsError;
        if (!shot && templateActive && templateResult.issues.length) return templateResult.issues[0];
        const submittedPrompt = shot ? shot.prompt.trim() : templateActive ? prompt.trim() : normalizeCanvasNodeMentionTokens(prompt.trim(), promptReferences);
        if ((shot || (!forSeries && promptRequired)) && !submittedPrompt) return "请填写画面描述";
        if (!selectedModel || !models.includes(selectedModel)) return `请选择可用的${kindLabel}模型`;
        if (!isAiConfigReady(config, selectedModel)) return "当前模型配置不完整，请先完成模型设置";
        if (!forSeries && submittedPrompt.length > promptMaxChars) return "描述超过当前模型支持的长度";
        // 分镜是独立请求，不能带入创作区未提交的模板、首尾帧或参考视频。
        const requestTool = shot ? null : tool;
        const readyReferences: WorkbenchReference[] = !shot
            ? references
            : shot.resourceId
              ? [{ id: createClientUUID(), kind: "image", name: "镜头首帧", resourceId: shot.resourceId, previewUrl: "", progress: 100, uploading: false, role: "first_frame" }]
              : [];
        const missing = missingWorkbenchInput(requestTool, readyReferences);
        if (missing) return `请上传“${missing.name || "必填素材"}”`;
        if (readyReferences.some((reference) => reference.uploading || reference.error || !reference.resourceId)) return "请等待素材上传完成，或移除上传失败的素材";
        const binding = !forSeries ? videoBinding : undefined;
        if (binding && productStudio?.videoReview) {
            const { draft, plan: sourcePlan } = productStudio.videoReview;
            const images = new Set(readyReferences.filter((ref) => ref.kind === "image").map((ref) => ref.resourceId));
            if (draft.skus.some((sku) => sku.id !== binding.skuId && sku.resourceId && images.has(sku.resourceId)) || sourcePlan?.images.some((item) => item.skuId && item.skuId !== binding.skuId && item.resourceId && images.has(item.resourceId))) {
                return "参考图与所选 SKU 不符，请核对款式或更换参考图";
            }
        }
        const requestConfig =
            shot && videoProfile
                ? creationVideoConfig(shot.independentVoice && videoProfile.generateAudio.supported ? { ...config, videoGenerateAudio: "false" } : config, selectedModel, { ...workbenchShotSettings(videoProfile, shot, ratio), videoQuality })
                : composerConfig;
        const logicalModelId = logicalModelIDForConfig({ ...requestConfig, model: selectedModel });
        const channel = resolveModelChannel(config, selectedModel);
        const imageRequest =
            kind === "image" && imageProfile
                ? normalizeImageValue(
                      imageProfile,
                      { size: ratio, quality, imageResolution, imageParameters: config.imageParameters, count: "1", transparentBackground: config.transparentBackground },
                      resolveModelRequestConfig(config, selectedModel).interfaceType,
                  )
                : null;
        const videoRequest =
            kind === "video" && videoProfile
                ? normalizeVideoValue(videoProfile, { seconds: requestConfig.videoSeconds, ratio: requestConfig.size, resolution: requestConfig.vquality }, resolveModelRequestConfig(config, selectedModel).interfaceType)
                : null;
        const parameters: Record<string, unknown> = imageRequest
            ? {
                  ...(imageProfile?.size.parameter !== "none" ? { size: imageRequest.size } : {}),
                  ...(imageRequest.quality && !["auto", "any"].includes(imageRequest.quality.toLowerCase()) ? { quality: imageRequest.quality } : {}),
                  ...(imageRequest.imageResolution && !["auto", "any"].includes(imageRequest.imageResolution.toLowerCase()) ? { imageResolution: imageRequest.imageResolution } : {}),
              }
            : {
                  ...(videoProfile?.durationSupported !== false ? { seconds: Number(videoRequest?.seconds || seconds) } : {}),
                  ...(videoProfile?.ratios.length ? { ratio: videoRequest?.ratio || ratio } : {}),
                  ...(videoProfile?.resolutions.length ? { resolution: videoRequest?.resolution || videoQuality } : {}),
                  ...(videoProfile?.generateAudio.supported ? { generateAudio: requestConfig.videoGenerateAudio === "true" } : {}),
                  ...(videoProfile?.watermark.supported ? { watermark: requestConfig.videoWatermark === "true" } : {}),
              };
        const generationConfig = {
            ...requestConfig,
            model: selectedModel,
            ...(imageRequest ? { imageModel: selectedModel, size: imageRequest.size, quality: imageRequest.quality, imageResolution: imageRequest.imageResolution } : {}),
            ...(videoRequest ? { videoModel: selectedModel, size: videoRequest.ratio, videoSeconds: videoRequest.seconds, vquality: videoRequest.resolution.replace(/p$/i, "") } : {}),
        };
        return {
            kind,
            ...(ecommerceProjectId ? { ecommerceProjectId } : {}),
            ...(binding ? { ecommerceVideoBinding: binding } : {}),
            route: logicalModelId || channel?.scope === "system" ? "workbench" : "tasks",
            prompt: submittedPrompt,
            model: modelOptionName(selectedModel),
            ...(logicalModelId ? { logicalModelId } : channel?.id ? { channelId: channel.id } : {}),
            ...(requestTool ? { toolId: requestTool.id } : {}),
            ...(requestTool && preset ? { presetId: preset.id } : {}),
            ...(requestTool && preset?.fields?.length ? { templateMode, templateValues: { ...templateValues }, toolVersion: requestTool.version, presetVersion: preset.version } : {}),
            parameters,
            references: readyReferences,
            generationConfig,
            ...(kind === "video" ? { videoOperation: workbenchVideoOperation(readyReferences) } : {}),
        };
    };

    const createBatchTask = async (request: BatchRequest, batchPlan: number[], index: number, batchId: string, beforeSubmit?: () => void) => {
        const verifyTarget = () => {
            beforeSubmit?.();
            if (request.kind !== "video" || !request.ecommerceProjectId) return;
            const original = request.ecommerceVideoBinding;
            const current = currentBinding.current;
            if (currentEcommerceProject.current !== request.ecommerceProjectId || original?.roundId !== current?.roundId || original?.skuId !== current?.skuId || original?.projectRevision !== current?.projectRevision) {
                throw new Error("商品、轮次或目标 SKU 已更新，请重新核对后提交");
            }
        };
        verifyTarget();
        const batch = { id: batchId, index, count: batchPlan.length };
        const outputs = batchPlan[index] || 1;
        const parameters = request.kind === "image" ? { ...request.parameters, count: outputs } : request.parameters;
        const referenceSnapshot = request.references.map((reference) => ({ resourceId: reference.resourceId!, kind: reference.kind, role: reference.role, ...(reference.slotKey ? { slotKey: reference.slotKey } : {}) }));
        if (request.route === "workbench") {
            const created = await createWorkbenchTask({
                kind: request.kind,
                ...(request.ecommerceProjectId ? { ecommerceProjectId: request.ecommerceProjectId } : {}),
                ...(request.ecommerceVideoBinding ? { ecommerceVideoBinding: request.ecommerceVideoBinding } : {}),
                ...(request.toolId ? { toolId: request.toolId } : {}),
                ...(request.presetId ? { presetId: request.presetId } : {}),
                ...(request.templateMode ? { templateMode: request.templateMode, templateValues: request.templateValues, toolVersion: request.toolVersion, presetVersion: request.presetVersion } : {}),
                prompt: request.prompt,
                model: request.model,
                ...(request.logicalModelId ? { logicalModelId: request.logicalModelId } : { channelId: request.channelId }),
                parameters,
                references: referenceSnapshot,
                batch,
            });
            return receiptTask(created as Partial<GenerationTask> & { id: string }, request, batch);
        }
        const mediaReference = (reference: WorkbenchReference, type: string) => ({
            id: reference.id,
            name: reference.name,
            type,
            storageKey: resourceStorageKey(reference.resourceId!),
            role: reference.role,
            ...(reference.slotKey ? { slotKey: reference.slotKey } : {}),
        });
        const taskInput = await prepareBackendGenerationTask({
            mode: request.kind,
            prompt: request.prompt,
            config: request.kind === "image" ? { ...request.generationConfig, count: String(outputs) } : request.generationConfig,
            referenceImages: request.references.filter((reference) => reference.kind === "image").map((reference) => ({ ...mediaReference(reference, "image/*"), dataUrl: "" })),
            referenceVideos: request.references.filter((reference) => reference.kind === "video").map((reference) => ({ ...mediaReference(reference, "video/*"), url: "" })),
            referenceAudios: request.references.filter((reference) => reference.kind === "audio").map((reference) => ({ ...mediaReference(reference, "audio/*"), url: "" })),
            metadata: {
                source: "workbench",
                ...(request.ecommerceProjectId ? { ecommerceProjectId: request.ecommerceProjectId } : {}),
                ...(request.ecommerceVideoBinding ? { ecommerceVideoBinding: request.ecommerceVideoBinding } : {}),
                workbenchKind: request.kind,
                ...(request.videoOperation ? { videoEditOperation: request.videoOperation } : {}),
                ...Object.fromEntries(
                    request.references.filter((reference) => reference.role === "first_frame" || reference.role === "last_frame").map((reference) => [reference.role === "first_frame" ? "videoStartFrameNodeId" : "videoEndFrameNodeId", reference.id]),
                ),
                ...(request.toolId ? { workbenchToolId: request.toolId, workbenchToolName: tools.find((item) => item.id === request.toolId)?.name || "" } : {}),
                ...(request.presetId ? { workbenchPresetId: request.presetId } : {}),
                workbench: {
                    kind: request.kind,
                    ...(request.toolId ? { toolId: request.toolId } : {}),
                    ...(request.presetId ? { presetId: request.presetId } : {}),
                    ...(request.templateMode ? { templateMode: request.templateMode, templateValues: request.templateValues, toolVersion: request.toolVersion, presetVersion: request.presetVersion } : {}),
                    parameters,
                    references: referenceSnapshot,
                    batch,
                },
            },
        });
        verifyTarget();
        const created = await createGenerationTask({ ...taskInput, ...(request.ecommerceProjectId ? { projectId: request.ecommerceProjectId } : {}), ...(request.videoOperation ? { operation: request.videoOperation } : {}) });
        return receiptTask(created, request, batch);
    };

    const shotLock = useRef(false);
    const submitShots: ProductShotSubmit = async (shots, onCreated) => {
        if (kind !== "video" || !ecommerceProjectId || !videoProfile || !settingsReady) throw new Error("请先在视频创作中选择可用模型");
        if (busy || shotLock.current) throw new Error("已有任务正在提交，请稍候");
        if (!shots.length || new Set(shots.map((shot) => shot.shotId)).size !== shots.length) throw new Error("请重新选择要生成的镜头");
        const session = captureUserSession();
        const epoch = composerEpoch.current;
        const assertOwner = () => {
            assertCurrentUserSession(session);
            if (epoch !== composerEpoch.current || currentEcommerceProject.current !== ecommerceProjectId) throw new Error("商品或工作区已切换，已停止提交后续镜头");
        };
        shotLock.current = true;
        setBusy(true);
        let submitted = 0;
        try {
            const custom = resolveModelChannel(config, selectedModel).scope !== "system";
            const priced = creditsEnabled && !custom;
            const items = await Promise.all(
                shots.slice(0, batchLimit).map(async (shot) => {
                    const request = buildBatchRequest(shot);
                    if (typeof request === "string") throw new Error(`镜头 ${shot.ordinal}：${request}`);
                    const actual = request.generationConfig;
                    const requirements = {
                        capability: "video" as const,
                        videoOperation: request.videoOperation,
                        videoSeconds: videoProfile.durationSupported !== false ? actual.videoSeconds : undefined,
                        options: modelRequestOptions(actual, "video"),
                        input: { textCount: 1, imageCount: request.references.length, referenceImageCount: 0, videoCount: 0, audioCount: 0, characterCount: 0 },
                    };
                    const issue = mediaSettingIssues(actual, "video", selectedModel)[0]?.message || modelCompatibilityError(actual, selectedModel, requirements);
                    if (issue) throw new Error(`镜头 ${shot.ordinal}：${issue}，请在视频创作中调整模型或规格`);
                    const quoteRequest = priced && modelQuoteRequest(actual, selectedModel, "video", requirements);
                    const amount = quoteRequest ? (await quoteModel(quoteRequest, session.signal)).quote?.amountMicrocredits : undefined;
                    if (priced && (amount == null || !Number.isSafeInteger(amount) || amount < 0)) throw new Error(`镜头 ${shot.ordinal} 暂时无法报价，请稍后重试`);
                    return { shot: { ...shot, seconds: Number(actual.videoSeconds), ratio: actual.size }, plannedSeconds: shot.seconds, request, amount };
                }),
            );
            assertOwner();
            const total = items.reduce((sum, item) => sum + (item.amount ?? 0), 0);
            const selectedSku = videoBinding && productStudio?.videoReview?.draft.skus.find((sku) => sku.id === videoBinding.skuId);
            const confirmed = await modal.confirm({
                title: `生成 ${items.length} 个独立镜头？`,
                content: (
                    <div className="space-y-2">
                        <p>
                            {modelSelectionLabel(config, selectedModel)} · {String(items[0].request.parameters.resolution || "默认画质")}
                        </p>
                        {selectedSku && <p>目标 SKU · {[selectedSku.name, selectedSku.color, selectedSku.spec].filter(Boolean).join(" · ")}</p>}
                        {items.map(({ shot, plannedSeconds, amount }) => (
                            <div key={shot.shotId} className="flex flex-wrap justify-between gap-1">
                                <span>
                                    镜头 {shot.ordinal} · {shot.ratio || "默认画幅"} · {plannedSeconds !== shot.seconds ? `${plannedSeconds} 秒 → ` : ""}
                                    {shot.seconds} 秒{shot.independentVoice ? (videoProfile.generateAudio.supported ? " · 视频原生音频关闭" : " · 模型未提供音频开关，原声可能保留") : ""}
                                </span>
                                {amount != null && <span>{formatCredits(amount)} 积分</span>}
                            </div>
                        ))}
                        {shots.length > items.length && (
                            <p>
                                本次按批量上限提交前 {items.length} 镜，其余 {shots.length - items.length} 镜可稍后继续生成。
                            </p>
                        )}
                        <strong>{priced ? `预计共 ${formatCredits(total)} 积分` : custom ? "自定义渠道费用由供应商收取" : "当前未启用积分计费"}</strong>
                    </div>
                ),
                okText: "确认生成",
                cancelText: "返回编辑",
            });
            if (confirmed !== true) return;
            // 独立批次让重试和历史回填只使用本镜头的提示、首帧及规格。
            for (const { shot, request } of items) {
                assertOwner();
                const task = await createBatchTask(request, [1], 0, createClientUUID(), assertOwner);
                submitted++;
                onCreated(shot, task);
            }
            message.success(`已提交 ${submitted} 个镜头，可在分镜中查看进度`);
        } catch (error) {
            if (submitted) throw new Error(`已提交 ${submitted} 个镜头，后续提交已停止。\n${errorMessage(error, "请检查任务状态后继续")}`);
            throw error;
        } finally {
            shotLock.current = false;
            setBusy(false);
            if (submitted) pollKickRef.current();
        }
    };
    useImperativeHandle(productStudio?.shotSubmitRef, () => submitShots);

    const seriesProjectId = kind === "video" && productStudio ? ecommerceProjectId : undefined;
    const assertSeriesProject = () => {
        const { features } = useUserStore.getState();
        if (!seriesProjectId || currentEcommerceProject.current !== seriesProjectId || !features.ecommerceEnabled || !features.ecommerceVideoEnabled) {
            throw new Error("当前商品已切换或商品视频不可用，请重新打开");
        }
        return seriesProjectId;
    };
    const notifySeriesWatermark = (model: string, requested: unknown) => {
        const policy = modelCapabilityConfigFor(config, model).video?.watermark;
        if (policy?.supported && typeof requested === "boolean" && requested !== policy.default) {
            message.warning(`长视频按渠道默认设置${policy.default ? "添加" : "不添加"}水印，单段水印开关仅用于普通生成。`);
        }
    };
    const prepareSeries = (shots?: ProductShotRequest[]) => {
        const projectId = assertSeriesProject();
        if (!videoProfile || !settingsReady || busy || shotLock.current) throw new Error("请等待视频模型配置和当前提交完成");
        if (!shots && (receivingFrame || assigning || restoring || directoryLoading)) throw new Error("正在载入商品素材，请稍候");
        if (shots && (!shots.length || new Set(shots.map((shot) => shot.shotId)).size !== shots.length)) throw new Error("请重新选择要生成的镜头");
        const requests = (shots || [undefined]).map((shot) => {
            const request = buildBatchRequest(shot, true);
            if (typeof request === "string") throw new Error(shot ? `镜头 ${shot.ordinal} · ${request}` : request);
            return request;
        });
        const seed = workbenchSeriesSeed(projectId, selectedModel, productStudio?.seriesPrefix, requests, shots);
        notifySeriesWatermark(selectedModel, requests[0].parameters.watermark);
        return seed;
    };
    useImperativeHandle(productStudio?.seriesSeedRef, () => (shots: ProductShotRequest[]) => prepareSeries(shots));
    const openSeries = async () => {
        const session = captureUserSession();
        const epoch = composerEpoch.current;
        const seed = await withSeriesAudioDuration(prepareSeries());
        assertCurrentUserSession(session);
        assertSeriesProject();
        if (epoch !== composerEpoch.current) throw new Error("创作内容已切换，请重新打开长视频");
        return seed;
    };

    const runBatchSubmission = async (batchId: string, indices: number[]) => {
        const ownerEpoch = composerEpoch.current;
        const ownerProject = currentEcommerceProject.current;
        setBusy(true);
        updateLocalBatch(batchId, (batch) => ({ ...batch, submitting: true, error: undefined, states: batch.states.map((state, index) => (indices.includes(index) ? "pending" : state)) }));
        let created = 0;
        let failure = "";
        try {
            for (let position = 0; position < indices.length; position += 1) {
                const index = indices[position];
                const local = localBatchesRef.current.find((batch) => batch.id === batchId);
                if (!local) return;
                updateLocalBatch(batchId, (batch) => ({ ...batch, states: batch.states.map((state, itemIndex) => (itemIndex === index ? "submitting" : state)) }));
                try {
                    const task = await createBatchTask(local.request, local.plan, index, batchId);
                    created += 1;
                    updateLocalBatch(batchId, (batch) => ({ ...batch, states: batch.states.map((state, itemIndex) => (itemIndex === index ? "created" : state)), receipts: { ...batch.receipts, [index]: task } }));
                } catch (error) {
                    // 一个任务失败（并发上限、积分不足、参数被拒）时后面的大概率同样失败：停下来，交给用户决定是否继续提交。
                    failure = errorMessage(error, "任务提交失败");
                    const remaining = new Set(indices.slice(position));
                    updateLocalBatch(batchId, (batch) => ({ ...batch, error: failure, states: batch.states.map((state, itemIndex) => (remaining.has(itemIndex) ? "failed" : state)) }));
                    const selected = selectedTemplateRef.current;
                    if (
                        local.request.templateMode &&
                        error instanceof ApiError &&
                        (error.code === 409 || error.status === 409 || error.reason === "conflict") &&
                        ownerEpoch === composerEpoch.current &&
                        ownerProject === currentEcommerceProject.current &&
                        selected.toolId === local.request.toolId &&
                        selected.presetId === local.request.presetId &&
                        selected.toolVersion === local.request.toolVersion &&
                        selected.presetVersion === local.request.presetVersion
                    ) {
                        setRestoredTemplateVersion({ toolVersion: local.request.toolVersion, presetVersion: local.request.presetVersion });
                        setTemplateRefreshRequired(true);
                        loadDirectory();
                    }
                    break;
                }
            }
        } finally {
            updateLocalBatch(batchId, (batch) => ({ ...batch, submitting: false }));
            setBusy(false);
            pollKickRef.current();
        }
        const unit = kind === "image" ? "批" : "条";
        if (created && !failure) message.success(created > 1 ? `已提交 ${created} 个任务，正在生成` : "已提交，正在生成");
        else if (created) message.warning(`已提交 ${created} 个任务，其余未提交：${failure}`);
        else if (failure) message.error(indices.length > 1 ? `这${unit}没有提交成功：${failure}` : failure);
    };

    const submit = async () => {
        if (busy || receivingFrame || (productStudio && (!active || productStudio.works || disabledReason))) return;
        const request = buildBatchRequest();
        if (typeof request === "string") {
            message.warning(request);
            return;
        }
        const batchPlan = planWorkbenchBatch(kind, requestedCount, maxOutputsPerTask);
        const parameters = kind === "image" ? { ...request.parameters, count: requestedCount } : request.parameters;
        const local: LocalBatch = {
            id: createClientUUID(),
            createdAt: new Date().toISOString(),
            prompt: request.prompt,
            ...(tool ? { toolName: tool.name } : {}),
            modelLabel: modelSelectionLabel(config, selectedModel),
            parameters,
            ...(aspectRatioOf(kind === "image" ? request.parameters.size : request.parameters.ratio) ? { ratio: aspectRatioOf(kind === "image" ? request.parameters.size : request.parameters.ratio) } : {}),
            plan: batchPlan,
            states: batchPlan.map(() => "pending"),
            receipts: {},
            submitting: true,
            request,
        };
        setLocalBatches((current) => [local, ...current]);
        setFilter("all");
        setQuery("");
        productStudio?.onViewChange(true);
        await runBatchSubmission(
            local.id,
            batchPlan.map((_, index) => index),
        );
    };

    // ---------- 作品操作 ----------
    const markTaskBusy = (id: string, value: boolean) =>
        setBusyTaskIds((current) => {
            const next = new Set(current);
            if (value) next.add(id);
            else next.delete(id);
            return next;
        });

    const applyTaskUpdate = (next: GenerationTask) => {
        setTasks((current) => current.map((item) => (item.id === next.id ? mergeTaskUpdate(item, next) : item)));
        setLocalBatches((current) =>
            current.map((batch) => {
                const entry = Object.entries(batch.receipts).find(([, receipt]) => receipt.id === next.id);
                return entry ? { ...batch, receipts: { ...batch.receipts, [entry[0]]: mergeTaskUpdate(entry[1], next) } } : batch;
            }),
        );
    };

    const cancelTask = async (task: GenerationTask, notify = true) => {
        markTaskBusy(task.id, true);
        try {
            applyTaskUpdate(await cancelGenerationTask(task.id));
            if (notify) message.success("任务已取消");
        } catch (error) {
            message.error(errorMessage(error, "取消任务失败"));
        } finally {
            markTaskBusy(task.id, false);
        }
    };

    const retryTask = async (task: GenerationTask, notify = true) => {
        markTaskBusy(task.id, true);
        try {
            applyTaskUpdate(await retryGenerationTask(task.id));
            if (notify) message.success("已重新提交");
            pollKickRef.current();
            return true;
        } catch (error) {
            message.error(errorMessage(error, "重新生成失败"));
            return false;
        } finally {
            markTaskBusy(task.id, false);
        }
    };

    const restoreBatch = async (batch: GalleryBatch, sourceTask?: GenerationTask) => {
        const ownerProject = ecommerceProjectId;
        const ownerEpoch = composerEpoch.current;
        const first = sourceTask || batch.tasks[0];
        if (!first) return;
        let detail = details[first.id];
        if (!detail?.inputJson) {
            try {
                detail = await queryGenerationTask(first.id);
                if (currentEcommerceProject.current !== ownerProject || composerEpoch.current !== ownerEpoch) return;
                setDetails((current) => ({ ...current, [first.id]: detail! }));
            } catch (error) {
                message.error(errorMessage(error, "参数读取失败"));
                return;
            }
        }
        const snapshot = workbenchTaskSnapshot(detail);
        if (!snapshot || snapshot.kind !== kind) {
            message.warning("这组作品没有可复用的参数");
            return;
        }
        const restoredReferences = await Promise.all(
            snapshot.references.map(async (reference, index): Promise<WorkbenchReference> => ({
                id: createClientUUID(),
                name: `${mediaLabel(reference.kind)} ${index + 1}`,
                kind: reference.kind,
                resourceId: reference.resourceId,
                previewUrl: (await resolveWorkbenchResourceURL(reference.resourceId, reference.kind === "image" ? "thumbnail" : "original")) || "",
                progress: 100,
                uploading: false,
                role: reference.role || "reference",
                ...(reference.slotKey ? { slotKey: reference.slotKey } : {}),
            })),
        );
        if (currentEcommerceProject.current !== ownerProject || composerEpoch.current !== ownerEpoch) return;
        if (productStudio && restoredReferences.some((reference) => !reference.previewUrl)) {
            message.warning("部分历史素材不可用，未覆盖当前创作");
            return;
        }
        const restoredTool = snapshot.toolId ? tools.find((item) => item.id === snapshot.toolId) || null : null;
        const restoredPreset = restoredTool && snapshot.presetId ? restoredTool.presets.find((item) => item.id === snapshot.presetId) || null : null;
        const parameters = snapshot.parameters;
        if (kind === "image") {
            const restoredRatio = typeof parameters.size === "string" ? parameters.size : ratio;
            const restoredQuality = typeof parameters.quality === "string" ? parameters.quality : quality;
            const restoredResolution = typeof parameters.imageResolution === "string" ? parameters.imageResolution : imageResolution;
            setRatio(restoredRatio);
            setQuality(restoredQuality);
            setImageResolution(restoredResolution);
            rememberImageSettings({ ratio: restoredRatio, quality: restoredQuality, imageResolution: restoredResolution });
        } else {
            const restoredSeconds = parameters.seconds != null ? String(parameters.seconds) : seconds;
            const restoredRatio = typeof parameters.ratio === "string" ? parameters.ratio : ratio;
            const restoredQuality = typeof parameters.resolution === "string" ? parameters.resolution.replace(/p$/i, "") : videoQuality;
            setSeconds(restoredSeconds);
            setRatio(restoredRatio);
            setVideoQuality(restoredQuality);
            rememberVideoSettings({ seconds: restoredSeconds, ratio: restoredRatio, videoQuality: restoredQuality });
            if (typeof parameters.generateAudio === "boolean") updateConfig("videoGenerateAudio", String(parameters.generateAudio));
            if (typeof parameters.watermark === "boolean") updateConfig("videoWatermark", String(parameters.watermark));
        }
        const total = Math.max(1, batch.counts.total || batch.tasks.length);
        changeCount(Math.min(batchLimit, total));
        const restoredModel = first.model ? models.find((item) => item === first.model || modelOptionName(item) === first.model) : undefined;
        if (restoredModel) {
            updateConfig(kind === "image" ? "imageModel" : "videoModel", restoredModel);
            updateConfig("model", restoredModel);
        }
        setTool(restoredTool);
        const templateSnapshot =
            snapshot.templateFields?.length && snapshot.templatePrompt !== undefined && snapshot.presetId
                ? ({
                      id: snapshot.presetId,
                      name: snapshot.presetName || restoredPreset?.name || "历史模板",
                      summary: restoredPreset?.summary,
                      promptTemplate: snapshot.templatePrompt,
                      fields: snapshot.templateFields,
                      version: snapshot.presetVersion,
                  } satisfies WorkbenchPromptPreset)
                : null;
        setPreset(templateSnapshot || restoredPreset);
        setTemplateMode(templateSnapshot ? snapshot.templateMode || "template" : "free");
        setTemplateValues(snapshot.templateValues || {});
        setRestoredTemplateVersion(templateSnapshot ? { toolVersion: snapshot.toolVersion, presetVersion: snapshot.presetVersion } : null);
        setTemplateRefreshRequired(false);
        templateCarry.current = { fields: [], values: {} };
        setPresetPending(null);
        const restoredPrompt = snapshot.renderedPrompt || detail.prompt || first.prompt || "";
        setPrompt(productStudio && kind === "video" ? removeCommerceSkill(restoredPrompt) : restoredPrompt);
        setUploadSlotKey(undefined);
        referencesRef.current.forEach(revokeReferencePreview);
        setReferences(restoredReferences);
        const params = new URLSearchParams(searchParams);
        if (restoredTool) params.set("tool", restoredTool.id);
        else params.delete("tool");
        if (restoredPreset) params.set("preset", restoredPreset.id);
        else params.delete("preset");
        setSearchParams(params);
        setViewer(null);
        setLoadedShot(undefined);
        productStudio?.onRestoreVideoBinding?.(detail.projectId === ownerProject ? detail.clientContext?.ecommerceVideoBinding || first.clientContext?.ecommerceVideoBinding : undefined);
        productStudio?.onViewChange(false);
        message.success("参数已载入创作面板，确认后点击生成");
    };

    const requestRestore = (batch: GalleryBatch, task?: GenerationTask) => {
        if (!productStudio) return void restoreBatch(batch, task);
        if (restoring || busy) return;
        setRestorePending({ batch, task });
    };

    const downloadOutputs = async (items: Array<{ output: WorkbenchOutput; ordinal: number }>, baseName: string) => {
        const now = new Date();
        const resolved = await Promise.allSettled(
            items.map(({ output, ordinal }) => {
                const fileName = workbenchDownloadName(output, baseName, ordinal, now);
                return resolveBrowserMediaDownloadHref({ fileName, ...(output.resourceId ? { storageKey: resourceStorageKey(output.resourceId) } : { url: output.url }) }).then((href) => ({ href, fileName }));
            }),
        );
        let started = 0;
        const failures: string[] = [];
        for (const result of resolved) {
            if (result.status === "rejected") {
                failures.push(errorMessage(result.reason, "下载失败"));
                continue;
            }
            if (started > 0) await new Promise((resolve) => window.setTimeout(resolve, BATCH_DOWNLOAD_INTERVAL_MS));
            startBrowserDownload(result.value.href, result.value.fileName);
            started += 1;
        }
        if (!started) message.error(`下载失败：${failures[0] || "没有可下载的作品"}`);
        else if (failures.length) message.warning(`已开始下载 ${started} 个文件，${failures.length} 个失败：${failures[0]}`);
        else if (items.length > 1) message.success(`已开始下载 ${started} 个文件`);
    };

    const useAsReference = async (output: WorkbenchOutput) => {
        if (!output.resourceId) return;
        const accepted = await addResourceReferences([{ resourceId: output.resourceId, kind: "image", name: "生成结果" }]);
        if (accepted.length) {
            message.success("已加入商品素材，可继续调整描述再生成");
            productStudio?.onViewChange(false);
            setViewer(null);
        }
    };

    const onMakeVideo = kind === "image" ? productStudio?.onMakeVideo : undefined;
    const canRemake = Boolean(productStudio?.onRemake);
    const canMix = kind === "video" && Boolean(productStudio?.onSoundtrack);
    const canMakeVideo = Boolean(onMakeVideo);
    const makeVideo = onMakeVideo
        ? (output: WorkbenchOutput) => {
              if (output.resourceId) onMakeVideo(output.resourceId);
          }
        : undefined;

    const copyText = async (text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            message.success("提示词已复制");
        } catch {
            message.error("复制失败，请手动选择文本复制");
        }
    };

    const handlersRef = useRef<GalleryActions | null>(null);
    handlersRef.current = {
        openOutput: (batch, output) => {
            setViewer({ batchKey: batch.key, outputKey: output.key });
            requestDetails([{ id: output.taskId, version: batch.tasks.find((task) => task.id === output.taskId)?.updatedAt }]);
        },
        download: (output, batch) => void downloadOutputs([{ output, ordinal: batch.outputs.findIndex((item) => item.key === output.key) + 1 || 1 }], batch.toolName || ""),
        useAsReference: kind === "image" ? (output) => void useAsReference(output) : undefined,
        remake: (output) => {
            if (!output.resourceId || !productStudio?.onRemake) return;
            setViewer(null);
            productStudio.onRemake(output);
        },
        soundtrack: (output) => {
            if (output.kind !== "video" || !productStudio?.onSoundtrack) return;
            setViewer(null);
            productStudio.onSoundtrack(output);
        },
        makeVideo,
        cancelTask: (task) => void cancelTask(task),
        retryTask: (task) => void retryTask(task),
        reuse: (batch) => requestRestore(batch),
        copyPrompt: (batch) => void copyText(batch.prompt),
        downloadAll: (batch) =>
            void downloadOutputs(
                batch.outputs.map((output, index) => ({ output, ordinal: index + 1 })),
                batch.toolName || "",
            ),
        cancelBatch: (batch) => {
            const active = batch.tasks.filter(isActiveWorkbenchTask);
            if (!active.length) return;
            modal.confirm({
                title: `取消这组 ${active.length} 个未完成的任务？`,
                content: "已完成的作品会保留；未完成的任务停止生成，费用按任务计费规则处理。",
                okText: "取消任务",
                cancelText: "返回",
                okButtonProps: { danger: true },
                onOk: async () => {
                    for (const task of active) await cancelTask(task, false);
                    message.success("已取消未完成的任务");
                },
            });
        },
        retryFailed: async (batch) => {
            const failed = batch.tasks.filter((task) => task.status === "failed" || task.status === "cancelled");
            let retried = 0;
            for (const task of failed) {
                if (!(await retryTask(task, false))) break;
                retried += 1;
            }
            if (retried) message.success(`已重新提交 ${retried} 个任务`);
        },
        resume: (batch) => {
            const local = localBatchesRef.current.find((item) => `batch:${item.id}` === batch.key);
            if (!local || local.submitting || busy) return;
            const indices = local.states.flatMap((state, index) => (state === "failed" || state === "pending" ? [index] : []));
            if (indices.length) void runBatchSubmission(local.id, indices);
        },
        dismiss: (batch) => setLocalBatches((current) => current.filter((item) => `batch:${item.id}` !== batch.key || item.submitting)),
        visible: (batchKey) =>
            setVisibleBatchKeys((current) => {
                if (current.has(batchKey)) return current;
                const next = new Set(current);
                next.add(batchKey);
                return next;
            }),
        measure: (batchKey, value) => setMeasuredRatios((current) => (current[batchKey] ? current : { ...current, [batchKey]: value })),
    };
    const galleryActions = useMemo<GalleryActions>(
        () => ({
            openOutput: (...args) => handlersRef.current!.openOutput(...args),
            download: (...args) => handlersRef.current!.download(...args),
            useAsReference: kind === "image" ? (...args) => handlersRef.current!.useAsReference?.(...args) : undefined,
            remake: canRemake ? (...args) => handlersRef.current!.remake?.(...args) : undefined,
            soundtrack: canMix ? (output) => handlersRef.current!.soundtrack?.(output) : undefined,
            makeVideo: canMakeVideo ? (...args) => handlersRef.current!.makeVideo?.(...args) : undefined,
            cancelTask: (...args) => handlersRef.current!.cancelTask(...args),
            retryTask: (...args) => handlersRef.current!.retryTask(...args),
            reuse: (...args) => handlersRef.current!.reuse(...args),
            copyPrompt: (...args) => handlersRef.current!.copyPrompt(...args),
            downloadAll: (...args) => handlersRef.current!.downloadAll(...args),
            cancelBatch: (...args) => handlersRef.current!.cancelBatch(...args),
            retryFailed: (...args) => handlersRef.current!.retryFailed(...args),
            resume: (...args) => handlersRef.current!.resume(...args),
            dismiss: (...args) => handlersRef.current!.dismiss(...args),
            visible: (...args) => handlersRef.current!.visible(...args),
            measure: (...args) => handlersRef.current!.measure(...args),
        }),
        [canMakeVideo, canRemake, canMix, kind],
    );

    const viewerBatch = viewer ? galleryBatches.find((batch) => batch.key === viewer.batchKey) || null : null;
    const viewerOutput = viewerBatch?.outputs.find((output) => output.key === viewer?.outputKey);
    const viewerDetail = viewerOutput ? details[viewerOutput.taskId] : undefined;
    const viewerTask = viewerBatch?.tasks.find((task) => task.id === viewerOutput?.taskId);
    const continueSeries = async (output: WorkbenchOutput) => {
        const projectId = assertSeriesProject();
        const session = captureUserSession();
        const epoch = composerEpoch.current;
        const task = await queryGenerationTask(output.taskId, { signal: session.signal });
        assertCurrentUserSession(session);
        assertSeriesProject();
        if (epoch !== composerEpoch.current) throw new Error("商品已切换，请重新打开作品");
        const seed = workbenchContinuationSeed(config, models, projectId, productStudio?.seriesPrefix, output, task);
        notifySeriesWatermark(seed.model, workbenchTaskSnapshot(task)?.parameters.watermark);
        return seed;
    };

    // ---------- 文案 ----------
    const unit = kind === "image" ? "张" : "条";
    const estimateLabel = !creditsEnabled
        ? ""
        : estimate.credits !== null
          ? `${estimate.estimated || estimate.tone !== "quote" ? "预估" : "预计"} ${estimate.credits.toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分`
          : estimate.tone === "loading"
            ? "正在计算积分"
            : estimate.tone === "usage"
              ? "按实际用量结算"
              : "报价暂不可用";
    const countHint =
        kind === "image"
            ? plan.length > 1
                ? `模型单次最多 ${maxOutputsPerTask} 张，将拆成 ${plan.length} 个任务并行生成`
                : requestedCount > 1
                  ? `一个任务一次出 ${requestedCount} 张`
                  : `最多 ${batchLimit} 张`
            : requestedCount > 1
              ? `并行提交 ${requestedCount} 个任务，每条独立生成`
              : `最多 ${batchLimit} 条`;
    const limitHint = requestedCount >= batchLimit && batchLimit < (kind === "image" ? 12 : 8) ? `账号同时最多 ${activeTaskLimit} 个任务` : "";
    const durationOptions = videoProfile
        ? (videoProfile.duration.selection === "enum"
              ? videoProfile.duration.values || []
              : Array.from({ length: Math.floor(((videoProfile.duration.max || 15) - (videoProfile.duration.min || 1)) / (videoProfile.duration.step || 1)) + 1 }, (_, index) => (videoProfile.duration.min || 1) + index * (videoProfile.duration.step || 1))
          ).map((value) => ({ value: String(value), label: `${value} 秒` }))
        : [];
    const actualDuration = videoProfile?.durationSupported === false ? "模型默认时长" : `${composerConfig.videoSeconds} 秒`;
    const shotActions = productStudio && (loadedShot || quickSaved) && (
        <div className="wb-product-shot">
            {loadedShot && (
                <>
                    <span>
                        镜头 {loadedShot.ordinal} · 计划 {loadedShot.seconds} 秒{!productStudio.works && ` · 生成 ${actualDuration}`}
                        {loadedShot.independentVoice && !productStudio.works && (videoProfile?.generateAudio.supported ? " · 视频原生音频已关闭" : " · 模型未提供音频开关，原声可能保留")}
                    </span>
                    <Button size="small" onClick={() => productStudio.onReturnShot?.(loadedShot.shotId)}>
                        回到镜头
                    </Button>
                </>
            )}
            {quickSaved && (
                <Button size="small" disabled={busy || receivingFrame || restoring} onClick={restoreQuick}>
                    恢复原创作
                </Button>
            )}
        </div>
    );
    const seriesAction =
        seriesProjectId && active && !productStudio?.works ? (
            <VideoSeriesEntry key={seriesProjectId} source="ecommerce" projectId={seriesProjectId} compact disabled={busy || !settingsReady || receivingFrame || assigning || restoring || directoryLoading} buildSeed={openSeries} />
        ) : null;
    const specControls =
        kind === "image" && imageProfile ? (
            <>
                <ImageSizePicker profile={imageProfile} size={ratio} quality={quality} imageResolution={imageResolution} declaredSizeOptions ratioHint={(value) => workbenchRatioUsage("image", value)} onChange={updateImageSettings} />
                {imageProfile.quality.supported && !imageResolutionUsesQuality(imageProfile) && imageProfile.quality.values.length > 1 ? (
                    <ChoiceChips
                        label="画质"
                        value={quality}
                        options={imageProfile.quality.values.map((value) => ({ value, label: imageQualityLabel(value) }))}
                        onChange={(value) => {
                            setQuality(value);
                            rememberImageSettings({ quality: value });
                        }}
                    />
                ) : null}
            </>
        ) : videoProfile ? (
            <>
                {videoProfile.durationSupported !== false && durationOptions.length ? (
                    <ChoiceChips
                        label={seriesProjectId ? "单段时长" : "时长"}
                        action={seriesAction}
                        value={seconds}
                        options={durationOptions}
                        onChange={(value) => {
                            setSeconds(value);
                            rememberVideoSettings({ seconds: value });
                        }}
                    />
                ) : seriesAction ? (
                    <div className="wb-field-heading">
                        <span className="wb-field-label">单段 · 模型默认时长</span>
                        {seriesAction}
                    </div>
                ) : null}
                {videoProfile.ratios.length ? (
                    <ChoiceChips
                        label="画幅"
                        value={ratio}
                        options={videoRatioOptions(videoProfile.ratios)}
                        columns={videoProfile.ratios.length <= 4 ? videoProfile.ratios.length : 3}
                        onChange={(value) => {
                            setRatio(value);
                            rememberVideoSettings({ ratio: value });
                        }}
                    />
                ) : null}
                {videoProfile.resolutions.length ? (
                    <ChoiceChips
                        label="清晰度"
                        value={videoQuality}
                        options={videoProfile.resolutions.map((value) => ({ value: value.replace(/p$/i, ""), label: value }))}
                        onChange={(value) => {
                            setVideoQuality(value);
                            rememberVideoSettings({ videoQuality: value });
                        }}
                    />
                ) : null}
                <SwitchRow
                    items={[
                        ...(videoProfile.generateAudio.supported && !loadedShot?.independentVoice
                            ? [{ key: "audio", label: "生成音频", detail: "同步生成环境音或配乐", checked: config.videoGenerateAudio === "true", onChange: (value: boolean) => updateConfig("videoGenerateAudio", String(value)) }]
                            : []),
                        ...(videoProfile.watermark.supported
                            ? [{ key: "watermark", label: "添加水印", detail: "投放素材建议关闭", checked: config.videoWatermark === "true", onChange: (value: boolean) => updateConfig("videoWatermark", String(value)) }]
                            : []),
                    ]}
                />
            </>
        ) : null;

    const studioSpecSummary = (() => {
        if (kind === "image" && imageProfile) {
            const parts: string[] = [];
            if (imageProfile.size.parameter !== "none") parts.push(ratio === "auto" ? "自动比例" : ratio);
            if (imageProfile.resolution.supported) parts.push(imageResolution.toLowerCase() === "auto" ? "自动" : imageResolution.toUpperCase());
            else if (imageProfile.quality.supported) parts.push(imageQualityLabel(quality));
            parts.push(`${requestedCount} 张`);
            return parts.join(" · ");
        }
        if (videoProfile) {
            const parts: string[] = [];
            if (videoProfile.ratios.length) parts.push(ratio === "adaptive" ? "自适应" : ratio);
            if (videoProfile.durationSupported !== false && durationOptions.length) parts.push(`${seconds} 秒`);
            if (videoProfile.resolutions.length) parts.push(/p$/i.test(videoQuality) ? videoQuality : `${videoQuality}p`);
            if (videoProfile.generateAudio.supported && !loadedShot?.independentVoice && config.videoGenerateAudio === "true") parts.push("含音频");
            parts.push(`${requestedCount} 条`);
            return parts.join(" · ");
        }
        return `${requestedCount} ${unit}`;
    })();

    return (
        <div className="wb-page h-full">
            <div className="wb-shell wb-product-studio" data-kind={kind} data-works={productStudio?.works} data-collapsed={productStudio?.collapsed}>
                {productStudio && !productStudio.works && (
                    <div className="ecs-main wb-product-main">
                        {active && (
                            <ProductMaterials
                                key={consumedFirstFrame}
                                kind={kind}
                                sources={productStudio.sources}
                                references={references}
                                targets={targets}
                                disabled={receivingFrame || assigning || restoring || busy}
                                onPick={pickFiles}
                                onOpenLibrary={openLibrary}
                                onAssign={assignProductImage}
                            />
                        )}
                        {productStudio.product}
                        {active && kind === "video" && targets.some((target) => target.accept.includes("image") && (!target.slotKey || target.slotName?.includes("参考"))) && (
                            <ComposerSection title="数字人造型" hint="作为视频参考图" className="wb-product-persona">
                                <DigitalHumanPicker
                                    requireImage
                                    emptyText="暂无数字人配置"
                                    disabled={receivingFrame || assigning || restoring || busy}
                                    onChange={(person) => {
                                        if (!person?.imageResourceId) return;
                                        void assignProductImage({ resourceId: person.imageResourceId, label: person.name + " · v" + person.version, group: "数字人" }, "reference").catch((cause) =>
                                            message.error(cause instanceof Error ? cause.message : "无法添加数字人造型"),
                                        );
                                    }}
                                />
                            </ComposerSection>
                        )}
                    </div>
                )}
                {productStudio?.works && shotActions}
                <aside ref={composerElement} className="wb-composer" hidden={productStudio?.works} inert={productStudio?.works} aria-label={`${kindLabel}创作面板`} onPasteCapture={handlePaste}>
                    {productStudio ? (
                        <h1 className="sr-only">{kindLabel}生成</h1>
                    ) : (
                        <header className="wb-composer-head">
                            <h1 className="sr-only">{kindLabel}生成</h1>
                            <strong className="wb-composer-title">{kindLabel}创作</strong>
                            <div className="wb-composer-head-actions">
                                <Tooltip title="清空场景、素材、描述和参数（作品不受影响）">
                                    <button type="button" className="wb-icon-button" data-icon-only aria-label="重置创作面板" onClick={() => resetComposer()}>
                                        <RotateCcw />
                                    </button>
                                </Tooltip>
                            </div>
                        </header>
                    )}
                    {!productStudio?.works && shotActions}
                    <div className="wb-composer-scroll">
                        <SceneSection
                            kind={kind}
                            tool={tool}
                            quickTools={quickTools}
                            loading={directoryLoading}
                            error={directoryError}
                            onOpenLibrary={() => setLibraryOpen(true)}
                            onChoose={chooseTool}
                            onRetry={() => loadDirectory()}
                            onReset={productStudio ? () => resetComposer() : undefined}
                        />
                        <ReferenceSection
                            kind={kind}
                            tool={tool}
                            references={references}
                            unslottedLimit={unslottedLimit}
                            compactEmpty={Boolean(productStudio)}
                            onPick={pickFiles}
                            onDropFiles={(files, slotKey) => void addFiles(files, slotKey)}
                            onOpenLibrary={openLibrary}
                            onRemove={removeReference}
                            onRoleChange={(reference, role) => setReferences((current) => withUniqueFrameRole(current, reference.id, role))}
                            onClear={clearReferences}
                        />
                        <PromptSection
                            kind={kind}
                            tool={tool}
                            preset={preset}
                            prompt={prompt}
                            maxChars={promptMaxChars}
                            inspirations={WORKBENCH_INSPIRATIONS[kind]}
                            onChoosePreset={choosePreset}
                            onTogglePhrase={(phrase) => setPrompt((current) => togglePromptPhrase(current, phrase))}
                            onClear={() => {
                                setPrompt("");
                                setPreset(null);
                                setTemplateMode("free");
                                setTemplateValues({});
                                setRestoredTemplateVersion(null);
                                setTemplateRefreshRequired(false);
                                templateCarry.current = { fields: [], values: {} };
                            }}
                            templateForm={
                                templateActive && preset ? (
                                    <WorkbenchTemplateForm
                                        key={`${preset.id}:${preset.version || 0}`}
                                        fields={preset.fields || []}
                                        values={templateValues}
                                        slots={tool?.inputContract?.slots || []}
                                        fieldIssues={templateResult.fieldIssues}
                                        prompt={prompt}
                                        maxChars={promptMaxChars}
                                        allowFreeEdit={!staleTemplate}
                                        onChange={(key, value) =>
                                            setTemplateValues((current) => {
                                                const next = { ...current };
                                                Object.defineProperty(next, key, { value: value ?? "", enumerable: true, configurable: true, writable: true });
                                                return next;
                                            })
                                        }
                                        onFreeEdit={() => {
                                            setPrompt(prompt);
                                            setTemplateMode("free");
                                        }}
                                    />
                                ) : undefined
                            }
                            editor={
                                <CanvasResourceMentionTextarea
                                    aria-label="画面描述，可输入 @ 引用素材"
                                    className="wb-prompt-input"
                                    containerClassName="wb-prompt-editor"
                                    value={prompt}
                                    references={promptReferences}
                                    onChange={setPrompt}
                                    onSubmit={() => void submit()}
                                    sendOnEnter={false}
                                    style={{ color: "var(--wb-ink)" }}
                                    placeholder={kind === "image" ? "例如：白色陶瓷马克杯放在浅色原木桌面上，清晨自然窗光，背景简洁，商品居中，保留杯身印花与把手细节" : "例如：镜头从商品正面缓慢推近，柔和光线从左向右扫过瓶身，结尾停在完整包装上 1 秒"}
                                    maxLength={promptMaxChars}
                                />
                            }
                        />
                        {staleTemplate ? (
                            <div className="wb-template-version-note" role="status">
                                <p>模板已更新或停用，你填写的内容和素材已保留。载入当前模板并确认后再生成。</p>
                                {directoryError ? <p role="alert">模板列表刷新失败：{directoryError}。请重试刷新，已填写内容不会清空。</p> : null}
                                <Button loading={directoryLoading} onClick={() => loadDirectory()}>
                                    刷新模板列表
                                </Button>
                                {currentTemplatePreset && !directoryLoading && !directoryError && (!templateRefreshRequired || templateVersionChanged) ? (
                                    <Button
                                        onClick={() => {
                                            if (currentTemplateTool) {
                                                reassignReferences(currentTemplateTool);
                                                setTool(currentTemplateTool);
                                            }
                                            loadPreset(currentTemplatePreset);
                                        }}
                                    >
                                        载入当前模板
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}
                        <ComposerSection title={productStudio ? "生成设置" : "模型与规格"} hint="可选参数随模型变化">
                            {models.length ? (
                                <ModelPicker
                                    config={kind === "video" && loadedShot?.independentVoice ? composerConfig : config}
                                    value={selectedModel}
                                    capability={capability}
                                    requirements={pickerRequirements}
                                    variant="creation"
                                    fullWidth
                                    className="creation-model-picker wb-model-picker"
                                    showSelectedPrice={false}
                                    showOptionPrices
                                    onChange={(value) => {
                                        updateConfig(kind === "image" ? "imageModel" : "videoModel", value);
                                        updateConfig("model", value);
                                    }}
                                    placeholder={`选择${kindLabel}模型`}
                                />
                            ) : (
                                <div className="wb-inline-error">
                                    <span>暂无可用的{kindLabel}模型</span>
                                    <a href="/settings?section=models" target="_blank" rel="noreferrer">
                                        去模型设置
                                    </a>
                                </div>
                            )}
                            {selectedModel ? (
                                <>
                                    <MediaSettingsNotice
                                        config={composerConfig}
                                        capability={kind}
                                        onChange={(field, value) => {
                                            if (field === "size") {
                                                setRatio(value);
                                                kind === "image" ? rememberImageSettings({ ratio: value }) : rememberVideoSettings({ ratio: value });
                                            } else if (field === "quality") {
                                                setQuality(value);
                                                rememberImageSettings({ quality: value });
                                            } else if (field === "imageResolution") {
                                                setImageResolution(value);
                                                rememberImageSettings({ imageResolution: value });
                                            } else if (field === "videoSeconds") {
                                                setSeconds(value);
                                                rememberVideoSettings({ seconds: value });
                                            } else if (field === "vquality") {
                                                setVideoQuality(value);
                                                rememberVideoSettings({ videoQuality: value });
                                            } else updateConfig(field as keyof typeof config, value);
                                        }}
                                    />
                                    {productStudio ? (
                                        <Popover
                                            open={specPopoverOpen}
                                            onOpenChange={setSpecPopoverOpen}
                                            afterOpenChange={(visible) => {
                                                if (visible) specPanelRef.current?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus({ preventScroll: true });
                                            }}
                                            trigger="click"
                                            placement="topRight"
                                            arrow={false}
                                            classNames={{ root: "wb-spec-popover", container: "wb-spec-popover-surface", content: "wb-spec-popover-content" }}
                                            content={
                                                <div
                                                    ref={specPanelRef}
                                                    id={specPanelId}
                                                    className="wb-spec-popover-panel"
                                                    role="dialog"
                                                    aria-label={`${kindLabel}规格与数量设置`}
                                                    data-canvas-no-zoom
                                                    data-canvas-wheel-scroll
                                                    onKeyDown={(event) => {
                                                        if (event.key !== "Escape") return;
                                                        event.preventDefault();
                                                        event.stopPropagation();
                                                        setSpecPopoverOpen(false);
                                                        specTriggerRef.current?.focus({ preventScroll: true });
                                                    }}
                                                >
                                                    <div className="wb-spec-popover-head">
                                                        <strong>{kind === "image" ? "图片规格与数量" : "视频规格与数量"}</strong>
                                                        <span>{modelOptionName(selectedModel)}</span>
                                                    </div>
                                                    {specControls}
                                                    <div className="wb-field wb-spec-popover-count">
                                                        <div className="wb-field-heading">
                                                            <span className="wb-field-label">生成数量</span>
                                                            <span className="wb-spec-popover-hint">{limitHint ? `${countHint} · ${limitHint}` : countHint}</span>
                                                        </div>
                                                        <CountStepper kind={kind} value={requestedCount} max={batchLimit} onChange={changeCount} />
                                                    </div>
                                                    <p className="wb-muted-note">{WORKBENCH_SPEC_TIPS[kind]}</p>
                                                </div>
                                            }
                                        >
                                            <button
                                                ref={specTriggerRef}
                                                type="button"
                                                className={`wb-spec-trigger${settingsError ? " has-issue" : ""}`}
                                                aria-haspopup="dialog"
                                                aria-expanded={specPopoverOpen}
                                                aria-controls={specPopoverOpen ? specPanelId : undefined}
                                                aria-label={`生成参数：${studioSpecSummary}`}
                                                onKeyDown={(event) => {
                                                    if (event.key !== "ArrowDown") return;
                                                    event.preventDefault();
                                                    if (specPopoverOpen) specPanelRef.current?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus({ preventScroll: true });
                                                    else setSpecPopoverOpen(true);
                                                }}
                                            >
                                                <SlidersHorizontal size={14} aria-hidden="true" />
                                                <span className="wb-spec-trigger-label">参数</span>
                                                <span className="wb-spec-trigger-summary" title={studioSpecSummary}>
                                                    {studioSpecSummary}
                                                </span>
                                                <ChevronDown size={14} aria-hidden="true" className={specPopoverOpen ? "is-open" : ""} />
                                            </button>
                                        </Popover>
                                    ) : (
                                        specControls
                                    )}
                                </>
                            ) : null}
                            {selectedModel && !productStudio ? <p className="wb-muted-note">{WORKBENCH_SPEC_TIPS[kind]}</p> : null}
                        </ComposerSection>
                        {!productStudio ? (
                            <ComposerSection title="生成数量" hint={limitHint ? `${countHint} · ${limitHint}` : countHint}>
                                <CountStepper kind={kind} value={requestedCount} max={batchLimit} onChange={changeCount} />
                            </ComposerSection>
                        ) : null}
                    </div>
                    {quoteFailed && (
                        <Button type="link" size="small" onClick={() => setQuoteAttempt((attempt) => attempt + 1)}>
                            重新获取{kindLabel}报价
                        </Button>
                    )}
                    <ComposerFooter
                        kind={kind}
                        count={requestedCount}
                        taskCount={plan.length}
                        estimate={estimateLabel}
                        estimateDetail={productStudio && kind === "video" ? actualDuration : undefined}
                        busy={busy}
                        disabledReason={disabledReason}
                        onSubmit={() => void submit()}
                    />
                </aside>
                {(!productStudio || productStudio.works) && (
                    <WorkbenchGallery
                        kind={kind}
                        productVideo={Boolean(productStudio && kind === "video")}
                        seriesHistory={
                            seriesProjectId && active ? (
                                <>
                                    {productStudio?.videoReview && (
                                        <Suspense fallback={null}>
                                            <VideoQualityEntry key={seriesProjectId} projectId={seriesProjectId} review={productStudio.videoReview} />
                                        </Suspense>
                                    )}
                                    <VideoSeriesEntry key={seriesProjectId} source="ecommerce" projectId={seriesProjectId} historyOnly compact label="本商品长视频记录" />
                                </>
                            ) : undefined
                        }
                        batches={galleryBatches}
                        loading={tasksLoading}
                        filter={filter}
                        query={query}
                        busyTaskIds={busyTaskIds}
                        actions={galleryActions}
                        quickTools={quickTools}
                        historyCapped={tasks.length >= 100}
                        onFilterChange={setFilter}
                        onQueryChange={setQuery}
                        onRefresh={() => {
                            detailFailedRef.current.clear();
                            setDetailErrors(new Set());
                            pollKickRef.current(0);
                        }}
                        onOpenLibrary={() => {
                            productStudio?.onViewChange(false);
                            setLibraryOpen(true);
                        }}
                        onChooseTool={(next) => {
                            productStudio?.onViewChange(false);
                            chooseTool(next);
                        }}
                    />
                )}
            </div>

            <input
                ref={fileRef}
                type="file"
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                accept={targets
                    .find((target) => target.slotKey === uploadSlotKey)
                    ?.accept.map((type) => `${type}/*`)
                    .join(",")}
                multiple
                onChange={(event) => {
                    if (event.target.files?.length) void addFiles(event.target.files, uploadSlotKey);
                    event.currentTarget.value = "";
                }}
            />

            <SceneLibraryModal open={active && libraryOpen} kind={kind} tools={tools} loading={directoryLoading} error={directoryError} selectedId={tool?.id} onRetry={() => loadDirectory()} onClose={() => setLibraryOpen(false)} onChoose={chooseTool} />

            <WorkbenchViewer
                kind={kind}
                batch={viewerBatch}
                outputKey={active ? viewer?.outputKey || null : null}
                detail={viewerDetail}
                presetName={viewerDetail ? workbenchTaskSnapshot(viewerDetail)?.presetName : undefined}
                onNavigate={(output) => {
                    setViewer((current) => (current ? { ...current, outputKey: output.key } : current));
                    requestDetails([{ id: output.taskId, version: viewerBatch?.tasks.find((task) => task.id === output.taskId)?.updatedAt }]);
                }}
                onClose={() => setViewer(null)}
                onDownload={(output) => viewerBatch && galleryActions.download(output, viewerBatch)}
                onUseAsReference={kind === "image" ? (output) => void useAsReference(output) : undefined}
                onMakeVideo={makeVideo}
                onRemake={galleryActions.remake}
                onSoundtrack={galleryActions.soundtrack}
                continuation={
                    active && seriesProjectId && viewerOutput?.resourceId && viewerTask?.projectId === seriesProjectId && viewerTask.status === "succeeded" ? (
                        <>
                            {productStudio?.videoReview && viewerOutput.kind === "video" && (
                                <Suspense fallback={null}>
                                    <VideoQualityEntry
                                        key={viewerOutput.key}
                                        projectId={seriesProjectId}
                                        review={productStudio.videoReview}
                                        generationBinding={viewerTask.clientContext?.ecommerceVideoBinding}
                                        video={{ resourceId: viewerOutput.resourceId, taskId: viewerTask.id, index: viewerOutput.index, name: "商品视频作品" }}
                                    />
                                </Suspense>
                            )}
                            <VideoSeriesEntry key={viewerOutput.key} source="ecommerce" projectId={seriesProjectId} label="继续生成" buildSeed={() => continueSeries(viewerOutput)} />
                        </>
                    ) : undefined
                }
                onReuse={(task) => viewerBatch && requestRestore(viewerBatch, task)}
                onCopyPrompt={(text) => void copyText(text)}
            />

            {active && pickerTarget ? (
                <Suspense fallback={null}>
                    <WorkbenchAssetPicker
                        open
                        accept={pickerTarget.accept}
                        maxCount={pickerTarget.maxCount}
                        slotName={pickerTarget.slotName}
                        excludeResourceIds={productStudio ? references.flatMap((item) => (item.slotKey === pickerTarget.slotKey && item.resourceId ? [item.resourceId] : [])) : undefined}
                        onClose={() => setAssetPicker(null)}
                        onPick={async (items) => {
                            await addResourceReferences(items, pickerTarget.slotKey);
                        }}
                    />
                </Suspense>
            ) : null}

            {restorePending && (
                <AppModal
                    title="再做一版？"
                    open={active}
                    okText="载入创作"
                    cancelText="保留当前创作"
                    confirmLoading={restoring}
                    closable={!restoring}
                    cancelButtonProps={{ disabled: restoring }}
                    onCancel={() => {
                        if (!restoring) setRestorePending(undefined);
                    }}
                    onOk={async () => {
                        if (restoring) return;
                        setRestoring(true);
                        try {
                            await restoreBatch(restorePending.batch, restorePending.task);
                        } finally {
                            setRestoring(false);
                            setRestorePending(undefined);
                        }
                    }}
                >
                    <p>将用这件作品的场景、描述、素材和参数替换当前创作内容，核对后手动生成。{restorePending.batch.tasks[0]?.projectId && restorePending.batch.tasks[0].projectId !== ecommerceProjectId ? "作品来自其他项目，请核对商品后再提交。" : ""}</p>
                </AppModal>
            )}
            <AppModal
                title="描述里已有内容"
                open={active && Boolean(presetPending)}
                onCancel={() => setPresetPending(null)}
                footer={[
                    <Button key="cancel" onClick={() => setPresetPending(null)}>
                        返回
                    </Button>,
                    !presetPending?.fields?.length ? (
                        <Button key="append" onClick={() => applyPreset("append")}>
                            追加到末尾
                        </Button>
                    ) : null,
                    <Button key="replace" type="primary" onClick={() => applyPreset("replace")}>
                        替换
                    </Button>,
                ]}
            >
                {presetPending ? (
                    <p className="wb-modal-copy">
                        将应用“{presetPending.name}”模板。{presetPending.fields?.length ? "当前自由描述将被替换为模板表单，请先保留需要的内容。" : "可以替换当前描述，也可以追加到末尾。"}
                    </p>
                ) : null}
            </AppModal>
        </div>
    );
}
