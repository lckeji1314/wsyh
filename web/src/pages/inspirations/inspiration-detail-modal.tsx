import { App, Button, Dropdown, Image } from "antd";
import { ArrowLeft, ArrowUpRight, Check, Copy, ExternalLink, Heart, Info, MoreHorizontal, Pencil, Share2, Trash2, UserRound, X } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from "react";
import { useTranslation } from "react-i18next";
import { currentLocale } from "@/i18n";

import { Tooltip } from "@/components/ui/base/tooltip";
import { UserAvatar } from "@/components/layout/user-avatar";
import { AppModal } from "@/components/ui/product/app-modal";
import { MediaPlaceholder } from "@/components/ui/product/media-placeholder";
import { useCopyText } from "@/hooks/use-copy-text";
import { catalogIdOf, type CreationInspiration, type InspirationReference } from "@/lib/inspirations/catalog";
import { inspirationReferenceLabels, inspirationReferenceUrl } from "@/lib/inspirations/references";
import { useUserStore } from "@/stores/use-user-store";
import { isInspirationVideoWork, resolveInspirationAuthorName } from "./inspiration-cover";

const VideoPlayer = lazy(() => import("@/components/video-player").then((module) => ({ default: module.VideoPlayer })));
const InspirationVideoControls = lazy(() => import("./inspiration-video-controls").then((module) => ({ default: module.InspirationVideoControls })));

