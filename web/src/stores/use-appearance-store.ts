import { create } from "zustand";
import { DEFAULT_CANVAS_APPEARANCE, normalizeCanvasAppearance } from "@/lib/canvas/agent-appearance";
import { DEFAULT_UPDATE_ANNOUNCEMENT, normalizeUpdateAnnouncement } from "@/lib/update-announcement";

import type { PublicAppearance } from "@/services/api/appearance";
import { composeDocumentTitle } from "@/lib/document-title";
import { isGuestWorkspacePath } from "@/lib/guest-workspace";
import { useDocumentTitleStore } from "@/stores/use-document-title-store";

const DEFAULT_BRAND_NAME = "万世映画";
const DEFAULT_LOGO_URL = "/logo.webp";
const DEFAULT_DARK_LOGO_URL = "/logo-dark.webp";

export const DEFAULT_PUBLIC_APPEARANCE: PublicAppearance = {
    updates: DEFAULT_UPDATE_ANNOUNCEMENT,
    canvas: DEFAULT_CANVAS_APPEARANCE,
    schemaVersion: 13,
    brandName: DEFAULT_BRAND_NAME,
    brandSlug: "wsyh",
    authHeroTitle: "让一个故事，\n从文字走向银幕。",
    authHeroDescription: "",
    logoUrl: DEFAULT_LOGO_URL,
    darkLogoUrl: DEFAULT_DARK_LOGO_URL,
    logoFrameEnabled: true,
    authVideoUrl: "https://boss-shjd.biliapi.net/updream/aniforge/video/video_bbcb00bd-650d-4249-9346-5cd21fd2484c_m1hc-u0-1pu13x-3v1s.mp4",
    authVideoPosterUrl: "https://i0.hdslb.com/bfs/aitool/aniforge/image/02933f26-5f1b-49ff-a811-b7f95ee5e5b8_m1hc-u0-sau.jpg",
    authVideoAutoplay: true,
    seoTitle: DEFAULT_BRAND_NAME,
    seoDescription: `${DEFAULT_BRAND_NAME}，面向 AI 影视与短剧创作的工作台。`,
    seoKeywords: "",
    footerCopyright: `© ${new Date().getFullYear()} ${DEFAULT_BRAND_NAME}. All rights reserved.`,
    icpFilingEnabled: false,
    icpFilingNumber: "",
    redeemPurchaseUrl: "",
    logoConfigured: false,
    darkLogoConfigured: false,
    authVideoConfigured: false,
    authVideoPosterConfigured: false,
    configured: false,
    revision: "builtin",
};

type AppearanceStore = {
    appearance: PublicAppearance;
    resolved: boolean;
    setAppearance: (appearance: PublicAppearance) => void;
};

// 首次请求仍在进行或不可用时，保留服务器返回的站名、图标和 SEO 配置。
function initialAppearance(): PublicAppearance {
    if (typeof document === "undefined") return DEFAULT_PUBLIC_APPEARANCE;
    const brandName = document.querySelector<HTMLMetaElement>('meta[property="og:site_name"][data-public-home]')?.content;
    if (!brandName) return DEFAULT_PUBLIC_APPEARANCE;
    const icon = document
        .querySelector<HTMLLinkElement>('link[rel~="icon"]')
        ?.getAttribute("href")
        ?.match(/^\/brand-icon\?v=([a-z0-9-]+)$/i);
    return {
        ...DEFAULT_PUBLIC_APPEARANCE,
        brandName,
        logoUrl: icon?.[0] ?? DEFAULT_LOGO_URL,
        darkLogoUrl: icon?.[0] ?? DEFAULT_DARK_LOGO_URL,
        logoConfigured: Boolean(icon),
        revision: icon?.[1] ?? DEFAULT_PUBLIC_APPEARANCE.revision,
        seoTitle: document.title || brandName,
        seoDescription: document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content ?? "",
        seoKeywords: document.querySelector<HTMLMetaElement>('meta[name="keywords"]')?.content ?? "",
    };
}

export const useAppearanceStore = create<AppearanceStore>((set) => ({
    appearance: initialAppearance(),
    resolved: false,
    setAppearance: (appearance) => set({ appearance, resolved: true }),
}));

/** 标签页标题 =（后台提醒）+ 页面名称 + 品牌；没有页面名称时用 SEO 标题。 */
function documentTitleFor(appearance: PublicAppearance) {
    const { pageTitle, attentionCount, attentionLabel } = useDocumentTitleStore.getState();
    return composeDocumentTitle({ pageTitle, brandName: appearance.brandName, seoTitle: appearance.seoTitle, attentionCount, attentionLabel });
}

