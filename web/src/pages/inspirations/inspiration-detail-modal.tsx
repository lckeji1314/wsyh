import { App, Button, Dropdown, Image } from "antd";
import { ArrowLeft, ArrowUpRight, Check, Copy, ExternalLink, Heart, Info, MoreHorizontal, Pencil, Share2, Trash2, UserRound, X } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from "react";

import { Tooltip } from "@/components/ui/base/tooltip";
import { UserAvatar } from "@/components/layout/user-avatar";
import { AppModal } from "@/components/ui/product/app-modal";
import { MediaPlaceholder } from "@/components/ui/product/media-placeholder";
import { catalogIdOf, inspirationSourceOf, type CreationInspiration, type InspirationReference } from "@/lib/inspirations/catalog";
import { inspirationReferenceLabels, inspirationReferenceUrl } from "@/lib/inspirations/references";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useUserStore } from "@/stores/use-user-store";

const VideoPlayer = lazy(() => import("@/components/video-player").then((module) => ({ default: module.VideoPlayer })));
const InspirationVideoControls = lazy(() => import("./inspiration-video-controls").then((module) => ({ default: module.InspirationVideoControls })));

export function resolveInspirationAuthorName(item: CreationInspiration | null | undefined, brandName?: string): string {
    if (!item) return "";
    const direct = item.author?.name?.trim() || item.credit?.trim();
    if (direct) return direct;
    const source = inspirationSourceOf(item);
    return source?.name?.trim() || brandName?.trim() || "官方精选";
}