export function InspirationDetailModal({
    item,
    favorite,
    canFavorite,
    busy,
    detailLoading,
    detailError,
    onRetryDetail,
    onClose,
    onUse,
    onEdit,
    onDelete,
    onToggleFavorite,
    onShare,
}: {
    item: CreationInspiration | null;
    favorite: boolean;
    canFavorite: boolean;
    busy: boolean;
    detailLoading: boolean;
    detailError: string;
    onRetryDetail: () => void;
    onClose: () => void;
    onUse?: (item: CreationInspiration) => void;
    onEdit?: (item: CreationInspiration) => void;
    onDelete?: (item: CreationInspiration) => void;
    onToggleFavorite: (item: CreationInspiration) => void;
    onShare: (item: CreationInspiration) => void;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const copyText = useCopyText();
    const currentUser = useUserStore((state) => state.user);
    const userId = currentUser?.id;
    const [usingPrompt, setUsingPrompt] = useState(false);
    const [informationOpen, setInformationOpen] = useState(false);
    const [managementOpen, setManagementOpen] = useState(false);
    const [immersive, setImmersive] = useState(false);
    const [chromeFocused, setChromeFocused] = useState(false);
    const [copied, setCopied] = useState(false);
    const copiedTimerRef = useRef<number | null>(null);
    const informationId = useId();
    const informationToggleRef = useRef<HTMLButtonElement>(null);
    const informationCloseRef = useRef<HTMLButtonElement>(null);
    const owned = Boolean(item?.ownerId && item.ownerId === userId);
    const hasCanvas = Boolean(item && (item.mode === "canvas" || item.canvasId || item.hasCanvas));
    const canUse = hasCanvas ? Boolean(item?.id && item.canvasPrepared && item.canvas && item.revision) : Boolean(item?.prompt.trim());
    const canShare = Boolean(item?.id && item.status === "approved");
    const authorName = resolveInspirationAuthorName(item);
    const showInformation = Boolean(detailLoading || detailError || item?.description || item?.prompt.trim() || item?.references?.length);

    useEffect(() => {
        setInformationOpen(false);
        setManagementOpen(false);
        setImmersive(false);
        setChromeFocused(false);
        setCopied(false);
        if (copiedTimerRef.current !== null) {
            window.clearTimeout(copiedTimerRef.current);
            copiedTimerRef.current = null;
        }
    }, [item ? catalogIdOf(item) : ""]);
    useEffect(
        () => () => {
            if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
        },
        [],
    );
    useEffect(() => {
        if (informationOpen) informationCloseRef.current?.focus();
    }, [informationOpen]);

    const copyPrompt = async (text: string) => {
        if (!(await copyText(text, t("create.thread.promptCopied")))) return;
        setCopied(true);
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = window.setTimeout(() => {
            setCopied(false);
            copiedTimerRef.current = null;
        }, 1800);
    };

    const chrome = item ? (
        <div
            className="inspiration-detail-chrome"
            onPointerDown={stopChromeInteraction}
            onPointerUp={stopChromeInteraction}
            onClick={stopChromeInteraction}
            onKeyDownCapture={stopChromeActivation}
            onKeyUpCapture={stopChromeActivation}
            onFocusCapture={(event) => {
                if (event.target.matches(":focus-visible")) setChromeFocused(true);
            }}
            onBlurCapture={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setChromeFocused(false);
            }}
        >
            <div className="inspiration-detail-topbar">
                <button type="button" className="inspiration-detail-back" aria-label={t("create.hall.backToGallery")} onClick={onClose}>
                    <ArrowLeft aria-hidden="true" />
                </button>
                {showInformation ? (
                    <button
                        ref={informationToggleRef}
                        type="button"
                        className="inspiration-detail-information-toggle"
                        aria-expanded={informationOpen}
                        aria-pressed={informationOpen}
                        aria-controls={informationOpen ? informationId : undefined}
                        onClick={() => setInformationOpen((open) => !open)}
                    >
                        <Info aria-hidden="true" />
                        <span>{t("create.hall.workInfo")}</span>
                    </button>
                ) : null}
            </div>
            <div className="inspiration-detail-footer">
                <div className="inspiration-detail-identity">
                    <h2>{item.title}</h2>
                    <div className="inspiration-detail-author">
                        {owned && currentUser ? <UserAvatar user={currentUser} className="inspiration-detail-avatar" iconClassName="size-3.5" /> : <InspirationAuthorAvatar key={item.author?.avatarUrl || authorName} url={item.author?.avatarUrl} />}
                        <span>{authorName}</span>
                    </div>
                    {owned && item.status && item.status !== "approved" ? (
                        <div className="inspiration-detail-review" role="status" data-status={item.status}>
                            <strong>{item.status === "rejected" ? t("create.hall.notApproved") : t("create.hall.awaitingReview")}</strong>
                            <span>{item.status === "rejected" ? item.reviewNote || t("create.hall.editAndResubmit") : t("create.hall.visibleOnceApproved")}</span>
                        </div>
                    ) : null}
                    {!detailLoading &&
                        !detailError &&
                        (hasCanvas && !canUse ? <p className="inspiration-detail-hint">{t("create.hall.workflowPending")}</p> : !canUse ? <p className="inspiration-detail-hint">{t("create.hall.workflowUnavailable")}</p> : null)}
                </div>
                <div className="inspiration-detail-actions">
                    <Button
                        type="primary"
                        icon={<ArrowUpRight className="size-4" />}
                        loading={detailLoading}
                        disabled={(!canUse && !detailError) || busy}
                        onClick={() => {
                            if (detailError) return onRetryDetail();
                            if (!onUse) {
                                setInformationOpen(true);
                                return;
                            }
                            setUsingPrompt(true);
                            onUse(item);
                        }}
                    >
                        {detailError ? t("create.hall.retryWorkflow") : t("create.hall.viewWorkflow")}
                    </Button>
                    <Tooltip title={favorite ? t("create.hall.unlike") : t("create.hall.like")}>
                        <button type="button" className="inspiration-icon-button" disabled={!canFavorite || busy} aria-label={favorite ? t("create.hall.unlike") : t("create.hall.like")} aria-pressed={favorite} onClick={() => onToggleFavorite(item)}>
                            <Heart aria-hidden="true" fill={favorite ? "currentColor" : "none"} />
                        </button>
                    </Tooltip>
                    <Tooltip title={canShare ? t("create.hall.share") : t("create.hall.shareAfterApproval")}>
                        <button type="button" className="inspiration-icon-button" disabled={!canShare || busy} aria-label={t("create.hall.shareWork")} onClick={() => onShare(item)}>
                            <Share2 aria-hidden="true" />
                        </button>
                    </Tooltip>
                    {owned && onEdit && onDelete ? (
                        <Dropdown
                            trigger={["click"]}
                            placement="topRight"
                            open={managementOpen}
                            onOpenChange={setManagementOpen}
                            getPopupContainer={(trigger) => trigger.parentElement!}
                            menu={{
                                onClick: () => setManagementOpen(false),
                                items: [
                                    { key: "edit", label: t("create.hall.editWork"), icon: <Pencil className="size-4" />, disabled: busy || detailLoading || Boolean(detailError), onClick: () => onEdit(item) },
                                    { key: "delete", label: t("create.hall.deleteWork"), icon: <Trash2 className="size-4" />, disabled: busy, danger: true, onClick: () => onDelete(item) },
                                ],
                            }}
                        >
                            <button type="button" className="inspiration-icon-button" aria-label={t("create.hall.manageWork")}>
                                <MoreHorizontal aria-hidden="true" />
                            </button>
                        </Dropdown>
                    ) : null}
                </div>
            </div>
            {showInformation && informationOpen ? (
                <section id={informationId} className="inspiration-detail-information" aria-label={t("create.hall.workInfo")}>
                    <div className="inspiration-detail-information-head">
                        <h3>{t("create.hall.settingsAndAssets")}</h3>
                        <button
                            ref={informationCloseRef}
                            type="button"
                            className="inspiration-detail-close-chip"
                            aria-label={t("create.hall.closeInfo")}
                            onClick={() => {
                                setInformationOpen(false);
                                informationToggleRef.current?.focus();
                            }}
                        >
                            <X aria-hidden="true" />
                        </button>
                    </div>
                    <div className="inspiration-detail-information-body">
                        {detailLoading ? <p role="status">{t("create.hall.loadingWorkflow")}</p> : null}
                        {detailError ? (
                            <p role="alert">
                                {detailError}{" "}
                                <Button size="small" onClick={onRetryDetail}>
                                    {t("common.retry")}
                                </Button>
                            </p>
                        ) : null}
                        {item.description ? <p className="inspiration-detail-description">{item.description}</p> : null}
                        {item.prompt.trim() ? (
                            <section className="inspiration-reference-section">
                                <div className="inspiration-prompt-heading">
                                    <h3>{t("library.tasks.detail.prompt")}</h3>
                                    <button type="button" className="inspiration-copy-pill" data-copied={copied || undefined} onClick={() => copyPrompt(item.prompt)}>
                                        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                                        <span>{copied ? t("canvasB.common.copied") : t("canvasB.common.copy")}</span>
                                    </button>
                                </div>
                                <div className="inspiration-prompt-block">{item.prompt}</div>
                            </section>
                        ) : null}
                        {item.references?.length ? (
                            <section className="inspiration-reference-section">
                                <h3>
                                    {t("canvasB.mediaVersion.rowReferences")} <span className="inspiration-reference-count">{item.references.length.toLocaleString(currentLocale())}</span>
                                </h3>
                                <div className="inspiration-reference-grid">
                                    {item.references.map((reference, index) => (
                                        <InspirationReferencePreview key={`${reference.kind}:${reference.resourceId ?? reference.url}`} reference={reference} index={index} />
                                    ))}
                                </div>
                            </section>
                        ) : null}
                    </div>
                </section>
            ) : null}
        </div>
    ) : null;

    return (
        <AppModal
            open={Boolean(item)}
            onCancel={() => (immersive ? setImmersive(false) : onClose())}
            width="100vw"
            title={null}
            footer={null}
            closable={false}
            centered={false}
            flush
            rootClassName="inspiration-detail-modal"
            focusable={{ focusTriggerAfterClose: !usingPrompt }}
            afterOpenChange={(visible) => {
                if (visible) setUsingPrompt(false);
            }}
        >
            {item ? (
                <div className="inspiration-detail-layout" data-video={isInspirationVideoWork(item)} data-information-open={showInformation && informationOpen} data-management-open={managementOpen} data-immersive={immersive}>
                    <InspirationDetailMedia key={`${catalogIdOf(item)}:${item.revision ?? ""}`} item={item} immersive={immersive} onImmersiveChange={setImmersive} keepVisible={informationOpen || managementOpen || chromeFocused}>
                        {chrome}
                    </InspirationDetailMedia>
                </div>
            ) : null}
        </AppModal>
    );
}

