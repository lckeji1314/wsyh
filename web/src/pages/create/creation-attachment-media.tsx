import { useEffect, useRef, useState, type VideoHTMLAttributes } from "react";
import { useTranslation } from "react-i18next";
import { FileText, Image as ImageIcon, Maximize2, Music2, X } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { CanvasImagePreview } from "@/components/canvas/canvas-image-preview";
import { AppModal } from "@/components/ui/product/app-modal";
import { useResourceAccessRevision, useResourceMediaRefresh } from "@/hooks/use-resource-access-revision";
import { getResourceAccess, resolveResourceAccessURL, resolveResourceUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { type CreationAttachment, creationAttachmentKind } from "./creation-assets";

export function CreationSignedVideo({ storageKey, src = "", ...props }: Omit<VideoHTMLAttributes<HTMLVideoElement>, "src"> & { storageKey?: string; src?: string }) {
    const accessRevision = useResourceAccessRevision();
    const mediaRef = useRef<HTMLVideoElement>(null);
    useResourceMediaRefresh(() => mediaRef.current, storageKey || src);
    const resourceId = resourceIdFromStorageKey(storageKey);
    const [resolvedSrc, setResolvedSrc] = useState(resourceId ? "" : src);

    useEffect(() => {
        if (!storageKey || !resourceId) {
            setResolvedSrc(src);
            return;
        }
        let cancelled = false;
        void getResourceAccess(storageKey, "display", "playback")
            .then((access) => {
                if (!cancelled) setResolvedSrc(resolveResourceAccessURL(access.url) || src);
            })
            .catch(() => {
                if (!cancelled) setResolvedSrc(src);
            });
        return () => {
            cancelled = true;
        };
    }, [storageKey, resourceId, src, accessRevision]);

    const effectiveSrc = resolvedSrc || (!resourceId ? src : "");
    return <video {...props} ref={mediaRef} src={effectiveSrc || undefined} />;
}

export function CreationMediaPreviewModal({ url, storageKey, type, onClose }: { url: string; storageKey?: string; type: "image" | "video"; onClose: () => void }) {
    const { t } = useTranslation();
    if (type === "image") return <CanvasImagePreview storageKey={storageKey} src={url} alt={t("create.composer.mediaPreview")} onClose={onClose} />;

    return (
        <AppModal flush open={Boolean(url)} title={null} footer={null} centered destroyOnHidden width="min(1160px, calc(100vw - 32px))" onCancel={onClose} className="creation-media-preview-modal">
            {url || storageKey ? <CreationSignedVideo controls autoPlay className="creation-media-preview-video" storageKey={storageKey} src={url} /> : null}
        </AppModal>
    );
}

export function CreationAttachmentThumbnail({ item, onPreview, onRemove }: { item: CreationAttachment; onPreview: (type: "image" | "video", url: string, storageKey?: string) => void; onRemove: (id: string) => void }) {
    const { t } = useTranslation();
    const kind = creationAttachmentKind(item);
    const previewable = kind === "image" || kind === "video";
    const url = (kind === "video" ? item.url : item.previewUrl) || "";
    const imageUrl = kind === "image" ? resolveResourceUrl(item.storageKey, item.previewUrl) : "";
    const previewUrl = kind === "image" ? imageUrl : url;
    const content =
        kind === "video" ? (
            <CreationSignedVideo storageKey={item.storageKey} src={item.url} poster={item.previewUrl !== item.url ? item.previewUrl : undefined} muted playsInline preload="metadata" aria-label={item.name} />
        ) : kind === "image" ? (
            <CachedResourceImage
                storageKey={item.storageKey}
                src={imageUrl}
                alt={item.name}
                loading="lazy"
                decoding="async"
                fallback={
                    <span className="creation-chat-file-icon">
                        <ImageIcon />
                    </span>
                }
            />
        ) : (
            <span className="creation-chat-file-icon">
                {kind === "audio" ? <Music2 /> : <FileText />}
                <em>{item.name}</em>
            </span>
        );
    return (
        <div className="creation-reference-card-content">
            {previewable ? (
                <button
                    type="button"
                    className="creation-reference-card-preview"
                    title={item.name}
                    onClick={() => onPreview(kind === "video" ? "video" : "image", previewUrl, item.storageKey)}
                    aria-label={t("create.composer.zoomPreview", { name: item.name })}
                    disabled={!previewUrl}
                >
                    {content}
                    <span aria-hidden="true">
                        <Maximize2 />
                    </span>
                </button>
            ) : (
                <div className="creation-reference-card-preview is-file" title={item.name} aria-label={item.name}>
                    {content}
                </div>
            )}
            <button
                type="button"
                className="creation-reference-card-remove"
                onPointerDownCapture={(event) => event.stopPropagation()}
                onMouseDownCapture={(event) => event.stopPropagation()}
                onClick={(event) => {
                    event.stopPropagation();
                    onRemove(item.id);
                }}
                aria-label={t("library.assets.batch.removeItem", { name: item.name })}
            >
                <X />
            </button>
        </div>
    );
}
