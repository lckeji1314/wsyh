import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { i18n } from "@/i18n";
import { AREA_CATALOGS } from "@/i18n/areas";
import { detectBrowserLocale, matchAppLocale, SUPPORTED_LOCALES } from "@/i18n/locales";
import { deDE } from "@/i18n/messages/de-DE";
import { enUS } from "@/i18n/messages/en-US";
import { frFR } from "@/i18n/messages/fr-FR";
import { jaJP } from "@/i18n/messages/ja-JP";
import { koKR } from "@/i18n/messages/ko-KR";
import { zhCN } from "@/i18n/messages/zh-CN";
import { getUILocale, loadUILocale } from "@/i18n/ui-locale";
import { formatRelativeTime } from "@/lib/relative-time";
import { localizedApiErrorMessage } from "@/services/api/error-codes";
import { useLocaleStore } from "@/stores/use-locale-store";

function flatten(value: unknown, prefix = ""): Record<string, string> {
    if (typeof value === "string") return { [prefix]: value };
    return Object.entries(value as Record<string, unknown>).reduce<Record<string, string>>((result, [key, child]) => ({ ...result, ...flatten(child, prefix ? `${prefix}.${key}` : key) }), {});
}

const placeholders = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();

afterEach(async () => {
    useLocaleStore.getState().setLocale("zh-CN");
    await i18n.changeLanguage("zh-CN");
});