function stopChromeInteraction(event: SyntheticEvent) {
    event.stopPropagation();
}

function stopChromeActivation(event: KeyboardEvent<HTMLDivElement>) {
    if ((event.key === " " || event.key === "Enter") && event.target instanceof Element && event.target.closest("button, a")) event.stopPropagation();
}

function InspirationAuthorAvatar({ url }: { url?: string }) {
    const [failed, setFailed] = useState(false);
    return <span className="inspiration-detail-avatar">{url && !failed ? <img src={url} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : <UserRound aria-hidden="true" />}</span>;
}

function InspirationDetailMedia({ item, children, immersive, onImmersiveChange, keepVisible }: { item: CreationInspiration; children: ReactNode; immersive: boolean; onImmersiveChange: (value: boolean) => void; keepVisible: boolean }) {
    const [failed, setFailed] = useState(false);
    const { t } = useTranslation();
    const isVideo = isInspirationVideoWork(item);
    if (!failed && isVideo && item.workUrl) {
        return (
            <Suspense
                fallback={
                    <>
                        <div className="inspiration-detail-stage">
                            <MediaPlaceholder label={t("canvasA.assetPreview.videoLoading")} />
                        </div>
                        {children}
                    </>
                }
            >
                <VideoPlayer
                    className="inspiration-detail-player"
                    src={item.workUrl}
                    title={item.title}
                    poster={item.image || undefined}
                    autoPlay
                    resourceIdentity={`${catalogIdOf(item)}:${item.revision ?? ""}`}
                    onError={() => setFailed(true)}
                    renderControls={({ noAudio }) => <InspirationVideoControls noAudio={noAudio} immersive={immersive} onImmersiveChange={onImmersiveChange} keepVisible={keepVisible} />}
                >
                    {children}
                </VideoPlayer>
            </Suspense>
        );
    }
    const image = item.mode === "image" || (!isVideo && item.mode === "canvas" && item.workUrl) ? item.workUrl || item.image : item.image;
    return (
        <>
            <div className="inspiration-detail-stage">
                {failed ? (
                    <MediaPlaceholder failed />
                ) : item.mode === "text" ? (
                    <article className="inspiration-detail-text">
                        <p>{item.prompt || item.description || item.title}</p>
                    </article>
                ) : image ? (
                    <img className="inspiration-detail-image" src={image} alt={item.title} decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
                ) : (
                    <MediaPlaceholder label={item.mode === "canvas" ? t("create.hall.canvasPreview") : t("create.hall.noPreview")} />
                )}
            </div>
            {children}
        </>
    );
}

