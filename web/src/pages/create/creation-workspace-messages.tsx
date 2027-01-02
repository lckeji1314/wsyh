// 创作页消息流：用户消息、媒体结果、生成中占位、引用素材与预览。

import { useTranslation } from "react-i18next";
import { currentLocale, translate } from "@/i18n";
import { conversationTimeFormatter, modeLabels, type CreationMessage } from "./creation-types";
import { creationMessageNeedsResultSync } from "./creation-conversations";
import { creationMessageMayHaveExternalVideoResult, isMissingVideoResult } from "@/lib/creation-message-recovery";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import lumiAvatarUrl from "@/assets/lumi-avatar.webp?no-inline";
import {
    AlertCircle,
    AlertTriangle,
    Box,
    Check,
    CircleStop,
    CloudOff,
    Coins,
    Copy,
    Download,
    FileText,
    Film,
    FolderOpen,
    HardDrive,
    Image as ImageIcon,
    ImageOff,
    ImagePlus,
    Layers,
    Maximize2,
    Music2,
    Pencil,
    RefreshCw,
    RotateCcw,
    UserRound,
    type LucideIcon,
    Blocks,
} from "lucide-react";
import { GenerationToolCard, type GenerationToolStatus } from "@/components/ai/generation-tool-card";
import { GenerationPhaseSteps } from "@/components/ai/generation-phase-steps";
import { MessageReasoning } from "@/components/ai/message-reasoning";
import { AIMessageMarkdown } from "@/components/ai/ai-message-markdown";
import { WorkingDots } from "@/components/ai/working-indicator";
import { UserAvatar } from "@/components/layout/user-avatar";
import { generationErrorMessage, generationErrorRecovery } from "@/lib/generation-error";
import { openStoragePurchase } from "@/lib/workspace-storage";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";
import { workspacePath } from "@/lib/workspace-routes";
import { isGenerationCostUncertainError } from "@/lib/canvas/canvas-generation-batch";
import { generationPhaseHint, generationPhaseLabel, generationPhaseStep, generationTaskPhase, generationTaskSavingState, generationTaskShowsProgress, type GenerationPhase } from "@/lib/generation-task-display";
import { useTaskElapsed } from "@/hooks/use-task-elapsed";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useCopyText } from "@/hooks/use-copy-text";
import { creationReferenceLabel, displayCreationPrompt } from "./creation-references";
import { displayCanvasResourceMentions } from "@/lib/canvas/canvas-resource-references";
import type { CreationReference } from "./creation-references";
import { useUserStore } from "@/stores/use-user-store";
import { creationAttachmentKind, creationMediaAspectRatio, type CreationMode } from "./creation-assets";
import { getResourceAccess, resolveResourceAccessURL, resolveResourceUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { Tooltip } from "@/components/ui/base/tooltip";
import { useAssetStore, type Asset, type ImageAsset, type VideoAsset } from "@/stores/use-asset-store";
import { creationResultAssetIds, creationResultStorageKeys } from "@/lib/canvas/canvas-asset-handoff";
import { resolveMediaUrl } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";
import { Button } from "antd";
import { CreationMediaPreviewModal, CreationSignedVideo } from "./creation-attachment-media";
import { creationResultEntries } from "./creation-result-urls";
import { CREATION_IMAGE_DRAG_TYPE, type CreationImageDrag } from "./creation-reference-drop";
import { useResourceAccessRevision } from "@/hooks/use-resource-access-revision";
import { MediaTools, type MediaResult as EditedMedia } from "@/components/creative-tools/media-tools";
import { GenerationResultContent } from "@/components/generation-result-content";

export function CreationMessageView({
    item,
    shotNumber,
    onRetryFailure,
    onRefreshResult,
    onRecoverMedia,
    refreshingResult = false,
    onCreateVariant,
    onEditUserMessage,
    onUseImageReference,
    onMediaResult,
    imageReferenceBusy,
    onContinueCanvas,
    openingCanvas,
    onNavigatePath,
}: {
    item: CreationMessage;
    shotNumber: number;
    onRetryFailure: () => void;
    onRefreshResult: () => void;
    onRecoverMedia: () => void;
    refreshingResult?: boolean;
    onCreateVariant: () => void;
    onEditUserMessage: (text: string) => void;
    onUseImageReference: (image: CreationImageDrag) => void;
    onMediaResult?: (key: string, result: EditedMedia, signal: AbortSignal) => Promise<void>;
    imageReferenceBusy?: boolean;
    onContinueCanvas: (ids?: string[]) => void;
    openingCanvas: boolean;
    onNavigatePath?: (path: string) => void;
}) {
    const { t } = useTranslation();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const [textCopied, setTextCopied] = useState(false);
    const textCopyTimer = useRef(0);
    const copyText = useCopyText();
    useEffect(() => () => window.clearTimeout(textCopyTimer.current), []);
    if (item.role === "user") return <CreationUserMessage item={item} shotNumber={shotNumber} onEditUserMessage={onEditUserMessage} />;
    const mode = item.mode || "text";
    const textContent = item.status === "cancelled" ? t("create.status.stopped") : item.content;
    const messageState = creationMessageState(item);
    const stateChip = messageState ? (
        <span className={`creation-message-state is-${messageState.tone}`}>
            {messageState.tone === "pending" || messageState.tone === "syncing" ? <i aria-hidden="true" /> : null}
            {messageState.label}
        </span>
    ) : null;
    const heading =
        mode !== "text" ? (
            <>
                {shotNumber > 0 ? <span className="creation-shot-badge">{t("canvasPage.previs.shot", { index: shotNumber })}</span> : null}
                <img className="creation-message-mark" src={lumiAvatarUrl} width={26} height={26} alt="" aria-hidden="true" decoding="async" draggable={false} />
                <strong>{mode === "image" ? t("create.message.imageGeneration") : mode === "video" ? t("create.message.videoGeneration") : mode === "audio" ? t("create.thread.audioGeneration") : t("create.thread.modelGeneration")}</strong>
                {item.createdAt ? <time dateTime={item.createdAt}>{formatMessageTime(item.createdAt)}</time> : null}
                {stateChip}
            </>
        ) : (
            <>
                {shotNumber > 0 ? <span className="creation-shot-badge">{t("canvasPage.previs.shot", { index: shotNumber })}</span> : null}
                <img className="creation-message-mark" src={lumiAvatarUrl} width={26} height={26} alt="" aria-hidden="true" decoding="async" draggable={false} />
                <strong>{brandName}</strong>
                {item.createdAt ? <time dateTime={item.createdAt}>{formatMessageTime(item.createdAt)}</time> : null}
                {stateChip}
            </>
        );
    const toolStatus: GenerationToolStatus = item.status === "pending" ? "running" : item.status === "error" ? "error" : item.status === "cancelled" ? "cancelled" : "completed";
    return (
        <article className={`creation-assistant-message is-${mode}`}>
            {mode === "text" ? (
                <>
                    <div className="creation-message-heading">{heading}</div>
                    {item.reasoning ? (
                        <div className="creation-message-reasoning-wrap">
                            <MessageReasoning reasoning={item.reasoning} isStreaming={item.status === "streaming"} />
                        </div>
                    ) : null}
                    {textContent || !item.error ? (
                        <div className="creation-message-content">
                            {textContent ? (
                                <AIMessageMarkdown isStreaming={item.status === "streaming"}>{textContent}</AIMessageMarkdown>
                            ) : (
                                <span className="creation-message-waiting">
                                    <WorkingDots dotSize={4.5} gap={2.5} />
                                    <span className="ai-shimmer-text">{t("create.thread.drafting")}</span>
                                </span>
                            )}
                        </div>
                    ) : null}
                    {item.status === "done" && item.content && !item.error ? (
                        <div className="creation-text-message-actions">
                            <Tooltip title={textCopied ? t("canvasB.common.copied") : t("create.thread.copyReply")}>
                                <button
                                    type="button"
                                    className={`creation-text-action-btn${textCopied ? " is-copied" : ""}`}
                                    aria-label={textCopied ? t("create.thread.replyCopied") : t("create.thread.copyReply")}
                                    onClick={() => {
                                        copyText(item.content, t("create.thread.replyCopied"));
                                        setTextCopied(true);
                                        window.clearTimeout(textCopyTimer.current);
                                        textCopyTimer.current = window.setTimeout(() => setTextCopied(false), 1500);
                                    }}
                                >
                                    {textCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                                    <span>{textCopied ? t("canvasB.common.copied") : t("canvasB.common.copy")}</span>
                                </button>
                            </Tooltip>
                            <Tooltip title={t("create.thread.regenerateReply")}>
                                <button type="button" className="creation-text-action-btn" aria-label={t("create.thread.regenerate")} onClick={onRetryFailure}>
                                    <RefreshCw aria-hidden="true" />
                                    <span>{t("create.thread.regenerate")}</span>
                                </button>
                            </Tooltip>
                        </div>
                    ) : null}
                    {item.syncInterrupted && (item.status === "pending" || item.status === "streaming") ? (
                        <div className="creation-message-content">
                            <CreationSyncNotice refreshing={refreshingResult} onRefresh={onRefreshResult} onRetry={onRetryFailure} />
                        </div>
                    ) : null}
                </>
            ) : (
                <GenerationToolCard status={toolStatus} heading={heading}>
                    <MediaResult
                        item={item}
                        onRetryFailure={onRetryFailure}
                        onRefreshResult={onRefreshResult}
                        onRecoverMedia={onRecoverMedia}
                        refreshingResult={refreshingResult}
                        onCreateVariant={onCreateVariant}
                        onUseImageReference={onUseImageReference}
                        onMediaResult={onMediaResult}
                        imageReferenceBusy={imageReferenceBusy}
                        onContinueCanvas={onContinueCanvas}
                        openingCanvas={openingCanvas}
                        onNavigatePath={onNavigatePath}
                    />
                </GenerationToolCard>
            )}
            {item.error && mode === "text" ? <CreationMediaFailure item={item} refreshing={refreshingResult} onRefresh={onRefreshResult} onRecoverMedia={onRecoverMedia} onRetry={onRetryFailure} onNavigatePath={onNavigatePath} /> : null}
        </article>
    );
}

type CreationMessageStateTone = "pending" | "syncing" | "sync" | "error" | "cancelled";

// 消息头部的状态标签：区分“生成中 / 重新连接中 / 结果待同步 / 生成失败 / 已停止”，不把页面没跟上说成生成失败。
function creationMessageState(item: CreationMessage): { tone: CreationMessageStateTone; label: string } | null {
    if (item.status === "pending" || item.status === "streaming")
        return item.syncInterrupted ? { tone: "syncing", label: translate("create.thread.reconnecting") } : item.status === "pending" ? { tone: "pending", label: translate("canvasPage.taskStatus.running") } : null;
    if (item.status === "cancelled") return { tone: "cancelled", label: translate("create.status.stopped") };
    if (item.status === "error") {
        if (creationMessageNeedsResultSync(item)) return { tone: "sync", label: translate("create.thread.pendingSync") };
        if (item.mediaRecoverable) return { tone: "sync", label: translate("create.thread.saveIncomplete") };
        return isGenerationCostUncertainError(item.error) ? { tone: "sync", label: translate("account.wallet.ledger.uncertain") } : { tone: "error", label: translate("create.status.failed") };
    }
    return null;
}

function CreationSyncNotice({ refreshing, onRefresh, onRetry }: { refreshing: boolean; onRefresh: () => void; onRetry: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="creation-sync-notice" role="status">
            <span>
                <CloudOff aria-hidden="true" />
                {t("create.thread.connectionLost")}
            </span>
            <button type="button" onClick={onRefresh} disabled={refreshing} aria-busy={refreshing || undefined}>
                <RefreshCw aria-hidden="true" className={refreshing ? "animate-spin" : undefined} />
                {refreshing ? t("create.thread.refreshing") : t("create.thread.refreshNow")}
            </button>
            {/* 原任务一直拿不到（例如已在任务中心删除）时的出口；点击后会先确认再次扣费。 */}
            <button type="button" className="is-quiet" onClick={onRetry}>
                {t("create.thread.regenerate")}
            </button>
        </div>
    );
}

export function CreationUserMessage({ item, shotNumber, onEditUserMessage }: { item: CreationMessage; shotNumber: number; onEditUserMessage: (text: string) => void }) {
    const { t } = useTranslation();
    const [previewUrl, setPreviewUrl] = useState("");
    const [previewStorageKey, setPreviewStorageKey] = useState<string | undefined>(undefined);
    const [previewType, setPreviewType] = useState<"image" | "video">("image");
    const [copied, setCopied] = useState(false);
    const copyResetTimer = useRef(0);
    const copyText = useCopyText();
    useEffect(() => () => window.clearTimeout(copyResetTimer.current), []);
    const visiblePrompt = displayCreationPrompt(item.content, item.references || []);
    const user = useUserStore((state) => state.user);
    return (
        <article className="creation-user-message">
            <div className="creation-user-message-meta">
                {shotNumber > 0 ? <span className="creation-shot-badge">{t("canvasPage.previs.shot", { index: shotNumber })}</span> : null}
                {item.createdAt ? <time dateTime={item.createdAt}>{formatMessageTime(item.createdAt)}</time> : null}
                <strong>{user?.displayName || t("create.message.you")}</strong>
                {user ? (
                    <UserAvatar user={user} className="creation-user-avatar" />
                ) : (
                    <span className="creation-user-avatar">
                        <UserRound />
                    </span>
                )}
            </div>
            <div className="creation-user-message-copy-wrap">
                <p>{visiblePrompt || (item.mode === "model" ? t("create.thread.modelPrompt") : item.mode === "audio" ? t("create.thread.audioPrompt") : "")}</p>
            </div>
            {item.references?.length ? <CreationMessageReferences references={item.references} /> : null}
            {item.attachments?.length ? (
                <div className="creation-user-message-attachments">
                    {item.attachments.map((attachment) => {
                        const kind = creationAttachmentKind(attachment);
                        const previewable = kind === "image" || kind === "video";
                        const url = attachment.previewUrl || ("dataUrl" in attachment ? attachment.dataUrl : attachment.url) || "";
                        const imageUrl = kind === "image" ? resolveResourceUrl(attachment.storageKey, url) : "";
                        const previewUrl = kind === "image" ? imageUrl : url;
                        return (
                            <button
                                key={attachment.id}
                                type="button"
                                className={!previewable ? "is-file" : undefined}
                                onClick={() => {
                                    if (!previewable) return;
                                    setPreviewType(kind === "video" ? "video" : "image");
                                    setPreviewStorageKey(attachment.storageKey);
                                    setPreviewUrl(kind === "video" ? attachment.url || "" : previewUrl);
                                }}
                                aria-label={previewable ? t("canvasB.mention.previewLabel", { label: attachment.name || t("create.thread.attachment") }) : attachment.name || t("create.thread.attachment")}
                                disabled={previewable && !previewUrl}
                            >
                                {kind === "video" ? (
                                    <CreationSignedVideo storageKey={attachment.storageKey} src={attachment.url || ""} poster={url !== attachment.url ? url : undefined} muted playsInline preload="metadata" />
                                ) : kind === "image" ? (
                                    <CachedResourceImage storageKey={attachment.storageKey} src={imageUrl} alt={attachment.name || t("create.thread.attachment")} width={44} height={44} loading="lazy" decoding="async" />
                                ) : kind === "audio" ? (
                                    <Music2 />
                                ) : (
                                    <FileText />
                                )}
                                {previewable ? (
                                    <span aria-hidden="true">
                                        <Maximize2 />
                                    </span>
                                ) : null}
                            </button>
                        );
                    })}
                </div>
            ) : null}
            <div className="creation-user-message-actions">
                <Tooltip title={copied ? t("canvasB.common.copied") : t("canvasB.imageTools.copyPromptLabel")}>
                    <button
                        type="button"
                        className={`creation-user-message-copy${copied ? " is-copied" : ""}`}
                        aria-label={copied ? t("create.thread.promptCopied") : t("canvasB.imageTools.copyPromptLabel")}
                        onClick={() => {
                            copyText(visiblePrompt, t("create.thread.promptCopied"));
                            setCopied(true);
                            window.clearTimeout(copyResetTimer.current);
                            copyResetTimer.current = window.setTimeout(() => setCopied(false), 1500);
                        }}
                    >
                        <span className="creation-copy-morph-icon is-copy" aria-hidden="true">
                            <Copy />
                        </span>
                        <span className="creation-copy-morph-icon is-check" aria-hidden="true">
                            <Check />
                        </span>
                    </button>
                </Tooltip>
                <Tooltip title={t("create.thread.editAndResend")}>
                    <button type="button" className="creation-user-message-edit" aria-label={t("create.thread.editPrompt")} onClick={() => onEditUserMessage(displayCanvasResourceMentions(item.content, item.references || []))}>
                        <Pencil />
                    </button>
                </Tooltip>
            </div>
            <CreationMediaPreviewModal
                url={previewUrl}
                storageKey={previewStorageKey}
                type={previewType}
                onClose={() => {
                    setPreviewUrl("");
                    setPreviewStorageKey(undefined);
                }}
            />
        </article>
    );
}

export function MediaResult({
    item,
    onRetryFailure,
    onRefreshResult,
    onRecoverMedia,
    refreshingResult = false,
    onCreateVariant,
    onUseImageReference,
    onMediaResult,
    imageReferenceBusy,
    onContinueCanvas,
    openingCanvas,
    onNavigatePath,
}: {
    item: CreationMessage;
    onRetryFailure: () => void;
    onRefreshResult: () => void;
    onRecoverMedia: () => void;
    refreshingResult?: boolean;
    onCreateVariant: () => void;
    onUseImageReference: (image: CreationImageDrag) => void;
    onMediaResult?: (key: string, result: EditedMedia, signal: AbortSignal) => Promise<void>;
    imageReferenceBusy?: boolean;
    onContinueCanvas: (ids?: string[]) => void;
    openingCanvas: boolean;
    onNavigatePath?: (path: string) => void;
}) {
    const { t } = useTranslation();
    const [previewUrl, setPreviewUrl] = useState("");
    const [previewStorageKey, setPreviewStorageKey] = useState<string | undefined>(undefined);
    const [previewType, setPreviewType] = useState<"image" | "video">("image");
    const assets = useAssetStore((state) => state.assets);
    const accessRevision = useResourceAccessRevision();
    const storedResultUrls = item.resultUrls || [];
    const resultStorageKeys = item.resultStorageKeys?.length ? item.resultStorageKeys : creationResultStorageKeys(assets, { messageId: item.id, taskIds: item.taskIds || [], resultUrls: storedResultUrls });
    // 展示地址按 storageKey 保存；effect 重跑（素材库更新、续签）时不回退到历史 hint。
    const [resolvedByKey, setResolvedByKey] = useState<Record<string, string>>({});
    const [failedByKey, setFailedByKey] = useState<Record<string, boolean>>({});

    useEffect(() => {
        let active = true;
        const timers: ReturnType<typeof setTimeout>[] = [];
        setFailedByKey({});
        const updateResultUrl = (storageKey: string, url: string) => {
            if (!active || !url) return;
            setResolvedByKey((current) => (current[storageKey] === url ? current : { ...current, [storageKey]: url }));
        };
        const refreshRemote = async (index: number, storageKey: string): Promise<void> => {
            try {
                const access = await getResourceAccess(storageKey, "display");
                if (!active) return;
                updateResultUrl(storageKey, resolveResourceAccessURL(access.url));
                const refreshAt = access.refreshAt ? new Date(access.refreshAt).getTime() : Number.NaN;
                const expiresAt = access.expiresAt ? new Date(access.expiresAt).getTime() : Number.NaN;
                const nextRefreshAt = Number.isFinite(refreshAt) ? refreshAt : expiresAt;
                const delay = Number.isFinite(nextRefreshAt) ? Math.max(10_000, nextRefreshAt - Date.now()) : 4 * 60_000;
                timers.push(setTimeout(() => void refreshRemote(index, storageKey), delay));
            } catch {
                if (!active) return;
                setFailedByKey((current) => (current[storageKey] ? current : { ...current, [storageKey]: true }));
                timers.push(setTimeout(() => void refreshRemote(index, storageKey), 60_000));
            }
        };
        if (!resultStorageKeys.length) {
            return () => {
                active = false;
            };
        }
        // 历史记录只把 URL 当作短期 hint；真正恢复依赖稳定 storageKey，展示 URL 由访问缓存按需续签。
        const resolver = item.mode === "image" ? resolveImageUrl : resolveMediaUrl;
        void Promise.all(
            resultStorageKeys.map(async (storageKey, index) => {
                if (resourceIdFromStorageKey(storageKey)) {
                    await refreshRemote(index, storageKey);
                    return;
                }
                const url = await resolver(storageKey, storedResultUrls[index] || "");
                updateResultUrl(storageKey, url);
            }),
        ).catch(() => {
            // 保留当前页面已有的 URL hint；若已过期，页面会走明确的媒体空态而不是回退到平台正文代理。
        });
        return () => {
            active = false;
            timers.forEach((timer) => clearTimeout(timer));
        };
    }, [accessRevision, item.id, item.mode, resultStorageKeys.join("|"), storedResultUrls.join("|")]);

    const isVideo = item.mode === "video";
    // 每个结果的加载状态与重试次数按 storageKey 记录；重试会换一个元素重新请求，并强制续签访问地址。
    const [mediaStates, setMediaStates] = useState<Record<string, "loaded" | "error">>({});
    const [mediaAttempts, setMediaAttempts] = useState<Record<string, number>>({});
    const [naturalRatios, setNaturalRatios] = useState<Record<string, number>>({});
    const markResultMedia = (key: string, state: "loaded" | "error") => setMediaStates((current) => (current[key] === state ? current : { ...current, [key]: state }));
    const retryResultMedia = (key: string) => {
        setMediaStates(({ [key]: _failed, ...rest }) => rest);
        setMediaAttempts((current) => ({ ...current, [key]: (current[key] || 0) + 1 }));
        if (!resourceIdFromStorageKey(key)) return;
        void getResourceAccess(key, "display", "original", "", { forceRefresh: true })
            .then((access) => setResolvedByKey((current) => ({ ...current, [key]: resolveResourceAccessURL(access.url) })))
            .catch(() => markResultMedia(key, "error"));
    };
    const fallbackRatio = creationAspectRatioValue(creationMediaAspectRatio(item.settings?.ratio, item.mode || "image"));
    const { entries: resultEntries, resolving } = creationResultEntries({ storageKeys: resultStorageKeys, storedUrls: storedResultUrls, resolvedByKey, failedByKey, isVideo, isRemoteKey: (storageKey) => Boolean(resourceIdFromStorageKey(storageKey)) });
    const alignedResultUrls = resultStorageKeys.length ? resultStorageKeys.map((storageKey) => resultEntries.find((entry) => entry.key === storageKey)?.url || "") : resultEntries.map((entry) => entry.url);
    const displayResultUrls = resultEntries.map((entry) => entry.url);
    const resultAssetIds = alignedResultUrls.length || resultStorageKeys.length ? creationResultAssetIds(assets, { messageId: item.id, taskIds: item.taskIds || [], resultUrls: alignedResultUrls, resultStorageKeys }) : [];
    const expectedResultCount = resultStorageKeys.length || alignedResultUrls.length;
    const canContinueWithResults = expectedResultCount > 0 && resultAssetIds.length === expectedResultCount;
    if (item.status === "pending") return <CreationMediaPending item={item} refreshing={refreshingResult} onRefresh={onRefreshResult} onRetry={onRetryFailure} />;
    if ((item.status === "error" || item.status === "cancelled") && !expectedResultCount)
        return <CreationMediaFailure item={item} refreshing={refreshingResult} onRefresh={onRefreshResult} onRecoverMedia={onRecoverMedia} onRetry={onRetryFailure} onNavigatePath={onNavigatePath} />;
    if ((item.mode === "audio" || item.mode === "model") && item.result)
        return (
            <div className="creation-media-result">
                <GenerationResultContent result={item.result} />
                <div className="creation-media-actions">
                    {canContinueWithResults ? (
                        <button type="button" className="creation-media-action-btn" disabled={openingCanvas} onClick={() => onContinueCanvas(resultAssetIds)}>
                            <Layers aria-hidden="true" />
                            {t("create.thread.addToCanvas")}
                        </button>
                    ) : null}
                    {item.status === "done" ? (
                        <button type="button" className="creation-media-action-btn" onClick={onCreateVariant}>
                            <RefreshCw aria-hidden="true" />
                            {t("create.thread.variant")}
                        </button>
                    ) : null}
                </div>
            </div>
        );
    // 远端结果首次解析中不显示空态，避免先闪「没有返回可预览结果」再出现结果。
    if (!expectedResultCount || (!displayResultUrls.length && !resolving))
        return (
            <CreationMediaNotice
                tone="neutral"
                icon={ImageOff}
                title={t("create.thread.noPreview")}
                description={item.taskIds?.length ? t("create.thread.previewExpired") : t("create.thread.emptyResult")}
                actions={
                    item.taskIds?.length ? (
                        <>
                            <CreationNoticeButton primary icon={RefreshCw} busy={refreshingResult} busyLabel={t("create.thread.fetching")} onClick={onRefreshResult}>
                                {t("create.thread.fetchAgain")}
                            </CreationNoticeButton>
                            <CreationNoticeButton icon={RotateCcw} onClick={onRetryFailure}>
                                {t("create.thread.regenerate")}
                            </CreationNoticeButton>
                        </>
                    ) : (
                        <CreationNoticeButton primary icon={RotateCcw} onClick={onRetryFailure}>
                            {t("create.thread.regenerate")}
                        </CreationNoticeButton>
                    )
                }
            />
        );
    const tools = (key: string, tile = false) => {
        if (!onMediaResult || (item.mode !== "image" && item.mode !== "video") || item.status !== "done" || mediaStates[key] !== "loaded" || !resultStorageKeys.includes(key)) return null;
        const available = assets.some((asset) => asset.kind === item.mode && (asset.kind === "image" || asset.kind === "video") && asset.status !== "archived" && asset.data.storageKey === key);
        return available ? (
            <MediaTools
                page="create"
                kind={item.mode}
                resourceId={resourceIdFromStorageKey(key)}
                className={tile ? "creation-image-tile-btn" : "creation-media-action-btn"}
                disabled={imageReferenceBusy || openingCanvas}
                onAppend={(result, signal) => onMediaResult(key, result, signal)}
            />
        ) : null;
    };
    const videoKey = resultEntries[0]?.key || resultStorageKeys[0] || "video";
    const videoState = displayResultUrls[0] ? mediaStates[videoKey] || "loading" : "loading";
    // 远端地址还在解析的结果位先按同样尺寸占位，不让结果区塌成一行操作按钮。
    const pendingImageKeys = !isVideo && resolving ? resultStorageKeys.filter((storageKey) => !resultEntries.some((entry) => entry.key === storageKey)) : [];
    return (
        <div className="creation-media-result">
            {isVideo ? (
                <button
                    type="button"
                    className="creation-video-result"
                    data-media-state={videoState}
                    onClick={() => {
                        if (videoState === "error") return retryResultMedia(videoKey);
                        if (!displayResultUrls[0]) return;
                        setPreviewType("video");
                        setPreviewUrl(displayResultUrls[0]);
                    }}
                    aria-label={videoState === "error" ? t("create.thread.reloadVideo") : t("create.thread.previewGeneratedVideo")}
                >
                    {displayResultUrls[0] ? (
                        <video key={`${videoKey}:${mediaAttempts[videoKey] || 0}`} muted preload="metadata" src={displayResultUrls[0]} onLoadedMetadata={() => markResultMedia(videoKey, "loaded")} onError={() => markResultMedia(videoKey, "error")} />
                    ) : null}
                    {videoState === "error" ? <CreationResultMediaError label={t("create.thread.retryVideo")} /> : null}
                    <span>
                        <Maximize2 />
                        {t("create.thread.previewVideo")}
                    </span>
                </button>
            ) : (
                <div className="creation-image-result-grid" data-count={resultEntries.length + pendingImageKeys.length}>
                    {resultEntries.map(({ key, url }, index) => {
                        const tileRatio = naturalRatios[key] || creationResultAssetRatio(assets, key) || fallbackRatio;
                        return (
                            <div key={key} className="creation-image-result-card" style={{ "--creation-result-ratio": tileRatio } as CSSProperties}>
                                <button
                                    type="button"
                                    className="creation-image-result"
                                    data-media-state={mediaStates[key] || "loading"}
                                    style={creationResultTileStyle(tileRatio)}
                                    onClick={() => {
                                        if (mediaStates[key] === "error") return retryResultMedia(key);
                                        if (mediaStates[key] !== "loaded") return;
                                        setPreviewType("image");
                                        setPreviewUrl(url);
                                    }}
                                    aria-label={mediaStates[key] === "error" ? t("create.thread.reloadImage") : mediaStates[key] === "loaded" ? t("create.thread.previewGeneratedImage") : t("canvasB.imagePreview.loadingLabel")}
                                    aria-busy={mediaStates[key] === "loaded" || mediaStates[key] === "error" ? undefined : true}
                                >
                                    <img
                                        key={`${key}:${mediaAttempts[key] || 0}`}
                                        src={url}
                                        alt={t("library.tasks.detail.generated")}
                                        draggable={mediaStates[key] === "loaded"}
                                        onDragStart={(event) => {
                                            if (mediaStates[key] !== "loaded") {
                                                event.preventDefault();
                                                return;
                                            }
                                            event.dataTransfer.effectAllowed = "copy";
                                            event.dataTransfer.setData(CREATION_IMAGE_DRAG_TYPE, JSON.stringify({ messageId: item.id, resultKey: key }));
                                        }}
                                        decoding="async"
                                        onLoad={(event) => {
                                            const { naturalWidth, naturalHeight } = event.currentTarget;
                                            if (naturalWidth > 0 && naturalHeight > 0) setNaturalRatios((current) => (current[key] === naturalWidth / naturalHeight ? current : { ...current, [key]: naturalWidth / naturalHeight }));
                                            markResultMedia(key, "loaded");
                                        }}
                                        onError={() => markResultMedia(key, "error")}
                                    />
                                    {mediaStates[key] === "error" ? <CreationResultMediaError label={t("create.thread.retryImage")} /> : null}
                                    <span>
                                        <Maximize2 />
                                    </span>
                                </button>
                                {resultEntries.length > 1 && item.mode === "image" && item.status === "done" ? (
                                    <div className="creation-image-tile-toolbar">
                                        {tools(key, true)}
                                        <button type="button" className="creation-image-tile-btn" disabled={imageReferenceBusy} onClick={() => onUseImageReference({ messageId: item.id, resultKey: key })}>
                                            <ImagePlus aria-hidden="true" />
                                            {t("create.thread.useImage", { index: index + 1 })}
                                        </button>
                                        <a className="creation-image-tile-btn is-icon" href={url} download aria-label={t("create.thread.downloadImage", { index: index + 1 })} title={t("create.thread.downloadImage", { index: index + 1 })}>
                                            <Download aria-hidden="true" />
                                        </a>
                                    </div>
                                ) : null}
                            </div>
                        );
                    })}
                    {pendingImageKeys.map((storageKey) => (
                        <i key={`pending:${storageKey}`} className="creation-image-result" data-media-state="loading" style={creationResultTileStyle(creationResultAssetRatio(assets, storageKey) || fallbackRatio)} aria-hidden="true" />
                    ))}
                </div>
            )}
            <div className="creation-media-actions">
                <span className="creation-media-count">{isVideo ? t("create.thread.videoResult") : displayResultUrls.length === 1 ? t("create.thread.singleImage") : t("create.thread.images", { count: displayResultUrls.length })}</span>
                {resultEntries.length === 1 && tools(resultEntries[0].key)}
                {item.mode === "image" && item.status === "done" && resultEntries.length === 1 ? (
                    <button type="button" className="creation-media-action-btn" disabled={imageReferenceBusy} onClick={() => onUseImageReference({ messageId: item.id, resultKey: resultEntries[0].key })}>
                        <ImagePlus aria-hidden="true" />
                        {t("create.thread.asReference")}
                    </button>
                ) : null}
                <button type="button" className="creation-media-action-btn" disabled={!canContinueWithResults || openingCanvas} title={canContinueWithResults ? undefined : t("create.thread.waitForSave")} onClick={() => onContinueCanvas(resultAssetIds)}>
                    <Layers aria-hidden="true" />
                    {openingCanvas ? t("create.thread.opening") : t("create.thread.addToCanvas")}
                </button>
                {item.status === "done" ? (
                    <button type="button" className="creation-media-action-btn" onClick={onCreateVariant}>
                        <RefreshCw aria-hidden="true" />
                        {t("create.thread.variant")}
                    </button>
                ) : null}
                {displayResultUrls.length === 1 ? (
                    <a className="creation-media-action-btn" href={displayResultUrls[0]} download>
                        <Download aria-hidden="true" />
                        {t("canvasB.common.download")}
                    </a>
                ) : null}
            </div>
            <CreationMediaPreviewModal url={previewUrl} type={previewType} onClose={() => setPreviewUrl("")} />
        </div>
    );
}

/**
 * 生成中卡片：按最终画面比例占位，标题跟随真实任务阶段（排队 / 生成 / 保存 / 载入），
 * 底部三段进度与耗时；页面与任务连接中断时给出“立即刷新”，不把等待中断说成失败。
 */
export function CreationMediaPending({ item, refreshing, onRefresh, onRetry }: { item: CreationMessage; refreshing: boolean; onRefresh: () => void; onRetry: () => void }) {
    const { t } = useTranslation();
    const mode: CreationMode = item.mode || "image";
    const kind = mode === "audio" ? "audio" : mode === "model" ? undefined : mode === "video" ? "video" : "image";
    const phase: GenerationPhase = item.taskIds?.length ? generationTaskPhase({ status: item.generationStatus || "running", stage: item.generationStage, mediaStage: item.generationMediaStage }) : "submitting";
    const uncertain = phase === "uncertain";
    const progress =
        item.taskIds?.length &&
        typeof item.generationProgress === "number" &&
        generationTaskShowsProgress({ status: item.generationStatus || "running", stage: item.generationStage, mediaStage: item.generationMediaStage, progress: item.generationProgress })
            ? item.generationProgress
            : null;
    const elapsed = useTaskElapsed(item.createdAt);
    const hint = generationPhaseHint(phase, kind, item.generationStage);
    const aspectRatio = mode === "audio" || mode === "model" ? "3 / 1" : creationMediaAspectRatio(item.settings?.ratio, mode);
    const specs = creationPendingSpecs(item);
    const Icon = mode === "audio" ? Music2 : mode === "model" ? Box : mode === "video" ? Film : ImageIcon;
    return (
        <div
            className={`creation-media-pending is-${mode}`}
            data-phase={phase}
            data-saving={phase === "saving" ? generationTaskSavingState(item.generationStage) : undefined}
            data-sync={item.syncInterrupted ? "interrupted" : undefined}
            style={{ aspectRatio, "--creation-media-ratio": creationAspectRatioValue(aspectRatio) } as CSSProperties}
        >
            <span className="creation-media-pending-surface" aria-hidden="true" />
            {specs ? (
                <span className="creation-media-pending-spec">
                    <Icon aria-hidden="true" />
                    {specs}
                </span>
            ) : null}
            <span className="creation-media-pending-body">
                <span className="creation-media-pending-title" role="status">
                    <span className="ai-shimmer-text">{generationPhaseLabel(phase, kind, item.generationStage)}</span>
                </span>
                <span className="creation-media-pending-meta">
                    {[progress !== null ? (progress / 100).toLocaleString(currentLocale(), { style: "percent", maximumFractionDigits: 2 }) : "", item.createdAt ? t("create.thread.elapsed", { duration: elapsed }) : ""].filter(Boolean).join(" · ")}
                </span>
                {hint ? <span className="creation-media-pending-hint">{hint}</span> : null}
            </span>
            <span className="creation-media-pending-foot">
                {item.syncInterrupted ? <CreationSyncNotice refreshing={refreshing} onRefresh={onRefresh} onRetry={onRetry} /> : uncertain ? null : <GenerationPhaseSteps step={generationPhaseStep(phase)} progress={progress} />}
            </span>
        </div>
    );
}

function creationAspectRatioValue(aspectRatio: string) {
    const [width, height] = aspectRatio.split("/").map((value) => Number(value.trim()));
    return width > 0 && height > 0 ? width / height : 1;
}

export function creationResultAssetRatio(assets: Asset[], storageKey: string) {
    const asset = assets.find((candidate): candidate is ImageAsset | VideoAsset => (candidate.kind === "image" || candidate.kind === "video") && candidate.data.storageKey === storageKey);
    return asset && asset.data.width > 0 && asset.data.height > 0 ? asset.data.width / asset.data.height : undefined;
}

// 结果图块按真实比例预留宽高：已知素材尺寸优先，其次生成时选的画面比例；竖图按最大高度收窄宽度。
function creationResultTileStyle(ratio: number): CSSProperties {
    return { aspectRatio: String(ratio), "--creation-result-ratio": ratio } as CSSProperties;
}

function CreationResultMediaError({ label }: { label: string }) {
    return (
        <em className="creation-result-media-error">
            <ImageOff aria-hidden="true" />
            {label}
        </em>
    );
}

function creationPendingSpecs(item: CreationMessage) {
    if (item.mode === "audio" || item.mode === "model") return modeLabels[item.mode];
    const settings = item.settings;
    if (!settings) return "";
    const ratio = settings.ratio && settings.ratio.toLowerCase() !== "auto" ? settings.ratio : "";
    if (item.mode === "video") return [ratio, settings.seconds ? translate("library.tasks.params.seconds", { seconds: settings.seconds }) : "", settings.videoQuality ? `${settings.videoQuality.replace(/p$/i, "")}P` : ""].filter(Boolean).join(" · ");
    const count = Number(settings.count) || 1;
    return [ratio, count > 1 ? translate("canvasB.imageSettings.count", { count }) : ""].filter(Boolean).join(" · ");
}

/**
 * 失败卡片按“下一步该做什么”分四类：
 * 作品可能已生成（页面没拿到结果）→ 重新获取；作品已生成但保存失败 → 重新保存；
 * 上游网关超时等费用不确定的失败 → 先核对再决定；后端确认失败 → 重新生成。
 */
function CreationMediaFailure({
    item,
    refreshing,
    onRefresh,
    onRecoverMedia,
    onRetry,
    onNavigatePath,
}: {
    item: CreationMessage;
    refreshing: boolean;
    onRefresh: () => void;
    onRecoverMedia: () => void;
    onRetry: () => void;
    onNavigatePath?: (path: string) => void;
}) {
    const { t } = useTranslation();
    const taskLimit = item.error?.match(/同时排队或运行的任务最多 (\d+) 个/);
    const reason = taskLimit ? t("create.entryErrors.taskCapacity", { limit: taskLimit[1] }) : isMissingVideoResult(item.error) ? t("create.entryErrors.noMediaResult") : generationErrorMessage(item.error || t("create.status.failed"));
    const navigateTo = (path: string) => {
        const resolved = workspacePath(path);
        if (onNavigatePath) onNavigatePath(resolved);
        else window.location.assign(resolved);
    };
    if (item.status === "cancelled") {
        return (
            <CreationMediaNotice
                tone="neutral"
                icon={CircleStop}
                title={t("create.thread.stopped")}
                description={item.error ? reason : t("create.thread.adjustAfterStop")}
                actions={
                    <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                        {t("create.thread.regenerate")}
                    </CreationNoticeButton>
                }
            />
        );
    }
    if (creationMessageNeedsResultSync(item)) {
        const queryUpstream = creationMessageMayHaveExternalVideoResult(item);
        return (
            <CreationMediaNotice
                tone="warning"
                icon={CloudOff}
                title={queryUpstream ? t("create.thread.videoRetrievalPending") : t("create.thread.notSynced")}
                description={queryUpstream ? t("create.thread.retrieveVideo") : t("create.thread.retrieveWarning")}
                detail={reason ? t("library.ark.detail.reason", { reason }) : undefined}
                actions={
                    <>
                        <CreationNoticeButton primary icon={RefreshCw} busy={refreshing} busyLabel={t("create.thread.fetching")} onClick={onRefresh}>
                            {t("create.thread.fetchAgain")}
                        </CreationNoticeButton>
                        <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                            {t("create.thread.regenerate")}
                        </CreationNoticeButton>
                    </>
                }
            />
        );
    }
    if (item.mediaRecoverable) {
        return (
            <CreationMediaNotice
                tone="warning"
                icon={AlertTriangle}
                title={t("create.thread.generatedNotSaved")}
                description={t("create.thread.resumeSave")}
                detail={reason ? t("library.ark.detail.reason", { reason }) : undefined}
                actions={
                    <>
                        <CreationNoticeButton primary icon={RefreshCw} busy={refreshing} busyLabel={t("create.thread.saving")} onClick={onRecoverMedia}>
                            {t("create.thread.saveAgain")}
                        </CreationNoticeButton>
                        <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                            {t("create.thread.regenerate")}
                        </CreationNoticeButton>
                    </>
                }
            />
        );
    }
    // 524 这类失败是同步请求被网关截断：上游可能仍在出图并计费，原任务也没有可回查的上游任务 ID。
    // 不能像普通失败一样把“重新生成”放在主按钮，否则一次超时会被点成两笔费用。
    if (isGenerationCostUncertainError(item.error)) {
        return (
            <CreationMediaNotice
                tone="warning"
                icon={AlertTriangle}
                title={t("create.thread.billingUnderReview")}
                description={t("create.thread.billingWarning")}
                detail={reason ? t("library.ark.detail.reason", { reason }) : undefined}
                actions={
                    <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                        {t("create.thread.regenerate")}
                    </CreationNoticeButton>
                }
            />
        );
    }
    const started = Boolean(item.taskIds?.length);
    const recovery = generationErrorRecovery(item.error, reason);
    const retryLabel = started ? t("create.thread.regenerate") : t("create.thread.editAgain");
    return (
        <CreationMediaNotice
            tone={recovery === "cleanup_assets" || recovery === "cleanup_canvases" || recovery === "manage_storage" ? "warning" : "error"}
            icon={AlertCircle}
            title={started ? t("create.status.failed") : t("create.thread.notStarted")}
            description={reason}
            actions={
                recovery === "cleanup_assets" ? (
                    <>
                        <CreationNoticeButton primary icon={FolderOpen} onClick={() => navigateTo("/assets")}>
                            {t("create.thread.cleanupAssets")}
                        </CreationNoticeButton>
                        <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                            {retryLabel}
                        </CreationNoticeButton>
                    </>
                ) : recovery === "cleanup_canvases" ? (
                    <>
                        <CreationNoticeButton primary icon={FolderOpen} onClick={() => navigateTo("/canvas")}>
                            {t("create.thread.cleanupCanvases")}
                        </CreationNoticeButton>
                        <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                            {retryLabel}
                        </CreationNoticeButton>
                    </>
                ) : recovery === "manage_storage" ? (
                    <>
                        <CreationNoticeButton primary icon={HardDrive} onClick={() => openStoragePurchase()}>
                            {t("account.wallet.titleStorage")}
                        </CreationNoticeButton>
                        <CreationNoticeButton icon={FolderOpen} onClick={() => navigateTo("/assets")}>
                            {t("create.thread.cleanupAssets")}
                        </CreationNoticeButton>
                        <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                            {retryLabel}
                        </CreationNoticeButton>
                    </>
                ) : recovery === "topup_credits" ? (
                    <>
                        <CreationNoticeButton primary icon={Coins} onClick={() => openWorkspaceWallet({ tab: "topup", category: "credits" })}>
                            {t("create.thread.topUp")}
                        </CreationNoticeButton>
                        <CreationNoticeButton icon={RotateCcw} onClick={onRetry}>
                            {retryLabel}
                        </CreationNoticeButton>
                    </>
                ) : (
                    <CreationNoticeButton primary icon={RotateCcw} onClick={onRetry}>
                        {retryLabel}
                    </CreationNoticeButton>
                )
            }
        />
    );
}

function CreationMediaNotice({ tone, icon: Icon, title, description, detail, actions }: { tone: "warning" | "error" | "neutral"; icon: LucideIcon; title: string; description: string; detail?: string; actions: ReactNode }) {
    return (
        <div className={`creation-media-notice is-${tone}`}>
            <span className="creation-media-notice-icon" aria-hidden="true">
                <Icon />
            </span>
            <div className="creation-media-notice-copy">
                <strong>{title}</strong>
                <p>{description}</p>
                {detail ? <small>{detail}</small> : null}
            </div>
            <div className="creation-media-notice-actions">{actions}</div>
        </div>
    );
}

function CreationNoticeButton({ primary = false, icon: Icon, busy = false, busyLabel, onClick, children }: { primary?: boolean; icon: LucideIcon; busy?: boolean; busyLabel?: string; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" className={primary ? "is-primary" : undefined} onClick={onClick} disabled={busy} aria-busy={busy || undefined}>
            <Icon aria-hidden="true" className={busy ? "animate-spin" : undefined} />
            {busy && busyLabel ? busyLabel : children}
        </button>
    );
}

export function CreationMessageReferences({ references }: { references: CreationReference[] }) {
    const { t } = useTranslation();
    return (
        <div className="creation-user-message-references" aria-label={t("create.thread.references")}>
            {references.map((reference) => {
                const Icon = reference.kind === "skill" ? Blocks : reference.kind === "image" ? ImageIcon : reference.kind === "video" ? Film : reference.kind === "audio" ? Music2 : FileText;
                const imageUrl = reference.kind === "image" ? resolveResourceUrl(reference.storageKey, reference.previewUrl) : reference.previewUrl;
                const displayLabel = reference.displayLabel || creationReferenceLabel(reference);
                return (
                    <span key={reference.id} className="creation-user-message-reference" title={displayLabel}>
                        {imageUrl && reference.kind === "video" ? (
                            <CreationSignedVideo storageKey={reference.storageKey} src={imageUrl} muted playsInline preload="metadata" aria-label={displayLabel} />
                        ) : imageUrl && reference.kind === "image" ? (
                            <CachedResourceImage storageKey={reference.storageKey} src={imageUrl} alt="" loading="lazy" decoding="async" />
                        ) : (
                            <Icon />
                        )}
                        <span>{displayLabel}</span>
                    </span>
                );
            })}
        </div>
    );
}

export type CreationThinking = { title: string; hint: string; steps: string[]; activity: string };

export function thinkingFor(mode: CreationMode, brandName: string): CreationThinking {
    if (mode === "image")
        return {
            title: translate("create.thread.drawing"),
            hint: translate("create.thread.drawingHint", { brand: brandName }),
            steps: [translate("create.thread.composition"), translate("create.thread.style"), translate("create.thread.renderImage")],
            activity: translate("create.thread.drawingActivity"),
        };
    if (mode === "text")
        return {
            title: translate("create.thread.writing"),
            hint: translate("create.thread.writingHint", { brand: brandName }),
            steps: [translate("create.thread.organize"), translate("create.thread.wording"), translate("create.thread.paragraph")],
            activity: translate("create.thread.writingActivity"),
        };
    return {
        title: translate("create.thread.filming"),
        hint: translate("create.thread.filmingHint", { brand: brandName }),
        steps: [translate("create.thread.breakdown"), translate("create.thread.camera"), translate("create.thread.lighting"), translate("create.thread.renderVideo")],
        activity: translate("create.thread.filmingActivity"),
    };
}

export function formatMessageTime(value: string) {
    const timestamp = new Date(value).getTime();
    return Number.isFinite(timestamp) ? conversationTimeFormatter.format(timestamp) : "";
}