// 页面名称或后台提醒变化时只改标题；外观解析前使用默认 SEO 标题。
useDocumentTitleStore.subscribe(() => {
    if (typeof document === "undefined" || !useAppearanceStore.getState().resolved) return;
    document.title = documentTitleFor(useAppearanceStore.getState().appearance);
});

export function normalizePublicAppearance(value?: Partial<PublicAppearance> | null): PublicAppearance {
    const brandName = String(value?.brandName || "").trim();
    const brandSlug = normalizeBrandSlug(value?.brandSlug);
    const authHeroTitle = normalizeAppearanceCopy(value?.authHeroTitle, DEFAULT_PUBLIC_APPEARANCE.authHeroTitle);
    const authHeroDescription = normalizeAppearanceCopy(value?.authHeroDescription, DEFAULT_PUBLIC_APPEARANCE.authHeroDescription, true);
    const customVideo = Boolean(value?.authVideoConfigured);
    const explicitLogoUrl = safeAppearanceURL(value?.logoUrl, "");
    const explicitDarkLogoUrl = safeAppearanceURL(value?.darkLogoUrl, "");
    const logoUrl = explicitLogoUrl || explicitDarkLogoUrl || DEFAULT_PUBLIC_APPEARANCE.logoUrl;
    const darkLogoUrl = explicitDarkLogoUrl || explicitLogoUrl || DEFAULT_PUBLIC_APPEARANCE.darkLogoUrl;
    const resolvedBrandName = brandName || DEFAULT_PUBLIC_APPEARANCE.brandName;
    const seoTitle = normalizeAppearanceCopy(value?.seoTitle, resolvedBrandName);
    const seoDescription = normalizeAppearanceCopy(value?.seoDescription, `${resolvedBrandName}，面向 AI 影视与短剧创作的工作台。`, true);
    const seoKeywords = normalizeAppearanceCopy(value?.seoKeywords, "", true);
    const footerCopyright = normalizeAppearanceCopy(value?.footerCopyright, `© ${new Date().getFullYear()} ${resolvedBrandName}. All rights reserved.`);
    const icpFilingNumber = normalizeAppearanceCopy(value?.icpFilingNumber, "", true);
    const redeemPurchaseUrl = typeof value?.redeemPurchaseUrl === "string" ? safeAppearanceURL(value.redeemPurchaseUrl, "") : "";
    return {
        schemaVersion: DEFAULT_PUBLIC_APPEARANCE.schemaVersion,
        updates: normalizeUpdateAnnouncement(value?.updates),
        canvas: normalizeCanvasAppearance(value?.canvas),
        brandName: resolvedBrandName,
        brandSlug,
        authHeroTitle,
        authHeroDescription,
        logoUrl,
        darkLogoUrl,
        logoFrameEnabled: value?.logoFrameEnabled !== false,
        authVideoUrl: safeAppearanceURL(value?.authVideoUrl, DEFAULT_PUBLIC_APPEARANCE.authVideoUrl),
        authVideoPosterUrl: safeAppearanceURL(value?.authVideoPosterUrl, customVideo ? "" : DEFAULT_PUBLIC_APPEARANCE.authVideoPosterUrl),
        authVideoAutoplay: value?.authVideoAutoplay !== false,
        seoTitle,
        seoDescription,
        seoKeywords,
        footerCopyright,
        icpFilingEnabled: Boolean(value?.icpFilingEnabled && icpFilingNumber),
        icpFilingNumber,
        redeemPurchaseUrl,
        logoConfigured: Boolean(value?.logoConfigured),
        darkLogoConfigured: Boolean(value?.darkLogoConfigured),
        authVideoConfigured: customVideo,
        authVideoPosterConfigured: Boolean(value?.authVideoPosterConfigured),
        configured: Boolean(value?.configured),
        revision: String(value?.revision || DEFAULT_PUBLIC_APPEARANCE.revision),
        updatedAt: value?.updatedAt,
    };
}

function normalizeAppearanceCopy(value: unknown, fallback: string, allowEmpty = false) {
    if (typeof value !== "string") return fallback;
    const normalized = value.replace(/\r\n?/g, "\n").trim();
    return normalized || (allowEmpty ? "" : fallback);
}

export function commitPublicAppearance(value?: Partial<PublicAppearance> | null) {
    const appearance = normalizePublicAppearance(value);
    useAppearanceStore.getState().setAppearance(appearance);
    applyAppearanceMetadata(appearance);
    return appearance;
}

