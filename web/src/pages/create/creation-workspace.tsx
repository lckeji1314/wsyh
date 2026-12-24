import { workspaceTeamId } from "@/lib/workspace-routes";
import { hasCreationReferenceDrop, readCreationReferenceDrop, type CreationReferenceDrop } from "./creation-reference-drop";
import { ImageSizePicker } from "@/components/image-size-picker";
import { ImageParameterFields } from "@/components/image-parameter-fields";
import { imageResolutionUsesQuality, imageSizePresets } from "@/lib/image-size-presets";
import { createPortal } from "react-dom";
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefObject } from "react";
import { Button, Popover } from "antd";
import { useTranslation } from "react-i18next";
import { useWorkspaceTopBarMount } from "@/components/layout/workspace-top-bar-extension";
import { Tooltip } from "@/components/ui/base/tooltip";
import { Switch } from "@/components/ui/base/switch";
import { Reorder, motion, useReducedMotion } from "motion/react";
import { THINKING_LEVEL_LABELS, type ThinkingLevel, type ThinkingRequest } from "@/lib/text-thinking";
import { ThinkingLevelSlider } from "@/components/thinking-level-slider";
import { ArrowUp, ChevronDown, ChevronLeft, ChevronRight, Clapperboard, Clock3, LoaderCircle, Maximize2, Plus, SlidersHorizontal, Trash2, X, PenLine } from "lucide-react";

import { WorkingGlow } from "@/components/ai/working-indicator";
import { formatVideoResolutionLabel as videoResolutionLabel } from "@/lib/video-generation-options";
import { CanvasResourceMentionTextarea } from "@/components/canvas/canvas-resource-mention-textarea";
import { VoiceRecordingButton } from "@/components/conversation/voice-recording-button";
import { HoverBorderGradient } from "@/components/ui/aceternity/hover-border-gradient";
import { SpotlightSurface } from "@/components/ui/aceternity/spotlight-surface";
import { ModelPicker } from "@/components/model-picker";
import { CreationModeMenu } from "@/components/creation-mode-menu";
import { CreditSymbol, requestCreditCost } from "@/constant/credits";
import { ASSET_CATEGORY_LABELS } from "@/lib/asset-category";
import { formatShotOrdinal } from "@/lib/shot-label";
import { buildImageResolutionOptions, formatImageResolutionSize, supportsImageResolutionPresets } from "@/lib/image-resolution-tiers";
import { videoDurationOptions, type ImageCapabilityConfig, type VideoCapabilityConfig } from "@/lib/model-capabilities";
import { preserveVideoSettings as normalizeVideoValue } from "@/lib/media-settings";
import { mediaSettingIssues } from "@/lib/media-settings";
import { MediaSettingsNotice } from "@/components/media-settings-notice";
import { inferVideoOperation, mergedImageCapabilityConfig, modelRequestOptions, type ModelRequirements } from "@/lib/model-selection";
import { imageQualityLabel } from "@/lib/image-quality";
import { modelQuoteDescription, modelQuoteRequest, priceTiersForCurrentSelection } from "@/lib/model-pricing";
import { useModelQuote } from "@/hooks/use-model-quote";
import { modelOptionName, resolveModelChannel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { useGenerationBatchLimit, batchQuoteTotal } from "@/lib/generation-batch-limit";
import type { PromptOptimizerProvider } from "@/lib/plugins/plugin-types";
import { type CreationReference } from "./creation-references";
import { creationAttachmentKind, splitCreationAttachments, type CreationAttachment, type CreationMode } from "./creation-assets";
import { countOptions, modeLabels, qualityOptions, resolutionOptions, type CreationShotRailEntry } from "./creation-types";
import { creationMessageNeedsResultSync } from "./creation-conversations";
import "./creation-product.css";
import "./creation-scrollbars.css";
import { CreationAttachmentThumbnail, CreationMediaPreviewModal } from "./creation-attachment-media";
import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { ModelSettingsPanel } from "@/components/model-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { creationInputIssue } from "./creation-generation-config";
import { audioConfigWithSourceParameters } from "@/lib/audio-generation";

export { CreationEmptySuggest } from "./creation-workspace-empty";

const CanvasPromptOptimizerDrawer = lazy(() => import("@/components/canvas/canvas-prompt-optimizer-drawer").then((module) => ({ default: module.CanvasPromptOptimizerDrawer })));

export const creationAssetCategoryLabels: Record<string, string> = { all: "全部素材", ...ASSET_CATEGORY_LABELS };

function CreationProtocolSettings(props: ComposerProps & { disabled: boolean; onOpenChange?: (open: boolean) => void }) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    useEffect(() => {
        props.onOpenChange?.(open && !props.disabled);
    }, [open, props.disabled, props.onOpenChange]);
    const trigger = useRef<HTMLButtonElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const panelId = useId();
    const theme = canvasThemes[useActiveTheme()];
    let audioConfig = props.config;
    if (props.mode === "audio") {
        try {
            audioConfig = audioConfigWithSourceParameters(props.config, splitCreationAttachments(props.attachments).referenceAudios);
        } catch {
            /* 参数面板保留无效 JSON 的修正入口。 */
        }
    }
    useEffect(() => {
        if (props.disabled) setOpen(false);
    }, [props.disabled]);
    return (
        <Popover
            trigger="click"
            placement="topLeft"
            open={open && !props.disabled}
            onOpenChange={setOpen}
            destroyOnHidden
            content={
                <div
                    id={panelId}
                    ref={panel}
                    role="dialog"
                    aria-label={props.mode === "audio" ? t("create.audioSettings.title") : `${modeLabels[props.mode]}参数`}
                    className="max-h-[min(65vh,36rem)] w-[min(22rem,calc(100vw-3rem))] overflow-auto p-1"
                    onKeyDown={(event) => {
                        if (event.key === "Escape") {
                            event.stopPropagation();
                            setOpen(false);
                            trigger.current?.focus();
                        }
                    }}
                >
                    {props.mode === "audio" ? (
                        <fieldset disabled={props.disabled}>
                            <AudioSettingsPanel
                                config={audioConfig}
                                theme={theme}
                                referenceAudioLabels={props.attachments.filter((item) => creationAttachmentKind(item) === "audio").map((item) => item.name)}
                                onConfigChange={(key, value) => props.onGenerationConfigChange({ [key]: value })}
                                className="space-y-4"
                            />
                        </fieldset>
                    ) : (
                        <ModelSettingsPanel
                            config={props.config}
                            onChange={props.onGenerationConfigChange}
                            disabled={props.disabled}
                            references={props.attachments.filter((item) => creationAttachmentKind(item) === "image").map((item) => ({ id: item.id, name: item.name, role: "role" in item ? item.role : undefined }))}
                            onReferenceRoleChange={props.onReferenceRoleChange}
                        />
                    )}
                </div>
            }
            afterOpenChange={(visible) => {
                if (visible) panel.current?.querySelector<HTMLElement>("input,button,[tabindex='0']")?.focus();
            }}
        >
            <button
                ref={trigger}
                type="button"
                className="creation-chat-control"
                disabled={props.disabled}
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setOpen(true);
                    }
                }}
            >
                <SlidersHorizontal aria-hidden="true" />
                <span>{props.mode === "audio" ? t("create.audioSettings.button") : "参数"}</span>
                <ChevronDown aria-hidden="true" />
            </button>
        </Popover>
    );
}

