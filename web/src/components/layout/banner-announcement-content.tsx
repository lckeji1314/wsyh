import {
    Award,
    Bell,
    Cherry,
    ChevronRight,
    Clapperboard,
    Compass,
    Cpu,
    Crown,
    Film,
    Flag,
    Flame,
    Flower2,
    Gem,
    Gift,
    Heart,
    Landmark,
    Leaf,
    Megaphone,
    MoonStar,
    Orbit,
    PartyPopper,
    Rocket,
    Ship,
    ShoppingBag,
    Snowflake,
    Sparkles,
    Star,
    Sun,
    TicketPercent,
    TreePine,
    Waves,
    Zap,
} from "lucide-react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";

import { bannerAccentForeground, bannerCountdownParts, bannerStylePresetMeta, resolveBannerPalette, type BannerStylePreset } from "@/lib/announcements/banner-notice";
import { bannerTitleRunStyle, type BannerTitleRun } from "@/lib/announcements/banner-title";
import type { BannerAnnouncement } from "@/services/api/announcements";
import "./banner-announcements.css";

const BANNER_MOTIFS = {
    aurora: {
        icon: Rocket,
        secondary: Zap,
        ribbon: "M-12 68C36 74 58 10 118 16S178 52 212 8L212 84L-12 84Z",
        path: "M-10 62C40 68 62 12 122 16S186 44 208 6M-10 72C40 78 62 22 122 26S186 54 208 16M78 14L82 6L86 14L94 18L86 22L82 30L78 22L70 18Z",
    },
    ocean: {
        icon: Orbit,
        secondary: Star,
        ribbon: "M-10 74Q45 38 98 54T208 26L208 84L-10 84Z",
        path: "M4 58 34 20 74 36 116 12 162 30 196 8M34 20 44 66 74 36M116 12 136 62 162 30M116 8a4 4 0 1 0 0.1 0M34 16a3 3 0 1 0 0.1 0",
    },
    sunset: {
        icon: TicketPercent,
        secondary: Zap,
        ribbon: "M110 84A58 58 0 0 1 206 38L206 84Z",
        path: "M72 80A52 52 0 0 1 176 80M88 80A36 36 0 0 1 160 80M124 8V20M82 22L90 30M166 22L158 30M58 50L70 54M190 50L178 54",
    },
    festival: {
        icon: Gift,
        secondary: PartyPopper,
        ribbon: "M-8 16Q44 48 96 20T206 34L206 0L-8 0Z",
        path: "M2 20Q24 2 34 26T64 28M118 60Q136 32 152 48T188 34M98 8 103 18 93 18ZM162 10l4 8-8 2zM76 62l6-6 4 8z",
    },
    graphite: {
        icon: Megaphone,
        secondary: Bell,
        ribbon: "M96 0L164 0L128 80L60 80Z",
        path: "M64 14A34 34 0 0 1 64 66M80 6A46 46 0 0 1 80 74M116 22H192M130 40H184M116 58H192M108 22a2 2 0 1 0 0.1 0M122 40a2 2 0 1 0 0.1 0",
    },
    fireworks: {
        icon: PartyPopper,
        secondary: Star,
        ribbon: "M18 80A48 48 0 0 1 114 80Z",
        path: "M42 18V4M42 46V62M28 32H12M56 32H72M32 22 20 10M52 42 64 54M32 42 20 54M52 22 64 10M150 18V8M150 38V48M140 28H130M160 28H170M143 21 136 14M157 35 164 42M143 35 136 42M157 21 164 14",
    },
    premiere: {
        icon: Clapperboard,
        secondary: Film,
        ribbon: "M-8 20L206 6L206 54L-8 68Z",
        path: "M-8 18 204 4M-8 70 204 56M-8 27 204 13M-8 61 204 47M8 18v7M30 16v7M52 15v7M74 14v7M96 12v7M118 11v7M140 9v7M162 8v7M184 6v7M8 62v7M30 60v7M52 59v7M74 58v7M96 56v7M118 55v7M140 53v7M162 52v7M184 50v7",
    },
    winter: {
        icon: Snowflake,
        secondary: TreePine,
        ribbon: "M-10 76Q52 44 108 62T210 40L210 84L-10 84Z",
        path: "M96 8V72M68 24L124 56M124 24L68 56M96 16l-6-6M96 16l6-6M96 64l-6 6M96 64l6 6M158 14v12M152 20h12M30 52v10M25 57h10",
    },
    blossom: {
        icon: Flower2,
        secondary: Leaf,
        ribbon: "M-8 78C38 42 78 66 118 34S168 18 208 4L208 84L-8 84Z",
        path: "M-4 76C34 39 69 62 96 37S149 24 195 5M51 53Q33 20 22 27Q24 49 51 53M74 50Q79 71 104 65Q97 45 74 50M121 22Q112 3 96 7Q99 24 121 22M143 18Q152 42 173 31Q165 13 143 18",
    },
    obsidian: {
        icon: Gem,
        secondary: Award,
        ribbon: "M24 80L68 16H156L200 80Z",
        path: "M-8 62 30 24H166L204 62M-8 71 30 33H166L204 71M58 6 76 24 58 42 40 24ZM58 6V42M40 24H76M146 18V6M140 12H152",
    },
    nebula: {
        icon: Sparkles,
        secondary: Orbit,
        ribbon: "M-12 72C28 24 88 64 136 18S188 12 212 40L212 84L-12 84Z",
        path: "M18 58C58 18 118 58 178 14M32 66C76 28 126 64 188 24M92 12L96 24L108 28L96 32L92 44L88 32L76 28L88 24ZM158 46L161 53L168 56L161 59L158 66L155 59L148 56L155 53Z",
    },
    cyber: {
        icon: Cpu,
        secondary: Zap,
        ribbon: "M52 80L98 14H206L172 80Z",
        path: "M-6 58H68L86 34H152L168 16H206M-6 70H82L102 46H176L194 28H206M68 58a3 3 0 1 0 0.1 0M152 34a3 3 0 1 0 0.1 0M102 46a3 3 0 1 0 0.1 0M124 12H154",
    },
    champagne: {
        icon: Crown,
        secondary: Sparkles,
        ribbon: "M-10 66C42 26 94 72 148 30S192 14 210 28L210 84L-10 84Z",
        path: "M-8 56C44 18 96 64 150 24S194 12 208 24M-8 68C44 30 96 76 150 36S194 24 208 36M72 16L75 24L83 27L75 30L72 38L69 30L61 27L69 24ZM164 48a3 3 0 1 0 0.1 0",
    },
    emerald: {
        icon: Compass,
        secondary: Leaf,
        ribbon: "M-8 76Q56 26 118 52T210 18L210 84L-8 84Z",
        path: "M6 68Q58 18 114 44T198 12M24 76Q74 32 128 54T204 26M84 20a4 4 0 1 0 0.1 0M146 34a3 3 0 1 0 0.1 0M54 48a2.5 2.5 0 1 0 0.1 0",
    },
    coral: {
        icon: Flame,
        secondary: TicketPercent,
        ribbon: "M36 80L88 0H148L96 80Z",
        path: "M18 74L68 6M46 74L96 6M116 74L166 6M142 52L184 14M132 22L136 12L140 22L150 26L140 30L136 40L132 30L122 26Z",
    },
    spring: {
        icon: Gift,
        secondary: Sparkles,
        ribbon: "M-8 66C32 30 78 58 124 22S176 8 208 26L208 84L-8 84Z",
        path: "M8 56Q36 28 66 44T128 24T192 20M96 14L108 26L96 38L84 26ZM96 8V14M96 38V56M156 12a10 10 0 1 1-0.1 0M44 20a6 6 0 1 1-0.1 0",
    },
    lantern: {
        icon: Flame,
        secondary: Sun,
        ribbon: "M-6 22Q54 52 108 20T206 32L206 0L-6 0Z",
        path: "M-4 14Q54 44 108 14T204 24M56 26V42M46 48a10 8 0 1 0 20 0a10 8 0 1 0-20 0M56 56V68M146 22V34M138 40a8 6 0 1 0 16 0a8 6 0 1 0-16 0M146 46V56",
    },
    sakura: {
        icon: Cherry,
        secondary: Flower2,
        ribbon: "M-10 74C36 44 82 68 128 32S176 12 210 22L210 84L-10 84Z",
        path: "M-6 68C38 38 84 62 132 28S178 10 204 18M68 24C74 14 86 18 80 28C74 34 62 32 68 24ZM146 46C152 38 162 42 156 50C150 56 140 52 146 46ZM112 16a3 3 0 1 0 0.1 0",
    },
    dragonboat: {
        icon: Ship,
        secondary: Waves,
        ribbon: "M-10 68Q36 42 82 64T174 52T212 60L212 84L-10 84Z",
        path: "M-8 56Q28 36 64 56T136 56T208 56M-8 68Q28 48 64 68T136 68T208 68M104 18L122 38H86ZM156 14Q170 28 156 40Q142 28 156 14Z",
    },
    qixi: {
        icon: Heart,
        secondary: MoonStar,
        ribbon: "M-8 76A126 92 0 0 1 208 76L208 84L-8 84Z",
        path: "M6 70A114 82 0 0 1 194 70M22 76A98 68 0 0 1 178 76M100 14L103 22L111 25L103 28L100 36L97 28L89 25L97 22ZM58 26a2.5 2.5 0 1 0 0.1 0M148 24a3 3 0 1 0 0.1 0",
    },
    midautumn: {
        icon: MoonStar,
        secondary: Sparkles,
        ribbon: "M112 84A52 52 0 1 1 204 34L204 84Z",
        path: "M148 40a22 22 0 1 0 0.1 0M148 40m-30 0a30 30 0 1 1 60 0M-6 58Q38 40 78 54T136 48M42 26Q64 16 86 26M98 16a2.5 2.5 0 1 0 0.1 0",
    },
    national: {
        icon: Landmark,
        secondary: Flag,
        ribbon: "M-10 70C46 28 104 66 162 20L210 6L210 84L-10 84Z",
        path: "M-8 62C48 22 106 58 164 14L206 4M12 72C64 34 118 66 176 24M84 14L87 22L96 22L89 27L92 35L84 30L76 35L79 27L72 22L81 22ZM142 36l2 5 5 1-4 3 1 5-4-3-4 3 1-5-4-3 5-1z",
    },
    carnival: {
        icon: ShoppingBag,
        secondary: PartyPopper,
        ribbon: "M24 80L68 8H126L82 80ZM132 80L166 24H204L170 80Z",
        path: "M12 68L52 10M88 72L128 14M148 68L184 16M68 20L72 12L76 20L84 24L76 28L72 36L68 28L60 24ZM156 18a3.5 3.5 0 1 0 0.1 0M36 52a2.5 2.5 0 1 0 0.1 0",
    },
} as const;

