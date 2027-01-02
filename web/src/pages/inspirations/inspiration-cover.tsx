import { Image as ImageIcon, ImageOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { useTranslation } from "react-i18next";
import { translate } from "@/i18n";

export function resolveInspirationAuthorName(item: CreationInspiration | null | undefined): string {
    return item?.author?.name?.trim() || translate("shell.account.creator");
}

export function isInspirationVideoWork(item: CreationInspiration): boolean {
    if (!item.workUrl) return false;
    if (item.mode === "video" || item.workKind === "video") return true;
    return (item.mode === "canvas" || Boolean(item.canvasId)) && /\.(?:mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(item.workUrl);
}

export function InspirationCover({ image, fallbackVideoUrl, defer = false }: { image: string; fallbackVideoUrl?: string; defer?: boolean }) {
    const { t } = useTranslation();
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

    if (failed) {
        return (
            <span className="inspiration-cover-placeholder" data-state="failed" aria-hidden="true">
                <ImageOff className="size-4" strokeWidth={1.6} />
                <span>{t("account.ui.media.failed")}</span>
            </span>
        );
    }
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
    return (
        <span className="inspiration-cover-placeholder" data-state="empty" aria-hidden="true">
            <ImageIcon className="size-4" strokeWidth={1.6} />
            <span>{t("library.assets.form.noCover")}</span>
        </span>
    );
}