export function CreationWorkspaceToolbar({
    shots,
    onJumpToShot,
    onNewConversation,
    onContinueCanvas,
    openingCanvas,
}: {
    shots: CreationShotRailEntry[];
    onJumpToShot: (shot: CreationShotRailEntry) => void;
    onNewConversation: () => void;
    onContinueCanvas: () => void;
    openingCanvas: boolean;
}) {
    const [railOpen, setRailOpen] = useState(false);
    const railRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!railOpen) return;
        const onPointerDown = (event: MouseEvent) => {
            if (railRef.current && !railRef.current.contains(event.target as Node)) setRailOpen(false);
        };
        window.addEventListener("mousedown", onPointerDown);
        return () => window.removeEventListener("mousedown", onPointerDown);
    }, [railOpen]);
    const mount = useWorkspaceTopBarMount();
    const toolbar = (
        <header className="creation-thread-toolbar">
            <div className="creation-toolbar-shots" ref={railRef}>
                <button type="button" className="creation-rail-trigger" aria-expanded={railOpen} aria-haspopup="listbox" onClick={() => setRailOpen((open) => !open)}>
                    <Clapperboard />
                    镜头时间线{shots.length > 0 ? <em className="creation-rail-count">{shots.length}</em> : null}
                </button>
                {railOpen ? (
                    <div className="creation-rail-pop" role="listbox" aria-label="镜头时间线">
                        <div className="creation-rail-pop-head">
                            <span className="creation-rail-pop-title">
                                镜头时间线<small>{shots.length ? `共 ${shots.length} 镜` : "空轨道"}</small>
                            </span>
                            <button type="button" className="creation-rail-pop-close" aria-label="关闭镜头列表" onClick={() => setRailOpen(false)}>
                                <X />
                            </button>
                        </div>
                        {shots.length ? (
                            <ol className="creation-rail-list">
                                {shots.map((shot) => {
                                    const resultStatus = shot.result?.status;
                                    const resultNeedsSync = Boolean(shot.result && creationMessageNeedsResultSync(shot.result));
                                    const statusLabel = resultStatus === "done" ? "完成" : resultNeedsSync ? "待同步" : resultStatus === "error" ? "生成失败" : resultStatus === "pending" ? "生成中" : resultStatus === "cancelled" ? "已停止" : "待生成";
                                    return (
                                        <li key={shot.key}>
                                            <button
                                                type="button"
                                                role="option"
                                                aria-selected="false"
                                                className="creation-rail-row"
                                                onClick={() => {
                                                    setRailOpen(false);
                                                    onJumpToShot(shot);
                                                }}
                                            >
                                                <span className="creation-rail-row-shot">{formatShotOrdinal(shot.ordinal - 1)}</span>
                                                <span className="creation-rail-row-prompt">{shot.user.content || "视频镜头"}</span>
                                                <span className={`creation-rail-row-state is-${resultNeedsSync ? "sync" : resultStatus || "idle"}`}>{statusLabel}</span>
                                            </button>
                                        </li>
                                    );
                                })}
                            </ol>
                        ) : (
                            <p className="creation-rail-empty">在下方发送一条视频消息，就会自动成为第 1 镜。</p>
                        )}
                    </div>
                ) : null}
            </div>
            <div className="creation-toolbar-actions">
                <Button size="small" type="text" className="creation-toolbar-continue" loading={openingCanvas} onClick={onContinueCanvas}>
                    画布中继续
                </Button>
                <Tooltip title="新建创作">
                    <button type="button" aria-label="新建创作" className="creation-toolbar-action" onClick={onNewConversation}>
                        <Plus />
                    </button>
                </Tooltip>
            </div>
        </header>
    );
    if (mount) return createPortal(toolbar, mount);
    if (mount === null) return null;
    return toolbar;
}

type ComposerProps = {
    variant: "empty" | "thread";
    placeholderOverride?: string;
    mode: CreationMode;
    prompt: string;
    setPrompt: (value: string) => void;
    busy: boolean;
    generationActive: boolean;
    referenceReplacementBusy: boolean;
    referenceDropBusy: boolean;
    onReferenceDrop: (drop: CreationReferenceDrop) => void;
    attachments: CreationAttachment[];
    referenceImageSize?: { width: number; height: number };
    maxReferences: number;
    references: CreationReference[];
    onRemoveAttachment: (id: string) => void;
    onClearAttachments: () => void;
    onClearComposer: () => void;
    onReorderAttachments: (attachments: CreationAttachment[]) => void;
    onReplaceAttachment: (targetAttachmentId: string, replacement: CreationAttachment) => void;
    onReplaceReferenceFiles: (targetAttachmentId: string, files: File[]) => void;
    onOpenLibrary: () => void;
    onModeChange: (mode: CreationMode) => void;
    canvasEntry?: boolean;
    compact?: boolean;
    model: string;
    modelRequirements: ModelRequirements;
    videoProfile: VideoCapabilityConfig;
    imageProfile: ImageCapabilityConfig;
    config: AiConfig;
    onModelChange: (value: string) => void;
    onGenerationConfigChange: (patch: Partial<AiConfig>) => void;
    onReferenceRoleChange: (id: string, role: "front" | "left" | "back" | "right") => void;
    ratio: string;
    setRatio: (value: string) => void;
    seconds: string;
    setSeconds: (value: string) => void;
    quality: string;
    setQuality: (value: string) => void;
    imageResolution: string;
    setImageResolution: (value: string) => void;
    imageParameters?: string;
    setImageParameters: (value: string) => void;
    setTransparentBackground: (value: string) => void;
    videoQuality: string;
    setVideoQuality: (value: string) => void;
    setVideoPromptOptimization: (value: string) => void;
    count: string;
    setCount: (value: string) => void;
    textStreaming: boolean;
    setTextStreaming: (value: boolean) => void;
    /** 当前模型可选的思考档位；为空时不显示思考控件。 */
    textThinkingLevels: ThinkingLevel[];
    /** 当前生效档位；空字符串表示跟随模型默认且模型没有声明默认值。 */
    textThinkingLevel: ThinkingLevel | "";
    textThinkingRequest: ThinkingRequest;
    setTextThinkingLevel: (value: ThinkingRequest) => void;
    promptOptimizerProvider: PromptOptimizerProvider | null;
    composerFocusRef: RefObject<HTMLTextAreaElement | null>;
    onPromptFocus: () => void;
    onInteractionActiveChange?: (active: boolean) => void;
    onSubmit: () => void;
};

const CREATION_PROMPT_MIN_HEIGHT = 48;
const CREATION_PROMPT_MAX_HEIGHT = 300;

function clampCreationPromptHeight(height: number) {
    return Math.min(CREATION_PROMPT_MAX_HEIGHT, Math.max(CREATION_PROMPT_MIN_HEIGHT, Math.ceil(height)));
}