/** Layered static ornaments shared by commerce/holiday banners, editor and template thumbnails. */
export function BannerAnnouncementArtwork({ preset }: { preset: BannerStylePreset }) {
    const group = bannerStylePresetMeta(preset)?.group ?? "classic";
    if (group === "classic") return null;
    const motif = BANNER_MOTIFS[preset] || BANNER_MOTIFS.graphite;
    const { icon: Icon, secondary: Secondary, path, ribbon } = motif;
    return (
        <span className="banner-artwork" aria-hidden="true">
            <span className="banner-ornament banner-ornament-leading">
                <svg className="banner-motif-lines" viewBox="0 0 200 80" fill="none" focusable="false">
                    <path className="banner-motif-ribbon" d={ribbon} />
                    <path d={path} />
                </svg>
                <Icon className="banner-motif-main" strokeWidth={1.35} />
                <Secondary className="banner-motif-small" strokeWidth={1.5} />
            </span>
            <span className="banner-ornament banner-ornament-trailing">
                <svg className="banner-motif-lines is-mirror" viewBox="0 0 200 80" fill="none" focusable="false">
                    <path className="banner-motif-ribbon" d={ribbon} />
                    <path d={path} />
                </svg>
                <Secondary className="banner-motif-main" strokeWidth={1.35} />
                <Icon className="banner-motif-small" strokeWidth={1.5} />
            </span>
        </span>
    );
}

export function BannerAnnouncementEmblem({ preset }: { preset: BannerStylePreset }) {
    const motif = BANNER_MOTIFS[preset] || BANNER_MOTIFS.graphite;
    const Icon = motif.icon;
    return (
        <span className="banner-emblem-shell" aria-hidden="true">
            <Icon className="banner-emblem" strokeWidth={1.85} />
        </span>
    );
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

export function BannerAnnouncementContent({
    banner,
    now = Date.now(),
}: {
    banner: Pick<BannerAnnouncement, "title" | "titleRuns" | "stylePreset" | "link" | "ctaLabel" | "labelText" | "countdownMode" | "countdownAt" | "endsAt" | "schedule">;
    now?: number;
}) {
    const { t } = useTranslation();
    const countdown = bannerCountdownParts(banner, now);
    return (
        <>
            {countdown ? (
                <span className="banner-countdown" role="timer" aria-label={`${t(countdown.mode === "start" ? "account.layout.banner.starts" : "account.layout.banner.ends")}${banner.countdownAt ? ` ${banner.countdownAt}` : ""}`}>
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