export function isInspirationVideoWork(item: CreationInspiration): boolean {
    if (!item.workUrl) return false;
    if (item.mode === "video" || item.workKind === "video") return true;
    return (item.mode === "canvas" || Boolean(item.canvasId)) && /\.(?:mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(item.workUrl);
}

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
    onUse: (item: CreationInspiration) => void;
    onEdit: (item: CreationInspiration) => void;
    onDelete: (item: CreationInspiration) => void;
    onToggleFavorite: (item: CreationInspiration) => void;
    onShare: (item: CreationInspiration) => void;
}) {
    const { message } = App.useApp();
    const currentUser = useUserStore((state) => state.user);
    const userId = currentUser?.id;
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const showSources = useUserStore((state) => state.features.inspirationSourcesVisible);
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
    const source = item ? inspirationSourceOf(item) : null;
    const owned = Boolean(item?.ownerId && item.ownerId === userId);
    const hasCanvas = Boolean(item && (item.mode === "canvas" || item.canvasId || item.hasCanvas));
    const canUse = hasCanvas ? Boolean(item?.id && item.canvasPrepared && item.canvas && item.revision) : Boolean(item?.prompt.trim());
    const canShare = Boolean(item && (!item.ownerId || item.status === "approved"));
    const authorName = resolveInspirationAuthorName(item, brandName);
    const showInformation = Boolean(detailLoading || detailError || item?.description || item?.prompt.trim() || item?.references?.length || (showSources && item?.sourceUrl));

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

    const copyPrompt = (text: string) => {
        void navigator.clipboard.writeText(text).then(
            () => {
                setCopied(true);
                if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
                copiedTimerRef.current = window.setTimeout(() => {
                    setCopied(false);
                    copiedTimerRef.current = null;
                }, 1800);
                message.success("提示词已复制");
            },
            () => message.error("复制失败，请手动选中文本"),
        );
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
                <button type="button" className="inspiration-detail-back" aria-label="返回灵感画廊" onClick={onClose}>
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
                        <span>作品信息</span>
                    </button>
                ) : null}
            </div>
            <div className="inspiration-detail-footer">
                <div className="inspiration-detail-identity">
                    <h2>{item.title}</h2>
                    <div className="inspiration-detail-author">
                        {owned && currentUser ? <UserAvatar user={currentUser} className="inspiration-detail-avatar" iconClassName="size-3.5" /> : <InspirationAuthorAvatar key={item.author?.avatarUrl || authorName} url={item.author?.avatarUrl} />}
                        <span>{authorName}</span>
                        {showSources && source?.license ? <small>{source.license}</small> : null}
                    </div>
                    {owned && item.status && item.status !== "approved" ? (
                        <div className="inspiration-detail-review" role="status" data-status={item.status}>
                            <strong>{item.status === "rejected" ? "审核未通过" : "等待审核"}</strong>
                            <span>{item.status === "rejected" ? item.reviewNote || "请修改作品后重新提交。" : "审核通过后，其他人就能看到这份作品。"}</span>
                        </div>
                    ) : null}
                    {!detailLoading && !detailError && (hasCanvas && !canUse ? <p className="inspiration-detail-hint">制作过程暂不可用，请等待审核后查看。</p> : !canUse ? <p className="inspiration-detail-hint">作者暂未提供制作过程。</p> : null)}
                </div>
                <div className="inspiration-detail-actions">
                    <Button
                        type="primary"
                        icon={<ArrowUpRight className="size-4" />}
                        loading={detailLoading}
                        disabled={(!canUse && !detailError) || busy}
                        onClick={() => {
                            if (detailError) return onRetryDetail();
                            setUsingPrompt(true);
                            onUse(item);
                        }}
                    >
                        {detailError ? "重试加载制作信息" : "查看制作过程"}
                    </Button>
                    <Tooltip title={favorite ? "取消点赞" : "点赞"}>
                        <button type="button" className="inspiration-icon-button" disabled={!canFavorite || busy} aria-label={favorite ? "取消点赞" : "点赞"} aria-pressed={favorite} onClick={() => onToggleFavorite(item)}>
                            <Heart aria-hidden="true" fill={favorite ? "currentColor" : "none"} />
                        </button>
                    </Tooltip>
                    <Tooltip title={canShare ? "分享" : "审核通过后可分享"}>
                        <button type="button" className="inspiration-icon-button" disabled={!canShare || busy} aria-label="分享作品" onClick={() => onShare(item)}>
                            <Share2 aria-hidden="true" />
                        </button>
                    </Tooltip>
                    {owned ? (
                        <Dropdown
                            trigger={["click"]}
                            placement="topRight"
                            open={managementOpen}
                            onOpenChange={setManagementOpen}
                            getPopupContainer={(trigger) => trigger.parentElement!}
                            menu={{
                                onClick: () => setManagementOpen(false),
                                items: [
                                    { key: "edit", label: "编辑作品", icon: <Pencil className="size-4" />, disabled: busy || detailLoading || Boolean(detailError), onClick: () => onEdit(item) },
                                    { key: "delete", label: "删除作品", icon: <Trash2 className="size-4" />, disabled: busy, danger: true, onClick: () => onDelete(item) },
                                ],
                            }}
                        >
                            <button type="button" className="inspiration-icon-button" aria-label="管理作品">
                                <MoreHorizontal aria-hidden="true" />
                            </button>
                        </Dropdown>
                    ) : null}
                </div>
            </div>
            {showInformation && informationOpen ? (
                <section id={informationId} className="inspiration-detail-information" aria-label="作品信息">
                    <div className="inspiration-detail-information-head">
                        <h3>创作参数与素材</h3>
                        <button
                            ref={informationCloseRef}
                            type="button"
                            className="inspiration-detail-close-chip"
                            aria-label="关闭作品信息"
                            onClick={() => {
                                setInformationOpen(false);
                                informationToggleRef.current?.focus();
                            }}
                        >
                            <X aria-hidden="true" />
                        </button>
                    </div>
                    <div className="inspiration-detail-information-body">
                        {detailLoading ? <p role="status">正在加载制作信息…</p> : null}
                        {detailError ? (
                            <p role="alert">
                                {detailError}{" "}
                                <Button size="small" onClick={onRetryDetail}>
                                    重试
                                </Button>
                            </p>
                        ) : null}
                        {item.description ? <p className="inspiration-detail-description">{item.description}</p> : null}
                        {showSources && item.sourceUrl ? (
                            <a className="inspiration-source-link" href={item.sourceUrl} target="_blank" rel="noreferrer">
                                查看来源 <ExternalLink aria-hidden="true" />
                            </a>
                        ) : null}
                        {item.prompt.trim() ? (
                            <section className="inspiration-reference-section">
                                <div className="inspiration-prompt-heading">
                                    <h3>提示词</h3>
                                    <button type="button" className="inspiration-copy-pill" data-copied={copied || undefined} onClick={() => copyPrompt(item.prompt)}>
                                        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                                        <span>{copied ? "已复制" : "复制"}</span>
                                    </button>
                                </div>
                                <div className="inspiration-prompt-block">{item.prompt}</div>
                            </section>
                        ) : null}
                        {item.references?.length ? (
                            <section className="inspiration-reference-section">
                                <h3>
                                    参考素材 <span className="inspiration-reference-count">{item.references.length}</span>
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
    const isVideo = isInspirationVideoWork(item);
    if (!failed && isVideo && item.workUrl) {
        return (
            <Suspense
                fallback={
                    <>
                        <div className="inspiration-detail-stage">
                            <MediaPlaceholder label="正在加载视频" />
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
                    <MediaPlaceholder label={item.mode === "canvas" ? "画布工作流模板（点击右下角查看制作过程）" : "暂无作品预览"} />
                )}
            </div>
            {children}
        </>
    );
}

export function InspirationCover({ image, fallbackVideoUrl, defer = false }: { image: string; fallbackVideoUrl?: string; defer?: boolean }) {
    const imgRef = useRef<HTMLImageElement>(null);
    const videoHostRef = useRef<HTMLSpanElement>(null);
    const [nearViewport, setNearViewport] = useState(false);
    const [failed, setFailed] = useState(false);
    const shouldLoad = !defer || nearViewport || typeof IntersectionObserver === "undefined";

    useEffect(() => {
        const target = image ? imgRef.current : videoHostRef.current;
        if (shouldLoad || !target) return;
        // Assign src near the card so the browser's larger native prefetch window
        // doesn't request distant covers before the user reaches them.
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    setNearViewport(true);
                    observer.disconnect();
                }
            },
            { rootMargin: "120px 0px" },
        );
        observer.observe(target);
        return () => observer.disconnect();
    }, [image, shouldLoad]);

    if (failed) return <MediaPlaceholder failed />;
    if (image) {
        return <img ref={imgRef} src={shouldLoad ? image : undefined} alt="" loading={defer ? "lazy" : "eager"} decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
    }
    if (fallbackVideoUrl) {
        return (
            <span ref={videoHostRef} className="inspiration-cover-video-host">
                {shouldLoad ? <video src={fallbackVideoUrl} muted playsInline preload="metadata" aria-hidden="true" tabIndex={-1} onError={() => setFailed(true)} /> : null}
            </span>
        );
    }
    return <MediaPlaceholder label="暂无封面" />;
}

export function InspirationReferencePreview({ reference, index }: { reference: InspirationReference; index: number }) {
    const [failed, setFailed] = useState(false);
    const label = `${inspirationReferenceLabels[reference.kind] ?? "参考素材"} ${index + 1}`;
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
                    <a href={url} target="_blank" rel="noreferrer" aria-label={`打开${label}`}>
                        <ExternalLink className="size-4" aria-hidden="true" />
                        <span>打开</span>
                    </a>
                ) : null}
            </figcaption>
            {!url || failed ? (
                <p className="inspiration-reference-error" role="status">
                    无法预览，请检查链接、素材类型或访问权限。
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