export function CreationComposer(props: ComposerProps) {
    const { t } = useTranslation();
    const [referenceDragOver, setReferenceDragOver] = useState(false);
    const [previewUrl, setPreviewUrl] = useState("");
    const [previewStorageKey, setPreviewStorageKey] = useState<string | undefined>(undefined);
    const [previewType, setPreviewType] = useState<"image" | "video">("image");
    const [promptOptimizerOpen, setPromptOptimizerOpen] = useState(false);
    const [composerFocused, setComposerFocused] = useState(false);
    const [modeMenuOpen, setModeMenuOpen] = useState(false);
    const [modelPickerOpen, setModelPickerOpen] = useState(false);
    const [generationSettingsOpen, setGenerationSettingsOpen] = useState(false);
    const [protocolSettingsOpen, setProtocolSettingsOpen] = useState(false);
    const [durationMenuOpen, setDurationMenuOpen] = useState(false);
    const [textSettingsOpen, setTextSettingsOpen] = useState(false);
    const [promptHeight, setPromptHeight] = useState(CREATION_PROMPT_MIN_HEIGHT);
    const [canDragReferences, setCanDragReferences] = useState(false);
    const [dropTargetReferenceId, setDropTargetReferenceId] = useState<string | null>(null);
    const attachmentTrackRef = useRef<HTMLUListElement>(null);
    const cardDragRef = useRef<{ startX: number; startY: number; moved: boolean } | null>(null);
    const suppressAttachmentClickRef = useRef(false);
    const [trackState, setTrackState] = useState({ canScrollLeft: false, canScrollRight: false, isDragging: false });
    const [expanded, setExpanded] = useState(!props.compact);
    const interactionBusy = props.busy || props.referenceReplacementBusy || props.referenceDropBusy;
    // 创作页张数等于拆单数，上限按账号同时任务数，硬上限仍为 15。
    const imageBatchLimit = Math.min(15, useGenerationBatchLimit());
    const settingsError =
        creationInputIssue(props.mode, props.config, props.prompt, props.attachments) ||
        mediaSettingIssues(props.config, props.mode, props.model)
            .map((item) => item.message)
            .join("；");
    const canSubmit = !interactionBusy && !settingsError;
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const userId = useUserStore((state) => state.user?.id);
    const priceChannel = resolveModelChannel(props.config, props.model);
    // 实际提交单数与 index.tsx 的 taskCount 同样 clamp。
    const imageTaskCount = Math.max(1, Math.min(imageBatchLimit, Math.floor(Number(props.count)) || 1));
    // 服务端按单任务报价，图片按每单 1 张询价，显示时再乘实际单数。
    const quoteRequirements = useMemo(() => {
        if (props.mode === "image") return { ...props.modelRequirements, options: { ...props.modelRequirements.options, count: 1 } };
        if (props.mode !== "audio") return props.modelRequirements;
        const input = props.modelRequirements.input;
        const audioDurationsMs = splitCreationAttachments(props.attachments).referenceAudios.map((audio) => audio.durationMs ?? 0);
        return { ...props.modelRequirements, prompt: props.prompt, input: input && { ...input, audioDurationsMs } };
    }, [props.mode, props.modelRequirements, props.attachments, props.prompt]);
    const quoteRequest = useMemo(() => modelQuoteRequest(props.config, props.model, props.mode, quoteRequirements), [props.config, props.mode, props.model, quoteRequirements]);
    const routeQuote = useModelQuote(quoteRequest, creditsEnabled);
    const canOptimizePrompt = Boolean(props.promptOptimizerProvider) && (props.mode === "image" || props.mode === "video");
    const optimizerReferences = props.references.filter((reference) => reference.active && reference.kind !== "skill");
    const credits = requestCreditCost({
        channelMode: priceChannel.scope === "system" ? "remote" : "local",
        modelCosts: priceChannel.modelCosts,
        model: modelOptionName(props.model),
        count: props.mode === "image" ? imageTaskCount : 1,
        seconds: props.mode === "video" ? props.seconds : 1,
        capability: props.mode,
        config: props.config,
        requirements: props.modelRequirements,
    });
    const selectedCost = priceChannel.modelCosts?.find((item) => item.model === modelOptionName(props.model));
    const audioBillingMode =
        routeQuote?.billingMode || (selectedCost?.pricePolicy === "channel" ? priceTiersForCurrentSelection(selectedCost.logicalPriceTiers || [], props.mode, props.config, props.modelRequirements)[0]?.billingMode : selectedCost?.billingMode);
    const audioPerSecond = props.mode === "audio" && audioBillingMode === "per_second";
    const generationCredits = audioPerSecond && routeQuote ? routeQuote.amountMicrocredits / 1_000_000 / Math.max(1, routeQuote.quantity) : routeQuote ? batchQuoteTotal(routeQuote.amountMicrocredits, props.mode === "image" ? imageTaskCount : 1) : credits;
    const showCost = !props.canvasEntry && creditsEnabled && generationCredits !== null && generationCredits !== undefined;
    const formattedCredits = generationCredits?.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
    const actionLabel = props.referenceReplacementBusy
        ? "正在替换参考图"
        : interactionBusy || (props.generationActive && !canSubmit)
          ? "生成中"
          : showCost
            ? audioPerSecond
                ? `${formattedCredits} 积分/秒，按实际输出时长结算，发送`
                : `${!userId || routeQuote?.estimated ? "预估" : "消耗"} ${formattedCredits} 积分，发送`
            : "发送";
    // Send-button working state must span the WHOLE generation (not just the
    // submit-lock window): spinner + glow stay while a message is pending and
    // the composer is empty; typing a next prompt returns the arrow so the
    // user knows a new send is possible.
    const showWorkingSpinner = interactionBusy || (props.generationActive && !canSubmit);
    const showWorkingGlow = props.generationActive && !canSubmit;
    const imageReferencesSupported = props.imageProfile.references.maxImages > 0;
    const referencesSupported = props.mode === "image" ? imageReferencesSupported : props.mode === "text" || props.maxReferences > 0;
    const canAddMoreReferences = referencesSupported && props.attachments.length < props.maxReferences;
    const addReferenceLabel = interactionBusy ? (props.referenceReplacementBusy ? "正在替换参考图" : "生成中暂不能添加参考内容") : canAddMoreReferences ? "添加更多参考内容" : `已达到当前模型的参考内容上限（${props.maxReferences} 个）`;
    const handlePromptContentSizeChange = useCallback((naturalHeight: number) => {
        const nextHeight = clampCreationPromptHeight(naturalHeight);
        setPromptHeight((currentHeight) => (currentHeight === nextHeight ? currentHeight : nextHeight));
    }, []);
    const imageSettingsSupported = props.imageProfile.size.parameter !== "none" || props.imageProfile.quality.supported || imageBatchLimit > 1;
    const updateTrackScrollState = useCallback(() => {
        const track = attachmentTrackRef.current;
        if (!track) return;
        setTrackState((current) => ({
            ...current,
            canScrollLeft: track.scrollLeft > 1,
            canScrollRight: track.scrollLeft + track.clientWidth < track.scrollWidth - 1,
        }));
    }, []);
    useEffect(updateTrackScrollState, [props.attachments.length, updateTrackScrollState]);
    useEffect(() => {
        const query = window.matchMedia("(hover: hover) and (pointer: fine)");
        const update = () => setCanDragReferences(query.matches);
        update();
        query.addEventListener("change", update);
        return () => query.removeEventListener("change", update);
    }, []);
    useEffect(() => {
        const frame = window.requestAnimationFrame(updateTrackScrollState);
        return () => window.cancelAnimationFrame(frame);
    }, [updateTrackScrollState, props.attachments.length]);
    const beginCardDrag = (event: PointerEvent<HTMLElement>) => {
        if (event.button !== 0 || interactionBusy) return;
        if ((event.target as HTMLElement).closest(".creation-reference-card-remove")) return;
        cardDragRef.current = { startX: event.clientX, startY: event.clientY, moved: false };
    };
    const endCardDrag = (event: PointerEvent<HTMLElement>) => {
        const drag = cardDragRef.current;
        if (!drag) return;
        cardDragRef.current = null;
        if (drag.moved) {
            suppressAttachmentClickRef.current = true;
            window.setTimeout(() => {
                suppressAttachmentClickRef.current = false;
            }, 0);
        }
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        setTrackState((current) => ({ ...current, isDragging: false }));
    };
    const moveCardDrag = (event: PointerEvent<HTMLElement>) => {
        const drag = cardDragRef.current;
        if (!drag || drag.moved) return;
        if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) <= 4) return;
        drag.moved = true;
        setTrackState((current) => ({ ...current, isDragging: true }));
    };
    const previewAttachment = (type: "image" | "video", url: string, storageKey?: string) => {
        if (suppressAttachmentClickRef.current || cardDragRef.current?.moved) return;
        setPreviewType(type);
        setPreviewStorageKey(storageKey);
        setPreviewUrl(url);
    };
    useEffect(() => {
        if (!canOptimizePrompt) setPromptOptimizerOpen(false);
    }, [canOptimizePrompt]);

    const scrollAttachmentTrack = (direction: -1 | 1) => {
        const track = attachmentTrackRef.current;
        if (!track) return;
        track.scrollBy({ left: direction * Math.max(track.clientWidth * 0.72, 120), behavior: "smooth" });
        window.setTimeout(updateTrackScrollState, 180);
    };
    const imageReferenceAtPoint = (x: number, y: number) => {
        for (const element of document.elementsFromPoint(x, y)) {
            const chip = element.closest<HTMLElement>("[data-mention-reference-id]");
            const referenceId = chip?.dataset.mentionReferenceId;
            const reference = referenceId ? props.references.find((item) => item.id === referenceId) : undefined;
            if (reference?.kind === "image" && reference.attachmentId) return reference;
        }
        return undefined;
    };
    // 首页空态嵌在输入面板里：外框、投影和悬停描边由卡片统一提供。指针高光也关掉，
    // 否则高光停在页签下沿，会把选中页签和内容面切成两块。
    const embedded = props.variant === "empty";
    const [composerSurface, setComposerSurface] = useState<HTMLDivElement | null>(null);
    const [composerVisible, setComposerVisible] = useState(false);
    useEffect(() => {
        if (!embedded || !composerSurface) return;
        let inView = false;
        const updateVisibility = () => setComposerVisible(inView && !document.hidden);
        const observer = new IntersectionObserver(([entry]) => {
            inView = entry.isIntersecting;
            updateVisibility();
        });
        observer.observe(composerSurface);
        document.addEventListener("visibilitychange", updateVisibility);
        return () => {
            observer.disconnect();
            document.removeEventListener("visibilitychange", updateVisibility);
        };
    }, [embedded, composerSurface]);
    const interactionActive = composerFocused || modeMenuOpen || modelPickerOpen || generationSettingsOpen || protocolSettingsOpen || durationMenuOpen || textSettingsOpen || promptOptimizerOpen;
    useEffect(() => {
        props.onInteractionActiveChange?.(interactionActive);
    }, [interactionActive, props.onInteractionActiveChange]);
    const homeToolbar = embedded && !props.canvasEntry;
    const modeControl = !workspaceTeamId && !props.canvasEntry ? <CreationModeMenu mode={props.mode} disabled={interactionBusy} onChange={props.onModeChange} onOpenChange={setModeMenuOpen} /> : null;
    const utilityControls = (
        <>
            {!embedded && referencesSupported && !props.attachments.length ? (
                <Tooltip title={addReferenceLabel}>
                    <button type="button" className="creation-chat-control is-action" onClick={props.onOpenLibrary} disabled={interactionBusy || !canAddMoreReferences} aria-label={addReferenceLabel}>
                        <Plus aria-hidden="true" />
                        <span>参考内容</span>
                    </button>
                </Tooltip>
            ) : null}
            <VoiceRecordingButton className="creation-voice-trigger" disabled={interactionBusy} onTranscribed={(text) => props.setPrompt(props.prompt.trim() ? `${props.prompt} ${text}` : text)} />
            {canOptimizePrompt ? (
                <Tooltip title="用 AI 优化提示词">
                    <button type="button" className="creation-chat-control is-action" onClick={() => setPromptOptimizerOpen(true)} aria-label="优化提示词" aria-expanded={promptOptimizerOpen} aria-haspopup="dialog">
                        <PenLine />
                        <span>优化</span>
                    </button>
                </Tooltip>
            ) : null}
        </>
    );
    const modelControl = (
        <ModelPicker
            config={props.config}
            value={props.model}
            onChange={props.onModelChange}
            capability={props.mode}
            requirements={props.modelRequirements}
            className="creation-model-picker"
            placeholder={props.mode === "text" ? "选择 Agent 模型" : `选择${modeLabels[props.mode]}模型`}
            showSelectedPrice={false}
            showOptionPrices
            variant="creation"
            onOpenChange={setModelPickerOpen}
        />
    );
    const parameterControls = (
        <>
            {props.mode === "video" || (props.mode === "image" && imageSettingsSupported) ? <GenerationSettingsMenu {...props} onOpenChange={setGenerationSettingsOpen} /> : null}
            {props.mode === "audio" || props.mode === "model" ? <CreationProtocolSettings {...props} disabled={interactionBusy} onOpenChange={setProtocolSettingsOpen} /> : null}
            {props.mode === "video" ? <DurationMenu profile={props.videoProfile} seconds={props.seconds} onChange={props.setSeconds} onOpenChange={setDurationMenuOpen} /> : null}
            {props.mode === "text" && !props.canvasEntry ? (
                <TextSettingsMenu
                    key={props.model}
                    levels={props.textThinkingLevels}
                    value={props.textThinkingRequest}
                    resolvedLevel={props.textThinkingLevel}
                    onChange={props.setTextThinkingLevel}
                    streaming={props.textStreaming}
                    onStreamingChange={props.setTextStreaming}
                    disabled={interactionBusy}
                    onOpenChange={setTextSettingsOpen}
                />
            ) : null}
        </>
    );
    const clearControl = props.prompt.trim() ? (
        <Tooltip title="清空提示词和参考内容">
            <button type="button" className="creation-chat-control is-clear is-action" onClick={props.onClearComposer} disabled={interactionBusy} aria-label="清空提示词和参考内容">
                <Trash2 />
                <span>清空</span>
            </button>
        </Tooltip>
    ) : null;
    const surface = (
        <SpotlightSurface
            ref={setComposerSurface}
            className={`creation-chat-composer is-${props.variant}${referenceDragOver ? " is-reference-drag-over" : ""}${props.compact ? " is-canvas-entry" : ""}`}
            data-expanded={expanded || Boolean(props.prompt) || props.attachments.length > 0}
            data-has-references={props.attachments.length > 0}
            onFocus={() => {
                setExpanded(true);
                setComposerFocused(true);
            }}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setComposerFocused(false);
            }}
            data-composer-empty={embedded && !props.prompt.trim() && props.attachments.length === 0 && !interactionBusy ? "true" : undefined}
            data-composer-visible={composerVisible ? "true" : undefined}
            contentClassName="contents"
            spotlightColor={embedded ? "transparent" : "color-mix(in srgb, var(--user-ink) 12%, transparent)"}
            spotlightRadius={280}
            onDragOver={(event) => {
                if (!hasCreationReferenceDrop(event.dataTransfer)) return;
                if (event.defaultPrevented) {
                    setReferenceDragOver(false);
                    return;
                }
                event.preventDefault();
                event.dataTransfer.dropEffect = interactionBusy ? "none" : "copy";
                setReferenceDragOver(!interactionBusy);
            }}
            onDragLeave={(event) => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setReferenceDragOver(false);
            }}
            onDrop={(event) => {
                setReferenceDragOver(false);
                // 引用标签已处理的文件替换不能再追加一遍。
                if (event.defaultPrevented || !hasCreationReferenceDrop(event.dataTransfer)) return;
                event.preventDefault();
                event.stopPropagation();
                if (interactionBusy) return;
                const drop = readCreationReferenceDrop(event.dataTransfer);
                if (drop) props.onReferenceDrop(drop);
            }}
        >
            {referenceDragOver || props.referenceDropBusy ? (
                <div className="creation-reference-drop-hint" role="status">
                    {props.referenceDropBusy ? "正在添加参考图…" : "松开添加参考图"}
                </div>
            ) : null}
            <div className="creation-chat-writing-surface">
                {props.attachments.length ? (
                    <div className="creation-reference-panel" aria-busy={interactionBusy}>
                        {trackState.canScrollLeft ? (
                            <button type="button" className="creation-reference-track-button is-left" onClick={() => scrollAttachmentTrack(-1)} aria-label="向左浏览参考内容">
                                <ChevronLeft />
                            </button>
                        ) : null}
                        <Reorder.Group
                            as="ul"
                            ref={attachmentTrackRef}
                            className="creation-reference-track"
                            axis="x"
                            values={props.attachments}
                            onReorder={props.onReorderAttachments}
                            layoutScroll
                            role="list"
                            aria-label="参考内容"
                            onScroll={updateTrackScrollState}
                        >
                            {referencesSupported ? (
                                <li className="creation-reference-add-slot">
                                    <button type="button" className="creation-reference-add-button" onClick={props.onOpenLibrary} disabled={interactionBusy || !canAddMoreReferences} aria-label={addReferenceLabel}>
                                        <Plus aria-hidden="true" />
                                    </button>
                                </li>
                            ) : null}
                            {props.attachments.map((item) => (
                                <Reorder.Item
                                    key={item.id}
                                    value={item}
                                    layout="position"
                                    drag={canDragReferences && !interactionBusy}
                                    className="creation-reference-stack-card"
                                    onPointerDown={beginCardDrag}
                                    onPointerMove={moveCardDrag}
                                    onPointerUp={endCardDrag}
                                    onPointerCancel={endCardDrag}
                                    onDragStart={() => setTrackState((current) => ({ ...current, isDragging: true }))}
                                    onDrag={(_, info) => {
                                        if (creationAttachmentKind(item) === "image") setDropTargetReferenceId(imageReferenceAtPoint(info.point.x, info.point.y)?.id || null);
                                    }}
                                    onDragEnd={(_, info) => {
                                        const target = imageReferenceAtPoint(info.point.x, info.point.y);
                                        setDropTargetReferenceId(null);
                                        setTrackState((current) => ({ ...current, isDragging: false }));
                                        if (target?.attachmentId && target.attachmentId !== item.id) props.onReplaceAttachment(target.attachmentId, item);
                                    }}
                                >
                                    <CreationAttachmentThumbnail item={item} onPreview={previewAttachment} onRemove={props.onRemoveAttachment} />
                                </Reorder.Item>
                            ))}
                        </Reorder.Group>
                        {trackState.canScrollRight ? (
                            <button type="button" className="creation-reference-track-button is-right" onClick={() => scrollAttachmentTrack(1)} aria-label="向右浏览参考内容">
                                <ChevronRight />
                            </button>
                        ) : null}
                    </div>
                ) : embedded && referencesSupported ? (
                    <button type="button" className="creation-reference-entry" aria-label={addReferenceLabel} onClick={props.onOpenLibrary} disabled={interactionBusy || !canAddMoreReferences}>
                        <span className="creation-reference-entry-back" aria-hidden="true" />
                        <span className="creation-reference-entry-front">
                            <Plus aria-hidden="true" />
                            <span>参考内容</span>
                        </span>
                    </button>
                ) : null}
                <div className="creation-chat-editor">
                    <div className="creation-chat-editor-input" style={props.variant === "empty" ? { height: promptHeight } : undefined}>
                        <CanvasResourceMentionTextarea
                            ref={props.composerFocusRef}
                            value={props.prompt}
                            references={props.references}
                            mentionMenuWidth={400}
                            mentionMenuLabels={{ connected: t("create.references.currentTitle"), search: "搜索技能或参考内容" }}
                            sendOnEnter
                            onFocus={props.onPromptFocus}
                            onChange={props.setPrompt}
                            onSubmit={props.onSubmit}
                            onContentSizeChange={props.variant === "empty" ? handlePromptContentSizeChange : undefined}
                            containerClassName={`creation-chat-mention-container${props.variant === "empty" ? " h-full" : ""}`}
                            className="creation-chat-mention-editor creation-scrollbar"
                            style={{ color: "var(--user-ink)" }}
                            placeholder={props.placeholderOverride || "输入创作想法，使用 @ 添加技能和参考内容"}
                            aria-label="创作提示词，可使用 @ 引用当前参考内容或技能；回车发送，Shift+回车换行"
                            spellCheck
                            disabled={interactionBusy}
                            activeDropReferenceId={dropTargetReferenceId}
                            onReferenceFilesDrop={(reference, files) => {
                                const target = props.references.find((item) => item.id === reference.id);
                                if (target?.attachmentId) props.onReplaceReferenceFiles(target.attachmentId, files);
                            }}
                        />
                    </div>
                </div>
            </div>
            <footer className="creation-chat-dock">
                <div className={`creation-chat-controls${homeToolbar ? " is-home-toolbar" : ""}`}>
                    {homeToolbar ? (
                        <>
                            <div className="creation-chat-control-group is-primary">
                                {modeControl}
                                {modelControl}
                                {parameterControls}
                            </div>
                            <div className="creation-chat-control-group is-auxiliary">
                                {utilityControls}
                                {clearControl}
                            </div>
                        </>
                    ) : (
                        <>
                            {modeControl}
                            <div className="creation-chat-control-group">{utilityControls}</div>
                            <span className="creation-dock-divider" aria-hidden="true" />
                            <div className="creation-chat-control-group">{modelControl}</div>
                            <span className="creation-dock-divider" aria-hidden="true" />
                            <div className="creation-chat-control-group">{parameterControls}</div>
                            {clearControl ? (
                                <>
                                    <span className="creation-dock-divider" aria-hidden="true" />
                                    <div className="creation-chat-control-group">{clearControl}</div>
                                </>
                            ) : null}
                        </>
                    )}
                </div>
                <div className="creation-composer-actions">
                    {showCost ? (
                        <span className="creation-submit-cost" title={audioPerSecond ? "按实际输出时长结算" : routeQuote ? modelQuoteDescription(routeQuote) : undefined}>
                            <CreditSymbol />
                            <span>{audioPerSecond ? `${formattedCredits}/秒` : routeQuote?.estimated ? `预估:${formattedCredits}` : formattedCredits}</span>
                        </span>
                    ) : null}
                    <Button type="text" className="creation-submit" disabled={interactionBusy || !canSubmit} onClick={props.onSubmit} aria-label={actionLabel} title={!canSubmit && !interactionBusy ? settingsError : actionLabel}>
                        {showWorkingGlow ? <WorkingGlow active color="var(--workspace-accent)" radius="50%" /> : null}
                        {showWorkingSpinner ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-5" aria-hidden="true" />}
                    </Button>
                </div>
            </footer>
            {props.mode === "image" || props.mode === "video" ? (
                <MediaSettingsNotice
                    config={{ ...props.config, model: props.model }}
                    capability={props.mode}
                    onChange={(field, value) => {
                        if (field === "size") props.setRatio(value);
                        else if (field === "quality") props.setQuality(value);
                        else if (field === "imageResolution") props.setImageResolution(value);
                        else if (field === "imageParameters") props.setImageParameters(value);
                        else if (field === "count") props.setCount(value);
                        else if (field === "videoSeconds") props.setSeconds(value);
                        else if (field === "vquality") props.setVideoQuality(value);
                    }}
                />
            ) : null}
            <CreationMediaPreviewModal
                url={previewUrl}
                storageKey={previewStorageKey}
                type={previewType}
                onClose={() => {
                    setPreviewUrl("");
                    setPreviewStorageKey(undefined);
                }}
            />
        </SpotlightSurface>
    );
    const composer = embedded ? (
        surface
    ) : (
        <HoverBorderGradient as="div" duration={2.2} containerClassName="creation-composer-shell" className="creation-composer-shell-inner">
            {surface}
        </HoverBorderGradient>
    );

    if (!promptOptimizerOpen) return composer;

    // 创作页附件使用 attachmentId，先在完整输入中定位已指定的帧，再由优化器筛选本次可见素材。
    const frameNodeId = (role: "first_frame" | "last_frame") => {
        const attachment = props.attachments.find((item) => "role" in item && item.role === role && creationAttachmentKind(item) === "image");
        return attachment && optimizerReferences.find((ref) => ref.attachmentId === attachment.id)?.nodeId;
    };
    return (
        <Suspense fallback={composer}>
            <CanvasPromptOptimizerDrawer
                open={promptOptimizerOpen}
                prompt={props.prompt}
                generationMode={props.mode === "video" ? "video" : "image"}
                targetModel={modelOptionName(props.model) || props.model}
                targetProtocol={priceChannel.modelCosts?.find((item) => item.model === modelOptionName(props.model))?.protocol || priceChannel.interfaceType}
                generationOptions={modelRequestOptions(props.config, props.mode === "video" ? "video" : "image")}
                videoOperation={props.mode === "video" && props.modelRequirements.input ? inferVideoOperation(props.modelRequirements.input) : undefined}
                frames={props.mode === "video" ? { start: frameNodeId("first_frame"), end: frameNodeId("last_frame") } : undefined}
                config={props.config}
                optimizerModel={props.config.textModel}
                references={optimizerReferences}
                provider={props.promptOptimizerProvider}
                onClose={() => setPromptOptimizerOpen(false)}
                onApply={props.setPrompt}
            >
                {composer}
            </CanvasPromptOptimizerDrawer>
        </Suspense>
    );
}

