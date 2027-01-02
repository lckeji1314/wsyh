import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { workspacePath, workspaceTeamId } from "@/lib/workspace-routes";
import { captureSkillLibraryAccess, hasSkillLibraryAccess, isSkillLibraryAccessCurrent, useSkillLibraryAccess } from "@/lib/skill-access";
import { createPortal } from "react-dom";
import { App, Button, Spin } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { useReducedMotion } from "motion/react";
import { useNavigate } from "react-router";
import { Trans, useTranslation } from "react-i18next";

import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { useWorkspaceSidebarExtension } from "@/components/layout/workspace-sidebar-extension";
import { useSetWorkspaceCreationFocus } from "@/components/layout/workspace-top-bar-extension";
import { generationErrorCode, generationErrorMessage, generationHistoryErrorMessage } from "@/lib/generation-error";
import { creationMessageMayHaveExternalVideoResult } from "@/lib/creation-message-recovery";
import { useGenerationBatchLimit } from "@/lib/generation-batch-limit";
import { isGenerationCostUncertainError } from "@/lib/canvas/canvas-generation-batch";
import { canvasResourceMentionToken, displayCanvasResourceMentions, canvasSkillMentionToken } from "@/lib/canvas/canvas-resource-references";
import { imageParameterRequest } from "@/lib/image-parameters";
import { creationResultAssetIds, creationResultStorageKeysForMessage } from "@/lib/canvas/canvas-asset-handoff";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope, isUserSessionInvalidated } from "@/lib/user-scope";
import { audioUploadTitleFromFileName } from "@/lib/audio-upload-title";
import { continueCreationConversationOnCanvas } from "@/services/creation-canvas-conversation";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { useExternalAssetSources } from "@/hooks/use-external-asset-sources";
import { LEGACY_TEXT_THINKING_CONFIG, isThinkingLevel, resolveThinkingLevel, thinkingLevelsFor, type ThinkingLevel, type ThinkingRequest } from "@/lib/text-thinking";
import { modelCapabilityConfigFor, referenceImageBoundsError, videoCombinationError, videoDurationAllowed, videoDurationOptions } from "@/lib/model-capabilities";
import { resolveGenerationWorkflowExecution } from "@/lib/generation-workflow-execution";
import { preserveImageSettings as normalizeImageValue, mediaSettingIssues } from "@/lib/media-settings";
import { inferVideoOperation, modelGroupReferenceLimits, resolveCompatibleModel, modelCompatibilityError, mergedImageCapabilityConfig, type ModelRequirements } from "@/lib/model-selection";
import { modelGenerationReferences } from "@/lib/model-generation";
import type { MediaResult as EditedMedia } from "@/components/creative-tools/media-tools";
import { resourceStorageKey } from "@/services/api/resources";
import type { BackendGenerationResult } from "@/services/api/generation-task";
import type { Skill } from "@/services/api/skills";
import type { GenerationTask } from "@/services/api/task-center";
import { loadCreationConversations, pendingCreationTaskIds, removeCreationConversationSnapshot, saveCreationConversations, updateCreationConversationSnapshot } from "@/services/creation-conversation-store";
import { creationHistoryAPI } from "@/services/api/creation-history";
import { CreationHistorySync } from "@/services/creation-history-sync";
import { creationHistoryMedia, restoreHistoryMedia } from "@/services/creation-history-media";
import { readCreationHistoryCache, waitForCreationHistoryWrites, writeCreationHistoryCache } from "@/services/creation-conversation-history";
import { clearCreationConversationSnapshot, mergeCreationConversationSnapshot, readCreationConversationSnapshot, writeCreationConversationSnapshot } from "@/services/creation-conversation-snapshot";
import { resolveModelChannel, resolveModelRequestConfig, selectableModelsByCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { loadAssetsForUse, saveRemoteUserDataNow } from "@/services/user-data-sync";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useUserStore } from "@/stores/use-user-store";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import type { PromptOptimizerProvider } from "@/lib/plugins/plugin-types";
import { promptOptimizerPlugin, PROMPT_OPTIMIZER_PLUGIN_ID } from "@/lib/plugins/builtin/prompt-optimizer";
import { createPluginHostContext } from "@/services/plugin-host";
import { usePluginStore } from "@/stores/use-plugin-store";
import {
    buildCreationMentionReferences,
    expandCreationPrompt,
    reconcileCreationAttachmentLimit,
    reconcileCreationAttachmentLimits,
    removeCreationReferenceTokens,
    replaceCreationAttachmentReference,
    selectedCreationReferences,
    type CreationReference,
} from "./creation-references";
import {
    creationAttachmentFromAsset,
    creationAttachmentFromVideoAsset,
    creationAttachmentFromAudio,
    creationAttachmentFromDocument,
    creationAttachmentFromImage,
    creationAttachmentFromVideo,
    creationAttachmentKind,
    creationAudioAsset,
    creationFileAccepted,
    creationImageAsset,
    creationMediaAspectRatio,
    creationUploadAccept,
    creationVideoAsset,
    removeCreationAttachment,
    splitCreationAttachments,
    type CreationAttachment,
} from "./creation-assets";
import { creationLibraryDisabledReason, creationLibrarySelectionToAttachments } from "./creation-library";
import { defaultCreationMode, modeLabels, type CreationConversation, type CreationMessage, type CreationMode, type CreationRetryContext, type CreationSettings, type CreationShotRailEntry, type CreationStatus } from "./creation-types";
import {
    attachCreationTaskContexts,
    completedCreationGenerationTask,
    conversationTimestamp,
    creationMessageNeedsResultSync,
    creationShotRail,
    isImageAttachment,
    isVideoAttachment,
    materializeCreationTaskResults,
    newConversation,
    newMessage,
    reconcileCreationTaskMessages,
    type PersistedCreationTask,
} from "./creation-conversations";
import { preloadableLazy } from "@/lib/preloadable-lazy";
import { CreationComposer, CreationEmptySuggest, CreationEntryTabs, CreationWorkspaceToolbar, creationAssetCategoryLabels } from "./creation-workspace";
import { CreationHistorySidebar } from "./creation-workspace-history";
import { creationInspirationAttachments } from "./creation-inspirations";
import { appendCreationReference, creationAttachmentFromResult, type CreationReferenceDrop } from "./creation-reference-drop";
import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { CreationRecentCanvases } from "./creation-recent-canvases";
import { CreationFeatureShowcase } from "./creation-feature-showcase";
import { CreationToolMenu } from "./creation-tool-menu";
import { openCanvasAgentLaunch, type CanvasAgentLaunchAttachment } from "@/services/canvas-agent-launch";
import "./creation-thread.css";
import "./creation-entry.css";
import { createCreationSubmitGate } from "./creation-submit-gate";
import { useCreationConversationRoute } from "./use-creation-conversation-route";
import { creationVideoConfig, creationVideoSettings, creationAudioSettings, creationInputIssue, creationModelField } from "./creation-generation-config";
import { trackSiteTrafficAction } from "@/services/site-traffic";

const CreationMessageView = preloadableLazy(async () => ({ default: (await import("./creation-workspace-messages")).CreationMessageView }));
const AssetLibraryPickerModal = lazy(() => import("@/components/assets/asset-library-picker-modal").then((module) => ({ default: module.AssetLibraryPickerModal })));
const InspirationHall = lazy(() => import("@/pages/inspirations"));
const MemoizedInspirationHall = memo(function InspirationHallSection({ onUse }: { onUse: (item: CreationInspiration) => void }) {
    return <InspirationHall onUse={onUse} />;
});
const loadCreationRuntime = () => import("./creation-runtime");
type CreationRuntime = Awaited<ReturnType<typeof loadCreationRuntime>>;
const emptySkills: Skill[] = [];

// Empty conversations have no persisted input. Their drafts live only for this sign-in.
const landingDrafts = new WeakMap<AbortSignal, { conversationId: string; prompt: string; attachments: CreationAttachment[]; references: CreationReference[] }>();
type PendingCreationChange = { item: CreationInspiration } | { tab: "generate" | "canvas" } | { mode: CreationMode; seed?: string };

const TEXT_STREAMING_PREF_KEY = "creation.composer.text-streaming";
// 思考档位按模型分别记住：{ [model]: level }。只存小型 UI 偏好。
const TEXT_THINKING_LEVELS_PREF_KEY = "creation.composer.text-thinking-levels";

function readThinkingLevelPrefs(): Record<string, ThinkingLevel> {
    try {
        const parsed = JSON.parse(window.localStorage.getItem(TEXT_THINKING_LEVELS_PREF_KEY) || "{}") as Record<string, unknown>;
        return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, ThinkingLevel] => isThinkingLevel(entry[1])));
    } catch {
        return {};
    }
}

function writeThinkingLevelPrefs(value: Record<string, ThinkingLevel>) {
    try {
        window.localStorage.setItem(TEXT_THINKING_LEVELS_PREF_KEY, JSON.stringify(value));
    } catch {
        // 存储不可用：仅当前会话生效
    }
}

function readComposerPref(key: string, fallback: boolean): boolean {
    try {
        const stored = window.localStorage.getItem(key);
        return stored === null ? fallback : stored === "1";
    } catch {
        return fallback;
    }
}
function writeComposerPref(key: string, value: boolean) {
    try {
        window.localStorage.setItem(key, value ? "1" : "0");
    } catch {
        // 存储不可用（隐私模式/禁用）：仅当前会话生效，忽略
    }
}

function readRequestedConversationId(): string {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("conversation")?.trim() || "";
}

function resolveInitialConversationId(conversations: readonly CreationConversation[]): string {
    if (!conversations.length) return "";
    const requested = readRequestedConversationId();
    if (requested && requested !== "new" && conversations.some((item) => item.id === requested)) return requested;
    return (conversations.find((item) => item.messages.length > 0) || conversations[0]).id;
}

function resolvePreferredCreationMode(): CreationMode {
    if (workspaceTeamId) return "text";
    return useCreationPreferencesStore.getState().preferences.mode || defaultCreationMode;
}

