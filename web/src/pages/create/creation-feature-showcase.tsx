import { ChevronLeft, ChevronRight } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

import bannerAssetsUrl from "@/assets/create-showcase/banner-assets.webp";
import bannerCanvasUrl from "@/assets/create-showcase/banner-canvas.webp";
import bannerDramaUrl from "@/assets/create-showcase/banner-drama.webp";
import bannerEcommerceUrl from "@/assets/create-showcase/banner-ecommerce.webp";
import bannerSkillsUrl from "@/assets/create-showcase/banner-skills.webp";
import thumbCanvasUrl from "@/assets/create-showcase/thumb-canvas.webp";
import thumbDramaUrl from "@/assets/create-showcase/thumb-drama.webp";
import thumbEcommerceUrl from "@/assets/create-showcase/thumb-ecommerce.webp";
import thumbSkillsUrl from "@/assets/create-showcase/thumb-skills.webp";
import thumbStoryboardUrl from "@/assets/create-showcase/thumb-storyboard.webp";
import thumbVideoUrl from "@/assets/create-showcase/thumb-video.webp";
import { canPrefetchWorkspace, preloadWorkspaceRoute } from "@/lib/workspace-route-modules";
import { workspacePath } from "@/lib/workspace-routes";
import { useUserStore } from "@/stores/use-user-store";
import type { CreationMode } from "./creation-assets";
import "./creation-feature-showcase.css";

const SHOWCASE_AUTO_SLIDE_MS = 5500;

type ShowcaseBanner = {
    id: "drama" | "canvas" | "ecommerce" | "skills" | "assets";
    imageUrl: string;
    title: string;
    subtitle: string;
    label: string;
    to?: string;
    fallbackMode?: CreationMode;
};

type ShowcaseCard = {
    id: string;
    thumbUrl: string;
    tone: "cinema" | "emerald" | "amber" | "neutral";
    title: string;
    subtitle: string;
    badge?: "hot" | "new";
    badgeLabel?: string;
    to?: string;
    mode?: CreationMode;
    promptSeed?: string;
};

export type CreationFeatureShowcaseProps = {
    disabled?: boolean;
    onRequireLogin: () => boolean;
    onQuickStart: (mode: CreationMode, promptSeed?: string) => void;
};

