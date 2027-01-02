import { ArrowUpRight, ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

import { preloadWorkspaceRoute } from "@/lib/workspace-route-modules";
import { workspacePath } from "@/lib/workspace-routes";
import { useUserStore } from "@/stores/use-user-store";
import type { CreationMode } from "./creation-assets";
import "./creation-feature-showcase.css";

type ShowcasePhoto = {
    src: string;
    objectPosition?: string;
};

type ShowcaseToolCard = {
    id: string;
    title: string;
    subtitle: string;
    media: { kind: "single"; photo: ShowcasePhoto } | { kind: "diptych"; left: ShowcasePhoto; right: ShowcasePhoto };
    to?: string;
    mode?: CreationMode;
    promptSeed?: string;
};

type ShowcaseHeroSlide = {
    id: string;
    src: string;
    objectPosition: string;
};

export type CreationFeatureShowcaseProps = {
    disabled?: boolean;
    onRequireLogin: () => boolean;
    onQuickStart: (mode: CreationMode, promptSeed?: string) => void;
};

const showcaseAsset = (file: string) => `${import.meta.env.BASE_URL}images/showcase/${file}`;

const HERO_SLIDES: ShowcaseHeroSlide[] = [
    { id: "drama-night-street", src: showcaseAsset("drama-hero-1.webp"), objectPosition: "62% 28%" },
    { id: "drama-rain-window", src: showcaseAsset("drama-hero-2.webp"), objectPosition: "52% 22%" },
];

function ShowcaseImage({ src, objectPosition, eager = false }: { src: string; objectPosition?: string; eager?: boolean }) {
    const [failed, setFailed] = useState(false);
    if (failed) return <span className="creation-showcase-img-fallback" aria-hidden="true" />;

    return <img src={src} alt="" aria-hidden="true" loading={eager ? "eager" : "lazy"} decoding="async" draggable={false} style={objectPosition ? { objectPosition } : undefined} className="creation-showcase-img" onError={() => setFailed(true)} />;
}

export function CreationFeatureShowcase({ disabled = false, onRequireLogin, onQuickStart }: CreationFeatureShowcaseProps) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const features = useUserStore((state) => state.features);
    const [heroIndex, setHeroIndex] = useState(0);

    const heroEntry = useMemo(() => {
        if (features.shortDramaEnabled) {
            return {
                id: "drama",
                title: t("create.empty.showcase.cards.dramaTitle"),
                subtitle: t("create.empty.showcase.banners.dramaSubtitle"),
                to: "/projects",
            };
        }
        return {
            id: "storyboard",
            title: t("create.empty.showcase.cards.storyboardTitle"),
            subtitle: t("create.empty.showcase.cards.storyboardSubtitle"),
            mode: "text" as CreationMode,
            promptSeed: t("create.empty.showcase.cards.storyboardSeed"),
        };
    }, [features.shortDramaEnabled, t]);

    const toolCards = useMemo<ShowcaseToolCard[]>(() => {
        const commerceCard: ShowcaseToolCard = features.ecommerceEnabled
            ? {
                  id: "ecommerce",
                  title: t("create.empty.showcase.cards.ecommerceTitle"),
                  subtitle: t("create.empty.showcase.cards.ecommerceSubtitle"),
                  media: { kind: "single", photo: { src: showcaseAsset("ecommerce.webp"), objectPosition: "56% 48%" } },
                  to: "/ecommerce",
              }
            : {
                  id: "image",
                  title: t("create.empty.showcase.cards.imageTitle"),
                  subtitle: t("create.empty.showcase.cards.imageSubtitle"),
                  media: { kind: "single", photo: { src: showcaseAsset("ecommerce.webp"), objectPosition: "56% 48%" } },
                  mode: "image",
              };

        return [
            {
                id: "canvas",
                title: t("create.empty.showcase.cards.canvasTitle"),
                subtitle: t("create.empty.showcase.cards.canvasSubtitle"),
                media: { kind: "single", photo: { src: showcaseAsset("canvas.webp"), objectPosition: "50% 56%" } },
                to: "/canvas",
            },
            commerceCard,
            {
                id: "digital-human",
                title: t("create.empty.showcase.cards.digitalHumanTitle"),
                subtitle: t("create.empty.showcase.cards.digitalHumanSubtitle"),
                media: { kind: "single", photo: { src: showcaseAsset("digital-human.webp"), objectPosition: "58% 24%" } },
                to: "/digital-human",
            },
            {
                id: "remake-studio",
                title: t("create.empty.showcase.cards.remakeTitle"),
                subtitle: t("create.empty.showcase.cards.remakeSubtitle"),
                media: {
                    kind: "diptych",
                    left: { src: showcaseAsset("remake-a.webp"), objectPosition: "34% 40%" },
                    right: { src: showcaseAsset("remake-b.webp"), objectPosition: "66% 36%" },
                },
                to: "/remake",
            },
        ];
    }, [features.ecommerceEnabled, t]);

    const activeSlide = HERO_SLIDES[heroIndex] ?? HERO_SLIDES[0];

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

    const stepHero = (delta: number) => {
        setHeroIndex((current) => (current + delta + HERO_SLIDES.length) % HERO_SLIDES.length);
    };

    return (
        <section className="creation-feature-showcase" aria-label={t("create.empty.showcase.regionLabel")}>
            <div className="creation-showcase-bento">
                <div className="creation-showcase-hero" data-card-id={heroEntry.id}>
                    <button
                        type="button"
                        disabled={disabled}
                        className="creation-showcase-hero-trigger"
                        onPointerEnter={() => warmDestination(heroEntry.to)}
                        onFocus={() => warmDestination(heroEntry.to)}
                        onClick={() => openDestination(heroEntry.to, heroEntry.mode, heroEntry.promptSeed)}
                    >
                        <span className="creation-showcase-hero-media" aria-hidden="true">
                            <ShowcaseImage key={activeSlide.id} src={activeSlide.src} objectPosition={activeSlide.objectPosition} eager />
                            <span className="creation-showcase-hero-scrim" />
                        </span>
                        <span className="creation-showcase-hero-copy">
                            <span className="creation-showcase-hero-title">{heroEntry.title}</span>
                            <span className="creation-showcase-hero-subtitle">{heroEntry.subtitle}</span>
                        </span>
                    </button>
                    <div className="creation-showcase-hero-controls" role="group" aria-label={t("create.empty.showcase.regionLabel")}>
                        <button type="button" className="creation-showcase-hero-step" disabled={disabled} aria-label={t("create.empty.showcase.previousSlide")} onClick={() => stepHero(-1)}>
                            <ChevronLeft strokeWidth={2} aria-hidden="true" />
                        </button>
                        <button type="button" className="creation-showcase-hero-step" disabled={disabled} aria-label={t("create.empty.showcase.nextSlide")} onClick={() => stepHero(1)}>
                            <ChevronRight strokeWidth={2} aria-hidden="true" />
                        </button>
                    </div>
                </div>

                <div className="creation-showcase-tools" role="list">
                    {toolCards.map((card) => (
                        <button
                            key={card.id}
                            type="button"
                            role="listitem"
                            disabled={disabled}
                            className="creation-showcase-card"
                            data-card-id={card.id}
                            onPointerEnter={() => warmDestination(card.to)}
                            onFocus={() => warmDestination(card.to)}
                            onClick={() => openDestination(card.to, card.mode, card.promptSeed)}
                        >
                            <span className={`creation-showcase-thumb${card.media.kind === "diptych" ? " is-diptych" : ""}`} aria-hidden="true">
                                {card.media.kind === "diptych" ? (
                                    <>
                                        <span className="creation-showcase-thumb-pane">
                                            <ShowcaseImage src={card.media.left.src} objectPosition={card.media.left.objectPosition} />
                                        </span>
                                        <span className="creation-showcase-thumb-pane">
                                            <ShowcaseImage src={card.media.right.src} objectPosition={card.media.right.objectPosition} />
                                        </span>
                                    </>
                                ) : (
                                    <ShowcaseImage src={card.media.photo.src} objectPosition={card.media.photo.objectPosition} />
                                )}
                            </span>
                            <span className="creation-showcase-copy">
                                <span className="creation-showcase-title-row">
                                    <span className="creation-showcase-title">{card.title}</span>
                                    <span className="creation-showcase-arrow" aria-hidden="true">
                                        <ArrowUpRight strokeWidth={1.75} />
                                    </span>
                                </span>
                                <span className="creation-showcase-subtitle">{card.subtitle}</span>
                            </span>
                        </button>
                    ))}
                </div>
            </div>
        </section>
    );
}