export function applyAppearanceMetadata(appearance: PublicAppearance, targetDocument: Document | undefined = typeof document === "undefined" ? undefined : document) {
    if (!targetDocument) return;
    targetDocument.title = documentTitleFor(appearance);
    setMeta(targetDocument, "name", "description", appearance.seoDescription);
    setMeta(targetDocument, "name", "keywords", appearance.seoKeywords);
    setMeta(targetDocument, "property", "og:title", appearance.seoTitle || appearance.brandName);
    setMeta(targetDocument, "property", "og:description", appearance.seoDescription);
    setMeta(targetDocument, "property", "og:site_name", appearance.brandName);
    setMeta(targetDocument, "property", "og:type", "website");
    const location = targetDocument.defaultView?.location;
    const shareImage = appearance.logoConfigured && location && (location.protocol === "http:" || location.protocol === "https:") ? `${location.origin}/brand-icon?v=${encodeURIComponent(appearance.revision)}` : "";
    setMeta(targetDocument, "property", "og:image", shareImage);
    setMeta(targetDocument, "name", "twitter:image", shareImage);
    setMeta(targetDocument, "name", "twitter:card", shareImage ? "summary_large_image" : "summary");
    setMeta(targetDocument, "name", "twitter:title", appearance.seoTitle || appearance.brandName);
    setMeta(targetDocument, "name", "twitter:description", appearance.seoDescription);
    const mode = targetDocument.documentElement.classList.contains("dark") ? "dark" : "light";
    setMeta(targetDocument, "name", "theme-color", mode === "dark" ? "#0a0a0a" : "#ffffff");
    const iconMode = browserIconTheme(targetDocument);
    for (const rel of ["icon", "apple-touch-icon"]) {
        const icons = Array.from(targetDocument.querySelectorAll<HTMLLinkElement>(`link[rel~="${rel}"]`));
        if (!icons.length) {
            const link = targetDocument.createElement("link");
            link.rel = rel;
            icons.push(targetDocument.head.appendChild(link));
        }
        // 所有候选图标都要切换，防止浏览器仍按旧的媒体查询、类型或尺寸选用内置图标。
        for (const favicon of icons) {
            favicon.href = appearanceLogoURL(appearance, iconMode);
            favicon.removeAttribute("media");
            favicon.removeAttribute("type");
            favicon.removeAttribute("sizes");
        }
    }

    applyPageCanonical(targetDocument);
}

export function applyPageCanonical(targetDocument: Document) {
    const location = targetDocument.defaultView?.location;
    if (location && (location.protocol === "http:" || location.protocol === "https:")) {
        let canonical = targetDocument.querySelector<HTMLLinkElement>('link[rel="canonical"]');
        if (!canonical) {
            canonical = targetDocument.createElement("link");
            canonical.rel = "canonical";
            targetDocument.head.appendChild(canonical);
        }
        canonical.href = `${location.origin}${isGuestWorkspacePath(location.pathname) || location.pathname === "/index.html" ? "/" : location.pathname}`;
    }
}

function setMeta(targetDocument: Document, attribute: "name" | "property", key: string, content: string) {
    let element = targetDocument.querySelector<HTMLMetaElement>(`meta[${attribute}="${key}"]`);
    if (!content) {
        element?.remove();
        return;
    }
    if (!element) {
        element = targetDocument.createElement("meta");
        element.setAttribute(attribute, key);
        targetDocument.head.appendChild(element);
    }
    element.content = content;
}

export function browserIconTheme(targetDocument: Document | undefined = typeof document === "undefined" ? undefined : document): "light" | "dark" {
    const view = targetDocument?.defaultView ?? (typeof window === "undefined" ? undefined : window);
    if (typeof view?.matchMedia === "function") {
        return view.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    return targetDocument?.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function appearanceLogoURL(appearance: PublicAppearance, theme: "light" | "dark") {
    return theme === "dark" ? appearance.darkLogoUrl || appearance.logoUrl : appearance.logoUrl || appearance.darkLogoUrl;
}

export function brandStudioLabel(appearance: Pick<PublicAppearance, "brandName" | "brandSlug">) {
    if (appearance.brandName === DEFAULT_BRAND_NAME && appearance.brandSlug === DEFAULT_PUBLIC_APPEARANCE.brandSlug) return appearance.brandName;
    return appearance.brandSlug.replace(/-+/g, " ").toLocaleUpperCase();
}

function normalizeBrandSlug(value: unknown) {
    const candidate = String(value || "")
        .trim()
        .toLocaleLowerCase();
    return /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(candidate) ? candidate : DEFAULT_PUBLIC_APPEARANCE.brandSlug;
}

function safeAppearanceURL(value: unknown, fallback: string) {
    const candidate = String(value || "").trim();
    if (!candidate) return fallback;
    if (candidate.startsWith("/") && !candidate.startsWith("//")) return candidate;
    try {
        const parsed = new URL(candidate);
        if (parsed.protocol === "https:") return parsed.toString();
    } catch {
        // Invalid or unsafe asset locations fall back to the bundled appearance.
    }
    return fallback;
}
