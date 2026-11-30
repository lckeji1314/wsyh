import { Boxes, Clapperboard, Megaphone, Palette, Puzzle, ShoppingBag, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { Skill } from "@/services/api/skills";
import { skillAccent, skillCategoryLabel } from "./skill-catalog";

const categoryIcons: Record<string, LucideIcon> = { drama: Clapperboard, ecommerce: ShoppingBag, creative: Palette, social: Megaphone, others: Puzzle };

export function SkillShowcaseMedia({ skill, compact = false, eager = false, preview = false }: { skill: Skill; compact?: boolean; eager?: boolean; preview?: boolean }) {
    const [failedURL, setFailedURL] = useState("");
    const media = skill.showcaseMedia.find((item) => item.type === "image" && item.showcaseUrl) || skill.showcaseMedia.find((item) => item.type === "video" && item.showcaseUrl);
    const url = media?.showcaseUrl;
    const CategoryIcon = categoryIcons[skill.tag] || Boxes;
    const fallback = (
        <div className="skills-media-fallback" aria-hidden="true">
            <CategoryIcon aria-hidden="true" />
            {!compact ? (
                <>
                    <strong>{skill.skillName}</strong>
                    <span>{skillCategoryLabel(skill.tag)}</span>
                </>
            ) : null}
        </div>
    );

    return (
        <div className="skills-media" data-accent={skillAccent(skill.tag)} data-compact={compact}>
            {!url || failedURL === url ? (
                fallback
            ) : media?.type === "image" ? (
                <img className="skills-media-image" src={url} alt="" loading={eager ? "eager" : "lazy"} decoding="async" onError={() => setFailedURL(url)} />
            ) : (
                <SkillShowcaseVideo key={url} url={url} preview={preview} fallback={fallback} onError={() => setFailedURL(url)} />
            )}
        </div>
    );
}

function SkillShowcaseVideo({ url, preview, fallback, onError }: { url: string; preview: boolean; fallback: ReactNode; onError: () => void }) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const [requested, setRequested] = useState(false);
    const [visible, setVisible] = useState(false);
    const [ready, setReady] = useState(false);
    const [reducedMotion, setReducedMotion] = useState(true);

    useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        const observer = new IntersectionObserver(([entry]) => {
            setVisible(entry.isIntersecting);
            if (entry.isIntersecting) setRequested(true);
        });
        observer.observe(video);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
        const update = () => setReducedMotion(preference.matches);
        update();
        preference.addEventListener("change", update);
        return () => preference.removeEventListener("change", update);
    }, []);

    useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        if (preview && visible && requested && !reducedMotion) void video.play().catch(() => undefined);
        else video.pause();
        return () => video.pause();
    }, [preview, visible, requested, reducedMotion]);

    return (
        <>
            {!ready ? fallback : null}
            <video
                ref={videoRef}
                className="skills-media-video"
                data-ready={ready}
                src={requested ? url : undefined}
                preload={requested ? "metadata" : "none"}
                muted
                playsInline
                aria-hidden="true"
                onLoadedMetadata={(event) => {
                    // Decode one frame without starting playback on a visible card.
                    const video = event.currentTarget;
                    if (video.paused && Number.isFinite(video.duration) && video.duration > 0) video.currentTime = Math.min(0.1, video.duration / 2);
                }}
                onLoadedData={() => setReady(true)}
                onError={onError}
            />
        </>
    );
}