export type CreationHomeTab = "generate" | "canvas";

export function CreationEntryTabs({ tab, onChange }: { tab: CreationHomeTab; onChange: (tab: CreationHomeTab) => void }) {
    return (
        <div className="creation-entry-tabs" role="group" aria-label="创作入口">
            {(
                [
                    { value: "generate", label: "生成" },
                    { value: "canvas", label: "画布" },
                ] as const
            ).map(({ value, label }) => (
                <button key={value} type="button" data-entry={value} aria-pressed={tab === value} onClick={() => onChange(value)}>
                    {label}
                </button>
            ))}
        </div>
    );
}

function TextSettingsMenu({
    levels,
    value,
    resolvedLevel,
    onChange,
    streaming,
    onStreamingChange,
    disabled,
    onOpenChange,
}: {
    levels: ThinkingLevel[];
    value: ThinkingRequest;
    resolvedLevel: ThinkingLevel | "";
    onChange: (value: ThinkingRequest) => void;
    streaming: boolean;
    onStreamingChange: (value: boolean) => void;
    disabled: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
        onOpenChange?.(open && !disabled);
    }, [open, disabled, onOpenChange]);
    const panelId = useId();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const effectiveLevel = resolvedLevel || (value === "deep" ? levels.filter((level) => level !== "off" && level !== "max").at(-1) : value);
    const selectedLevel = value === "auto" ? "auto" : levels.includes(effectiveLevel as ThinkingLevel) ? (effectiveLevel as ThinkingLevel) : levels[0];
    const thinkingLabel = selectedLevel === "auto" ? "默认" : selectedLevel ? THINKING_LEVEL_LABELS[selectedLevel] : "不可调节";
    const streamingLabel = streaming ? "流式输出已开启" : "流式输出已关闭";
    const summary = levels.length ? thinkingLabel : streaming ? "流式" : "非流式";

    useEffect(() => {
        if (disabled) setOpen(false);
    }, [disabled]);

    return (
        <Popover
            open={open && !disabled}
            destroyOnHidden
            onOpenChange={(next) => setOpen(next && !disabled)}
            afterOpenChange={(visible) => {
                if (visible) panelRef.current?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled)")?.focus({ preventScroll: true });
            }}
            trigger="click"
            placement="topLeft"
            arrow={false}
            classNames={{ root: "creation-control-popover", container: "creation-control-popover-surface", content: "creation-control-popover-content" }}
            content={
                <div
                    ref={panelRef}
                    id={panelId}
                    className="creation-text-settings"
                    role="dialog"
                    aria-label="Agent 参数"
                    onKeyDown={(event) => {
                        if (event.key !== "Escape") return;
                        event.preventDefault();
                        event.stopPropagation();
                        setOpen(false);
                        triggerRef.current?.focus({ preventScroll: true });
                    }}
                >
                    {levels.length ? (
                        <SettingSection title="思考等级">
                            <ThinkingControl levels={levels} value={value} resolvedLevel={resolvedLevel} onChange={onChange} disabled={disabled} />
                        </SettingSection>
                    ) : null}
                    <div className="creation-text-streaming">
                        <span>流式输出</span>
                        <Switch size="sm" checked={streaming} onChange={onStreamingChange} disabled={disabled} aria-label="流式输出" />
                    </div>
                </div>
            }
        >
            <button
                ref={triggerRef}
                type="button"
                className="creation-chat-control is-parameter is-action creation-text-settings-trigger"
                disabled={disabled}
                aria-haspopup="dialog"
                aria-expanded={open && !disabled}
                aria-controls={open && !disabled ? panelId : undefined}
                aria-label={`Agent 参数：${levels.length ? `思考${thinkingLabel}` : "思考不可调节"}，${streamingLabel}`}
                onKeyDown={(event) => {
                    if (event.key !== "ArrowDown" || disabled) return;
                    event.preventDefault();
                    if (open) panelRef.current?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled)")?.focus({ preventScroll: true });
                    else setOpen(true);
                }}
            >
                <SlidersHorizontal aria-hidden="true" />
                <span>参数 · {summary}</span>
                <ChevronDown aria-hidden="true" className={open ? "is-open" : ""} />
            </button>
        </Popover>
    );
}