export function CreationFeatureShowcase({ disabled = false, onRequireLogin, onQuickStart }: CreationFeatureShowcaseProps) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const reducedMotion = useReducedMotion();
    const features = useUserStore((state) => state.features);

    const banners = useMemo<ShowcaseBanner[]>(
        () => [
            ...(features.shortDramaEnabled
                ? [
                      {
                          id: "drama" as const,
                          imageUrl: bannerDramaUrl,
                          title: t("create.empty.showcase.banners.dramaTitle"),
                          subtitle: t("create.empty.showcase.banners.dramaSubtitle"),
                          label: t("create.empty.showcase.banners.drama"),
                          to: "/projects",
                      },
                  ]
                : []),
            {
                id: "canvas",
                imageUrl: bannerCanvasUrl,
                title: t("create.empty.showcase.banners.canvasTitle"),
                subtitle: t("create.empty.showcase.banners.canvasSubtitle"),
                label: t("create.empty.showcase.banners.canvas"),
                to: "/canvas",
            },
            {
                id: "ecommerce",
                imageUrl: bannerEcommerceUrl,
                title: t("create.empty.showcase.banners.ecommerceTitle"),
                subtitle: t("create.empty.showcase.banners.ecommerceSubtitle"),
                label: t("create.empty.showcase.banners.ecommerce"),
                to: features.ecommerceEnabled ? "/ecommerce" : undefined,
                fallbackMode: "image",
            },
            {
                id: "skills",
                imageUrl: bannerSkillsUrl,
                title: t("create.empty.showcase.banners.skillsTitle"),
                subtitle: t("create.empty.showcase.banners.skillsSubtitle"),
                label: t("create.empty.showcase.banners.skills"),
                to: "/skills",
            },
            {
                id: "assets",
                imageUrl: bannerAssetsUrl,
                title: t("create.empty.showcase.banners.assetsTitle"),
                subtitle: t("create.empty.showcase.banners.assetsSubtitle"),
                label: t("create.empty.showcase.banners.assets"),
                to: "/assets",
            },
        ],
        [features.ecommerceEnabled, features.shortDramaEnabled, t],
    );

    const cards = useMemo<ShowcaseCard[]>(() => {
        const items: ShowcaseCard[] = [];
        if (features.shortDramaEnabled) {
            items.push({
                id: "drama-studio",
                thumbUrl: thumbDramaUrl,
                tone: "cinema",
                title: t("create.empty.showcase.cards.dramaTitle"),
                subtitle: t("create.empty.showcase.cards.dramaSubtitle"),
                badge: "new",
                badgeLabel: "New",
                to: "/projects",
            });
        } else {
            items.push({
                id: "asset-vault",
                thumbUrl: thumbDramaUrl,
                tone: "cinema",
                title: t("create.empty.showcase.cards.assetsTitle"),
                subtitle: t("create.empty.showcase.cards.assetsSubtitle"),
                to: "/assets",
            });
        }

        items.push({
            id: "infinite-canvas",
            thumbUrl: thumbCanvasUrl,
            tone: "emerald",
            title: t("create.empty.showcase.cards.canvasTitle"),
            subtitle: t("create.empty.showcase.cards.canvasSubtitle"),
            to: "/canvas",
        });

        if (features.ecommerceEnabled) {
            items.push({
                id: "ecommerce-agent",
                thumbUrl: thumbEcommerceUrl,
                tone: "amber",
                title: t("create.empty.showcase.cards.ecommerceTitle"),
                subtitle: t("create.empty.showcase.cards.ecommerceSubtitle"),
                badge: "hot",
                badgeLabel: "Hot",
                to: "/ecommerce",
            });
        } else {
            items.push({
                id: "image-workbench",
                thumbUrl: thumbEcommerceUrl,
                tone: "neutral",
                title: t("create.empty.showcase.cards.imageTitle"),
                subtitle: t("create.empty.showcase.cards.imageSubtitle"),
                to: features.imageWorkbenchEnabled ? "/toolbox/image" : undefined,
                mode: "image",
            });
        }

        items.push({
            id: "storyboard-breakdown",
            thumbUrl: thumbStoryboardUrl,
            tone: "neutral",
            title: t("create.empty.showcase.cards.storyboardTitle"),
            subtitle: t("create.empty.showcase.cards.storyboardSubtitle"),
            to: features.shortDramaEnabled ? "/projects/new" : undefined,
            mode: "text",
            promptSeed: t("create.empty.showcase.cards.storyboardSeed"),
        });

        items.push({
            id: "video-cinema",
            thumbUrl: thumbVideoUrl,
            tone: "neutral",
            title: t("create.empty.showcase.cards.videoTitle"),
            subtitle: t("create.empty.showcase.cards.videoSubtitle"),
            badge: "hot",
            badgeLabel: "Hot",
            to: features.videoWorkbenchEnabled ? "/toolbox/video" : undefined,
            mode: "video",
        });

        items.push({
            id: "skills-workshop",
            thumbUrl: thumbSkillsUrl,
            tone: "neutral",
            title: t("create.empty.showcase.cards.skillsTitle"),
            subtitle: t("create.empty.showcase.cards.skillsSubtitle"),
            to: "/skills",
        });

        return items;
    }, [features.ecommerceEnabled, features.imageWorkbenchEnabled, features.shortDramaEnabled, features.videoWorkbenchEnabled, t]);

    const [activeIndex, setActiveIndex] = useState(0);
    const [warmedSlides, setWarmedSlides] = useState(false);
    const [hovered, setHovered] = useState(false);
    const [focused, setFocused] = useState(false);
    const [pageVisible, setPageVisible] = useState(() => (typeof document === "undefined" ? true : document.visibilityState === "visible"));

    const safeIndex = banners.length ? activeIndex % banners.length : 0;
    const currentBanner = banners[safeIndex];
    const autoPlaying = banners.length > 1 && pageVisible && !hovered && !focused && !reducedMotion && !disabled;

    useEffect(() => {
        if (warmedSlides || banners.length <= 1 || !canPrefetchWorkspace()) return;
        const warm = () => {
            if (canPrefetchWorkspace()) setWarmedSlides(true);
        };
        if (typeof window.requestIdleCallback === "function") {
            const handle = window.requestIdleCallback(warm, { timeout: 1800 });
            return () => window.cancelIdleCallback(handle);
        }
        const timer = window.setTimeout(warm, 1200);
        return () => window.clearTimeout(timer);
    }, [banners.length, warmedSlides]);

    useEffect(() => {
        const handleVisibility = () => setPageVisible(document.visibilityState === "visible");
        document.addEventListener("visibilitychange", handleVisibility);
        return () => document.removeEventListener("visibilitychange", handleVisibility);
    }, []);

    useEffect(() => {
        if (!autoPlaying) return;
        const timer = window.setTimeout(() => {
            setActiveIndex((index) => (index + 1) % banners.length);
        }, SHOWCASE_AUTO_SLIDE_MS);
        return () => window.clearTimeout(timer);
    }, [autoPlaying, banners.length, safeIndex]);

    const warmDestination = (to?: string) => {
        if (to) preloadWorkspaceRoute(to);
    };

    const openDestination = (to?: string, fallbackMode?: CreationMode, promptSeed?: string) => {
        if (disabled) return;
        if (to) {
            if (!onRequireLogin()) return;
            navigate(workspacePath(to));
            return;
        }
        if (fallbackMode) {
            onQuickStart(fallbackMode, promptSeed);
        }
    };

    const stepSlide = (delta: -1 | 1) => {
        if (banners.length <= 1) return;
        setActiveIndex((index) => (index + delta + banners.length) % banners.length);
    };

    const handleCarouselKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (banners.length <= 1) return;
        if (event.key === "ArrowLeft") {
            event.preventDefault();
            stepSlide(-1);
        } else if (event.key === "ArrowRight") {
            event.preventDefault();
            stepSlide(1);
        }
    };

    return (
        <section className="creation-feature-showcase" aria-label={t("create.empty.showcase.regionLabel")}>
            {currentBanner ? (
                <div
                    className="creation-showcase-carousel"
                    data-autoplay={autoPlaying || undefined}
                    onMouseEnter={() => {
                        setHovered(true);
                        if (canPrefetchWorkspace()) setWarmedSlides(true);
                        warmDestination(currentBanner.to);
                    }}
                    onMouseLeave={() => setHovered(false)}
                    onFocusCapture={() => {
                        setFocused(true);
                        if (canPrefetchWorkspace()) setWarmedSlides(true);
                        warmDestination(currentBanner.to);
                    }}
                    onBlurCapture={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
                    }}
                    onKeyDown={handleCarouselKeyDown}
                >
                    <button type="button" className="creation-showcase-banner-trigger" disabled={disabled} aria-label={currentBanner.label} onClick={() => openDestination(currentBanner.to, currentBanner.fallbackMode)}>
                        <span className="creation-showcase-slides" aria-live="off">
                            {banners.map((banner, index) => {
                                const isCurrent = index === safeIndex;
                                const shouldLoad = isCurrent || warmedSlides;
                                return (
                                    <img
                                        key={banner.id}
                                        src={shouldLoad ? banner.imageUrl : undefined}
                                        alt=""
                                        decoding="async"
                                        loading={index === 0 ? "eager" : "lazy"}
                                        data-active={isCurrent || undefined}
                                        aria-hidden={!isCurrent}
                                        className="creation-showcase-slide-image"
                                    />
                                );
                            })}
                        </span>
                        <span className="creation-showcase-banner-scrim" aria-hidden="true" />
                        <span key={currentBanner.id} className="creation-showcase-banner-copy" aria-hidden="true">
                            <strong>{currentBanner.title}</strong>
                            <small>{currentBanner.subtitle}</small>
                        </span>
                    </button>

                    {banners.length > 1 ? (
                        <div className="creation-showcase-controls">
                            <div className="creation-showcase-arrows">
                                <button type="button" className="creation-showcase-arrow" aria-label={t("create.empty.showcase.previousSlide")} disabled={disabled} onClick={() => stepSlide(-1)}>
                                    <ChevronLeft aria-hidden="true" />
                                </button>
                                <button type="button" className="creation-showcase-arrow" aria-label={t("create.empty.showcase.nextSlide")} disabled={disabled} onClick={() => stepSlide(1)}>
                                    <ChevronRight aria-hidden="true" />
                                </button>
                            </div>
                        </div>
                    ) : null}
                </div>
            ) : null}

            <div className="creation-showcase-matrix" role="list">
                {cards.map((card) => (
                    <button
                        key={card.id}
                        type="button"
                        role="listitem"
                        disabled={disabled}
                        data-tone={card.tone}
                        className="creation-showcase-card"
                        onPointerEnter={() => warmDestination(card.to)}
                        onFocus={() => warmDestination(card.to)}
                        onClick={() => openDestination(card.to, card.mode, card.promptSeed)}
                    >
                        <span className="creation-showcase-thumb" aria-hidden="true">
                            <img src={card.thumbUrl} alt="" loading="lazy" decoding="async" />
                        </span>
                        <span className="creation-showcase-card-body">
                            <span className="creation-showcase-card-title-row">
                                <strong className="creation-showcase-card-title">{card.title}</strong>
                                {card.badge ? <em className={`creation-showcase-badge is-${card.badge}`}>{card.badgeLabel}</em> : null}
                            </span>
                            <small className="creation-showcase-card-subtitle">{card.subtitle}</small>
                        </span>
                    </button>
                ))}
            </div>
        </section>
    );
}
