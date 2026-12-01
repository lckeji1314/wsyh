import { Award, Bell, ChevronRight, Clapperboard, Film, Flower2, Gem, Gift, Leaf, Megaphone, Orbit, PartyPopper, Rocket, Snowflake, Star, TicketPercent, TreePine, Zap } from "lucide-react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";

import { bannerAccentForeground, bannerCountdownParts, resolveBannerPalette, type BannerStylePreset } from "@/lib/announcements/banner-notice";
import { bannerTitleRunStyle, type BannerTitleRun } from "@/lib/announcements/banner-title";
import type { BannerAnnouncement } from "@/services/api/announcements";
import "./banner-announcements.css";

const BANNER_MOTIFS = {
    aurora: { icon: Rocket, secondary: Zap, path: "M-8 65C42 70 60 14 120 18S188 46 204 8M-8 75C42 80 60 24 120 28S188 56 204 18" },
    ocean: { icon: Orbit, secondary: Star, path: "M4 58 33 21 72 37 112 12 160 31 193 7M33 21 42 66 72 37M112 12 134 61 160 31" },
    sunset: { icon: TicketPercent, secondary: Zap, path: "M6 20 14 13M24 62 32 55M122 15 126 26M155 52 164 58M179 18 186 12M95 58 102 67" },
    festival: { icon: Gift, secondary: PartyPopper, path: "M3 21Q22 4 29 25T53 30M124 59Q138 35 151 50T180 38M99 8 104 17M74 62 83 57M164 8 159 17" },
    graphite: { icon: Megaphone, secondary: Bell, path: "M81 18Q102 40 81 62M94 10Q124 40 94 70M134 26H190M146 40H178M134 54H190" },
    fireworks: {
        icon: PartyPopper,
        secondary: Star,
        path: "M42 20V5M42 46V62M29 33H12M55 33H73M33 24 22 13M51 42 62 53M33 42 22 53M51 24 62 13M149 19V9M149 37V47M140 28H130M158 28H168M143 22 136 15M155 34 162 41M143 34 136 41M155 22 162 15M93 9h1M178 62h1M14 70h1",
    },
    premiere: {
        icon: Clapperboard,
        secondary: Film,
        path: "M-8 18 204 4M-8 70 204 56M-8 27 204 13M-8 61 204 47M7 18v6M28 16v6M49 15v6M70 14v6M91 12v6M112 11v6M133 9v6M154 8v6M175 6v6M7 62v6M28 60v6M49 59v6M70 58v6M91 56v6M112 55v6M133 53v6M154 52v6M175 50v6",
    },
    winter: {
        icon: Snowflake,
        secondary: TreePine,
        path: "M69 80 127 8M89 55 78 34M100 42 91 22M111 28 106 12M89 55 113 61M100 42 124 46M111 28 133 32M159 10v10M154 15h10M170 60v8M166 64h8M26 5v8M22 9h8",
    },
    blossom: {
        icon: Flower2,
        secondary: Leaf,
        path: "M-4 76C34 39 69 62 96 37S149 24 195 5M51 53Q33 20 22 27Q24 49 51 53M74 50Q79 71 104 65Q97 45 74 50M121 22Q112 3 96 7Q99 24 121 22M143 18Q152 42 173 31Q165 13 143 18",
    },
    obsidian: {
        icon: Gem,
        secondary: Award,
        path: "M-8 61 30 23H165L203 61M-8 70 30 32H165L203 70M57 4 75 22 57 40 39 22ZM57 4V40M39 22H75M145 18V5M137 12H153",
    },
} as const;

/** Static ornaments shared by the live banner, editor and template thumbnails. */
export function BannerAnnouncementArtwork({ preset }: { preset: BannerStylePreset }) {
    const { icon: Icon, secondary: Secondary, path } = BANNER_MOTIFS[preset];
    return (
        <span className="banner-artwork" aria-hidden="true">
            <span className="banner-ornament banner-ornament-leading">
                <svg className="banner-motif-lines" viewBox="0 0 200 80" fill="none" focusable="false">
                    <path d={path} />
                </svg>
                <Icon className="banner-motif-main" strokeWidth={1.3} />
                <Secondary className="banner-motif-small" strokeWidth={1.5} />
            </span>
            <span className="banner-ornament banner-ornament-trailing">
                <Secondary className="banner-motif-main" strokeWidth={1.3} />
                <Icon className="banner-motif-small" strokeWidth={1.5} />
            </span>
        </span>
    );
}

export function BannerAnnouncementEmblem({ preset }: { preset: BannerStylePreset }) {
    const Icon = BANNER_MOTIFS[preset].icon;
    return <Icon className="banner-emblem" aria-hidden="true" strokeWidth={1.8} />;
}

/** Shared by the live notice and administrator preview. */
export function bannerAnnouncementBarStyle(banner: Pick<BannerAnnouncement, "stylePreset" | "palette">): CSSProperties {
    const palette = resolveBannerPalette(banner);
    return {
        "--banner-bg": palette.background,
        "--banner-gradient": palette.gradient,
        "--banner-fg": palette.foreground,
        "--banner-accent": palette.accent,
        "--banner-action-ink": bannerAccentForeground(palette.accent),
    } as CSSProperties;
}

export function BannerAnnouncementContent({ banner, now = Date.now() }: { banner: Pick<BannerAnnouncement, "title" | "titleRuns" | "stylePreset" | "link" | "ctaLabel" | "labelText" | "countdownMode" | "countdownAt">; now?: number }) {
    const { t } = useTranslation();
    const countdown = bannerCountdownParts(banner, now);
    return (
        <>
            {countdown ? (
                <span className="banner-countdown" role="timer" aria-label={`${t(countdown.mode === "start" ? "account.layout.banner.starts" : "account.layout.banner.ends")} ${banner.countdownAt}`}>
                    <span className="banner-countdown-label">
                        {t(countdown.expired ? (countdown.mode === "start" ? "account.layout.banner.started" : "account.layout.banner.ended") : countdown.mode === "start" ? "account.layout.banner.starts" : "account.layout.banner.ends")}
                    </span>
                    {!countdown.expired ? (
                        <span className="banner-countdown-digits" aria-hidden="true">
                            {(["days", "hours", "minutes", "seconds"] as const).map((unit) => (
                                <span key={unit} className="banner-time-cell">
                                    <b>{String(countdown[unit]).padStart(2, "0")}</b>
                                    <small>{t(`account.layout.banner.${unit}`)}</small>
                                </span>
                            ))}
                        </span>
                    ) : null}
                </span>
            ) : null}
            <BannerAnnouncementEmblem preset={banner.stylePreset} />
            {banner.labelText ? <span className="banner-label">{banner.labelText}</span> : null}
            <span className="banner-title">
                <BannerAnnouncementTitle runs={banner.titleRuns} fallbackText={banner.title} />
            </span>
            {banner.link ? (
                <span className="banner-action">
                    {banner.ctaLabel || t("account.layout.banner.details")}
                    <ChevronRight aria-hidden="true" />
                </span>
            ) : null}
        </>
    );
}

/**
 * 富文本分段使用自定义文字样式；无分段时直接显示纯文本标题。
 */
export function BannerAnnouncementTitle({ runs, fallbackText }: { runs?: BannerTitleRun[] | null; fallbackText?: string }) {
    if (!runs || !runs.length) {
        return <>{fallbackText || ""}</>;
    }
    return (
        <>
            {runs.map((run, index) => {
                const style = bannerTitleRunStyle(run);
                return (
                    <span key={`${index}:${run.text}`} style={style}>
                        {run.text}
                    </span>
                );
            })}
        </>
    );
}
