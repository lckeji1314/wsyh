import type { Locale as AntdLocale } from "antd/es/locale";
import type { AppLocale } from "./locales";

const LOADERS = {
    "zh-CN": () => Promise.all([import("antd/locale/zh_CN"), import("dayjs/locale/zh-cn")]).then(([antd]) => ({ antd: antd.default, dayjs: "zh-cn" })),
    "en-US": () => import("antd/locale/en_US").then((antd) => ({ antd: antd.default, dayjs: "en" })),
    "fr-FR": () => Promise.all([import("antd/locale/fr_FR"), import("dayjs/locale/fr")]).then(([antd]) => ({ antd: antd.default, dayjs: "fr" })),
    "de-DE": () => Promise.all([import("antd/locale/de_DE"), import("dayjs/locale/de")]).then(([antd]) => ({ antd: antd.default, dayjs: "de" })),
    "ja-JP": () => Promise.all([import("antd/locale/ja_JP"), import("dayjs/locale/ja")]).then(([antd]) => ({ antd: antd.default, dayjs: "ja" })),
    "ko-KR": () => Promise.all([import("antd/locale/ko_KR"), import("dayjs/locale/ko")]).then(([antd]) => ({ antd: antd.default, dayjs: "ko" })),
} satisfies Record<AppLocale, () => Promise<UILocale>>;

export type UILocale = { antd: AntdLocale; dayjs: string };
const loaded = new Map<AppLocale, UILocale>();
const pending = new Map<AppLocale, Promise<UILocale>>();

export function getUILocale(locale: AppLocale): UILocale | undefined {
    return loaded.get(locale);
}

/** 入口与 Provider 共用同一个请求；失败后允许下次启动或切换重试。 */
export function loadUILocale(locale: AppLocale): Promise<UILocale> {
    let request = pending.get(locale);
    if (!request) {
        request = LOADERS[locale]()
            .then((value) => {
                loaded.set(locale, value);
                return value;
            })
            .catch((error: unknown) => {
                pending.delete(locale);
                throw error;
            });
        pending.set(locale, request);
    }
    return request;
}