function GenerationSettingsMenu(props: ComposerProps & { onOpenChange?: (open: boolean) => void }) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    useEffect(() => {
        props.onOpenChange?.(open);
    }, [open, props.onOpenChange]);
    // 张数上限与发送时的实际单数保持一致。
    const imageBatchLimit = Math.min(15, useGenerationBatchLimit());
    const activeQualityOptions = props.imageProfile.quality.values.map((value) => qualityOptions.find((item) => item.value === value) || { value, label: imageQualityLabel(value), description: "模型支持的质量/分辨率" });
    const qualityLabel = activeQualityOptions.find((item) => item.value === props.quality)?.label || qualityOptions.find((item) => item.value === props.quality)?.label || props.quality || "自动";
    // 尺寸/比例/分辨率选项取同显示名分组内全部模型的并集，路由模型只决定发送参数。
    const mergedProfile = mergedImageCapabilityConfig(props.config, props.model || props.config.imageModel);
    const usesImageResolutionPicker = props.mode === "image" && supportsImageResolutionPresets(mergedProfile.size);
    const imageResolutionOptions = usesImageResolutionPicker ? buildImageResolutionOptions(mergedProfile.size.values) : [];
    const ratios = props.videoProfile.ratios;
    const referenceImageSize = props.mode === "image" && mergedProfile.size.allowCustom ? props.referenceImageSize : undefined;
    const referenceImageSizeValue = referenceImageSize ? String(referenceImageSize.width) + "x" + String(referenceImageSize.height) : "";
    const referenceImageSizeLabel = referenceImageSize ? String(referenceImageSize.width) + " × " + String(referenceImageSize.height) : "";
    const referenceImageSizeSelected = Boolean(referenceImageSizeValue && props.ratio === referenceImageSizeValue);
    const resolutions = props.mode === "video" ? props.videoProfile.resolutions.map((value) => ({ value: value.replace(/p$/i, ""), label: videoResolutionLabel(value) })) : resolutionOptions;
    const selectReferenceImageSize = () => {
        if (!referenceImageSizeValue) return;
        props.setRatio(referenceImageSizeValue);
    };
    const videoResolutionSupported = props.mode === "video" && resolutions.length > 0;
    const imageSummary = [
        ...(mergedProfile.size.parameter !== "none" ? [referenceImageSizeSelected ? referenceImageSizeLabel : usesImageResolutionPicker ? formatImageResolutionSize(props.ratio, imageResolutionOptions) : props.ratio] : []),
        ...(props.imageProfile.quality.supported ? [qualityLabel] : []),
        ...(imageBatchLimit > 1 ? [t("create.page.imageCount", { count: props.count })] : []),
    ].join(" · ");
    const videoRatioSupported = props.mode === "video" && ratios.length > 0;
    const summary = props.mode === "video" ? [...(videoRatioSupported ? [props.ratio] : []), ...(videoResolutionSupported ? [videoResolutionLabel(props.videoQuality)] : [])].join(" · ") : imageSummary;
    const panel =
        props.mode === "image" && props.imageProfile.parameters ? (
            <div className="creation-parameter-menu max-h-[65vh] overflow-y-auto">
                <ImageParameterFields
                    profile={props.imageProfile}
                    countLimit={imageBatchLimit}
                    config={{ size: props.ratio, quality: props.quality, imageResolution: props.imageResolution, imageParameters: props.imageParameters, count: props.count, transparentBackground: props.config.transparentBackground }}
                    onChange={(key, value) => {
                        const setters = {
                            size: props.setRatio,
                            quality: props.setQuality,
                            imageResolution: props.setImageResolution,
                            imageParameters: props.setImageParameters,
                            count: props.setCount,
                            transparentBackground: props.setTransparentBackground,
                        };
                        setters[key](value);
                    }}
                />
            </div>
        ) : (
            <div className="creation-parameter-menu">
                {props.mode === "image" ? (
                    <ImageSizePicker
                        profile={mergedProfile}
                        size={props.ratio}
                        quality={props.quality}
                        imageResolution={props.imageResolution}
                        onChange={(size, quality, resolution) => {
                            props.setRatio(size);
                            if (quality) props.setQuality(quality);
                            if (resolution) props.setImageResolution(resolution);
                        }}
                    />
                ) : videoRatioSupported ? (
                    <SettingSection title="画幅" value={props.ratio}>
                        <div className="creation-choice-grid is-ratio">
                            {ratios.map((value) => (
                                <button key={value} type="button" aria-pressed={value === props.ratio} className={value === props.ratio ? "is-selected" : ""} onClick={() => props.setRatio(value)}>
                                    <span className="creation-ratio-preview">
                                        <span style={ratioPreviewStyle(value)} />
                                    </span>
                                    <span>{value}</span>
                                </button>
                            ))}
                        </div>
                    </SettingSection>
                ) : null}
                {props.mode === "image" && referenceImageSizeValue ? (
                    <button type="button" className="creation-custom-trigger" onClick={selectReferenceImageSize}>
                        使用参考图尺寸 · {referenceImageSizeLabel}
                    </button>
                ) : null}
                {props.mode === "video" ? (
                    <>
                        {videoResolutionSupported ? (
                            <SettingSection title="清晰度" value={videoResolutionLabel(props.videoQuality)}>
                                <div className="creation-choice-grid is-resolution">
                                    {resolutions.map((option) => (
                                        <button key={option.value} type="button" aria-pressed={option.value === props.videoQuality} className={option.value === props.videoQuality ? "is-selected" : ""} onClick={() => props.setVideoQuality(option.value)}>
                                            {option.label}
                                        </button>
                                    ))}
                                </div>
                            </SettingSection>
                        ) : null}
                        {props.videoProfile.promptOptimization?.supported ? (
                            <label className="flex items-center justify-between gap-3 text-[var(--fs-sm)]">
                                <span>提示词优化</span>
                                <Switch aria-label="提示词优化" checked={props.config.videoPromptOptimization === "true"} onChange={(checked) => props.setVideoPromptOptimization(String(checked))} />
                            </label>
                        ) : null}
                    </>
                ) : (
                    <>
                        {props.imageProfile.quality.supported && !imageResolutionUsesQuality(mergedProfile) ? (
                            <SettingSection title={activeQualityOptions.some((item) => item.value === "1k" || item.value === "2k") ? "分辨率" : "图片质量"} value={qualityLabel}>
                                <div className="creation-choice-grid is-quality">
                                    {activeQualityOptions.map((option) => (
                                        <button key={option.value} type="button" aria-pressed={option.value === props.quality} className={option.value === props.quality ? "is-selected" : ""} onClick={() => props.setQuality(option.value)}>
                                            <span>{option.label}</span>
                                            <small>{option.description}</small>
                                        </button>
                                    ))}
                                </div>
                            </SettingSection>
                        ) : null}
                        {imageBatchLimit > 1 ? (
                            <SettingSection title="生成张数" value={`${props.count} 张`}>
                                <div className="creation-parameter-content">
                                    <div className="creation-choice-grid is-count">
                                        {countOptions
                                            .filter((option) => Number(option) <= imageBatchLimit)
                                            .map((option) => (
                                                <button key={option} type="button" aria-pressed={option === props.count} className={option === props.count ? "is-selected" : ""} onClick={() => props.setCount(option)}>
                                                    {option}
                                                </button>
                                            ))}
                                    </div>
                                    <label className="creation-custom-value">
                                        <span>自定义</span>
                                        <input
                                            inputMode="numeric"
                                            pattern="[0-9]*"
                                            value={props.count}
                                            onChange={(event) => props.setCount(String(Math.max(1, Math.min(imageBatchLimit, Number(event.target.value) || 1))))}
                                            aria-label={`生成张数，范围 1 到 ${imageBatchLimit}`}
                                        />
                                        <em>张</em>
                                    </label>
                                </div>
                            </SettingSection>
                        ) : null}
                    </>
                )}
            </div>
        );
    return (
        <Popover
            open={open}
            onOpenChange={setOpen}
            trigger="click"
            placement="bottom"
            arrow={false}
            classNames={{ root: "creation-control-popover", container: "creation-control-popover-surface", content: "creation-control-popover-content" }}
            content={panel}
        >
            <button type="button" className="creation-chat-control is-parameter is-action" aria-label={`生成设置：${summary}`}>
                <SlidersHorizontal />
                <span>{summary}</span>
                <ChevronDown className={open ? "is-open" : ""} />
            </button>
        </Popover>
    );
}

