import { App } from "antd";
import { useReducedMotion } from "motion/react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";

import { getActiveBanners, type BannerAnnouncement } from "@/services/api/announcements";
import { BannerAnnouncementArtwork, BannerAnnouncementContent, bannerAnnouncementBarStyle } from "@/components/layout/banner-announcement-content";
import { useWorkspaceCreationFocus } from "@/components/layout/workspace-top-bar-extension";
import { bannerCountdownParts, bannerStylePresetMeta, isBannerCurrentlyVisible, resolveWeeklyBannerSchedule } from "@/lib/announcements/banner-notice";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";
import { ApiError } from "@/services/api/request";
import { checkinCredits } from "@/services/api/wallet";
import { useUserStore } from "@/stores/use-user-store";

const BANNER_AUTO_SLIDE_MS = 6000;
const BANNER_DISMISS_STORAGE_PREFIX = "yingce.banner-announcements.dismissed";

export function BannerAnnouncementsSlider() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const navigate = useNavigate();
    const reducedMotion = useReducedMotion();
    const creationFocusActive = useWorkspaceCreationFocus();
    const userId = useUserStore((state) => state.user?.id);
    const [currentId, setCurrentId] = useState("");
    const [dismissed, setDismissed] = useState(false);
    const [hovered, setHovered] = useState(false);
    const [focused, setFocused] = useState(false);
    const [visible, setVisible] = useState(() => document.visibilityState === "visible");
    const [clock, setClock] = useState(Date.now);
    const checkinBusyRef = useRef(false);
    const bannerRef = useRef<HTMLDivElement>(null);

    const { data, dataUpdatedAt, refetch } = useQuery({
        queryKey: ["active-banner-announcements"],
        queryFn: getActiveBanners,
        staleTime: 60_000,
        refetchInterval: 3 * 60_000,
    });

    const now = clock + (data ? Date.parse(data.serverTime) - dataUpdatedAt : 0);
    const banners = (data?.banners || []).filter((banner) => isBannerCurrentlyVisible(banner, now));
    const fingerprint = bannerFeedFingerprint(data?.banners || []);
    const sequence = banners.map((banner) => banner.id).join("|");
    const currentIndex = Math.max(
        0,
        banners.findIndex((banner) => banner.id === currentId),
    );
    const hasLink = Boolean(banners[currentIndex % Math.max(banners.length, 1)]?.link);
    const counting = banners.some((banner) => {
        const parts = bannerCountdownParts(banner, now);
        return Boolean(parts && !parts.expired);
    });
    const nextLocalExpiry = Math.min(
        ...(data?.banners || [])
            .flatMap((banner) => {
                const weekly = banner.countdownMode === "weekly" ? resolveWeeklyBannerSchedule(banner.schedule, now) : null;
                return [banner.startsAt ? Date.parse(banner.startsAt) : NaN, banner.endsAt ? Date.parse(banner.endsAt) : NaN, banner.countdownAt ? Date.parse(banner.countdownAt) : NaN, weekly ? weekly.targetMs : NaN];
            })
            .filter((value) => Number.isFinite(value) && value > now),
    );

    useEffect(() => {
        const update = () => {
            setVisible(document.visibilityState === "visible");
            setClock(Date.now());
        };
        document.addEventListener("visibilitychange", update);
        return () => document.removeEventListener("visibilitychange", update);
    }, []);

    useEffect(() => {
        setClock(Date.now());
        if (!visible || dismissed || !counting) return;
        const timer = window.setInterval(() => setClock(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [visible, dismissed, counting, dataUpdatedAt]);

    // Known expiry times remain authoritative when the boundary refresh fails.
    useEffect(() => {
        if (!visible || dismissed || counting || !Number.isFinite(nextLocalExpiry)) return;
        const timer = window.setTimeout(() => setClock(Date.now()), Math.max(1, Math.min(nextLocalExpiry - now, 2_147_000_000)));
        return () => window.clearTimeout(timer);
    }, [visible, dismissed, counting, nextLocalExpiry, now]);

    useEffect(() => {
        if (!visible || dismissed || !data?.nextChangeAt) return;
        const delay = Date.parse(data.nextChangeAt) - Date.parse(data.serverTime) - (Date.now() - dataUpdatedAt);
        const timer = window.setTimeout(
            () => {
                setClock(Date.now());
                void refetch();
            },
            Math.max(25, Math.min(delay + 25, 2_147_000_000)),
        );
        return () => window.clearTimeout(timer);
    }, [visible, dismissed, data, dataUpdatedAt, refetch]);

    useEffect(() => {
        if (banners.length <= 1 || !visible || dismissed || hovered || focused || reducedMotion || creationFocusActive) return;
        const timer = window.setTimeout(() => {
            setCurrentId(banners[(currentIndex + 1) % banners.length].id);
        }, BANNER_AUTO_SLIDE_MS);
        return () => window.clearTimeout(timer);
    }, [sequence, banners.length, currentIndex, visible, dismissed, hovered, focused, reducedMotion, creationFocusActive]);

    const handleClick = () => {
        const current = banners[currentIndex % Math.max(banners.length, 1)];
        const rawLink = current?.link?.trim();
        if (!rawLink) return;
        if (/^https?:\/\//i.test(rawLink)) {
            window.open(rawLink, "_blank", "noopener,noreferrer");
            return;
        }
        if (rawLink === "/wallet" || rawLink.startsWith("/wallet?")) {
            const [, query = ""] = rawLink.split("?", 2);
            const params = new URLSearchParams(query);
            if (params.get("action") === "checkin") {
                if (!userId) {
                    navigate("/login");
                    return;
                }
                if (checkinBusyRef.current) return;
                checkinBusyRef.current = true;
                void (async () => {
                    try {
                        await checkinCredits();
                        window.dispatchEvent(new CustomEvent("wallet:updated"));
                        message.success(t("account.layout.checkin.success"));
                    } catch (error) {
                        window.dispatchEvent(new CustomEvent("wallet:updated"));
                        if (error instanceof ApiError && error.status === 409) {
                            message.info(t("create.shell.alreadyCheckedIn"));
                            openWorkspaceWallet({ tab: "income" });
                            return;
                        }
                        message.error(error instanceof Error ? error.message : t("account.layout.checkin.failed"));
                    } finally {
                        checkinBusyRef.current = false;
                    }
                })();
                return;
            }
            if (!userId) {
                navigate("/login");
                return;
            }
            const tabParam = params.get("tab");
            const categoryParam = params.get("category");
            openWorkspaceWallet({
                tab: tabParam === "topup" || tabParam === "redeem" || tabParam === "income" || tabParam === "history" || tabParam === "orders" ? tabParam : "topup",
                category: categoryParam === "credits" || categoryParam === "storage" ? categoryParam : undefined,
            });
            return;
        }
        navigate(rawLink);
    };

    // Keep the current notice through feed reordering; only choose again when it disappears.
    useEffect(() => {
        if (!banners.some((banner) => banner.id === currentId)) {
            setCurrentId(banners[0]?.id || "");
            setFocused(Boolean(bannerRef.current?.contains(document.activeElement)));
            if (!banners.length) setHovered(false);
        }
    }, [sequence, currentId]);

    // 关闭状态按「用户 + 通知快照」记录：后台新增或重新编辑通知后快照变化，通知条会再次出现。
    useEffect(() => {
        setDismissed(fingerprint ? hasBannerDismissal(userId, fingerprint) : false);
    }, [fingerprint, userId]);

    const handleDismiss = () => {
        rememberBannerDismissal(userId, fingerprint);
        setDismissed(true);
        setHovered(false);
        setFocused(false);
    };

    if (!banners.length || dismissed) return null;
    const currentBanner = banners[currentIndex % banners.length];
    const currentGroup = bannerStylePresetMeta(currentBanner.stylePreset)?.group ?? "classic";

    return (
        <div
            ref={bannerRef}
            className="announcement-banner"
            data-preset={currentBanner.stylePreset}
            data-group={currentGroup}
            style={bannerAnnouncementBarStyle(currentBanner)}
            role="region"
            aria-label={t("account.layout.banner.region")}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocusCapture={() => setFocused(true)}
            onBlurCapture={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
            }}
        >
            <BannerAnnouncementArtwork preset={currentBanner.stylePreset} />
            {hasLink ? (
                <button key={currentBanner.id} type="button" className="banner-content banner-slide" onClick={handleClick}>
                    <BannerAnnouncementContent banner={currentBanner} now={now} />
                </button>
            ) : (
                <div key={currentBanner.id} className="banner-content banner-slide">
                    <BannerAnnouncementContent banner={currentBanner} now={now} />
                </div>
            )}
            <div className="banner-controls">
                {banners.length > 1 ? (
                    <>
                        <button className="banner-control banner-step" type="button" aria-label={t("account.layout.banner.previous")} onClick={() => setCurrentId(banners[(currentIndex - 1 + banners.length) % banners.length].id)}>
                            <ChevronLeft aria-hidden="true" />
                        </button>
                        <span className="banner-position" aria-live="off">
                            {(currentIndex % banners.length) + 1}/{banners.length}
                        </span>
                        <button className="banner-control banner-step" type="button" aria-label={t("account.layout.banner.next")} onClick={() => setCurrentId(banners[(currentIndex + 1) % banners.length].id)}>
                            <ChevronRight aria-hidden="true" />
                        </button>
                    </>
                ) : null}
                <button type="button" onClick={handleDismiss} aria-label={t("account.layout.banner.dismiss")} className="banner-control">
                    <X aria-hidden="true" />
                </button>
            </div>
        </div>
    );
}

function bannerFeedFingerprint(banners: BannerAnnouncement[]) {
    return banners
        .map((banner) => `${banner.id}:${banner.updatedAt}`)
        .sort()
        .join("|");
}

function bannerDismissalKey(userId?: string) {
    return `${BANNER_DISMISS_STORAGE_PREFIX}.${userId || "anonymous"}`;
}

function hasBannerDismissal(userId: string | undefined, fingerprint: string) {
    try {
        return localStorage.getItem(bannerDismissalKey(userId)) === fingerprint;
    } catch {
        return false;
    }
}

function rememberBannerDismissal(userId: string | undefined, fingerprint: string) {
    try {
        localStorage.setItem(bannerDismissalKey(userId), fingerprint);
    } catch {
        // 浏览器禁用存储时仍允许关闭，本次组件生命周期内不会重复出现。
    }
}