describe("i18n catalogs", () => {
    const source = flatten(zhCN);
    const catalogs = { "en-US": enUS, "fr-FR": frFR, "de-DE": deDE, "ja-JP": jaJP, "ko-KR": koKR };

    test("cold startup only registers the selected language and Chinese fallback", () => {
        for (const locale of ["zh-CN", "en-US"]) {
            const script = `
                const { useLocaleStore } = await import("./src/stores/use-locale-store.ts");
                useLocaleStore.setState({ locale: ${JSON.stringify(locale)} });
                const { i18n, i18nReady } = await import("./src/i18n/index.ts");
                await i18nReady;
                console.log(JSON.stringify(Object.keys(i18n.store.data).sort()));
            `;
            const result = Bun.spawnSync([process.execPath, "--eval", script], { cwd: resolve(import.meta.dir, ".."), timeout: 5000 });
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            expect(JSON.parse(result.stdout.toString())).toEqual(locale === "zh-CN" ? ["zh-CN"] : ["en-US", "zh-CN"]);
        }
    });

    test("every locale is registered and has the same keys and placeholders as zh-CN", () => {
        expect(SUPPORTED_LOCALES.map((locale) => locale.code).sort()).toEqual(["de-DE", "en-US", "fr-FR", "ja-JP", "ko-KR", "zh-CN"]);
        for (const [code, catalog] of Object.entries(catalogs)) {
            const flat = flatten(catalog);
            expect(Object.keys(flat).sort(), code).toEqual(Object.keys(source).sort());
            for (const [key, text] of Object.entries(flat)) {
                expect(text.trim().length, `${code} ${key}`).toBeGreaterThan(0);
                expect(placeholders(text), `${code} ${key}`).toEqual(placeholders(source[key]));
            }
        }
    });

    test("every page-area catalog matches its zh-CN keys and placeholders in all locales", () => {
        for (const [area, catalog] of Object.entries(AREA_CATALOGS)) {
            const areaSource = flatten(catalog["zh-CN"]);
            for (const { code } of SUPPORTED_LOCALES) {
                const flat = flatten(catalog[code]);
                expect(Object.keys(flat).sort(), `${area} ${code}`).toEqual(Object.keys(areaSource).sort());
                for (const [key, text] of Object.entries(flat)) {
                    expect(text.trim().length, `${area} ${code} ${key}`).toBeGreaterThan(0);
                    expect(placeholders(text), `${area} ${code} ${key}`).toEqual(placeholders(areaSource[key]));
                }
            }
        }
    });

    test("page-area namespaces do not collide with core namespaces", () => {
        for (const area of Object.keys(AREA_CATALOGS)) expect(Object.keys(zhCN)).not.toContain(area);
    });

    test("browser languages map to supported locales", () => {
        expect(matchAppLocale("en")).toBe("en-US");
        expect(matchAppLocale("ja-jp")).toBe("ja-JP");
        expect(matchAppLocale("zh-TW")).toBe("zh-CN");
        expect(matchAppLocale("es-ES")).toBeUndefined();
        expect(detectBrowserLocale(["es-ES", "de-AT"])).toBe("de-DE");
        expect(detectBrowserLocale(["pt-BR"])).toBe("zh-CN");
        expect(detectBrowserLocale(undefined)).toBe("zh-CN");
    });

    test("switching locale loads that catalog and rejects unsupported values", async () => {
        const before = Object.keys(i18n.store.data);
        useLocaleStore.getState().setLocale("ko-KR");
        await i18n.changeLanguage("ko-KR");
        expect(i18n.language).toBe("ko-KR");
        expect(i18n.t("nav.tools.canvas")).toBe("캔버스");
        expect(Object.keys(i18n.store.data).sort()).toEqual([...new Set([...before, "ko-KR"])].sort());
        expect(i18n.hasResourceBundle("zh-CN", "translation")).toBe(true);
        useLocaleStore.getState().setLocale("xx-XX" as never);
        expect(useLocaleStore.getState().locale).toBe("ko-KR");
    });

    test("every lazy catalog contains the same core and page-area translations", async () => {
        for (const { code } of SUPPORTED_LOCALES) {
            await i18n.changeLanguage(code);
            expect(i18n.t("common.cancel")).toBe(code === "zh-CN" ? zhCN.common.cancel : catalogs[code].common.cancel);
            for (const [area, catalog] of Object.entries(AREA_CATALOGS)) {
                expect(i18n.getResource(code, "translation", area)).toEqual(catalog[code]);
            }
        }
    });

    test("missing localized keys still fall back to Chinese", async () => {
        await i18n.changeLanguage("en-US");
        const translatedCancel = i18n.getResource("en-US", "translation", "common.cancel");
        try {
            i18n.addResource("en-US", "translation", "common.cancel", undefined);
            expect(i18n.t("common.cancel")).toBe(zhCN.common.cancel);
        } finally {
            i18n.addResource("en-US", "translation", "common.cancel", translatedCancel);
        }
    });

    test("UI locale requests are shared and only populate the requested language", async () => {
        const before = new Map(SUPPORTED_LOCALES.map(({ code }) => [code, getUILocale(code)]));
        const request = loadUILocale("fr-FR");
        expect(loadUILocale("fr-FR")).toBe(request);
        const locale = await request;
        expect(locale.antd.locale).toBe("fr");
        expect(locale.dayjs).toBe("fr");
        expect(getUILocale("fr-FR")).toBe(locale);
        for (const { code } of SUPPORTED_LOCALES) {
            if (code !== "fr-FR") expect(getUILocale(code)).toBe(before.get(code));
        }
    });
});

describe("localized API errors", () => {
    test("Chinese keeps the backend message; other locales translate well-defined reasons only", async () => {
        expect(localizedApiErrorMessage("rate_limited", "操作太频繁")).toBe("操作太频繁");
        useLocaleStore.getState().setLocale("en-US");
        await i18n.changeLanguage("en-US");
        expect(localizedApiErrorMessage("rate_limited", "操作太频繁")).toBe("Too many requests. Try again later.");
        expect(localizedApiErrorMessage("invalid_argument", "名称不能为空")).toBe("名称不能为空");
        expect(localizedApiErrorMessage(undefined, "原文")).toBe("原文");
    });

    test("relative time follows the interface language", async () => {
        const now = Date.parse("2026-11-04T12:00:00Z");
        expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5 分钟前");
        useLocaleStore.getState().setLocale("en-US");
        await i18n.changeLanguage("en-US");
        expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5 min ago");
        expect(formatRelativeTime(undefined, now)).toBe("Unknown time");
    });
});