function SettingSection({ title, value, children }: { title: string; value?: string; children: ReactNode }) {
    return (
        <section className="creation-parameter-section">
            <header>
                <h3>{title}</h3>
                {value ? <span>{value}</span> : null}
            </header>
            {children}
        </section>
    );
}

// 首页与 Agent 共用离散档位滑条，保留模型默认意图，不把它提前固化为某个档位。
function ThinkingControl({ levels, value, resolvedLevel, onChange, disabled }: { levels: ThinkingLevel[]; value: ThinkingRequest; resolvedLevel: ThinkingLevel | ""; onChange: (value: ThinkingRequest) => void; disabled: boolean }) {
    if (!levels.length) return null;
    return (
        <div className="creation-thinking-inline">
            <ThinkingLevelSlider levels={levels} value={value} resolvedLevel={resolvedLevel} onChange={onChange} disabled={disabled} />
        </div>
    );
}

function DurationMenu({ profile, seconds, onChange, protocol, onOpenChange }: { profile: VideoCapabilityConfig; seconds: string; onChange: (value: string) => void; protocol?: string; onOpenChange?: (open: boolean) => void }) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
        onOpenChange?.(open);
    }, [open, onOpenChange]);
    const value = Number(normalizeVideoValue(profile, { seconds }, protocol).seconds);
    const presets = profile.duration.selection === "enum" ? videoDurationOptions(profile) : [];
    const fallbackPreset = presets.length ? presets : [profile.duration.default];
    const min = profile.duration.selection === "range" ? profile.duration.min || 1 : Math.min(...fallbackPreset);
    const max = profile.duration.selection === "range" ? Math.max(min, profile.duration.max || min) : Math.max(...fallbackPreset);
    const step = Math.max(1, profile.duration.step || 1);
    const durationControl =
        profile.duration.selection === "range" ? (
            <>
                <input className="h-8 w-full" style={{ accentColor: "var(--workspace-accent)" }} type="range" min={min} max={max} step={step} value={value} aria-label="视频时长（秒）" onChange={(event) => onChange(event.target.value)} />
                <div className="flex justify-between px-0.5 text-[var(--fs-tiny)] text-[var(--user-ink-muted)]">
                    <span>{min}s</span>
                    <span>{max}s</span>
                </div>
                <label className="creation-custom-value is-duration">
                    <span>自定义时长</span>
                    <span className="creation-duration-custom-field">
                        <input
                            type="number"
                            min={min}
                            max={max}
                            step={step}
                            inputMode="numeric"
                            value={seconds}
                            onFocus={(event) => event.currentTarget.select()}
                            onBlur={() => onChange(String(value))}
                            onChange={(event) => onChange(event.target.value)}
                            aria-label="自定义视频时长，单位秒"
                        />
                        <em>秒</em>
                    </span>
                </label>
            </>
        ) : (
            <div className="creation-duration-choices">
                {presets.map((item) => (
                    <button key={item} type="button" className={item === value ? "is-selected" : ""} onClick={() => onChange(String(item))}>
                        {item}s
                    </button>
                ))}
            </div>
        );
    return (
        <Popover
            open={open}
            onOpenChange={setOpen}
            trigger="click"
            placement="bottom"
            arrow={false}
            classNames={{ root: "creation-control-popover", container: "creation-control-popover-surface", content: "creation-control-popover-content" }}
            content={
                <div className="creation-duration-menu">
                    <div className="creation-duration-heading">
                        <span>时长</span>
                        <strong>{value} 秒</strong>
                    </div>
                    {durationControl}
                </div>
            }
        >
            <button type="button" className="creation-chat-control is-duration is-parameter is-action" aria-label={`视频时长：${value}秒`}>
                <Clock3 />
                <span>{value}s</span>
                <ChevronDown className={open ? "is-open" : ""} />
            </button>
        </Popover>
    );
}

function ratioPreviewStyle(value: string) {
    const [width, height] = value.replace("x", ":").split(":").map(Number);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { width: 10, height: 10 };
    // 画幅容器的可用空间是 14×10；同时计算宽高，避免 CSS 的 max-width/max-height 把宽银幕比例压扁。
    const scale = Math.min(14 / width, 10 / height);
    return { width: Math.max(4, Math.round(width * scale)), height: Math.max(4, Math.round(height * scale)) };
}
