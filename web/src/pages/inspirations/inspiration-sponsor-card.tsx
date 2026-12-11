import { ExternalLink, Megaphone } from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useNavigate } from "react-router";

import { MediaPlaceholder } from "@/components/ui/product/media-placeholder";
import { recordInspirationSponsorEvent, type InspirationSponsorCard as InspirationSponsorCardData } from "@/services/api/inspiration-sponsors";
import { resolveResourceAccessURL } from "@/services/api/resources";

const IMPRESSION_THRESHOLD = 0.5;
const IMPRESSION_DWELL_MS = 500;
const recordedImpressions = new Map<string, string>();
const pendingImpressions = new Set<string>();
const impressionDay = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

function resolveInternalTarget(targetUrl: string): string | null {
    const trimmed = targetUrl.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
    try {
        const parsed = new URL(trimmed, window.location.origin);
        if (parsed.origin === window.location.origin) {
            return `${parsed.pathname}${parsed.search}${parsed.hash}`;
        }
    } catch {
        return null;
    }
    return null;
}

function resolveSafeHref(targetUrl: string): string {
    const trimmed = targetUrl.trim();
    if (!trimmed) return "#";
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.toString();
    } catch {
        return "#";
    }
    return "#";
}

export function InspirationSponsorCard({ card }: { card: InspirationSponsorCardData }) {
    const navigate = useNavigate();
    const articleRef = useRef<HTMLElement>(null);
    const [coverFailed, setCoverFailed] = useState(false);
    const coverSrc = card.coverUrl ? resolveResourceAccessURL(card.coverUrl) : "";
    const internalPath = resolveInternalTarget(card.targetUrl);
    const href = resolveSafeHref(card.targetUrl);
    const impressionKey = `${card.id}:${card.revision}`;

    useEffect(() => {
        setCoverFailed(false);
    }, [coverSrc]);

    useEffect(() => {
        const node = articleRef.current;
        if (!node || typeof IntersectionObserver === "undefined") return;

        let dwellTimer: number | null = null;
        let boundaryTimer: number | null = null;
        let visible = false;
        let retries = 0;
        const clearTimer = () => {
            if (dwellTimer !== null) {
                window.clearTimeout(dwellTimer);
                dwellTimer = null;
            }
        };
        const submit = () => {
            const day = impressionDay();
            if (!visible || document.hidden || recordedImpressions.get(impressionKey) === day || pendingImpressions.has(impressionKey)) return;
            pendingImpressions.add(impressionKey);
            void recordInspirationSponsorEvent(card.id, card.revision, "impression")
                .then(() => {
                    if (recordedImpressions.size >= 256) {
                        const first = recordedImpressions.keys().next().value;
                        if (first) recordedImpressions.delete(first);
                    }
                    recordedImpressions.set(impressionKey, day);
                })
                .catch(() => {
                    // Analytics never blocks navigation; retry once while still visible.
                    if (visible && !document.hidden && retries++ < 1) {
                        dwellTimer = window.setTimeout(submit, 2000);
                    }
                })
                .finally(() => pendingImpressions.delete(impressionKey));
        };
        const schedule = () => {
            clearTimer();
            if (visible && !document.hidden && recordedImpressions.get(impressionKey) !== impressionDay()) {
                dwellTimer = window.setTimeout(() => {
                    dwellTimer = null;
                    submit();
                }, IMPRESSION_DWELL_MS);
            }
        };
        const nextDay = () => {
            const ms = 86_400_000 - ((Date.now() + 8 * 60 * 60 * 1000) % 86_400_000);
            boundaryTimer = window.setTimeout(() => {
                retries = 0;
                schedule();
                nextDay();
            }, ms + 20);
        };

        const observer = new IntersectionObserver(
            ([entry]) => {
                visible = Boolean(entry && entry.isIntersecting && entry.intersectionRatio >= IMPRESSION_THRESHOLD);
                schedule();
            },
            { threshold: [IMPRESSION_THRESHOLD] },
        );

        observer.observe(node);
        document.addEventListener("visibilitychange", schedule);
        nextDay();
        return () => {
            visible = false;
            clearTimer();
            if (boundaryTimer !== null) window.clearTimeout(boundaryTimer);
            document.removeEventListener("visibilitychange", schedule);
            observer.disconnect();
        };
    }, [card.id, card.revision, impressionKey]);

    const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
        void recordInspirationSponsorEvent(card.id, card.revision, "click").catch(() => undefined);
        if (internalPath && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
            event.preventDefault();
            navigate(internalPath);
        }
    };

    return (
        <article ref={articleRef} className="inspiration-card inspiration-card--sponsor" data-sponsor-id={card.id}>
            <a
                className="inspiration-card-open inspiration-sponsor-link"
                href={href}
                target={internalPath ? undefined : "_blank"}
                rel={internalPath ? undefined : "noopener noreferrer"}
                aria-label={`${card.label}：${card.title}（${card.sponsorName}）`}
                onClick={handleClick}
            >
                <span className="inspiration-card-cover">
                    {coverSrc && !coverFailed ? (
                        <img src={coverSrc} alt={card.title} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setCoverFailed(true)} />
                    ) : (
                        <MediaPlaceholder failed={coverFailed} label={card.sponsorName || card.label} />
                    )}
                    <span className="inspiration-card-pill inspiration-card-sponsor-badge" data-kind="sponsor">
                        <Megaphone className="size-3" aria-hidden="true" />
                        <span>{card.label}</span>
                    </span>
                    {!internalPath ? (
                        <span className="inspiration-card-sponsor-ext" aria-hidden="true">
                            <ExternalLink className="size-3.5" />
                        </span>
                    ) : null}
                </span>
                <span className="inspiration-card-body">
                    <span className="inspiration-card-title">{card.title}</span>
                    {card.description ? <span className="inspiration-card-sponsor-desc">{card.description}</span> : null}
                    <span className="inspiration-card-meta">
                        <span className="inspiration-card-sponsor-name">{card.sponsorName}</span>
                        <span className="inspiration-card-sponsor-tag">{card.label}</span>
                    </span>
                </span>
            </a>
        </article>
    );
}