export default function CreatePage() {
    const sidebarExtension = useWorkspaceSidebarExtension();
    const { t } = useTranslation();
    const { message: toast, modal } = App.useApp();
    const navigate = useNavigate();
    const [entryTab, setEntryTab] = useState<"generate" | "canvas">("generate");
    const [canvasLaunchBusy, setCanvasLaunchBusy] = useState(false);
    const canvasLaunchRef = useRef(false);
    const initialMode = resolvePreferredCreationMode();
    const generateModeRef = useRef<CreationMode>(initialMode);
    const manualModeChangedRef = useRef(false);
    const restoredConversationKeyRef = useRef("");
    const pendingConversationModelRef = useRef<{ scope: string; conversationId: string; mode: CreationMode; model: string } | null>(null);
    const [openingCanvas, setOpeningCanvas] = useState(false);
    const openingCanvasRef = useRef(false);
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const config = useEffectiveConfig();
    const modelCatalogStatus = useModelCatalogStore((state) => state.status);
    const composerPreferencesHydrated = useCreationPreferencesStore((state) => state.hydrated);
    const rememberMode = useCreationPreferencesStore((state) => state.rememberMode);
    const rememberedModels = useCreationPreferencesStore((state) => state.preferences.models);
    const rememberModel = useCreationPreferencesStore((state) => state.rememberModel);
    const rememberImageSettings = useCreationPreferencesStore((state) => state.rememberImageSettings);
    const rememberVideoSettings = useCreationPreferencesStore((state) => state.rememberVideoSettings);
    const promptOptimizerInstallation = usePluginStore((state) => state.installations.find((item) => item.manifest.id === PROMPT_OPTIMIZER_PLUGIN_ID));
    const promptOptimizerEnabled = usePluginStore((state) => state.pluginStates[PROMPT_OPTIMIZER_PLUGIN_ID]?.effectiveEnabled ?? Boolean(state.installations.find((item) => item.manifest.id === PROMPT_OPTIMIZER_PLUGIN_ID)?.enabled));
    const promptOptimizerProvider = useMemo<PromptOptimizerProvider | null>(() => {
        if (!promptOptimizerEnabled || !promptOptimizerInstallation || !promptOptimizerPlugin.createPromptOptimizer) return null;
        return promptOptimizerPlugin.createPromptOptimizer(createPluginHostContext(promptOptimizerPlugin, promptOptimizerInstallation, config));
    }, [config, promptOptimizerEnabled, promptOptimizerInstallation]);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const assets = useAssetStore((state) => state.assets);
    const addAsset = useAssetStore((state) => state.addAsset);
    const userId = useUserStore((state) => state.user?.id || null);
    const userRole = useUserStore((state) => state.user?.role);
    const userSessionHydrated = useUserStore((state) => state.hydrated);
    // 一次可选张数按账号同时任务数，硬上限仍为 15；每张图仍拆成独立任务提交。
    const imageBatchLimit = Math.min(15, useGenerationBatchLimit());
    const activeConversationScope = getActiveUserScope();
    const initialConversationSnapshot = userSessionHydrated ? readCreationConversationSnapshot<CreationConversation>(activeConversationScope) : null;
    const draftSession = useMemo(() => {
        if (workspaceTeamId || !userSessionHydrated || isUserSessionInvalidated()) return;
        const current = captureUserSession();
        return current.scope === activeConversationScope ? current.signal : undefined;
    }, [userSessionHydrated, activeConversationScope]);
    const [initialDraft] = useState(() => {
        const saved = draftSession && landingDrafts.get(draftSession);
        const requested = readRequestedConversationId();
        if (!saved || (requested && requested !== saved.conversationId)) return;
        if (initialConversationSnapshot?.some((item) => item.id === saved.conversationId && !item.messages.length)) return saved;
    });
    const [pendingChange, setPendingChange] = useState<PendingCreationChange | null>(null);
    const [conversations, setConversations] = useState<CreationConversation[]>(() => initialConversationSnapshot || []);
    const conversationsRef = useRef<CreationConversation[]>(initialConversationSnapshot || []);
    const pinOperationsRef = useRef(new Map<string, symbol>());
    const renameOperationsRef = useRef(new Map<string, symbol>());
    const [activeId, setActiveId] = useState(() => initialDraft?.conversationId || resolveInitialConversationId(initialConversationSnapshot || []));
    const activeIdRef = useRef(activeId);
    const [hydrated, setHydrated] = useState(() => Boolean(initialConversationSnapshot?.length));
    const [conversationStorageReady, setConversationStorageReady] = useState(false);
    const [conversationStorageError, setConversationStorageError] = useState("");
    const [conversationLoadAttempt, setConversationLoadAttempt] = useState(0);
    const historySessionRef = useRef<CreationHistorySync | null>(null);
    const historyTimerRef = useRef<number | null>(null);
    const remoteHistorySnapshots = useRef(new WeakSet<CreationConversation[]>());
    const [conversationScope, setConversationScope] = useState<string | null>(() => (initialConversationSnapshot ? activeConversationScope : null));
    const [mode, setMode] = useState<CreationMode>(initialMode);
    const [prompt, setPrompt] = useState(initialDraft?.prompt ?? "");
    const [attachments, setAttachments] = useState<CreationAttachment[]>(initialDraft?.attachments ?? []);
    const promptRef = useRef(prompt);
    const attachmentsRef = useRef(attachments);
    const [draftReferences, setDraftReferences] = useState<CreationReference[]>(initialDraft?.references ?? []);
    const canUseSkills = useSkillLibraryAccess();
    const [skillCatalog, setSkillCatalog] = useState<{ userId: string | null; skills: Skill[]; status: "idle" | "loading" | "ready" | "error" }>({ userId, skills: emptySkills, status: "idle" });
    const addedSkills = canUseSkills && skillCatalog.userId === userId ? skillCatalog.skills : emptySkills;
    const skillLoadStatus = skillCatalog.userId === userId ? skillCatalog.status : "idle";
    const addedSkillsRequestedRef = useRef(false);
    const [ratio, setRatio] = useState("16:9");
    const [seconds, setSeconds] = useState("6");
    const [quality, setQuality] = useState("auto");
    const [imageResolution, setImageResolution] = useState("auto");
    const [imageParameters, setImageParameters] = useState("{}");
    const [videoQuality, setVideoQuality] = useState(config.vquality || "720");
    const [videoPromptOptimization, setVideoPromptOptimization] = useState<string | undefined>();
    const [count, setCount] = useState(String(Math.max(1, Math.min(4, Number(config.count) || 1))));
    const [textStreaming, setTextStreaming] = useState(() => readComposerPref(TEXT_STREAMING_PREF_KEY, true));
    const [textThinkingPrefs, setTextThinkingPrefs] = useState(readThinkingLevelPrefs);
    const [generationBusy, setBusy] = useState(false);
    const [inspirationLoading, setInspirationLoading] = useState(false);
    const inspirationUseRef = useRef<AbortController | null>(null);
    const busy = generationBusy || inspirationLoading || canvasLaunchBusy;
    const historyCanSelect = userSessionHydrated && hydrated && conversationStorageReady && conversationScope === activeConversationScope && !busy && !openingCanvas;
    const historyCanSelectRef = useRef(historyCanSelect);
    historyCanSelectRef.current = historyCanSelect;
    const [referenceReplacementBusy, setReferenceReplacementBusy] = useState(false);
    const [referenceDropBusy, setReferenceDropBusy] = useState(false);
    const referenceDropLock = useRef(false);
    const { openAuth } = useAuthEntry();
    const [libraryOpen, setLibraryOpen] = useState(false);
    const [frameTarget, setFrameTarget] = useState<string>();
    const requireCreationLogin = useCallback(() => {
        if (useUserStore.getState().user) return true;
        setLibraryOpen(false);
        openAuth();
        return false;
    }, [openAuth]);
    const startPromptRef = useRef<((nextMode: CreationMode, nextPrompt: string, nextAttachments: CreationAttachment[], append: boolean) => void) | null>(null);
    useEffect(() => {
        inspirationUseRef.current?.abort();
        inspirationUseRef.current = null;
        setInspirationLoading(false);
        return () => {
            const pending = inspirationUseRef.current;
            inspirationUseRef.current = null;
            pending?.abort();
        };
    }, [userId, userSessionHydrated]);
    const applyInspiration = useCallback(
        async (item: CreationInspiration, append: boolean) => {
            if (item.mode === "canvas" || busy || referenceReplacementBusy || referenceDropBusy || inspirationUseRef.current) return;
            if (item.references?.some((reference) => reference.resourceId) && !requireCreationLogin()) return;
            const controller = new AbortController();
            inspirationUseRef.current = controller;
            setInspirationLoading(true);
            const stopLoading = toast.loading(t("create.flow.inspirationBusy"), 0);
            try {
                const session = captureUserSession();
                const prepared = await creationInspirationAttachments(item, controller.signal);
                assertCurrentUserSession(session);
                if (controller.signal.aborted || inspirationUseRef.current !== controller) return;
                startPromptRef.current?.(item.mode, item.prompt.trim(), prepared, append);
            } catch (error) {
                if (!controller.signal.aborted && inspirationUseRef.current === controller && !(error instanceof DOMException && error.name === "AbortError")) toast.error(error instanceof Error ? error.message : t("create.flow.inspirationError"));
            } finally {
                stopLoading();
                if (inspirationUseRef.current === controller) {
                    inspirationUseRef.current = null;
                    setInspirationLoading(false);
                }
            }
        },
        [busy, referenceReplacementBusy, referenceDropBusy, requireCreationLogin, toast, t],
    );
    const handleUseInspiration = useCallback(
        (item: CreationInspiration) => {
            if (item.mode === "canvas" || busy || referenceReplacementBusy || referenceDropBusy) return;
            if (promptRef.current.trim() || attachmentsRef.current.length) setPendingChange({ item });
            else void applyInspiration(item, false);
        },
        [busy, referenceReplacementBusy, referenceDropBusy, applyInspiration],
    );
    const openReferenceLibrary = (target?: string) => {
        if (!requireCreationLogin()) return;
        setFrameTarget(target);
        setLibraryOpen(true);
    };
    const externalAssetSources = useExternalAssetSources(libraryOpen && !workspaceTeamId);
    const abortRef = useRef<AbortController | null>(null);
    const composerFocusRef = useRef<HTMLTextAreaElement>(null);
    const threadScrollRef = useRef<HTMLElement>(null);
    const reducedMotion = useReducedMotion();
    const followLatestMessageRef = useRef(true);
    const taskSyncWarningRef = useRef(false);
    const activeGenerationTaskIdsRef = useRef(new Set<string>());
    const retryPreparingRef = useRef(new Set<string>());
    const submitGateRef = useRef(createCreationSubmitGate());
    const pendingRetryRef = useRef<{ context: CreationRetryContext; lockKey: string } | null>(null);
    const [retrySequence, setRetrySequence] = useState(0);
    // 递增即重建恢复监听：订阅服务会缓存已结束的任务快照，任务被重新拉起或交接时需要重新订阅。
    const [recoveryEpoch, setRecoveryEpoch] = useState(0);
    const resultRefreshIdsRef = useRef(new Set<string>());
    const [resultRefreshIds, setResultRefreshIds] = useState<ReadonlySet<string>>(() => new Set());
    const resultRefreshControllersRef = useRef(new Set<AbortController>());
    const [composerPreferencesInitialized, setComposerPreferencesInitialized] = useState(false);
    promptRef.current = prompt;
    attachmentsRef.current = attachments;

    const applyConversationModelAndMode = useCallback(
        (conversation: CreationConversation) => {
            pendingConversationModelRef.current = null;
            const latestWithMode = [...conversation.messages].reverse().find((message) => Boolean(message.mode));
            if (latestWithMode?.mode) {
                const nextMode: CreationMode = workspaceTeamId ? "text" : latestWithMode.mode;
                generateModeRef.current = nextMode;
                setMode(nextMode);
                const latestModelForMode = [...conversation.messages].reverse().find((message) => message.mode === nextMode && Boolean(message.model))?.model;
                if (latestModelForMode) {
                    const currentConfig = useConfigStore.getState().config;
                    const available = selectableModelsByCapability(config, nextMode);
                    const modelField = creationModelField(nextMode);
                    if (available.includes(latestModelForMode)) {
                        if (currentConfig[modelField] !== latestModelForMode) {
                            updateConfig(modelField, latestModelForMode);
                            rememberModel(nextMode, latestModelForMode);
                        }
                    } else if (modelCatalogStatus !== "ready") {
                        pendingConversationModelRef.current = { scope: activeConversationScope, conversationId: conversation.id, mode: nextMode, model: latestModelForMode };
                    }
                }
                const latestSettings = [...conversation.messages].reverse().find((message) => message.mode === nextMode && message.settings)?.settings;
                const restored = nextMode === "audio" ? latestSettings?.audio : nextMode === "model" ? latestSettings?.model : undefined;
                if (restored) for (const [key, value] of Object.entries(restored)) updateConfig(key as keyof AiConfig, value as never);
                return;
            }
            const fallbackMode = resolvePreferredCreationMode();
            generateModeRef.current = fallbackMode;
            setMode(fallbackMode);
        },
        [activeConversationScope, config, modelCatalogStatus, rememberModel, updateConfig],
    );

    const activeConversation = useMemo(() => (conversationScope === activeConversationScope ? conversations.find((item) => item.id === activeId) || conversations[0] : undefined), [activeConversationScope, activeId, conversationScope, conversations]);
    useEffect(() => {
        if (!userSessionHydrated) {
            restoredConversationKeyRef.current = "";
            pendingConversationModelRef.current = null;
            return;
        }
        if (!activeConversation) return;
        const restoreKey = `${activeConversationScope}:${activeConversation.id}:${activeConversation.messages.length > 0 ? "messages" : "empty"}`;
        if (restoredConversationKeyRef.current === restoreKey) return;
        restoredConversationKeyRef.current = restoreKey;
        setEntryTab("generate");
        applyConversationModelAndMode(activeConversation);
        // Restore on conversation selection / initial message hydration without overriding manual choices during stream updates.
    }, [activeConversation, activeConversationScope, applyConversationModelAndMode, userSessionHydrated]);
    useEffect(() => {
        const pending = pendingConversationModelRef.current;
        if (!pending) return;
        if (!userSessionHydrated || pending.scope !== activeConversationScope || pending.conversationId !== activeConversation?.id) {
            pendingConversationModelRef.current = null;
            return;
        }
        if (modelCatalogStatus !== "ready") return;
        // 目录晚到时只补回模型，不重新恢复模式/参数；手动选择会撤销这次等待。
        pendingConversationModelRef.current = null;
        if (!selectableModelsByCapability(config, pending.mode).includes(pending.model)) return;
        updateConfig(creationModelField(pending.mode), pending.model);
        rememberModel(pending.mode, pending.model);
    }, [activeConversation?.id, activeConversationScope, config, modelCatalogStatus, rememberModel, updateConfig, userSessionHydrated]);
    const requestedModel = (mode === "model" ? rememberedModels?.model : undefined) || config[creationModelField(mode)];
    const modeModels = selectableModelsByCapability(config, mode);
    const preferredModel = (mode === "audio" || mode === "model") && !modeModels.includes(requestedModel) ? modeModels[0] || "" : requestedModel;
    const hasPrompt = Boolean(prompt.trim());
    const modelRequirements = useMemo<ModelRequirements>(
        () => ({
            capability: mode,
            operation: mode === "model" ? config.modelOperation || "text_to_model" : undefined,
            input: {
                textCount: hasPrompt ? 1 : 0,
                imageCount: attachments.filter(isImageAttachment).length,
                videoCount: attachments.filter(isVideoAttachment).length,
                audioCount: attachments.filter((attachment) => creationAttachmentKind(attachment) === "audio").length,
                characterCount: 0,
            },
            videoSeconds: mode === "video" ? seconds : undefined,
            imageSize: mode === "image" ? ratio : undefined,
            options:
                mode === "image"
                    ? (imageParameterRequest(modelCapabilityConfigFor(config, preferredModel).image!, { ...config, size: ratio, imageResolution, quality, count, imageParameters }) ?? {
                          size: ratio,
                          imageResolution,
                          quality,
                          count: Number(count),
                          transparentBackground: config.transparentBackground === "true",
                      })
                    : mode === "video"
                      ? { size: ratio, videoSeconds: Number(seconds), vquality: videoQuality, ...(videoPromptOptimization !== undefined ? { videoPromptOptimization: videoPromptOptimization === "true" } : {}) }
                      : {},
        }),
        [attachments, config, preferredModel, count, hasPrompt, imageResolution, imageParameters, mode, quality, ratio, seconds, videoQuality, videoPromptOptimization],
    );
    const selectedModel = resolveCompatibleModel(config, preferredModel, modelRequirements) || preferredModel;
    const generationConfig = useMemo(
        () =>
            mode === "video"
                ? creationVideoConfig(config, selectedModel, { ratio, seconds, videoQuality, videoPromptOptimization })
                : mode === "image"
                  ? { ...config, model: selectedModel, imageModel: selectedModel, size: ratio, quality, imageResolution, imageParameters, count }
                  : { ...config, model: selectedModel, ...(mode === "audio" || mode === "model" ? { taskWorkflowProvider: "model" as const } : {}) },
        [config, mode, ratio, seconds, selectedModel, videoQuality, videoPromptOptimization, quality, imageResolution, imageParameters, count],
    );
    const imageProfile = useMemo(() => modelCapabilityConfigFor(config, selectedModel).image!, [config, selectedModel]);
    const videoProfile = useMemo(() => modelCapabilityConfigFor(config, selectedModel).video!, [config, selectedModel]);
    const textThinkingConfig = useMemo(() => (mode === "text" ? modelCapabilityConfigFor(config, selectedModel).text?.thinking || LEGACY_TEXT_THINKING_CONFIG : undefined), [config, mode, selectedModel]);
    const textThinkingLevels = useMemo(() => thinkingLevelsFor(textThinkingConfig), [textThinkingConfig]);
    // 记住的档位已不被模型支持时按后端同一规则就近取档；没记住时用模型默认值。
    const textThinkingLevel = resolveThinkingLevel(textThinkingConfig, textThinkingPrefs[selectedModel] || "auto");
    const textThinkingRequest = textThinkingPrefs[selectedModel] || "auto";
    const setTextThinkingLevel = (level: ThinkingRequest) => {
        setTextThinkingPrefs((current) => {
            const next = { ...current };
            if (isThinkingLevel(level)) next[selectedModel] = level;
            else delete next[selectedModel];
            writeThinkingLevelPrefs(next);
            return next;
        });
    };
    // 同名逻辑模型可能把文生视频、图生视频和全模态参考拆到不同路由。
    // 入口需要展示整个模型组的引用能力，添加素材后再由兼容路由选择具体模型。
    const videoReferenceLimits = useMemo(
        () =>
            mode === "model"
                ? { maxImages: config.modelOperation === "multiview_to_model" ? 4 : config.modelOperation === "image_to_model" ? 1 : 0, maxVideos: 0, maxAudios: 0 }
                : mode === "video" || mode === "audio"
                  ? modelGroupReferenceLimits(config, preferredModel || selectedModel, mode) || { maxImages: 0, maxVideos: 0, maxAudios: 0 }
                  : undefined,
        [config, mode, preferredModel, selectedModel],
    );
    const maxReferences = videoReferenceLimits ? videoReferenceLimits.maxImages + videoReferenceLimits.maxVideos + videoReferenceLimits.maxAudios : mode === "image" ? imageProfile.references.maxImages : 6;
    const referenceImageSize = useMemo(() => {
        const imageAttachments = attachments.filter(isImageAttachment);
        if (imageAttachments.length !== 1) return undefined;
        const { width, height } = imageAttachments[0];
        if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) return undefined;
        return { width, height };
    }, [attachments]);
    const mentionReferences = useMemo(
        () =>
            buildCreationMentionReferences(
                canUseSkills ? addedSkills : [],
                attachments,
                draftReferences.filter((reference) => canUseSkills || (reference.kind !== "skill" && !reference.skill)),
            ),
        [addedSkills, attachments, draftReferences, canUseSkills],
    );
    const isEmpty = !activeConversation?.messages.length;
    const showHome = isEmpty || entryTab === "canvas";
    const draftOwner = useRef({ session: draftSession, scope: activeConversationScope });
    useLayoutEffect(() => {
        setPendingChange(null);
        setLibraryOpen(false);
        setFrameTarget(undefined);
    }, [draftSession, activeId]);
    useLayoutEffect(() => {
        if (draftOwner.current.session !== draftSession) {
            const previous = draftOwner.current;
            draftOwner.current = { session: draftSession, scope: activeConversationScope };
            if (previous.session) {
                // The inline sign-in prompt keeps the guest's unsent plain text only.
                if (previous.scope !== "guest" || attachments.length || draftReferences.length) setPrompt("");
                setAttachments([]);
                setDraftReferences([]);
                return;
            }
        }
        if (!draftSession || draftSession.aborted || !hydrated || !conversationStorageReady || conversationScope !== activeConversationScope || !activeId || activeConversation?.id !== activeId) return;
        const requested = readRequestedConversationId();
        if (requested && requested !== activeId) return;
        if (isEmpty && (prompt || attachments.length || draftReferences.length)) {
            landingDrafts.set(draftSession, { conversationId: activeId, prompt, attachments, references: draftReferences });
        } else {
            landingDrafts.delete(draftSession);
        }
    }, [draftSession, activeConversationScope, conversationScope, hydrated, conversationStorageReady, activeId, activeConversation?.id, isEmpty, prompt, attachments, draftReferences]);
    const setWorkspaceCreationFocus = useSetWorkspaceCreationFocus();
    const [composerActive, setComposerActive] = useState(false);
    const [skillPreviewOpen, setSkillPreviewOpen] = useState(false);
    const creationFocusActive = hydrated && Boolean(activeConversation) && showHome && (composerActive || Boolean(prompt.trim()) || attachments.length > 0 || libraryOpen || skillPreviewOpen);
    useEffect(() => {
        setWorkspaceCreationFocus(creationFocusActive);
    }, [creationFocusActive, setWorkspaceCreationFocus]);
    useEffect(() => () => setWorkspaceCreationFocus(false), [setWorkspaceCreationFocus]);

    // 空首页从顶部开始；有消息的对话由跟随消息逻辑管理滚动。
    useLayoutEffect(() => {
        if (!hydrated || !isEmpty) return;
        const frame = window.requestAnimationFrame(() => {
            threadScrollRef.current?.scrollTo({ top: 0, behavior: "auto" });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [activeId, hydrated, isEmpty]);
    const pendingTaskIds = useMemo(() => pendingCreationTaskIds(conversations), [conversations]);
    const recoveryTaskKey = useMemo(() => {
        const ids = pendingTaskIds.filter((id) => !activeGenerationTaskIdsRef.current.has(id));
        return ids.length ? `${recoveryEpoch}:${ids.join("|")}` : "";
    }, [pendingTaskIds, recoveryEpoch]);
    const { shots: videoShots, ordinalByMessage } = useMemo(() => creationShotRail(activeConversation?.messages || []), [activeConversation?.messages]);
    const jumpToShot = (shot: CreationShotRailEntry) => {
        const id = shot.result?.id;
        if (id) document.getElementById(`creation-shot-${id}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
    };

    useEffect(() => {
        writeComposerPref(TEXT_STREAMING_PREF_KEY, textStreaming);
    }, [textStreaming]);
    useEffect(() => {
        if (!composerPreferencesHydrated || composerPreferencesInitialized) return;
        setComposerPreferencesInitialized(true);
        if (!manualModeChangedRef.current && (!activeConversation || activeConversation.messages.length === 0)) {
            const preferred = resolvePreferredCreationMode();
            generateModeRef.current = preferred;
            if (entryTab !== "canvas") setMode(preferred);
        }
    }, [activeConversation, composerPreferencesHydrated, composerPreferencesInitialized, entryTab]);

    useEffect(() => {
        if (!composerPreferencesHydrated || !composerPreferencesInitialized || mode !== "image") return;
        const saved = useCreationPreferencesStore.getState().preferences.image;
        // 优先恢复用户上次选择；只有当前模型不支持该值时，normalizeImageValue 才回退到模型默认值。
        const normalized = normalizeImageValue(
            imageProfile,
            {
                size: saved?.ratio || imageProfile.size.default,
                quality: saved?.quality || imageProfile.quality.default,
                imageResolution: saved?.imageResolution,
                imageParameters: saved?.imageParameters,
                count: saved?.count || count,
            },
            resolveModelRequestConfig(config, selectedModel).interfaceType,
        );
        setRatio(normalized.size);
        setQuality(normalized.quality);
        setImageResolution(normalized.imageResolution || imageProfile.resolution.default);
        setImageParameters(normalized.imageParameters || "{}");
        // 恢复上次张数时按账号同时任务数 clamp，不再被单模型 maxOutputs(=1) 压回 1。
        setCount(String(Math.max(1, Math.min(imageBatchLimit, Math.floor(Number(saved?.count || count)) || 1))));
    }, [composerPreferencesHydrated, composerPreferencesInitialized, mode, selectedModel, imageProfile]);

    useEffect(() => {
        if (!composerPreferencesHydrated || !composerPreferencesInitialized || mode !== "video") return;
        const saved = useCreationPreferencesStore.getState().preferences.video;
        // 恢复旧消息或偏好时使用与最终提交相同的目标协议适配。
        const normalized = creationVideoSettings(config, selectedModel, saved);
        setSeconds(normalized.seconds);
        setRatio(normalized.ratio);
        setVideoQuality(normalized.videoQuality);
        setVideoPromptOptimization(normalized.videoPromptOptimization);
    }, [composerPreferencesHydrated, composerPreferencesInitialized, mode, selectedModel, videoProfile]);

    // Model changes must not discard attachments or the mentions bound to them.
    const referenceCompatibilityError = useMemo(() => {
        if (!selectedModel) return "";
        if (entryTab === "canvas") return attachments.length > maxReferences ? t("create.flow.maxRefs", { max: maxReferences }) : "";
        if (attachments.length) {
            if (mode === "image" && attachments.some((item) => creationAttachmentKind(item) !== "image")) return t("create.library.imageOnly");
            const reconciled = videoReferenceLimits ? reconcileCreationAttachmentLimits(attachments, mentionReferences, videoReferenceLimits) : reconcileCreationAttachmentLimit(attachments, mentionReferences, maxReferences);
            if (reconciled.attachments !== attachments) return t("create.draft.incompatible");
        }
        if (mode === "image" || mode === "video") {
            try {
                if (resolveGenerationWorkflowExecution(generationConfig, mode)) return "";
            } catch (error) {
                return error instanceof Error ? error.message : t("create.flow.checkParams");
            }
            const { referenceImages, referenceVideos, referenceAudios } = splitCreationAttachments(attachments);
            const bounds = referenceImageBoundsError(mode === "image" ? imageProfile.references : videoProfile.references, referenceImages);
            if (bounds) return bounds;
            if (mode === "video") {
                const issue = videoCombinationError(videoProfile, generationConfig, { images: referenceImages.length, videos: referenceVideos.length, audios: referenceAudios.length });
                if (issue) return issue;
            }
        }
        if (!attachments.length && mode !== "audio" && mode !== "model") return "";
        const requirements = mode === "image" ? { ...modelRequirements, options: { ...modelRequirements.options, count: 1 } } : modelRequirements;
        return modelCompatibilityError(generationConfig, selectedModel, requirements);
    }, [mode, selectedModel, entryTab, attachments, mentionReferences, videoReferenceLimits, maxReferences, generationConfig, imageProfile, videoProfile, modelRequirements, t]);

    useEffect(() => {
        if (!userSessionHydrated) return;
        const scope = getActiveUserScope();
        const controller = new AbortController();
        const active = () => !controller.signal.aborted && getActiveUserScope() === scope && (useUserStore.getState().user?.id || null) === userId;
        setConversationStorageReady(false);
        setConversationStorageError("");
        setHydrated(false);
        const display = (items: CreationConversation[]) => {
            if (!active()) return;
            const saved = draftSession && landingDrafts.get(draftSession);
            const existing = saved && conversationsRef.current.find((item) => item.id === saved.conversationId && !item.messages.length);
            const next = items.map((item) => ({ ...item, messages: item.messages.map(restoreHistoryMedia) }));
            if (existing && !next.some((item) => item.id === existing.id)) next.unshift(existing);
            if (!next.length) next.push(newConversation());
            remoteHistorySnapshots.current.add(next);
            conversationsRef.current = next;
            writeCreationConversationSnapshot(scope, next);
            setConversations(next);
            setActiveId((current) => {
                if (current && next.some((item) => item.id === current)) return current;
                return resolveInitialConversationId(next);
            });
            setConversationScope(scope);
        };
        const session = new CreationHistorySync({
            read: () => readCreationHistoryCache(scope),
            readLegacy: () => loadCreationConversations<CreationConversation>(scope),
            write: (value) => writeCreationHistoryCache(scope, value),
            api: creationHistoryAPI(scope, controller.signal),
            prepare: creationHistoryMedia(scope, controller.signal, active),
            cloud: Boolean(userId),
            active,
            onChange: display,
            onStatus: () => {},
        });
        historySessionRef.current = session;
        void waitForCreationHistoryWrites(scope)
            .then(() => session.load())
            .then((items) => {
                if (!active()) return;
                display(items);
                setConversationStorageReady(true);
                setHydrated(true);
                void session.sync();
            })
            .catch((error: unknown) => {
                if (active()) setConversationStorageError(error instanceof Error ? error.message : t("create.flow.historyRead"));
            });
        const refresh = () => {
            if (active() && document.visibilityState !== "hidden") void session.sync();
        };
        window.addEventListener("online", refresh);
        window.addEventListener("focus", refresh);
        document.addEventListener("visibilitychange", refresh);
        const poll = window.setInterval(refresh, 15000);
        return () => {
            controller.abort();
            session.dispose();
            if (historySessionRef.current === session) historySessionRef.current = null;
            if (historyTimerRef.current) window.clearTimeout(historyTimerRef.current);
            historyTimerRef.current = null;
            window.clearInterval(poll);
            window.removeEventListener("online", refresh);
            window.removeEventListener("focus", refresh);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, [userId, userSessionHydrated, conversationLoadAttempt, draftSession]);

    const saveConversationHistory = useCallback(async (items: CreationConversation[]) => {
        const session = historySessionRef.current;
        if (!session) throw new Error(t("create.flow.historyNotReady"));
        await session.save(items);
        if (session !== historySessionRef.current) return;
        if (!historyTimerRef.current)
            historyTimerRef.current = window.setTimeout(() => {
                historyTimerRef.current = null;
                if (session === historySessionRef.current) void session.sync();
            }, 700);
    }, []);

    useEffect(() => () => abortRef.current?.abort(), []);

    useEffect(() => {
        activeIdRef.current = activeId;
    }, [activeId]);

    useEffect(() => {
        conversationsRef.current = conversations;
        if (!userSessionHydrated || !hydrated || !conversationStorageReady || conversationScope !== getActiveUserScope()) return;
        writeCreationConversationSnapshot(conversationScope, conversations);
        if (remoteHistorySnapshots.current.has(conversations)) return;
        void saveConversationHistory(conversations).catch(() => console.warn("创作历史本地缓存写入失败"));
    }, [conversations, conversationScope, hydrated, userSessionHydrated]);

    useEffect(
        () => () => {
            for (const controller of resultRefreshControllersRef.current) controller.abort();
            resultRefreshControllersRef.current.clear();
        },
        [],
    );

    useEffect(() => {
        addedSkillsRequestedRef.current = false;
        setSkillCatalog({ userId, skills: emptySkills, status: "idle" });
    }, [userId, userRole, canUseSkills]);

    const loadAddedSkills = useCallback(() => {
        const access = captureSkillLibraryAccess();
        if (!userId || !access || access.userId !== userId || addedSkillsRequestedRef.current) return;
        addedSkillsRequestedRef.current = true;
        setSkillCatalog({ userId, skills: emptySkills, status: "loading" });
        void import("@/services/api/skills")
            .then(({ listAddedSkills }) => listAddedSkills())
            .then(({ skills }) => {
                if (!isSkillLibraryAccessCurrent(access)) return;
                setSkillCatalog({ userId, skills, status: "ready" });
            })
            .catch(() => {
                if (!isSkillLibraryAccessCurrent(access)) return;
                addedSkillsRequestedRef.current = false;
                setSkillCatalog({ userId, skills: emptySkills, status: "error" });
            });
    }, [userId, userRole, canUseSkills]);

    useEffect(() => {
        if (userSessionHydrated && isEmpty) loadAddedSkills();
    }, [isEmpty, userSessionHydrated, loadAddedSkills]);

    // A restored thread can finish downloading after the first scroll effect ran.
    const onResultsMounted = useCallback((results: HTMLDivElement | null) => {
        const container = threadScrollRef.current;
        if (results && container && followLatestMessageRef.current) container.scrollTop = container.scrollHeight;
    }, []);

    useEffect(() => {
        if (isEmpty || !followLatestMessageRef.current) return;
        const frame = window.requestAnimationFrame(() => {
            const container = threadScrollRef.current;
            if (container) container.scrollTop = container.scrollHeight;
        });
        return () => window.cancelAnimationFrame(frame);
    }, [activeConversation?.id, activeConversation?.messages, isEmpty]);

    const updateActive = useCallback(
        (updater: (conversation: CreationConversation) => CreationConversation) => {
            const next = updateCreationConversationSnapshot(conversationsRef.current, activeId, updater);
            conversationsRef.current = next;
            setConversations(next);
        },
        [activeId],
    );

    const updateConversationMessage = useCallback(async (conversationId: string, id: string, updater: (item: CreationMessage) => CreationMessage) => {
        const next = updateCreationConversationSnapshot(conversationsRef.current, conversationId, (conversation) => ({
            ...conversation,
            updatedAt: new Date().toISOString(),
            messages: conversation.messages.map((item) => (item.id === id ? updater(item) : item)),
        }));
        conversationsRef.current = next;
        setConversations(next);
        await saveConversationHistory(next);
    }, []);

    const appendMediaResult = async (originId: string, sourceKey: string, result: EditedMedia, signal: AbortSignal) => {
        const session = captureUserSession();
        const conversationId = activeConversation?.id;
        const assertOrigin = () => {
            signal.throwIfAborted();
            assertCurrentUserSession(session);
            const conversation = conversationsRef.current.find((entry) => entry.id === conversationId);
            const source = conversation?.messages.find((entry) => entry.id === originId);
            const assets = useAssetStore.getState().assets;
            const original = assets.find((asset) => (asset.kind === "image" || asset.kind === "video") && asset.status !== "archived" && asset.data.storageKey === sourceKey);
            if (
                !conversationId ||
                !conversation ||
                activeIdRef.current !== conversationId ||
                !source ||
                source.status !== "done" ||
                source.mode !== result.kind ||
                !original ||
                (original.kind !== "image" && original.kind !== "video") ||
                original.kind !== result.kind ||
                !creationResultStorageKeysForMessage(assets, { messageId: originId, taskIds: source.taskIds || [] })
                    .concat(source.resultStorageKeys || [])
                    .includes(sourceKey)
            )
                throw new Error("原会话或作品已更改，请在素材库或任务中心查看结果");
            return { conversation, original };
        };
        assertOrigin();
        const key = resourceStorageKey(result.resourceId);
        if (result.taskId) {
            const runtime = await loadCreationRuntime();
            const task = await runtime.queryGenerationTask(result.taskId, { signal });
            if (task.status !== "succeeded" || task.type !== "canvas_" + result.kind) throw new Error("作品任务尚未完成");
            const saved = await runtime.runGenerationConsumer(signal, (managedSignal) => runtime.materializeGenerationTaskAssets(task, managedSignal));
            if (!runtime.generationTaskMaterializedStorageKeys(saved).includes(key)) throw new Error("作品尚未写入素材库，请重新同步");
        } else if (result.assetId) await loadAssetsForUse([result.assetId], { refresh: true });
        else throw new Error("缺少作品保存回执");
        const { conversation, original } = assertOrigin();
        if (!useAssetStore.getState().assets.some((asset) => asset.kind === result.kind && asset.status !== "archived" && asset.data.storageKey === key && (!result.assetId || asset.id === result.assetId))) throw new Error("新素材暂时不可用，请重试");
        if (!conversation.messages.some((item) => item.resultStorageKeys?.includes(key))) {
            const options = { mode: result.kind, model: result.model };
            const source = original.kind === "image" ? creationAttachmentFromAsset(original) : creationAttachmentFromVideoAsset(original);
            const request = newMessage("user", result.prompt, { ...options, attachments: [source] });
            const output = newMessage("assistant", "", { ...options, status: "done", resultStorageKeys: [key], taskIds: result.taskId ? [result.taskId] : undefined });
            updateActive((current) => ({ ...current, updatedAt: output.createdAt, messages: [...current.messages, request, output] }));
        }
        await saveConversationHistory(conversationsRef.current);
    };
    const applyHomeTab = (next: "generate" | "canvas") => {
        if (busy || next === entryTab) return;
        pendingConversationModelRef.current = null;
        if (next === "canvas") {
            generateModeRef.current = mode;
            setMode("text");
        } else setMode(generateModeRef.current);
        setEntryTab(next);
    };
    const submitCanvasIdea = async () => {
        if (canvasLaunchRef.current || busy || !prompt.trim() || !requireCreationLogin()) return;
        if (referenceCompatibilityError) {
            toast.warning(referenceCompatibilityError);
            return;
        }
        if (!selectableModelsByCapability(config, "text").includes(selectedModel)) {
            toast.error(t("create.flow.chooseText"));
            return;
        }
        canvasLaunchRef.current = true;
        setCanvasLaunchBusy(true);
        try {
            const references: CanvasAgentLaunchAttachment[] = attachments.map((attachment) => ({
                id: attachment.id,
                kind: creationAttachmentKind(attachment) === "file" ? "text" : (creationAttachmentKind(attachment) as "image" | "video" | "audio"),
                title: attachment.name,
                storageKey: attachment.storageKey,
                assetId: "assetId" in attachment ? attachment.assetId : undefined,
                text: "text" in attachment ? attachment.text : undefined,
                mimeType: attachment.type,
                bytes: attachment.bytes,
                width: "width" in attachment ? attachment.width : undefined,
                height: "height" in attachment ? attachment.height : undefined,
                durationMs: "durationMs" in attachment ? attachment.durationMs : undefined,
                mentionToken: mentionReferences.find((reference) => reference.attachmentId === attachment.id) ? canvasResourceMentionToken(mentionReferences.find((reference) => reference.attachmentId === attachment.id)!) : undefined,
            }));
            await openCanvasAgentLaunch({
                text: prompt.trim(),
                modelKey: selectedModel,
                displayText: displayCanvasResourceMentions(prompt.trim(), mentionReferences),
                pinnedSkillIds: selectedCreationReferences(prompt, mentionReferences).flatMap((reference) => (reference.skill ? [reference.skill.skillId] : [])),
                attachments: references,
            });
            setPrompt("");
            setAttachments([]);
            setDraftReferences([]);
            toast.success(t("create.flow.canvasOpened"));
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("create.flow.canvasFailed"));
        } finally {
            canvasLaunchRef.current = false;
            setCanvasLaunchBusy(false);
        }
    };

    /**
     * 把后端任务快照接回创作消息：成功的任务先资源化再挂到对应消息上。
     * 刷新恢复、断线重连和“重新获取结果”共用这一条链路，只读取原任务，从不创建新任务。
     */
    const applyCreationTaskSnapshots = useCallback(
        async (runtime: CreationRuntime, tasks: GenerationTask[], signal: AbortSignal): Promise<PersistedCreationTask[]> => {
            const session = historySessionRef.current;
            const scope = getActiveUserScope();
            const active = () => !signal.aborted && session === historySessionRef.current && scope === getActiveUserScope();
            const contextual = attachCreationTaskContexts(tasks, conversationsRef.current);
            const persistedTasks = await materializeCreationTaskResults(runtime, contextual, signal);
            if (!active()) return persistedTasks;
            const assetsAlreadyInLibrary = useAssetStore.getState().assets;
            const recoveredTasks = persistedTasks.map((task) => {
                const messageId = task.clientContext?.messageId;
                if (task.status !== "succeeded" || !messageId || task.creationResultStorageKeys?.length || task.creationResultUrls?.length) return task;
                const existingStorageKeys = creationResultStorageKeysForMessage(assetsAlreadyInLibrary, { messageId, taskIds: [task.id] });
                return existingStorageKeys.length ? { ...task, creationResultStorageKeys: existingStorageKeys } : task;
            });
            for (const task of recoveredTasks.filter(
                (candidate) => candidate.status === "succeeded" && Boolean(candidate.clientContext?.conversationId && candidate.clientContext.messageId) && Boolean(candidate.creationResultUrls?.length || candidate.creationResultStorageKeys?.length),
            )) {
                const conversationId = task.clientContext!.conversationId!;
                const messageId = task.clientContext!.messageId!;
                try {
                    await runtime.consumeGenerationTaskMessage(
                        task,
                        messageId,
                        async ({ effectKey, resultUrls, resultStorageKeys }) => {
                            if (!active()) return;
                            await updateConversationMessage(
                                conversationId,
                                messageId,
                                (item) =>
                                    runtime.applyGenerationConsumerEffect(item, effectKey, (current) => ({
                                        ...current,
                                        status: current.mode === "image" ? current.status : ("done" as const),
                                        content: current.mode === "video" ? t("create.status.videoGenerated") : t("create.status.imageGenerated"),
                                        ...(task.creationResult ? { result: task.creationResult, content: task.creationResult.text ?? (current.mode === "audio" ? t("create.flow.audioDone") : t("create.flow.modelDone")) } : {}),
                                        error: undefined,
                                        errorKind: undefined,
                                        syncInterrupted: undefined,
                                        mediaRecoverable: undefined,
                                        generationStatus: "succeeded" as const,
                                        ...(resultUrls.length ? { resultUrls: Array.from(new Set([...(current.resultUrls || []), ...resultUrls])) } : {}),
                                        ...(resultStorageKeys.length ? { resultStorageKeys: Array.from(new Set([...(current.resultStorageKeys || []), ...resultStorageKeys])) } : {}),
                                    })).value,
                            );
                        },
                        { signal, materialize: async () => task, materializedUrls: runtime.generationTaskMaterializedUrls, materializedStorageKeys: runtime.generationTaskMaterializedStorageKeys },
                    );
                } catch (error) {
                    if (signal.aborted) return persistedTasks;
                    console.warn("创作任务结果挂载失败，将使用已物化结果收敛消息状态", error);
                }
            }
            return recoveredTasks;
        },
        [updateConversationMessage],
    );

    useEffect(() => {
        if (!hydrated || !recoveryTaskKey || !pendingTaskIds.length) return;
        // 当前页面主动提交的任务由 submit 自己等待并收尾；恢复监听只接管刷新前遗留、或 submit 交接过来的任务，避免同一任务被双重轮询。
        const recoverableTaskIds = pendingTaskIds.filter((id) => !activeGenerationTaskIdsRef.current.has(id));
        if (!recoverableTaskIds.length) return;
        let cancelled = false;
        const observationController = new AbortController();
        // 一条消息可能对应多张图的多个任务：保留每个任务的最新快照一起收敛，不会只看到其中一个就提前定论。
        const knownTasks = new Map<string, PersistedCreationTask>();
        const applyTasks = async (tasks: GenerationTask[]) => {
            const runtime = await loadCreationRuntime();
            const persistedTasks = await applyCreationTaskSnapshots(runtime, tasks, observationController.signal);
            if (cancelled) return;
            taskSyncWarningRef.current = false;
            for (const task of persistedTasks) knownTasks.set(task.id, task);
            setConversations((current) => reconcileCreationTaskMessages(runtime, current, [...knownTasks.values()]));
        };
        const warnSync = (error: unknown) => {
            if (cancelled || observationController.signal.aborted) return;
            console.warn("创作任务状态同步失败", error);
            if (!taskSyncWarningRef.current) {
                taskSyncWarningRef.current = true;
                toast.warning(t("create.page.taskSyncFailed"));
            }
        };
        let applyChain = Promise.resolve();
        let unsubscribe: () => void = () => {};
        void loadCreationRuntime()
            .then((runtime) => {
                if (cancelled) return;
                unsubscribe = runtime.subscribeGenerationTasks(recoverableTaskIds, (task) => {
                    applyChain = applyChain.then(() => applyTasks([task])).catch(warnSync);
                });
            })
            .catch(warnSync);
        return () => {
            cancelled = true;
            observationController.abort();
            unsubscribe();
        };
    }, [applyCreationTaskSnapshots, hydrated, recoveryTaskKey, toast]);

    useEffect(() => {
        const remountRecovery = () => {
            if (document.visibilityState === "hidden") return;
            const hasExternallyRecoverableTask = conversationsRef.current.some((conversation) => conversation.messages.some((message) => creationMessageMayHaveExternalVideoResult(message)));
            if (hasExternallyRecoverableTask) setRecoveryEpoch((value) => value + 1);
        };
        window.addEventListener("focus", remountRecovery);
        document.addEventListener("visibilitychange", remountRecovery);
        return () => {
            window.removeEventListener("focus", remountRecovery);
            document.removeEventListener("visibilitychange", remountRecovery);
        };
    }, []);

    const beginResultRefresh = (messageId: string) => {
        if (resultRefreshIdsRef.current.has(messageId)) return null;
        resultRefreshIdsRef.current.add(messageId);
        setResultRefreshIds(new Set(resultRefreshIdsRef.current));
        const controller = new AbortController();
        resultRefreshControllersRef.current.add(controller);
        return {
            signal: controller.signal,
            finish() {
                resultRefreshControllersRef.current.delete(controller);
                resultRefreshIdsRef.current.delete(messageId);
                setResultRefreshIds(new Set(resultRefreshIdsRef.current));
            },
        };
    };

    // 重新查询原任务并接回结果：任务仍在进行就回到生成中继续跟进，已成功就补回作品；不会提交新任务。
    const refreshMessageResult = async (item: CreationMessage) => {
        const taskIds = item.taskIds || [];
        if (!taskIds.length) return;
        const refresh = beginResultRefresh(item.id);
        if (!refresh) return;
        const scope = getActiveUserScope();
        try {
            const runtime = await loadCreationRuntime();
            const snapshots = await Promise.all(taskIds.map((id) => runtime.queryGenerationTask(id, { signal: refresh.signal })));
            if (refresh.signal.aborted || scope !== getActiveUserScope()) return;
            const queries = await Promise.allSettled(snapshots.map((task) => runtime.recoverMissingVideoResult(task, refresh.signal)));
            if (refresh.signal.aborted || scope !== getActiveUserScope()) return;
            const tasks = queries.map((query, index) => (query.status === "fulfilled" && query.value ? query.value.task : snapshots[index]));
            const persistedTasks = await applyCreationTaskSnapshots(runtime, tasks, refresh.signal);
            if (refresh.signal.aborted || scope !== getActiveUserScope()) return;
            setConversations((current) => reconcileCreationTaskMessages(runtime, current, persistedTasks, { reviveMessageIds: new Set([item.id]) }));
            const rejected = queries.find((query) => query.status === "rejected");
            if (rejected) throw rejected.reason;
            if (queries.some((query) => query.status === "fulfilled" && query.value?.recovered === false)) {
                toast.info(t("library.tasks.page.upstreamPending"));
            } else if (tasks.some((task) => task.status === "queued" || task.status === "running")) {
                setRecoveryEpoch((value) => value + 1);
                toast.info(t("create.page.taskStillRunning"));
            } else if (persistedTasks.some((task) => task.status === "succeeded" && !task.creationResultUrls?.length && !task.creationResultStorageKeys?.length)) {
                toast.warning(t("create.page.resultNotLoaded"));
            }
        } catch (error) {
            if (refresh.signal.aborted || scope !== getActiveUserScope()) return;
            toast.error(t("create.page.resultFetchFailed", { reason: generationErrorMessage(error) }));
        } finally {
            refresh.finish();
        }
    };

    // 作品已生成但后端保存失败：重放保存检查点，不重新生成、不重复扣费，随后回到生成中跟进保存结果。
    const recoverMessageMedia = async (item: CreationMessage) => {
        const taskIds = item.taskIds || [];
        if (!taskIds.length) return;
        const refresh = beginResultRefresh(item.id);
        if (!refresh) return;
        const scope = getActiveUserScope();
        try {
            const runtime = await loadCreationRuntime();
            const recovered = await Promise.allSettled(taskIds.map((id) => runtime.recoverGenerationTaskMedia(id)));
            if (!recovered.some((entry) => entry.status === "fulfilled")) {
                const rejected = recovered.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
                throw rejected?.reason instanceof Error ? rejected.reason : new Error(t("create.page.resaveUnavailable"));
            }
            const tasks = await Promise.all(taskIds.map((id) => runtime.queryGenerationTask(id, { signal: refresh.signal })));
            if (refresh.signal.aborted || scope !== getActiveUserScope()) return;
            const persistedTasks = await applyCreationTaskSnapshots(runtime, tasks, refresh.signal);
            if (refresh.signal.aborted || scope !== getActiveUserScope()) return;
            setConversations((current) => reconcileCreationTaskMessages(runtime, current, persistedTasks, { reviveMessageIds: new Set([item.id]) }));
            setRecoveryEpoch((value) => value + 1);
        } catch (error) {
            if (refresh.signal.aborted || scope !== getActiveUserScope()) return;
            toast.error(t("create.page.resaveFailed", { reason: generationErrorMessage(error) }));
        } finally {
            refresh.finish();
        }
    };

    const selectMode = (next: CreationMode) => {
        setEntryTab("generate");
        generateModeRef.current = next;
        if (workspaceTeamId && next !== "text") return;
        pendingConversationModelRef.current = null;
        manualModeChangedRef.current = true;
        setMode(next);
        rememberMode(next);
        const nextModels = selectableModelsByCapability(config, next);
        const field = creationModelField(next);
        const current = (next === "model" ? rememberedModels?.model : undefined) || config[field];
        if (!nextModels.includes(current) && nextModels[0]) {
            updateConfig(field, nextModels[0]);
            rememberModel(next, nextModels[0]);
        }
    };

    const setComposerRatio = (value: string) => {
        setRatio(value);
        if (mode === "image") rememberImageSettings({ ratio: value });
        if (mode === "video") rememberVideoSettings({ ratio: value });
    };
    const setComposerSeconds = (value: string) => {
        setSeconds(value);
        if (mode === "video") rememberVideoSettings({ seconds: value });
    };
    const setComposerQuality = (value: string) => {
        setQuality(value);
        if (mode === "image") rememberImageSettings({ quality: value });
    };
    const setComposerImageResolution = (value: string) => {
        setImageResolution(value);
        if (mode === "image") rememberImageSettings({ imageResolution: value });
    };
    const setComposerVideoQuality = (value: string) => {
        setVideoQuality(value);
        if (mode === "video") rememberVideoSettings({ videoQuality: value });
    };
    const setComposerVideoPromptOptimization = (value: string) => {
        setVideoPromptOptimization(value);
        if (mode === "video") rememberVideoSettings({ videoPromptOptimization: value });
    };
    const setComposerCount = (value: string) => {
        setCount(value);
        if (mode === "image") rememberImageSettings({ count: value });
    };

    const externalLibraryItems = useMemo<AssetLibraryPickerItem[]>(
        () =>
            externalAssetSources.items.map((item) => ({
                ...item,
                disabledReason: creationLibraryDisabledReason(mode, item.external?.item.kind, videoReferenceLimits),
            })),
        [externalAssetSources.items, mode, videoReferenceLimits],
    );
    const libraryItems = useMemo<AssetLibraryPickerItem[]>(
        () => [
            ...assets
                .filter((asset) => (workspaceTeamId ? asset.kind === "text" : asset.kind === "image" || asset.kind === "video" || asset.kind === "audio" || (entryTab === "canvas" && asset.kind === "text")))
                .map((asset) => ({
                    id: asset.id,
                    title: asset.title,
                    category: asset.category || "other",
                    kindLabel: asset.kind === "text" ? t("library.picker.kind.text") : asset.kind === "video" ? t("create.kind.video") : asset.kind === "audio" ? t("create.kind.audio") : t("create.kind.image"),
                    archived: asset.status === "archived",
                    asset,
                    searchText: (asset.tags || []).join(" "),
                    disabledReason: entryTab === "canvas" && asset.kind === "text" ? undefined : creationLibraryDisabledReason(mode, asset.kind, videoReferenceLimits, Boolean(workspaceTeamId)),
                })),
            ...externalLibraryItems,
        ],
        [assets, externalLibraryItems, mode, videoReferenceLimits, entryTab],
    );
    const creationFileAllowed = (file: Pick<File, "type" | "name">) => {
        if (frameTarget && libraryOpen) return file.type.startsWith("image/");
        if (entryTab === "canvas") return /^(image|video|audio)\//.test(file.type) || /\.(txt|md)$/i.test(file.name);
        return creationFileAccepted(mode, file);
    };
    const referenceDisabledReason = (kind: string | undefined) => (entryTab === "canvas" && kind === "text" ? undefined : creationLibraryDisabledReason(mode, kind, videoReferenceLimits, Boolean(workspaceTeamId)));
    const uploadCreationAsset = async (file: File) => {
        if (!creationFileAllowed(file)) throw new Error(entryTab === "canvas" ? t("create.flow.supportedFiles") : t("create.flow.fileTypeUnsupported"));
        const { uploadImage, uploadMediaFile } = await loadCreationRuntime();
        if (file.type.startsWith("video/")) {
            const uploaded = await uploadMediaFile(file, "create-upload");
            return {
                asset: creationVideoAsset({ title: file.name, uploaded, metadata: { source: "create-upload", fileName: file.name } }),
                attachment: creationAttachmentFromVideo(file, uploaded),
            };
        }
        if (file.type.startsWith("audio/")) {
            const uploaded = await uploadMediaFile(file, "create-upload");
            return {
                asset: creationAudioAsset({ title: audioUploadTitleFromFileName(file.name), uploaded, metadata: { source: "create-upload", fileName: file.name } }),
                attachment: creationAttachmentFromAudio(file, uploaded),
            };
        }
        if (!file.type.startsWith("image/")) {
            const uploaded = await uploadMediaFile(file, "create-upload");
            const text = /\.(txt|md)$/i.test(file.name) ? await file.text() : undefined;
            return { attachment: { ...creationAttachmentFromDocument(file, uploaded), ...(text === undefined ? {} : { text }) } };
        }
        const uploaded = await uploadImage(file);
        return {
            asset: creationImageAsset({ title: file.name, uploaded, metadata: { source: "create-upload", fileName: file.name } }),
            attachment: creationAttachmentFromImage(file, uploaded),
        };
    };
    const uploadLibraryAssets = async (files: FileList | File[]) => {
        if (!requireCreationLogin()) return [];
        const next = Array.from(files).filter(creationFileAllowed);
        if (!next.length) return [];
        const settled = await Promise.allSettled(
            next.map(async (file) => {
                const session = captureUserSession();
                const { asset, attachment } = await uploadCreationAsset(file);
                assertCurrentUserSession(session);
                if (!asset) setAttachments((current) => (current.length >= maxReferences ? current : [...current, attachment]));
                return asset ? addAsset(asset) : "";
            }),
        );
        const assetIds = settled.flatMap((entry) => (entry.status === "fulfilled" && entry.value ? [entry.value] : []));
        const failed = settled.filter((entry) => entry.status === "rejected");
        const uploadedDocuments = settled.filter((entry) => entry.status === "fulfilled" && !entry.value).length;
        if (uploadedDocuments) {
            toast.success(t("create.flow.textAdded", { count: uploadedDocuments }));
            if (!assetIds.length && !failed.length) setLibraryOpen(false);
        }
        if (assetIds.length) toast.success(t("create.page.uploadSucceeded", { count: assetIds.length }));
        if (failed.length) toast.error(t("create.page.uploadFailed", { count: failed.length }));
        return assetIds;
    };

    const handleLibrarySelect = async (selectedIds: string[], pickedItems = libraryItems) => {
        if (!requireCreationLogin()) return;
        if (workspaceTeamId) {
            await loadAssetsForUse(selectedIds, { refresh: true });
            const byId = new Map(useAssetStore.getState().assets.map((asset) => [asset.id, asset]));
            const passages = selectedIds.map((id) => {
                const asset = byId.get(id);
                if (asset?.kind !== "text" || asset.status === "archived") throw new Error(t("create.flow.selectActiveText"));
                return asset.data.content;
            });
            setPrompt((current) => [current, ...passages].filter(Boolean).join("\n\n"));
            setLibraryOpen(false);
            return;
        }
        const session = captureUserSession();
        const textItems = entryTab === "canvas" ? pickedItems.filter((item) => selectedIds.includes(item.id) && item.asset?.kind === "text") : [];
        if (textItems.length)
            await loadAssetsForUse(
                textItems.map((item) => item.id),
                { refresh: true },
            );
        const textIds = new Set(textItems.map((item) => item.id));
        const next = creationLibrarySelectionToAttachments(
            selectedIds.filter((id) => !textIds.has(id)),
            pickedItems,
            mode,
            videoReferenceLimits,
        );
        for (const id of textIds) {
            const asset = useAssetStore.getState().assets.find((item) => item.id === id);
            if (asset?.kind !== "text" || asset.status === "archived") throw new Error(t("create.flow.textMissing"));
            next.push({ id: `asset:${id}`, assetId: id, text: asset.data.content, name: asset.title, type: "text/plain", url: "", storageKey: "", bytes: new TextEncoder().encode(asset.data.content).length, previewUrl: "" });
        }
        if (!next.length) return;
        const selected = new Set(selectedIds);
        const cachedIds = new Set(useAssetStore.getState().assets.map((asset) => asset.id));
        const uncachedAssetIds = pickedItems.filter((item) => item.asset && selected.has(item.id) && !cachedIds.has(item.id)).map((item) => item.id);
        if (uncachedAssetIds.length) await loadAssetsForUse(uncachedAssetIds);
        assertCurrentUserSession(session);
        if (activeIdRef.current !== activeId) return;
        if (frameTarget) {
            if (next.length !== 1 || mode !== "video" || creationAttachmentKind(next[0]) !== "image") throw new Error(t("create.page.dropImageToReplace"));
            replaceFrame(frameTarget, next[0]);
            setLibraryOpen(false);
            setFrameTarget(undefined);
            return;
        }
        setAttachments((current) => {
            const candidates = [...current.filter((item) => !next.some((candidate) => candidate.id === item.id)), ...next];
            const reconciled = videoReferenceLimits ? reconcileCreationAttachmentLimits(candidates, [], videoReferenceLimits) : reconcileCreationAttachmentLimit(candidates, [], maxReferences);
            if (reconciled.attachments.length < candidates.length) {
                toast.warning(t("create.page.referenceLimitExceeded"));
                return current;
            }
            return reconciled.attachments;
        });
        setLibraryOpen(false);
    };

    const addComposerReferences = async (drop: CreationReferenceDrop, frameId?: string) => {
        if (!requireCreationLogin() || busy || referenceReplacementBusy || referenceDropLock.current) return;
        const maxImages = videoReferenceLimits ? videoReferenceLimits.maxImages : maxReferences;
        const maxAttachments = videoReferenceLimits ? Infinity : maxReferences;
        if (maxReferences <= 0 || (drop.kind === "result" && maxImages <= 0)) {
            toast.warning(t("create.flow.referencesUnsupported"));
            return;
        }
        const session = captureUserSession();
        const conversationId = activeId;
        const active = () => !session.signal.aborted && session.scope === getActiveUserScope() && conversationId === activeIdRef.current;
        referenceDropLock.current = true;
        setReferenceDropBusy(true);
        try {
            if (drop.kind === "result") {
                const attachment = await creationAttachmentFromResult(
                    drop.image,
                    conversationsRef.current.flatMap((conversation) => conversation.messages),
                    useAssetStore.getState().assets,
                );
                if (!active()) return;
                if (frameId) {
                    replaceFrame(frameId, attachment);
                    return;
                }
                const next = appendCreationReference(attachmentsRef.current, attachment, maxImages, maxAttachments);
                attachmentsRef.current = next;
                setAttachments(next);
                window.requestAnimationFrame(() => {
                    if (active()) composerFocusRef.current?.focus({ preventScroll: true });
                });
                return;
            }
            if (frameId) {
                const file = drop.files.find((file) => file.type.startsWith("image/"));
                if (!file) throw new Error(t("create.page.dropImageToReplace"));
                const { asset, attachment } = await uploadCreationAsset(file);
                if (!active()) return;
                if (asset) addAsset(asset);
                replaceFrame(frameId, attachment);
                return;
            }
            const files = drop.files.filter(creationFileAllowed);
            if (files.length !== drop.files.length) toast.warning(t("create.flow.filesSkipped"));
            // 逐张上传，先检查容量；多文件保留原始顺序，失败不阻止后续合法图片。
            for (const file of files) {
                if (!active()) break;
                const kind = creationAttachmentKind(file);
                const maximum = videoReferenceLimits ? (kind === "image" ? videoReferenceLimits.maxImages : kind === "audio" ? videoReferenceLimits.maxAudios : kind === "video" ? videoReferenceLimits.maxVideos : 0) : maxReferences;
                if (attachmentsRef.current.length >= maxAttachments || attachmentsRef.current.filter((item) => creationAttachmentKind(item) === kind).length >= maximum) {
                    toast.warning(t("create.page.referenceLimitExceeded"));
                    break;
                }
                try {
                    const { asset, attachment } = await uploadCreationAsset(file);
                    if (!active()) break;
                    if (asset) addAsset(asset);
                    const next = appendCreationReference(attachmentsRef.current, attachment, maxImages, maxAttachments);
                    attachmentsRef.current = next;
                    setAttachments(next);
                } catch (error) {
                    if (active()) toast.error(error instanceof Error ? error.message : t("create.flow.uploadImageFailed"));
                }
            }
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("create.flow.addImageFailed"));
        } finally {
            referenceDropLock.current = false;
            setReferenceDropBusy(false);
        }
    };

    const removeAttachment = (id: string) => {
        const reference = mentionReferences.find((item) => item.attachmentId === id);
        setAttachments((current) => removeCreationAttachment(current, id));
        if (reference) setPrompt((current) => removeCreationReferenceTokens(current, [reference]));
    };

    const clearAttachments = () => {
        const attachmentIds = new Set(attachments.map((item) => item.id));
        const references = mentionReferences.filter((item) => item.attachmentId && attachmentIds.has(item.attachmentId));
        setAttachments([]);
        if (references.length) setPrompt((current) => removeCreationReferenceTokens(current, references));
    };

    const clearComposer = () => {
        promptRef.current = "";
        attachmentsRef.current = [];
        setPrompt("");
        setAttachments([]);
        setDraftReferences([]);
        window.requestAnimationFrame(() => composerFocusRef.current?.focus());
    };

    const reorderAttachments = useCallback((next: CreationAttachment[]) => {
        attachmentsRef.current = next;
        setAttachments(next);
    }, []);

    const replaceAttachmentReference = useCallback((targetAttachmentId: string, replacement: CreationAttachment) => {
        const currentAttachments = attachmentsRef.current;
        const target = currentAttachments.find((attachment) => attachment.id === targetAttachmentId);
        if (!target) throw new Error(t("create.page.replaceTargetMissing"));
        if (creationAttachmentKind(target) !== "image" || creationAttachmentKind(replacement) !== "image") throw new Error(t("create.page.replaceImageOnly"));
        if (target.id === replacement.id) return false;

        const result = replaceCreationAttachmentReference(promptRef.current, currentAttachments, targetAttachmentId, replacement);
        promptRef.current = result.prompt;
        attachmentsRef.current = result.attachments;
        setPrompt(result.prompt);
        setAttachments(result.attachments);
        return true;
    }, []);

    function replaceFrame(id: string, replacement: CreationAttachment) {
        const current = attachmentsRef.current;
        const matching = current.find((item) => item.id === replacement.id || (item.storageKey && item.storageKey === replacement.storageKey));
        if (matching && current.length === 2 && current.every(isImageAttachment)) {
            if (matching.id !== id && current.some((item) => item.id === id)) reorderAttachments([current[1], current[0]]);
            return;
        }
        replaceAttachmentReference(id, replacement);
    }

    const replaceReferenceFromTrack = useCallback(
        (targetAttachmentId: string, replacement: CreationAttachment) => {
            try {
                if (replaceAttachmentReference(targetAttachmentId, replacement)) toast.success(t("create.page.referenceReplaced"));
            } catch (error) {
                toast.error(error instanceof Error ? error.message : t("create.page.replaceFailed"));
            }
        },
        [replaceAttachmentReference, toast],
    );

    const replaceReferenceFromFiles = useCallback(
        async (targetAttachmentId: string, files: File[]) => {
            if (!requireCreationLogin()) return;
            if (busy || referenceReplacementBusy) return;
            const file = files.find((item) => item.type.startsWith("image/"));
            if (!file) {
                toast.warning(t("create.page.dropImageToReplace"));
                return;
            }
            setReferenceReplacementBusy(true);
            try {
                const { asset, attachment } = await uploadCreationAsset(file);
                if (creationAttachmentKind(attachment) !== "image") throw new Error(t("create.page.uploadNotImage"));
                if (asset) addAsset(asset);
                if (replaceAttachmentReference(targetAttachmentId, attachment)) toast.success(t("create.page.referenceReplaced"));
            } catch (error) {
                toast.error(error instanceof Error ? error.message : t("create.page.uploadReplaceFailed"));
            } finally {
                setReferenceReplacementBusy(false);
            }
        },
        [addAsset, busy, referenceReplacementBusy, replaceAttachmentReference, requireCreationLogin, toast],
    );

    const submit = async (retryContext?: CreationRetryContext, retryLockKey?: string) => {
        const releaseRetryLock = () => {
            if (retryLockKey) retryPreparingRef.current.delete(retryLockKey);
        };
        const submitToken = submitGateRef.current.tryAcquire();
        if (!submitToken) {
            // 以前这里是静默返回：上一条还在生成时点发送毫无反应，只能靠猜。
            releaseRetryLock();
            toast.warning(t("create.page.submitInProgress"));
            return;
        }
        const releaseSubmitGate = () => submitGateRef.current.release(submitToken);
        const text = prompt.trim();
        if (busy || referenceReplacementBusy || referenceDropLock.current || !activeConversation) {
            releaseRetryLock();
            releaseSubmitGate();
            return;
        }
        if (!useUserStore.getState().user) {
            // 原地打开弹窗，保留尚未发送的提示词。
            openAuth();
            releaseRetryLock();
            releaseSubmitGate();
            return;
        }
        if (!selectedModel) {
            toast.warning(t("create.page.configureModel", { mode: modeLabels[mode] }));
            releaseRetryLock();
            releaseSubmitGate();
            return;
        }
        const settingsError =
            creationInputIssue(mode, generationConfig, text, attachments) ||
            referenceCompatibilityError ||
            mediaSettingIssues(generationConfig, mode, selectedModel)
                .map((item) => item.message)
                .join(t("account.settings.channels.separator"));
        if (settingsError) {
            toast.error(settingsError);
            releaseRetryLock();
            releaseSubmitGate();
            return;
        }
        if (mode === "video" && videoProfile.durationSupported !== false && !videoDurationAllowed(videoProfile, Number(generationConfig.videoSeconds))) {
            toast.error(t("create.page.durationUnsupported"));
            releaseRetryLock();
            releaseSubmitGate();
            return;
        }
        pendingConversationModelRef.current = null;
        const settings: CreationSettings = {
            ratio,
            seconds,
            quality,
            videoQuality,
            videoPromptOptimization: generationConfig.videoPromptOptimization,
            count,
            ...(mode === "audio" ? { audio: creationAudioSettings(generationConfig) } : {}),
            ...(mode === "model" ? { model: { modelOperation: generationConfig.modelOperation || "text_to_model", modelParameters: generationConfig.modelParameters || "{}" } } : {}),
        };
        const references = selectedCreationReferences(text, mentionReferences);
        // 后端对图片和视频使用不同的参考字段；这里先拆分，避免媒体类型在写入任务时被误判。
        const splitReferences = splitCreationAttachments(attachments);
        const { referenceVideos, referenceAudios } = splitReferences;
        const referenceImages = mode === "model" ? modelGenerationReferences(generationConfig, splitReferences.referenceImages) : splitReferences.referenceImages;
        const videoOperation = inferVideoOperation({
            textCount: text ? 1 : 0,
            imageCount: referenceImages.length,
            videoCount: referenceVideos.length,
            audioCount: referenceAudios.length,
            characterCount: 0,
        });
        const skillReferences = hasSkillLibraryAccess() ? references.flatMap((reference) => (reference.skill ? [reference.skill] : [])) : [];
        let runtime: CreationRuntime;
        try {
            runtime = await loadCreationRuntime();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("create.page.runtimeLoadFailed"));
            releaseRetryLock();
            releaseSubmitGate();
            return;
        }
        let skillExecution: Awaited<ReturnType<typeof runtime.skillRuntime.prepare>>;
        try {
            skillExecution = await runtime.skillRuntime.prepare({
                profile: "creation",
                prompt: expandCreationPrompt(text, references, attachments),
                skills: skillReferences,
                selectedSkillIds: skillReferences.map((skill) => skill.skillId),
            });
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("create.page.skillContextFailed"));
            releaseRetryLock();
            releaseSubmitGate();
            return;
        }
        const expandedPrompt = skillExecution.prompt;
        const referenceMetadata = skillExecution.metadata;
        followLatestMessageRef.current = true;
        const userMessage = newMessage("user", text, { mode, model: selectedModel, attachments, references, settings });
        const assistantMessage = newMessage("assistant", "", { mode, model: selectedModel, status: mode === "text" && textStreaming ? "streaming" : "pending", settings, ...retryContext });
        const originConversationId = activeConversation.id;
        const updateOriginAssistant = (updater: (item: CreationMessage) => CreationMessage) => updateConversationMessage(originConversationId, assistantMessage.id, updater);
        const boundTaskIds = new Set<string>();
        const boundTaskIdsByBatchIndex = new Map<number, string>();
        const boundTasks = new Map<string, GenerationTask>();
        const bindTask = (task: GenerationTask) => {
            if (typeof task.clientContext?.batchIndex === "number") boundTaskIdsByBatchIndex.set(task.clientContext.batchIndex, task.id);
            boundTaskIds.add(task.id);
            activeGenerationTaskIdsRef.current.add(task.id);
            boundTasks.set(task.id, task);
            updateOriginAssistant((item) => ({
                ...item,
                generationStage: task.stage,
                generationStatus: task.status,
                generationMediaStage: task.mediaStage,
                generationProgress: typeof task.progress === "number" && Number.isFinite(task.progress) ? Math.round(task.progress) : undefined,
                syncInterrupted: undefined,
                generationOperation: task.operation,
                generationErrorCode: task.errorCode,
                taskIds: Array.from(new Set([...(item.taskIds || []), task.id])),
                clientOperationId: task.clientOperationId,
                retryOf: task.retryOf,
                attemptGroupId: task.attemptGroupId,
            }));
            if (abortRef.current === controller) {
                abortRef.current = null;
                setBusy(false);
                // 任务已经建出来了：提交阶段到此结束。立刻放闸，这样上一条还在生成时
                // 也能继续提交下一条，不必等它跑完。
                releaseSubmitGate();
            }
        };
        updateActive((conversation) => ({
            ...conversation,
            title: conversation.messages.length ? conversation.title : text.slice(0, 24) || t("create.flow.defaultTitle", { mode: modeLabels[mode] }),
            updatedAt: new Date().toISOString(),
            messages: [...conversation.messages, userMessage, assistantMessage],
        }));
        setPrompt("");
        setAttachments([]);
        setDraftReferences([]);
        setBusy(true);
        const controller = new AbortController();
        const requestLifecycle = runtime.beginGenerationConsumer(controller.signal);
        abortRef.current = controller;
        const normalizedImage =
            mode === "image"
                ? imageProfile.parameters
                    ? { size: ratio, quality, imageResolution, imageParameters, count }
                    : normalizeImageValue(imageProfile, { size: ratio, quality, imageResolution, imageParameters, count }, resolveModelRequestConfig(config, selectedModel).interfaceType)
                : undefined;
        const requestConfig = {
            ...generationConfig,
            model: selectedModel,
            imageModel: selectedModel,
            imageResolution: normalizedImage?.imageResolution || imageResolution,
            imageParameters: normalizedImage?.imageParameters || imageParameters,
            videoModel: selectedModel,
            textModel: selectedModel,
            ...(mode === "image" ? { size: normalizedImage?.size || ratio, quality: normalizedImage?.quality || quality, count: normalizedImage?.count || count, videoSeconds: config.videoSeconds } : {}),
        };
        let handedOverToRecovery = false;
        try {
            if (mode === "text") {
                const result = await runtime.runGenerationOperationOnce(retryContext?.clientOperationId, () =>
                    runtime.runBackendGenerationTask({
                        mode: "text",
                        prompt: expandedPrompt,
                        config: requestConfig,
                        referenceImages,
                        referenceVideos,
                        referenceAudios,
                        textHistory: (activeConversation.messages || []).filter((item) => item.content.trim()).map((item) => ({ role: item.role, content: item.content })),
                        signal: requestLifecycle.signal,
                        metadata: { source: "create-page", conversationId: activeConversation.id, messageId: assistantMessage.id, ...referenceMetadata },
                        onTaskUpdate: bindTask,
                        streamText: textStreaming,
                        thinkingLevel: textThinkingRequest,
                        onTextDelta: textStreaming ? (value) => updateOriginAssistant((item) => ({ ...item, content: value })) : undefined,
                        ...retryContext,
                    }),
                );
                if (!result.text?.trim()) throw new Error(t("create.page.noTextResult"));
                updateOriginAssistant((item) => ({ ...item, content: result.text || "", reasoning: result.reasoning }));
            } else if (mode === "image") {
                const taskCount = Math.max(1, Math.min(imageBatchLimit, Math.floor(Number(count) || 1)));
                const settled = await runtime.runGenerationOperationOnce(retryContext?.clientOperationId, () =>
                    runtime.runBackendGenerationTaskBatch({
                        mode: "image",
                        prompt: expandedPrompt,
                        config: { ...requestConfig, count: "1" },
                        referenceImages,
                        signal: requestLifecycle.signal,
                        metadata: { source: "create-page", conversationId: activeConversation.id, messageId: assistantMessage.id, ...referenceMetadata },
                        onTaskUpdate: bindTask,
                        count: taskCount,
                        ...retryContext,
                    }),
                );
                if (requestLifecycle.signal.aborted) throw new DOMException("Aborted", "AbortError");
                const boundTaskIdList = Array.from(boundTaskIds);
                const generatedTasks = settled.flatMap((entry, batchIndex) => {
                    if (entry.status !== "fulfilled") return [];
                    return [
                        {
                            result: entry.value,
                            taskId: boundTaskIdsByBatchIndex.get(batchIndex) || boundTaskIdList[batchIndex],
                            batchIndex,
                        },
                    ];
                });
                const taskFailures = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
                const storedImages = await Promise.allSettled(
                    generatedTasks.map(async ({ result, taskId, batchIndex }) => {
                        if (!taskId) throw new Error(t("create.page.missingTaskId"));
                        const task = completedCreationGenerationTask(runtime, {
                            taskId,
                            task: boundTasks.get(taskId),
                            mode: "image",
                            prompt: expandedPrompt,
                            result,
                            conversationId: activeConversation.id,
                            messageId: assistantMessage.id,
                            batchIndex,
                            batchCount: taskCount,
                        });
                        const materialized = await runtime.consumeGenerationTaskMessage(
                            task,
                            assistantMessage.id,
                            async ({ resultUrls, resultStorageKeys, effectKey }) => {
                                await updateOriginAssistant(
                                    (item) =>
                                        runtime.applyGenerationConsumerEffect(item, effectKey, (current) => ({
                                            ...current,
                                            content: t("create.status.imageGenerated"),
                                            ...(resultUrls.length ? { resultUrls: Array.from(new Set([...(current.resultUrls || []), ...resultUrls])) } : {}),
                                            ...(resultStorageKeys.length ? { resultStorageKeys: Array.from(new Set([...(current.resultStorageKeys || []), ...resultStorageKeys])) } : {}),
                                        })).value,
                                );
                            },
                            { signal: requestLifecycle.signal },
                        );
                        const urls = runtime.generationTaskMaterializedUrls(materialized);
                        const storageKeys = runtime.generationTaskMaterializedStorageKeys(materialized);
                        if (!urls.length && !storageKeys.length) throw new Error(t("create.page.imageResultUnavailable"));
                        return { urls, storageKeys };
                    }),
                );
                const results = storedImages.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value] : []));
                const resultUrls = results.flatMap(({ urls }) => urls);
                const resultStorageKeys = results.flatMap(({ storageKeys }) => storageKeys);
                const resourceFailures = storedImages.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
                const failedCount = taskFailures.length + resourceFailures.length;
                const reasons = [...taskFailures, ...resourceFailures].map((entry) => entry.reason);
                const interrupted = reasons.find((reason) => !runtime.isGenerationTaskTerminalError(reason));
                if (interrupted || !results.length) {
                    // 一张图连接中断时，已返回的图片也不能让整批任务提前结束。
                    const reason = interrupted ?? reasons[0];
                    throw reason instanceof Error ? reason : new Error(t("create.page.noImageResult"));
                }
                const done = resultStorageKeys.length || resultUrls.length;
                if (failedCount) toast.warning(t("create.page.imagesPartiallyGenerated", { done, failed: failedCount }));
                updateOriginAssistant((item) => ({
                    ...item,
                    content: failedCount ? t("create.status.imagesPartiallyGenerated", { done, failed: failedCount }) : t("create.status.imageGenerated"),
                    ...(resultUrls.length ? { resultUrls: Array.from(new Set([...(item.resultUrls || []), ...resultUrls])) } : {}),
                    ...(resultStorageKeys.length ? { resultStorageKeys: Array.from(new Set([...(item.resultStorageKeys || []), ...resultStorageKeys])) } : {}),
                }));
            } else {
                const result = await runtime.runGenerationOperationOnce(retryContext?.clientOperationId, () =>
                    runtime.runBackendGenerationTask({
                        mode,
                        operation: mode === "model" ? requestConfig.modelOperation || "text_to_model" : undefined,
                        prompt: expandedPrompt,
                        config: requestConfig,
                        referenceImages,
                        referenceVideos,
                        referenceAudios,
                        signal: requestLifecycle.signal,
                        metadata: { source: "create-page", conversationId: activeConversation.id, messageId: assistantMessage.id, videoEditOperation: videoOperation, ...referenceMetadata },
                        onTaskUpdate: bindTask,
                        ...retryContext,
                    }),
                );
                if (mode === "video" && !result.video?.dataUrl) throw new Error(t("create.page.noVideoResult"));
                const taskId = Array.from(boundTaskIds)[0];
                if (!taskId) throw new Error(t("create.page.missingTaskId"));
                const task = completedCreationGenerationTask(runtime, { taskId, task: boundTasks.get(taskId), mode, prompt: expandedPrompt, result, conversationId: activeConversation.id, messageId: assistantMessage.id });
                const completed = await applyCreationTaskSnapshots(runtime, [task], requestLifecycle.signal);
                const reconciled = reconcileCreationTaskMessages(runtime, [{ ...activeConversation, messages: [assistantMessage] }], completed);
                const message = reconciled[0].messages[0];
                if (message.status === "error") throw new Error(message.error || t("create.flow.resultUnavailable"));
                await updateOriginAssistant((current) => ({ ...current, ...message, taskIds: Array.from(boundTaskIds) }));
            }
            updateOriginAssistant((item) => ({ ...item, status: "done" }));
        } catch (error) {
            if (runtime.isGenerationTaskCancelled(error, requestLifecycle.signal)) {
                updateOriginAssistant((item) => ({ ...item, status: "cancelled", content: t("create.status.stopped") }));
                return;
            }
            if (boundTaskIds.size && !runtime.isGenerationTaskTerminalError(error)) {
                // 任务已在后端建立，只是页面没等到终态或没读到结果（轮询中断、网络抖动、结果下载失败）：
                // 这不是生成失败。交给恢复监听继续跟进原任务；默认引导重新生成会让用户再付一次费。
                handedOverToRecovery = true;
                console.warn("创作任务等待中断，转交恢复监听继续跟进原任务", error);
                updateOriginAssistant((item) => ({ ...item, status: "pending", syncInterrupted: true, error: undefined, errorKind: undefined, createdAt: assistantMessage.createdAt }));
                return;
            }
            const message = generationHistoryErrorMessage(error);
            const failedTask = runtime.isGenerationTaskTerminalError(error) ? error.task : undefined;
            updateOriginAssistant((item) => ({
                ...item,
                status: "error",
                error: message,
                errorKind: boundTaskIds.size ? "task" : undefined,
                mediaRecoverable: failedTask?.canRecoverMedia || undefined,
                generationStatus: failedTask?.status ?? item.generationStatus,
                generationErrorCode: item.generationErrorCode || generationErrorCode(error),
                generationOperation: item.generationOperation || (mode === "video" ? videoOperation : mode),
                createdAt: assistantMessage.createdAt,
                content: t("create.status.failed"),
            }));
        } finally {
            for (const taskId of boundTaskIds) activeGenerationTaskIdsRef.current.delete(taskId);
            if (handedOverToRecovery) setRecoveryEpoch((value) => value + 1);
            requestLifecycle.release();
            releaseRetryLock();
            releaseSubmitGate();
            if (abortRef.current === controller) {
                abortRef.current = null;
                setBusy(false);
            }
        }
    };

    useEffect(() => {
        if (!retrySequence) return;
        const pending = pendingRetryRef.current;
        if (!pending) return;
        pendingRetryRef.current = null;
        void submit(pending.context, pending.lockKey);
    }, [retrySequence]);

    const startNewConversation = () => {
        if (busy || openingCanvas || !conversationStorageReady) return activeId;
        const next = newConversation();
        const nextMode = resolvePreferredCreationMode();
        pendingConversationModelRef.current = null;
        restoredConversationKeyRef.current = `${activeConversationScope}:${next.id}:empty`;
        setMode(nextMode);
        generateModeRef.current = nextMode;
        setEntryTab("generate");
        followLatestMessageRef.current = true;
        setConversations((current) => [next, ...current]);
        setActiveId(next.id);
        setPrompt("");
        setAttachments([]);
        setDraftReferences([]);
        return next.id;
    };

    const continueOnCanvas = async (selectedAssetIds?: string[]) => {
        if (!activeConversation || openingCanvasRef.current) return;
        openingCanvasRef.current = true;
        setOpeningCanvas(true);
        const scope = getActiveUserScope();
        const source = activeConversation;
        try {
            const assets = useAssetStore.getState().assets;
            const generatedAssetIds =
                selectedAssetIds ||
                source.messages.flatMap((item) => {
                    const resultStorageKeys = item.resultStorageKeys || [];
                    const resultUrls = item.resultUrls || [];
                    if (!resultStorageKeys.length && !resultUrls.length) return [];
                    const ids = creationResultAssetIds(assets, { messageId: item.id, taskIds: item.taskIds || [], resultUrls, resultStorageKeys });
                    if (ids.length !== Math.max(resultStorageKeys.length, resultUrls.length)) throw new Error(t("create.page.handoffAssetsPending"));
                    return ids;
                });
            const referenceKeys = new Set(source.messages.flatMap((item) => (item.attachments || []).map((attachment) => attachment.storageKey).filter(Boolean)));
            const referenceAssetIds = assets.filter((asset) => (asset.kind === "image" || asset.kind === "video" || asset.kind === "audio") && asset.data.storageKey && referenceKeys.has(asset.data.storageKey)).map((asset) => asset.id);
            const assetIds = [...generatedAssetIds, ...referenceAssetIds];
            if (assetIds.length) await saveRemoteUserDataNow([]);
            const result = await continueCreationConversationOnCanvas(source);
            if (scope !== getActiveUserScope()) return;
            const next = updateCreationConversationSnapshot(conversationsRef.current, source.id, (item) => ({ ...item, canvasId: result.id }));
            conversationsRef.current = next;
            setConversations(next);
            await saveConversationHistory(next);
            if (scope !== getActiveUserScope()) return;
            if (result.syncError) toast.warning(t("create.page.handoffSyncPending"));
            const params = new URLSearchParams({ conversation: result.sessionId });
            if (assetIds.length) {
                params.set("mode", "handoff");
                [...new Set(assetIds)].forEach((id) => params.append("asset", id));
            }
            navigate(workspacePath(`/canvas/${result.id}?${params.toString()}`));
        } catch (cause) {
            if (scope === getActiveUserScope()) toast.error(cause instanceof Error ? cause.message : t("create.page.handoffFailed"));
        } finally {
            openingCanvasRef.current = false;
            setOpeningCanvas(false);
        }
    };

    const selectConversation = (conversation: CreationConversation) => {
        if (busy || openingCanvas || !conversationStorageReady) return;
        followLatestMessageRef.current = true;
        restoredConversationKeyRef.current = `${activeConversationScope}:${conversation.id}:${conversation.messages.length > 0 ? "messages" : "empty"}`;
        setActiveId(conversation.id);
        setEntryTab("generate");
        applyConversationModelAndMode(conversation);
        setPrompt("");
        setAttachments([]);
        setDraftReferences([]);
    };

    const selectConversationRoute = useCreationConversationRoute({
        scope: activeConversationScope,
        ready: userSessionHydrated && hydrated && conversationStorageReady && conversationScope === activeConversationScope,
        activeId,
        canSelect: !busy && !openingCanvas,
        ids: conversations.map((conversation) => conversation.id),
        onSelect: (id) => {
            const conversation = conversationsRef.current.find((item) => item.id === id);
            if (conversation) selectConversation(conversation);
        },
        onNew: startNewConversation,
    });
    const startNewConversationFromHistory = () => selectConversationRoute(startNewConversation());
    const selectConversationFromHistory = (conversation: CreationConversation) => {
        if (busy || openingCanvas || !conversationStorageReady) return;
        selectConversation(conversation);
        selectConversationRoute(conversation.id);
    };

    const confirmDeleteConversation = (conversation: CreationConversation) => {
        const session = historySessionRef.current;
        const scope = getActiveUserScope();
        const title = conversation.title.trim() || t("create.conversation.untitled");
        const label = title.length > 32 ? `${title.slice(0, 32)}...` : title;
        modal.confirm({
            className: "workspace-modal workspace-modal-compact",
            title: t("create.page.deleteTitle"),
            content: t("create.page.deleteContent", { title: label }),
            okText: t("create.history.delete"),
            okButtonProps: { danger: true },
            cancelText: t("create.page.deleteKeep"),
            onOk: async () => {
                try {
                    if (!session || session !== historySessionRef.current || scope !== getActiveUserScope()) throw new Error(t("create.flow.accountChanged"));
                    const remaining = removeCreationConversationSnapshot(conversationsRef.current, conversation.id);
                    const sortedRemaining = [...remaining].sort((left, right) => conversationTimestamp(right.updatedAt) - conversationTimestamp(left.updatedAt));
                    const fallback = sortedRemaining.find((item) => item.messages.length > 0) || sortedRemaining[0] || newConversation();
                    const next = remaining.length ? remaining : [fallback];
                    await session.remove(conversation.id, next);
                    if (session !== historySessionRef.current || scope !== getActiveUserScope()) return;
                    void session.sync();
                    conversationsRef.current = next;
                    setConversations(next);
                    if (activeIdRef.current === conversation.id) {
                        followLatestMessageRef.current = true;
                        activeIdRef.current = fallback.id;
                        setActiveId(fallback.id);
                        selectConversationRoute(fallback.id);
                        setPrompt("");
                        setAttachments([]);
                        setDraftReferences([]);
                    }
                    toast.success(t("create.page.deleted"));
                } catch (error) {
                    toast.error(error instanceof Error ? error.message : t("create.page.deleteFailed"));
                    throw error;
                }
            },
        });
    };

    const renameConversationTitle = async (conversation: CreationConversation, title: string) => {
        const scope = getActiveUserScope();
        if (!conversationStorageReady || scope !== conversationScope) throw new Error(t("nav.sidebar.switchUnavailable"));
        const current = conversationsRef.current.find((item) => item.id === conversation.id);
        if (!current) throw new Error(t("create.history.noMatch"));
        const nextTitle = title.trim().slice(0, 120);
        if (!nextTitle || nextTitle === current.title.trim()) return;
        const operation = Symbol();
        renameOperationsRef.current.set(current.id, operation);
        const next = updateCreationConversationSnapshot(conversationsRef.current, current.id, (item) => ({ ...item, title: nextTitle }));
        conversationsRef.current = next;
        setConversations(next);
        try {
            await saveConversationHistory(next);
        } catch (error) {
            if (getActiveUserScope() !== scope) return;
            if (renameOperationsRef.current.get(current.id) === operation) {
                const restored = updateCreationConversationSnapshot(conversationsRef.current, current.id, (item) => (item.title === nextTitle ? { ...item, title: current.title } : item));
                conversationsRef.current = restored;
                setConversations(restored);
            }
            throw error;
        } finally {
            if (renameOperationsRef.current.get(current.id) === operation) renameOperationsRef.current.delete(current.id);
        }
    };

    const toggleConversationPin = async (conversation: CreationConversation) => {
        const scope = getActiveUserScope();
        if (!conversationStorageReady || scope !== conversationScope) throw new Error(t("nav.sidebar.switchUnavailable"));
        const current = conversationsRef.current.find((item) => item.id === conversation.id);
        if (!current) throw new Error(t("create.history.noMatch"));
        const pinnedAt = current.pinnedAt ? undefined : new Date().toISOString();
        const operation = Symbol();
        pinOperationsRef.current.set(current.id, operation);
        const next = updateCreationConversationSnapshot(conversationsRef.current, current.id, (item) => ({ ...item, pinnedAt }));
        conversationsRef.current = next;
        setConversations(next);
        await saveConversationHistory(next)
            .catch((error) => {
                if (getActiveUserScope() !== scope || pinOperationsRef.current.get(current.id) !== operation) return;
                // 只撤销本次置顶，保留等待保存期间的新消息和后续操作。
                const restored = updateCreationConversationSnapshot(conversationsRef.current, current.id, (item) => (item.pinnedAt === pinnedAt ? { ...item, pinnedAt: current.pinnedAt } : item));
                conversationsRef.current = restored;
                setConversations(restored);
                throw error;
            })
            .finally(() => {
                if (pinOperationsRef.current.get(current.id) === operation) pinOperationsRef.current.delete(current.id);
            });
    };

    const restoreMessageDraft = (item: CreationMessage) => {
        const nextMode = item.mode || "text";
        const nextSettings = item.settings;
        selectMode(nextMode);
        setPrompt(item.content);
        setAttachments(item.attachments ? [...item.attachments] : []);
        setDraftReferences(item.references ? [...item.references] : []);
        if (item.model) {
            updateConfig(creationModelField(nextMode), item.model);
            rememberModel(nextMode, item.model);
        }
        if (!nextSettings) return;
        setRatio(nextSettings.ratio);
        setSeconds(nextSettings.seconds);
        setQuality(nextSettings.quality);
        setVideoQuality(nextSettings.videoQuality);
        setVideoPromptOptimization(nextSettings.videoPromptOptimization);
        setCount(nextSettings.count);
        const restoredConfig = nextMode === "audio" ? nextSettings.audio : nextMode === "model" ? nextSettings.model : undefined;
        if (restoredConfig) for (const [key, value] of Object.entries(restoredConfig)) updateConfig(key as keyof AiConfig, value as never);
        if (nextMode === "image") rememberImageSettings({ ratio: nextSettings.ratio, quality: nextSettings.quality, count: nextSettings.count });
        if (nextMode === "video") rememberVideoSettings({ ratio: nextSettings.ratio, seconds: nextSettings.seconds, videoQuality: nextSettings.videoQuality, videoPromptOptimization: nextSettings.videoPromptOptimization });
    };

    const retryFailedMessage = async (item: CreationMessage, index: number) => {
        const previous = item.role === "assistant" ? activeConversation?.messages[index - 1] : item;
        if (!previous || busy) return;
        const retryOf = item.taskIds?.[0];
        const restoreForRetry = () => {
            followLatestMessageRef.current = true;
            restoreMessageDraft(previous);
            const removedIds = new Set([item.id, previous.id]);
            if (activeConversation) void historySessionRef.current?.removeMessages(activeConversation.id, [...removedIds]).catch(() => console.warn("创作历史本地删除记录保存失败"));
            updateActive((conversation) => {
                const messages = conversation.messages.filter((message) => !removedIds.has(message.id));
                const firstPrompt = messages.find((message) => message.role === "user")?.content.trim();
                return { ...conversation, title: firstPrompt ? firstPrompt.slice(0, 24) : t("create.conversation.untitled"), updatedAt: new Date().toISOString(), messages };
            });
        };
        if (!retryOf) {
            restoreForRetry();
            return;
        }
        if (retryPreparingRef.current.has(retryOf)) return;
        retryPreparingRef.current.add(retryOf);
        try {
            const runtime = await loadCreationRuntime();
            const attemptGroupId = item.attemptGroupId || item.retryOf || retryOf;
            const context: CreationRetryContext = {
                ...(await runtime.createGenerationRetryContext(retryOf, attemptGroupId)),
                ...(item.taskIds && item.taskIds.length > 1 ? { retryContextsByBatchIndex: await runtime.createGenerationBatchRetryContexts(item.taskIds, attemptGroupId) } : {}),
            };
            restoreForRetry();
            pendingRetryRef.current = { context, lockKey: retryOf };
            setRetrySequence((current) => current + 1);
        } catch (error) {
            retryPreparingRef.current.delete(retryOf);
            toast.error(generationErrorMessage(error));
        }
    };

    // 作品可能已经生成（页面只是没拿到结果，或仍在重连），或上游超时后费用不确定时，重新生成会提交新任务并再次扣费，先确认。
    const regenerateMessage = (item: CreationMessage, index: number) => {
        const resultMayExist = creationMessageNeedsResultSync(item) || Boolean(item.syncInterrupted && (item.status === "pending" || item.status === "streaming"));
        const costUncertain = item.status === "error" && isGenerationCostUncertainError(item.error);
        if (!resultMayExist && !costUncertain) {
            void retryFailedMessage(item, index);
            return;
        }
        modal.confirm({
            className: "workspace-modal workspace-modal-compact",
            title: t(resultMayExist ? "create.page.regenerateTitle" : "create.page.regenerateUncertainTitle"),
            content: t(resultMayExist ? "create.page.regenerateContent" : "create.page.regenerateUncertainContent"),
            okText: t("create.page.regenerateConfirm"),
            cancelText: t("create.page.regenerateCancel"),
            onOk: () => retryFailedMessage(item, index),
        });
    };

    const createVariant = (item: CreationMessage, index: number) => {
        const previous = item.role === "assistant" ? activeConversation?.messages[index - 1] : item;
        if (!previous || busy) return;
        restoreMessageDraft(previous);
    };

    if ((!hydrated || !activeConversation) && conversationStorageError) {
        return (
            <div className="grid h-full place-items-center">
                <div className="text-center">
                    <Button
                        onClick={() => {
                            setConversationStorageError("");
                            setConversationLoadAttempt((attempt) => attempt + 1);
                        }}
                    >
                        {t("common.retry")}
                    </Button>
                </div>
            </div>
        );
    }
    if (!hydrated || !activeConversation)
        return (
            <div className="grid h-full place-items-center">
                <Spin />
            </div>
        );

    const handleThreadScroll = () => {
        const container = threadScrollRef.current;
        if (!container) return;
        followLatestMessageRef.current = container.scrollHeight - container.scrollTop - container.clientHeight <= 160;
    };

    const sidebarActiveConversationId = activeConversation.messages.length > 0 || Boolean(activeConversation.pinnedAt) ? activeConversation.id : "";
    const generationActive = activeConversation.messages.some((message) => message.role === "assistant" && message.status === "pending");
    const canReferencePreviousImage =
        mode === "image" &&
        maxReferences > 0 &&
        !attachments.some((attachment) => creationAttachmentKind(attachment) === "image") &&
        activeConversation.messages.some((message) => message.mode === "image" && message.status === "done" && (message.resultStorageKeys?.length || message.resultUrls?.length));
    const startPrompt = (nextMode: CreationMode, nextPrompt: string, prepared: CreationAttachment[], append: boolean) => {
        const nextAttachments = append ? [...attachments, ...prepared.filter((item) => !attachments.some((current) => current.id === item.id))] : prepared;
        if (nextAttachments.length) {
            const models = selectableModelsByCapability(config, nextMode);
            const preferred = config[creationModelField(nextMode)];
            const targetModel = models.includes(preferred) ? preferred : models[0] || preferred;
            const limits =
                nextMode === "video" ? modelGroupReferenceLimits(config, targetModel, "video") : nextMode === "image" ? { maxImages: modelCapabilityConfigFor(config, targetModel).image!.references.maxImages, maxVideos: 0, maxAudios: 0 } : undefined;
            const reconciled = limits ? reconcileCreationAttachmentLimits(nextAttachments, [], limits) : reconcileCreationAttachmentLimit(nextAttachments, [], nextMode === "text" ? 6 : 0);
            if (reconciled.attachments.length !== nextAttachments.length) {
                toast.error(t("create.flow.inspirationLimit"));
                return;
            }
        }
        setAttachments(nextAttachments);
        if (!append) setDraftReferences([]);
        selectMode(nextMode);
        setPrompt(append && prompt.trim() ? `${prompt}\n\n${nextPrompt}` : nextPrompt);
        threadScrollRef.current?.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" });
        window.requestAnimationFrame(() => composerFocusRef.current?.focus({ preventScroll: true }));
    };
    startPromptRef.current = startPrompt;

    const applyChange = (change: PendingCreationChange, append = false) => {
        setPendingChange(null);
        if (busy || referenceDropBusy || referenceReplacementBusy) return;
        if ("item" in change) {
            void applyInspiration(change.item, append);
        } else if ("tab" in change) {
            applyHomeTab(change.tab);
        } else {
            selectMode(change.mode);
            if (change.seed && !prompt.trim()) setPrompt(change.seed);
            threadScrollRef.current?.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" });
            window.requestAnimationFrame(() => composerFocusRef.current?.focus({ preventScroll: true }));
        }
    };
    const requestMode = (next: CreationMode, seed?: string) => {
        if (attachments.length && next !== mode) setPendingChange({ mode: next, seed });
        else if (seed !== undefined) applyChange({ mode: next, seed });
        else selectMode(next);
    };
    const changeHomeTab = (tab: "generate" | "canvas") => {
        if (busy || referenceDropBusy || referenceReplacementBusy || tab === entryTab) return;
        if (attachments.length) setPendingChange({ tab });
        else applyHomeTab(tab);
    };

    const composerProps = {
        mode,
        prompt,
        setPrompt,
        busy,
        generationActive,
        referenceReplacementBusy,
        referenceDropBusy,
        onReferenceDrop: addComposerReferences,
        attachments,
        referenceImageSize,
        referenceCompatibilityError,
        maxReferences,
        references: mentionReferences,
        onRemoveAttachment: removeAttachment,
        onClearAttachments: clearAttachments,
        onClearComposer: clearComposer,
        onReorderAttachments: reorderAttachments,
        onReplaceAttachment: replaceReferenceFromTrack,
        onReplaceReferenceFiles: replaceReferenceFromFiles,
        onOpenLibrary: () => openReferenceLibrary(),
        onOpenFrameLibrary: openReferenceLibrary,
        onModeChange: requestMode,
        canvasEntry: entryTab === "canvas",
        model: selectedModel,
        modelRequirements,
        imageProfile,
        videoProfile,
        config: generationConfig,
        onModelChange: (value: string) => {
            pendingConversationModelRef.current = null;
            updateConfig(creationModelField(mode), value);
            rememberModel(mode, value);
            if (mode === "image") rememberImageSettings({ model: value });
        },
        onGenerationConfigChange: (patch: Partial<AiConfig>) => {
            for (const [key, value] of Object.entries(patch)) updateConfig(key as keyof AiConfig, value as never);
        },
        onReferenceRoleChange: (id: string, role: "front" | "left" | "back" | "right") => setAttachments((current) => current.map((item) => (item.id === id && item.type.startsWith("image/") && "dataUrl" in item ? { ...item, role } : item))),
        ratio,
        setRatio: setComposerRatio,
        seconds,
        setSeconds: setComposerSeconds,
        quality,
        setQuality: setComposerQuality,
        imageResolution,
        setImageResolution: setComposerImageResolution,
        imageParameters,
        setImageParameters: (value: string) => {
            setImageParameters(value);
            rememberImageSettings({ model: selectedModel, imageParameters: value });
        },
        setTransparentBackground: (value: string) => useConfigStore.getState().updateConfig("transparentBackground", value),
        videoQuality,
        setVideoQuality: setComposerVideoQuality,
        setVideoPromptOptimization: setComposerVideoPromptOptimization,
        count,
        setCount: setComposerCount,
        textStreaming,
        setTextStreaming,
        textThinkingLevels,
        textThinkingLevel,
        textThinkingRequest,
        setTextThinkingLevel,
        promptOptimizerProvider,
        composerFocusRef,
        onPromptFocus: loadAddedSkills,
        onInteractionActiveChange: setComposerActive,
        onSubmit: () => {
            if (prompt.trim() && !busy && !referenceReplacementBusy) trackSiteTrafficAction(mode === "text" ? "creation_submit_text" : mode === "image" ? "creation_submit_image" : "creation_submit_video");
            if (entryTab === "canvas") void submitCanvasIdea();
            else void submit();
        },
    };

    return (
        <>
            {pendingChange ? (
                <AppModal
                    open
                    centered
                    title={t("item" in pendingChange ? "create.draft.useInspiration" : "create.draft.switchMode")}
                    onCancel={() => setPendingChange(null)}
                    footer={
                        <div className="flex flex-wrap justify-end gap-2">
                            <Button onClick={() => setPendingChange(null)}>{t("common.cancel")}</Button>
                            {"item" in pendingChange ? (
                                <>
                                    <Button onClick={() => applyChange(pendingChange)}>{t("create.draft.replace")}</Button>
                                    <Button type="primary" onClick={() => applyChange(pendingChange, true)}>
                                        {t("create.draft.append")}
                                    </Button>
                                </>
                            ) : (
                                <Button type="primary" onClick={() => applyChange(pendingChange)}>
                                    {t("common.confirm")}
                                </Button>
                            )}
                        </div>
                    }
                >
                    {"item" in pendingChange ? (
                        <>
                            <p className="max-h-[30dvh] overflow-auto whitespace-pre-wrap break-words">{pendingChange.item.prompt}</p>
                            {attachments.length > 0 ? <p>{t("create.draft.replaceWarning")}</p> : null}
                        </>
                    ) : (
                        <p>{t("create.draft.retainWarning")}</p>
                    )}
                </AppModal>
            ) : null}
            <div className="creation-home relative flex h-full min-h-0 flex-col overflow-hidden" data-empty={showHome || undefined}>
                {showHome ? (
                    <main ref={threadScrollRef} onScroll={handleThreadScroll} className="creation-home-scroll creation-scrollbar">
                        <section className="creation-launchpad" data-active-mode={mode} aria-label={t("create.page.launchpadLabel")}>
                            <header className="creation-start-heading">
                                <h1>
                                    <Trans i18nKey="create.page.heading" values={{ brand: brandName }} components={{ accent: <span className="creation-heading-accent" /> }} />
                                </h1>
                            </header>
                            {!workspaceTeamId ? <CreationEntryTabs tab={entryTab} onChange={changeHomeTab} tools={<CreationToolMenu disabled={busy || referenceReplacementBusy || referenceDropBusy} onRequireLogin={requireCreationLogin} />} /> : null}
                            {entryTab === "canvas" && !workspaceTeamId ? (
                                <CreationRecentCanvases
                                    onRequireLogin={requireCreationLogin}
                                    composer={
                                        <div className="creation-canvas-composer">
                                            <CreationComposer {...composerProps} canvasEntry compact variant="empty" />
                                        </div>
                                    }
                                />
                            ) : (
                                <div className="creation-composer-stage is-home-mode">
                                    <div className="creation-studio-shell">
                                        <div className="creation-mode-panel">
                                            <CreationComposer {...composerProps} variant="empty" />
                                        </div>
                                    </div>
                                </div>
                            )}
                        </section>
                        {!workspaceTeamId && canUseSkills && entryTab === "generate" ? (
                            <CreationEmptySuggest
                                key={userId}
                                skills={addedSkills}
                                status={skillLoadStatus}
                                selectedSkillIds={selectedCreationReferences(prompt, mentionReferences).flatMap((reference) => (reference.skill ? [reference.skill.skillId] : []))}
                                disabled={busy || referenceReplacementBusy || referenceDropBusy}
                                onUseSkill={(skill) => {
                                    if (busy || referenceReplacementBusy || referenceDropBusy || !skill.isAdded || !hasSkillLibraryAccess() || !requireCreationLogin()) return;
                                    setPrompt((current) => {
                                        if (selectedCreationReferences(current, mentionReferences).some((reference) => reference.skill?.skillId === skill.skillId)) return current;
                                        return `${current}${current && !/\s$/.test(current) ? " " : ""}${canvasSkillMentionToken(skill.skillId)} `;
                                    });
                                    window.requestAnimationFrame(() => composerFocusRef.current?.focus({ preventScroll: true }));
                                }}
                                onOpenSkill={(skillId) => navigate(`/skills?skillId=${encodeURIComponent(skillId)}`)}
                                onOpenLibrary={() => navigate("/skills")}
                                onRetry={loadAddedSkills}
                                onPreviewOpenChange={setSkillPreviewOpen}
                            />
                        ) : null}
                        {!workspaceTeamId && entryTab === "generate" ? (
                            <CreationFeatureShowcase disabled={busy || referenceReplacementBusy || referenceDropBusy} onRequireLogin={requireCreationLogin} onQuickStart={(nextMode, promptSeed) => requestMode(nextMode, promptSeed ?? "")} />
                        ) : null}
                        <Suspense
                            fallback={
                                <div className="creation-hall-loading" role="status">
                                    {t("create.page.hallLoading")}
                                </div>
                            }
                        >
                            {!workspaceTeamId ? <MemoizedInspirationHall onUse={handleUseInspiration} /> : null}
                        </Suspense>
                    </main>
                ) : (
                    <div className="creation-thread-workbench">
                        <CreationWorkspaceToolbar onNewConversation={startNewConversationFromHistory} shots={videoShots} onJumpToShot={jumpToShot} onContinueCanvas={() => void continueOnCanvas()} openingCanvas={openingCanvas} />
                        <main ref={threadScrollRef} onScroll={handleThreadScroll} className="creation-thread-scroll creation-scrollbar">
                            <section className="creation-thread-stage">
                                <Suspense fallback={null}>
                                    <div ref={onResultsMounted} className="creation-results">
                                        {activeConversation.messages.map((item, index) => (
                                            <div key={item.id} id={`creation-shot-${item.id}`} className="creation-thread-message">
                                                <CreationMessageView
                                                    item={item}
                                                    shotNumber={ordinalByMessage.get(item.id) ?? 0}
                                                    onRetryFailure={() => regenerateMessage(item, index)}
                                                    onRefreshResult={() => void refreshMessageResult(item)}
                                                    onRecoverMedia={() => void recoverMessageMedia(item)}
                                                    refreshingResult={resultRefreshIds.has(item.id)}
                                                    onCreateVariant={() => createVariant(item, index)}
                                                    onUseImageReference={(image) => void addComposerReferences({ kind: "result", image })}
                                                    onMediaResult={conversationStorageReady && !workspaceTeamId && userId ? (key, result, signal) => appendMediaResult(item.id, key, result, signal) : undefined}
                                                    imageReferenceBusy={busy || referenceReplacementBusy || referenceDropBusy}
                                                    onContinueCanvas={(ids) => void continueOnCanvas(ids)}
                                                    openingCanvas={openingCanvas}
                                                    onNavigatePath={(path) => navigate(path)}
                                                    onEditUserMessage={(text) => {
                                                        setPrompt(text);
                                                        window.requestAnimationFrame(() => composerFocusRef.current?.focus());
                                                    }}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                </Suspense>
                            </section>
                        </main>
                        <section className="creation-thread-composer">
                            <CreationComposer {...composerProps} variant="thread" placeholderOverride={canReferencePreviousImage ? t("create.flow.previousImageHint", { action: t("create.thread.asReference") }) : undefined} />
                        </section>
                    </div>
                )}
            </div>
            {sidebarExtension?.mount && userId && !workspaceTeamId
                ? createPortal(
                      <CreationHistorySidebar
                          key={conversationScope}
                          userId={userId}
                          conversations={conversations}
                          activeId={sidebarActiveConversationId}
                          canSelect={historyCanSelect}
                          onNew={startNewConversationFromHistory}
                          onSelect={(conversation) => {
                              selectConversationFromHistory(conversation);
                          }}
                          onDelete={confirmDeleteConversation}
                          onRename={renameConversationTitle}
                          onTogglePin={toggleConversationPin}
                          collapsed={sidebarExtension.collapsed}
                          onExpand={sidebarExtension.onExpand}
                          onNavigate={sidebarExtension.onNavigate}
                      />,
                      sidebarExtension.mount,
                  )
                : null}
            {libraryOpen ? (
                <Suspense fallback={null}>
                    <AssetLibraryPickerModal
                        remoteLibrary
                        remoteKind={workspaceTeamId ? "text" : frameTarget ? "image" : undefined}
                        multiple={!frameTarget}
                        confirmLabel={workspaceTeamId ? (count) => t("create.flow.insertText", { count }) : undefined}
                        acceptRemoteItems
                        remoteItemDisabledReason={(asset) => referenceDisabledReason(asset.kind)}
                        open={libraryOpen}
                        items={libraryItems}
                        categoryLabels={{ ...creationAssetCategoryLabels, ...externalAssetSources.categoryLabels }}
                        folders={externalAssetSources.folders}
                        initialSelectedIds={frameTarget ? [] : attachments.flatMap((item) => (item.id.startsWith("asset:") ? [item.id.slice(6)] : item.id.startsWith("external:") ? [item.id] : []))}
                        upload={
                            workspaceTeamId
                                ? undefined
                                : {
                                      accept: frameTarget ? "image/*" : entryTab === "canvas" ? "image/*,video/*,audio/*,.txt,.md" : creationUploadAccept(mode),
                                      description: mode === "text" ? t("create.page.uploadHintText") : mode === "video" ? t("create.page.uploadHintVideo") : t("create.page.uploadHintImage"),
                                      onUpload: uploadLibraryAssets,
                                      external: {
                                          accept: "image/*",
                                          description: t("create.page.uploadHintEagle"),
                                          onUpload: (files, folderId) => {
                                              if (!requireCreationLogin()) return Promise.resolve([]);
                                              return externalAssetSources.uploadExternalFiles(files, folderId);
                                          },
                                      },
                                  }
                        }
                        onClose={() => {
                            setFrameTarget(undefined);
                            setLibraryOpen(false);
                        }}
                        onConfirm={handleLibrarySelect}
                    />
                </Suspense>
            ) : null}
        </>
    );
}