export function InspirationReferencePreview({ reference, index }: { reference: InspirationReference; index: number }) {
    const [failed, setFailed] = useState(false);
    const { t } = useTranslation();
    const label = t("create.hall.referenceLabel", { kind: inspirationReferenceLabels[reference.kind] ?? t("canvasB.mediaVersion.rowReferences"), index: (index + 1).toLocaleString(currentLocale()) });
    let url = "";
    try {
        url = inspirationReferenceUrl(reference);
    } catch {
        /* 导入或旧缓存中的无效链接不能作为媒体地址渲染。 */
    }
    return (
        <figure className="inspiration-reference-preview">
            <figcaption>
                <span>{label}</span>
                {url ? (
                    <a href={url} target="_blank" rel="noreferrer" aria-label={t("create.hall.openReference", { label })}>
                        <ExternalLink className="size-4" aria-hidden="true" />
                        <span>{t("canvasB.common.open")}</span>
                    </a>
                ) : null}
            </figcaption>
            {!url || failed ? (
                <p className="inspiration-reference-error" role="status">
                    {t("create.hall.previewFailed")}
                </p>
            ) : (
                <div className="inspiration-reference-media" data-kind={reference.kind}>
                    {reference.kind === "image" ? (
                        <Image src={url} alt={label} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
                    ) : reference.kind === "video" ? (
                        <video src={url} controls playsInline preload="none" aria-label={label} onError={() => setFailed(true)} />
                    ) : (
                        <audio src={url} controls preload="none" aria-label={label} onError={() => setFailed(true)} />
                    )}
                </div>
            )}
        </figure>
    );
}
