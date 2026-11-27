import { Button, Image } from "antd";
import { ArrowUpRight, Copy, ExternalLink, Heart, LayoutDashboard, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";

import { Tooltip } from "@/components/ui/base/tooltip";
import { AppModal } from "@/components/ui/product/app-modal";
import { MediaPlaceholder } from "@/components/ui/product/media-placeholder";
import { inspirationSourceOf, type CreationInspiration, type InspirationReference } from "@/lib/inspirations/catalog";
import { inspirationReferenceLabels, inspirationReferenceUrl } from "@/lib/inspirations/references";
import { modeLabels } from "@/pages/create/creation-types";
import { useUserStore } from "@/stores/use-user-store";

function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div className="flex min-w-0 items-baseline gap-3 text-xs leading-5">
            <span className="w-12 shrink-0 text-foreground/45">{label}</span>
            <span className="min-w-0 flex-1 text-foreground/78">{children}</span>
        </div>
    );
}

export function InspirationDetailModal({
    item,
    categoryLabel,
    favorite,
    canEdit,
    canManage,
    canFavorite,
    owned,
    busy,
    onClose,
    onUse,
    onEdit,
    onDelete,
    onToggleFavorite,
    onCopy,
}: {
    item: CreationInspiration | null;
    categoryLabel: (item: CreationInspiration) => string;
    favorite: boolean;
    canEdit: boolean;
    canManage: boolean;
    canFavorite: boolean;
    owned: boolean;
    busy: boolean;
    onClose: () => void;
    onUse: (item: CreationInspiration) => void;
    onEdit: (item: CreationInspiration) => void;
    onDelete: (item: CreationInspiration) => void;
    onToggleFavorite: (item: CreationInspiration) => void;
    onCopy: (text: string, label: string) => void;
}) {
    const showSources = useUserStore((state) => state.features.inspirationSourcesVisible);
    const [usingPrompt, setUsingPrompt] = useState(false);
    const source = item ? inspirationSourceOf(item) : null;
    const hasCanvas = Boolean(item?.canvas?.token);
    const canUse = hasCanvas || Boolean(item?.prompt.trim());

    return (
        <AppModal
            open={Boolean(item)}
            onCancel={onClose}
            width="min(1180px, calc(100vw - 32px))"
            title={null}
            footer={null}
            flush
            focusable={{ focusTriggerAfterClose: !usingPrompt }}
            afterOpenChange={(visible) => {
                if (visible) setUsingPrompt(false);
            }}
        >
            {item ? (
                <div className="inspiration-detail-layout">
                    <div className="inspiration-detail-cover">
                        <InspirationDetailMedia key={item.id ?? item.image} item={item} />
                    </div>

                    <div className="inspiration-detail-panel">
                        <div className="inspiration-detail-content">
                            <div className="inspiration-detail-heading">
                                <div className="flex min-w-0 items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <p className="inspiration-detail-eyebrow">{categoryLabel(item)}</p>
                                        <h2 className="text-[var(--fs-heading,16px)] font-semibold leading-6 text-foreground">{item.title}</h2>
                                        {item.description ? <p className="mt-1 text-xs leading-5 text-foreground/58">{item.description}</p> : null}
                                    </div>
                                    <div className="inspiration-detail-actions flex shrink-0 items-center gap-2">
                                        <Tooltip title={favorite ? "取消收藏" : "收藏"}>
                                            <button
                                                type="button"
                                                data-icon-only
                                                className="inspiration-icon-button"
                                                disabled={!canFavorite || busy}
                                                aria-label={favorite ? "取消收藏灵感" : "收藏灵感"}
                                                aria-pressed={favorite}
                                                onClick={() => onToggleFavorite(item)}
                                            >
                                                <span aria-hidden="true">
                                                    <Heart className="size-4" fill={favorite ? "currentColor" : "none"} />
                                                </span>
                                            </button>
                                        </Tooltip>
                                        {canEdit ? (
                                            <Tooltip title="编辑">
                                                <button type="button" data-icon-only className="inspiration-icon-button" disabled={busy} aria-label="编辑灵感" onClick={() => onEdit(item)}>
                                                    <span aria-hidden="true">
                                                        <Pencil className="size-4" />
                                                    </span>
                                                </button>
                                            </Tooltip>
                                        ) : null}
                                        {canManage ? (
                                            <Tooltip title="删除">
                                                <button type="button" data-icon-only className="inspiration-icon-button" disabled={busy} aria-label={owned ? "删除灵感" : "移除灵感"} onClick={() => onDelete(item)}>
                                                    <span aria-hidden="true">
                                                        <Trash2 className="size-4" />
                                                    </span>
                                                </button>
                                            </Tooltip>
                                        ) : null}
                                    </div>
                                </div>
                            </div>

                            <div className="flex flex-col gap-2">
                                {showSources ? (
                                    <MetaRow label="来源">
                                        {source?.name ?? (item.sourceId && item.sourceId !== "original" ? (source?.label ?? "未标注来源") : "原创")}
                                        {item.credit ? ` · ${item.credit}` : ""}
                                    </MetaRow>
                                ) : null}
                                <MetaRow label="分类">{categoryLabel(item)}</MetaRow>
                                <MetaRow label="类型">{modeLabels[item.mode]}</MetaRow>
                                {showSources && item.sourceUrl ? (
                                    <MetaRow label="原页">
                                        <a className="inline-flex items-center gap-1 text-primary hover:underline" href={item.sourceUrl} target="_blank" rel="noreferrer">
                                            查看上游内容 <ExternalLink className="size-3" />
                                        </a>
                                    </MetaRow>
                                ) : null}
                            </div>

                            {item.canvas ? (
                                <section className="inspiration-canvas-section">
                                    <div className="inspiration-canvas-icon">
                                        <LayoutDashboard className="size-4" />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <h3>同款画布</h3>
                                        <p>{item.canvas.title || "未命名画布"}</p>
                                        <span>先预览画布，再点「复制到我的画布」，就能接着创作。</span>
                                    </div>
                                </section>
                            ) : null}

                            {item.references?.length ? (
                                <section className="inspiration-reference-section">
                                    <h3>参考素材 · {item.references.length}</h3>
                                    <div className="inspiration-reference-grid">
                                        {item.references.map((reference, index) => (
                                            <InspirationReferencePreview key={`${reference.kind}:${reference.resourceId ?? reference.url}`} reference={reference} index={index} />
                                        ))}
                                    </div>
                                </section>
                            ) : null}
                            {item.prompt.trim() ? <PromptSection label="提示词" text={item.prompt} onCopy={onCopy} /> : null}
                        </div>

                        <div className="inspiration-detail-footer">
                            <Button onClick={onClose}>关闭</Button>
                            {!hasCanvas && !canUse ? <span className="inspiration-detail-footer-hint">作者没有填写提示词</span> : null}
                            <Button
                                type="primary"
                                icon={<ArrowUpRight className="size-4" />}
                                disabled={!canUse}
                                onClick={() => {
                                    setUsingPrompt(true);
                                    onClose();
                                    onUse(item);
                                }}
                            >
                                {hasCanvas ? "预览同款画布" : "用这个创意创作"}
                            </Button>
                        </div>
                    </div>
                </div>
            ) : null}
        </AppModal>
    );
}

function InspirationDetailMedia({ item }: { item: CreationInspiration }) {
    const [failed, setFailed] = useState(false);
    const video = item.mode === "video" && item.workUrl && !failed ? item.workUrl : "";
    if (video) {
        return <video className="inspiration-detail-video" src={video} poster={item.image} controls autoPlay playsInline onError={() => setFailed(true)} />;
    }
    const image = item.mode === "image" ? item.workUrl || item.image : item.image;
    return failed ? <MediaPlaceholder failed /> : <img src={image} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

export function InspirationCover({ image }: { image: string }) {
    const [failed, setFailed] = useState(false);
    return failed ? <MediaPlaceholder failed /> : <img src={image} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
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

function PromptSection({ label, text, onCopy }: { label: string; text: string; onCopy: (text: string, label: string) => void }) {
    return (
        <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-foreground/58">{label}</h3>
                <Button size="small" icon={<Copy className="size-3.5" />} onClick={() => onCopy(text, label)}>
                    复制
                </Button>
            </div>
            <div className="inspiration-prompt-block">{text}</div>
        </section>
    );
}
