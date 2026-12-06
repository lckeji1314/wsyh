import i18next, { type BackendModule } from "i18next";
import { initReactI18next } from "react-i18next";

import { useLocaleStore } from "@/stores/use-locale-store";
import { DEFAULT_LOCALE, isAppLocale, SUPPORTED_LOCALES, type AppLocale } from "./locales";
import { personalAppearanceMessages } from "./personal-appearance-messages";
import { personalAvatarMessages } from "./personal-avatar-messages";
import { membershipMessages } from "./membership-messages";

const CATALOG_LOADERS = {
    "zh-CN": () => import("./catalogs/zh-CN"),
    "en-US": () => import("./catalogs/en-US"),
    "fr-FR": () => import("./catalogs/fr-FR"),
    "de-DE": () => import("./catalogs/de-DE"),
    "ja-JP": () => import("./catalogs/ja-JP"),
    "ko-KR": () => import("./catalogs/ko-KR"),
} satisfies Record<AppLocale, () => Promise<{ default: object }>>;

const catalogBackend: BackendModule = {
    type: "backend",
    init() {},
    read(language, _namespace, callback) {
        if (!isAppLocale(language)) {
            callback(new Error(`Unsupported interface language: ${language}`), false);
            return;
        }
        void CATALOG_LOADERS[language]().then(
            ({ default: catalog }) => callback(null, { ...catalog, personalAppearance: personalAppearanceMessages[language], personalAvatar: personalAvatarMessages[language], membership: membershipMessages[language] }),
            (error: unknown) => callback(error instanceof Error ? error : new Error("Failed to load interface language"), false),
        );
    },
};

/**
 * 应用唯一的 i18next 实例。语言来自 useLocaleStore（本设备偏好，首次按浏览器语言），
 * 只加载当前语言与简体中文兜底；应用入口等待初始化后，才执行含同步文案的业务模块。
 */
export const i18n = i18next.createInstance();

export const i18nReady = new Promise<void>((resolve, reject) => {
    void i18n
        .use(initReactI18next)
        .use(catalogBackend)
        .init(
            {
                lng: useLocaleStore.getState().locale,
                fallbackLng: DEFAULT_LOCALE,
                supportedLngs: SUPPORTED_LOCALES.map(({ code }) => code),
                load: "currentOnly",
                initAsync: false,
                returnNull: false,
                interpolation: { escapeValue: false },
            },
            (error: unknown) => {
                if (error) reject(Array.isArray(error) ? error[0] : error);
                else resolve();
            },
        );
});

useLocaleStore.subscribe((state, previous) => {
    if (state.locale !== previous.locale) void i18n.changeLanguage(state.locale).catch((error: unknown) => console.error("Interface language change failed", error));
});

/** 当前界面语言；用于 Intl 日期与数字格式化。 */
export function currentLocale(): AppLocale {
    return useLocaleStore.getState().locale;
}

/** 非组件代码（服务层、工具函数）使用的翻译函数。 */
export function translate(key: string, options?: Record<string, unknown>): string {
    return i18n.t(key, options) as string;
}

/**
 * 用户切换界面语言：保存偏好后整页刷新。部分文案在模块加载或缓存数据里生成，
 * 只靠组件重渲染会出现新旧语言混排；刷新保证整页使用同一种语言。
 */
export function switchLocale(next: AppLocale) {
    if (next === currentLocale()) return;
    useLocaleStore.getState().setLocale(next);
    if (typeof window !== "undefined") window.location.reload();
}
