import { describe, expect, test } from "bun:test";
import { createInstance } from "i18next";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";

import { BannerAnnouncementContent } from "@/components/layout/banner-announcement-content";
import { zhCN } from "@/i18n/messages/areas/account/zh-CN";
import {
    BANNER_NOTICE_DEFAULT_TYPE,
    BANNER_NOTICE_EMOJI_GROUPS,
    BANNER_NOTICE_EMOJIS,
    BANNER_NOTICE_TYPE_VALUES,
    BANNER_NOTICE_TYPES,
    BANNER_STYLE_DEFAULT_PRESET,
    BANNER_STYLE_PRESET_GROUPS,
    BANNER_STYLE_PRESETS,
    bannerAccentForeground,
    bannerCountdownParts,
    bannerNoticeTypeLabel,
    bannerPaletteContrast,
    bannerStylePresetMeta,
    isBannerPalette,
    normalizeBannerNoticeType,
    recommendedBannerTitleColors,
    resolveBannerPalette,
    resolveWeeklyBannerSchedule,
    searchBannerNoticeEmojis,
    type BannerPalette,
} from "@/lib/announcements/banner-notice";
import { bannerTitleContrastRatio } from "@/lib/announcements/banner-title";

async function readSource(relativePath: string) {
    return Bun.file(new URL(relativePath, import.meta.url)).text();
}

/** 从 Go 的 `var X = map[string]struct{}{...}` 字面量里取出键集合。 */
function goMapKeys(source: string, variable: string) {
    const start = source.indexOf(`var ${variable} = map[string]struct{}{`);
    if (start < 0) throw new Error(`未找到 ${variable}`);
    const end = source.indexOf("\n}", start);
    if (end < 0) throw new Error(`${variable} 字面量未闭合`);
    const body = source.slice(start, end);
    return Array.from(body.matchAll(/"([a-z0-9-]+)"/g)).map((match) => match[1]);
}

describe("通知类型", () => {
    test("未知或空值回落到默认类型", () => {
        expect(normalizeBannerNoticeType(undefined)).toBe(BANNER_NOTICE_DEFAULT_TYPE);
        expect(normalizeBannerNoticeType("")).toBe(BANNER_NOTICE_DEFAULT_TYPE);
        expect(normalizeBannerNoticeType("rainbow")).toBe(BANNER_NOTICE_DEFAULT_TYPE);
        expect(normalizeBannerNoticeType(" ACTIVITY ")).toBe("activity");
    });

    test("每种内容分类都有中文名且不改变所选配色", () => {
        const preset = bannerStylePresetMeta("ocean");
        for (const type of BANNER_NOTICE_TYPES) {
            expect(bannerNoticeTypeLabel(type.key)).toBe(type.label);
            expect(type.label.trim()).not.toBe("");
            const banner = { noticeType: type.key, stylePreset: preset.key, palette: null };
            expect(resolveBannerPalette(banner)).toEqual(preset.palette);
        }
        expect(bannerNoticeTypeLabel("rainbow")).toBe(bannerNoticeTypeLabel(BANNER_NOTICE_DEFAULT_TYPE));
    });
});

describe("emoji 图标素材库", () => {
    test("字符唯一、非空，每个素材都有中文名", () => {
        const chars = BANNER_NOTICE_EMOJIS.map((item) => item.char);
        expect(new Set(chars).size).toBe(chars.length);
        expect(chars.length).toBeGreaterThanOrEqual(50);
        for (const item of BANNER_NOTICE_EMOJIS) {
            expect(item.char.trim().length).toBeGreaterThan(0);
            expect(item.label.trim().length).toBeGreaterThan(0);
            expect(item.groupLabel.trim().length).toBeGreaterThan(0);
        }
    });

    test("用户点名的素材必须在库内", () => {
        for (const char of ["💰", "🚀", "🔥", "📢"]) {
            expect(BANNER_NOTICE_EMOJIS.some((item) => item.char === char)).toBe(true);
        }
    });

    test("搜索同时匹配中文名、分组名与字符本身", () => {
        expect(searchBannerNoticeEmojis("火箭").map((item) => item.char)).toContain("🚀");
        expect(searchBannerNoticeEmojis("钱袋").map((item) => item.char)).toContain("💰");
        // 分组名搜索命中整组。
        const statusHits = searchBannerNoticeEmojis("状态");
        expect(statusHits.length).toBeGreaterThanOrEqual(BANNER_NOTICE_EMOJI_GROUPS.find((g) => g.key === "status")!.emoji.length);
        // 字符本身也能搜到（支持从别处粘贴检索）。
        expect(searchBannerNoticeEmojis("🔥").map((item) => item.char)).toContain("🔥");
        expect(searchBannerNoticeEmojis("  ").length).toBe(BANNER_NOTICE_EMOJIS.length);
        expect(searchBannerNoticeEmojis("不存在的素材")).toEqual([]);
    });

    test("emoji 是普通文本：标题纯文本拼接函数必须原样保留它", async () => {
        // 防止未来有人给 run.text 做字符过滤，把 emoji 丢掉。
        const { bannerTitlePlainText } = await import("@/lib/announcements/banner-title");
        const runs = [{ text: "🔥", fontSize: 20 }, { text: "限时", color: "#FFE58F" }, { text: "大促" }];
        expect(bannerTitlePlainText(runs as never)).toBe("🔥限时大促");
    });
});

describe("与后端白名单保持一致", () => {
    test("通知类型的后端白名单逐项等于前端注册表", async () => {
        const goSource = await readSource("../../backend/internal/app/announcement.go");
        expect(new Set(goMapKeys(goSource, "bannerNoticeTypes"))).toEqual(new Set(BANNER_NOTICE_TYPE_VALUES));
    });

    test("后端默认值常量与前端一致", async () => {
        const goSource = await readSource("../../backend/internal/app/announcement.go");
        expect(goSource).toContain(`bannerNoticeDefaultType = "${BANNER_NOTICE_DEFAULT_TYPE}"`);
    });

    test("样式模板的后端白名单逐项等于全部前端预设", async () => {
        const goSource = await readSource("../../backend/internal/app/announcement.go");
        expect(new Set(goMapKeys(goSource, "bannerStylePresets"))).toEqual(new Set(BANNER_STYLE_PRESETS.map((preset) => preset.key)));
    });

    test("后端不保存独立图标字段：emoji 必须内嵌在标题分段里", async () => {
        const [goModel, goApp, goRepo] = await Promise.all([readSource("../../backend/internal/model/models_project.go"), readSource("../../backend/internal/app/announcement.go"), readSource("../../backend/internal/repository/announcement.go")]);
        // 防止 icon 字段被加回来却没人维护白名单：图标的存储形态就是 TitleRuns 的文本。
        expect(goModel).not.toMatch(/\bIcon\s+string/);
        expect(goApp).not.toContain("normalizeBannerIcon");
        expect(goRepo).not.toContain('"icon"');
    });
});

describe("通知条样式与配色", () => {
    const palette: BannerPalette = { background: "#000000", gradient: "#222222", foreground: "#FFFFFF", accent: "#000000" };

    test("二十三种预设都有完整可读配色与分组，默认使用石墨", () => {
        expect(BANNER_STYLE_DEFAULT_PRESET).toBe("graphite");
        expect(BANNER_STYLE_PRESET_GROUPS.map((group) => group.key)).toEqual(["classic", "commerce", "holiday"]);
        expect(BANNER_STYLE_PRESETS.map((preset) => preset.key).sort()).toEqual([
            "aurora",
            "blossom",
            "carnival",
            "champagne",
            "coral",
            "cyber",
            "dragonboat",
            "emerald",
            "festival",
            "fireworks",
            "graphite",
            "lantern",
            "midautumn",
            "national",
            "nebula",
            "obsidian",
            "ocean",
            "premiere",
            "qixi",
            "sakura",
            "spring",
            "sunset",
            "winter",
        ]);
        const groupKeys = new Set(BANNER_STYLE_PRESET_GROUPS.map((group) => group.key));
        for (const preset of BANNER_STYLE_PRESETS) {
            expect(preset.label.trim()).not.toBe("");
            expect(groupKeys.has(preset.group)).toBe(true);
            expect(bannerStylePresetMeta(preset.key)).toEqual(preset);
            expect(isBannerPalette(preset.palette)).toBe(true);
            expect(bannerPaletteContrast(preset.palette).valid).toBe(true);
            expect(resolveBannerPalette({ stylePreset: preset.key, palette: null })).toEqual(preset.palette);
        }
    });

    test("完整自定义配色覆盖预设，不修改预设自身", () => {
        const preset = bannerStylePresetMeta("aurora");
        const original = { ...preset.palette };
        expect(resolveBannerPalette({ stylePreset: preset.key, palette })).toEqual(palette);
        expect(preset.palette).toEqual(original);
        expect(resolveBannerPalette({ stylePreset: preset.key, palette: null })).toEqual(original);
    });

    test("四个颜色必须完整且为不透明六位 HEX", () => {
        expect(isBannerPalette({ ...palette, foreground: "#ffffff" })).toBe(true);
        for (const value of [undefined, null, {}, { background: "#000000" }]) {
            expect(isBannerPalette(value)).toBe(false);
            expect(bannerPaletteContrast(value)).toEqual({ foreground: null, valid: false });
        }
        for (const field of ["background", "gradient", "foreground", "accent"] as const) {
            for (const color of [undefined, "", "#FFF", "#FFFF", "#FFFFFFFF", "rgb(255,255,255)", "transparent", "#FFFFFF;background:red"]) {
                const invalid = { ...palette, [field]: color };
                expect(isBannerPalette(invalid)).toBe(false);
                expect(bannerPaletteContrast(invalid)).toEqual({ foreground: null, valid: false });
            }
        }
    });

    test("正文取两个背景端点的最低对比度，强调色不承担正文角色", () => {
        expect(bannerPaletteContrast(palette)).toEqual({ foreground: bannerTitleContrastRatio("#FFFFFF", "#222222"), valid: true });
        for (const field of ["background", "gradient"] as const) {
            expect(bannerPaletteContrast({ ...palette, [field]: "#FFFFFF" })).toEqual({ foreground: 1, valid: false });
        }
        expect(bannerPaletteContrast({ ...palette, background: "#FFFFFF", gradient: "#EEEEEE", foreground: "#000000", accent: "#FFFFFF" }).valid).toBe(true);
        for (const accent of ["#000000", "#FFFFFF", "#777777", "#808080", ...BANNER_STYLE_PRESETS.map((preset) => preset.palette.accent)]) {
            expect(bannerTitleContrastRatio(bannerAccentForeground(accent), accent)).toBeGreaterThanOrEqual(4.5);
        }
        expect(bannerAccentForeground("#000000")).toBe("#FFFFFF");
        expect(bannerAccentForeground("#FFFFFF")).toBe("#000000");
    });
});

describe("通知条倒计时", () => {
    const target = "2026-12-02T00:00:00Z";
    const targetTime = Date.parse(target);

    test("关闭、缺失或无效时间不显示倒计时", () => {
        expect(bannerCountdownParts({ countdownMode: "none", countdownAt: target }, targetTime)).toBeNull();
        for (const countdownMode of ["start", "end"] as const) {
            for (const countdownAt of [null, "", "invalid"]) {
                expect(bannerCountdownParts({ countdownMode, countdownAt }, targetTime)).toBeNull();
            }
            expect(bannerCountdownParts({ countdownMode, countdownAt: target }, Number.NaN)).toBeNull();
            expect(bannerCountdownParts({ countdownMode, countdownAt: target }, Number.POSITIVE_INFINITY)).toBeNull();
        }
    });

    test("到点前的不足一秒仍计为一秒，到点及过期不产生负数", () => {
        for (const countdownMode of ["start", "end"] as const) {
            const banner = { countdownMode, countdownAt: target };
            expect(bannerCountdownParts(banner, targetTime - 1)).toEqual({ mode: countdownMode, expired: false, totalSeconds: 1, days: 0, hours: 0, minutes: 0, seconds: 1 });
            for (const now of [targetTime, targetTime + 1, targetTime + 86_400_000]) {
                expect(bannerCountdownParts(banner, now)).toEqual({ mode: countdownMode, expired: true, totalSeconds: 0, days: 0, hours: 0, minutes: 0, seconds: 0 });
            }
        }
    });

    test("跨天分解与时区换算一致，展示时间窗口不替代倒计时目标", () => {
        const now = targetTime - 93_784_000;
        const banner = { countdownMode: "start" as const, countdownAt: target, startsAt: "2020-01-01T00:00:00Z", endsAt: "2030-01-01T00:00:00Z" };
        const expected = { mode: "start", expired: false, totalSeconds: 93_784, days: 1, hours: 2, minutes: 3, seconds: 4 };
        expect(bannerCountdownParts(banner, now)).toEqual(expected);
        expect(bannerCountdownParts({ ...banner, countdownAt: "2026-12-02T08:00:00+08:00" }, now)).toEqual(expected);
    });

    test("双阶段 auto 模式在开始前显示距开始，开始后无缝切换为距结束", () => {
        const startAt = "2026-12-03T12:00:00Z";
        const endAt = "2026-12-04T12:00:00Z";
        const startMs = Date.parse(startAt);
        const endMs = Date.parse(endAt);
        const banner = { countdownMode: "auto" as const, countdownAt: startAt, endsAt: endAt };
        expect(bannerCountdownParts(banner, startMs - 3600_000)).toEqual({
            mode: "start",
            expired: false,
            totalSeconds: 3600,
            days: 0,
            hours: 1,
            minutes: 0,
            seconds: 0,
        });
        expect(bannerCountdownParts(banner, startMs)).toEqual({
            mode: "end",
            expired: false,
            totalSeconds: 86400,
            days: 1,
            hours: 0,
            minutes: 0,
            seconds: 0,
        });
        expect(bannerCountdownParts(banner, endMs)).toEqual({
            mode: "end",
            expired: true,
            totalSeconds: 0,
            days: 0,
            hours: 0,
            minutes: 0,
            seconds: 0,
        });
    });

    test("按周循环活动（每周四至周五连续）未到时显示距开始，开启后显示距结束", () => {
        const schedule = { weekdays: [4, 5], startMinute: 0, endMinute: 1440, warmupHours: 48, adjacentContinuous: true };
        // 2026-12-02 12:00 +08:00 是周三中午（距离周四 00:00 还有 12 小时）
        const wedNoon = Date.parse("2026-12-02T12:00:00+08:00");
        const thuNoon = Date.parse("2026-12-03T12:00:00+08:00");
        const monNoon = Date.parse("2026-11-30T12:00:00+08:00");

        expect(resolveWeeklyBannerSchedule(schedule, monNoon)?.visible).toBe(false);
        expect(bannerCountdownParts({ countdownMode: "weekly", countdownAt: null, schedule }, wedNoon)).toEqual({
            mode: "start",
            expired: false,
            totalSeconds: 12 * 3600,
            days: 0,
            hours: 12,
            minutes: 0,
            seconds: 0,
        });
        // 周四中午进入连续窗口，应倒计时至周五 24:00（剩余 36 小时 = 1天 12小时）
        expect(bannerCountdownParts({ countdownMode: "weekly", countdownAt: null, schedule }, thuNoon)).toEqual({
            mode: "end",
            expired: false,
            totalSeconds: 36 * 3600,
            days: 1,
            hours: 12,
            minutes: 0,
            seconds: 0,
        });
    });

    test("根据模板底色生成的推荐文字配色全部满足双端点 ≥ 4.5:1 对比度", () => {
        for (const preset of BANNER_STYLE_PRESETS) {
            const swatches = recommendedBannerTitleColors({ stylePreset: preset.key, palette: null });
            expect(swatches.length).toBeGreaterThanOrEqual(4);
            for (const swatch of swatches) {
                expect(bannerTitleContrastRatio(swatch.color, preset.palette.background)).toBeGreaterThanOrEqual(4.5);
                expect(bannerTitleContrastRatio(swatch.color, preset.palette.gradient)).toBeGreaterThanOrEqual(4.5);
            }
        }
    });
});

describe("前台与后台共用的通知内容", () => {
    const locale = createInstance();
    void locale.init({ lng: "zh-CN", resources: { "zh-CN": { translation: { account: zhCN } } }, initAsync: false, interpolation: { escapeValue: false } });
    const banner: ComponentProps<typeof BannerAnnouncementContent>["banner"] = {
        title: "限时创作福利",
        stylePreset: "festival",
        titleRuns: [{ text: "限时创作福利" }],
        labelText: "限时活动",
        link: "/wallet",
        ctaLabel: "立即查看",
        countdownMode: "end",
        countdownAt: "2026-12-02T00:00:00Z",
    };
    const targetTime = Date.parse(banner.countdownAt!);
    const render = (input: typeof banner, now = targetTime - 1000) => renderToStaticMarkup(createElement(I18nextProvider, { i18n: locale }, createElement(BannerAnnouncementContent, { banner: input, now })));

    test("倒计时排在标签、标题与行动入口前面", () => {
        const markup = render(banner);
        const positions = ["banner-countdown", "banner-label", "banner-title", "banner-action"].map((className) => markup.indexOf(`class="${className}"`));
        for (const position of positions) expect(position).toBeGreaterThanOrEqual(0);
        for (let index = 1; index < positions.length; index++) expect(positions[index]!).toBeGreaterThan(positions[index - 1]!);
        expect(markup).toContain('role="timer"');
        for (const text of ["距结束", banner.labelText, banner.title, banner.ctaLabel]) expect(markup).toContain(text);
    });

    test("开始与结束到点显示各自状态并停止显示数字", () => {
        for (const [countdownMode, expected, other] of [
            ["start", "已开始", "已结束"],
            ["end", "已结束", "已开始"],
        ] as const) {
            const markup = render({ ...banner, countdownMode }, targetTime);
            expect(markup).toContain(expected);
            expect(markup).not.toContain(other);
            expect(markup).not.toContain('class="banner-countdown-digits"');
            expect(markup).toContain(banner.title);
        }
    });

    test("没有链接时不渲染行动入口，关闭倒计时后保留标题", () => {
        const markup = render({ ...banner, link: "", countdownMode: "none", countdownAt: null });
        expect(markup).not.toContain('class="banner-action"');
        expect(markup).not.toContain(banner.ctaLabel);
        expect(markup).not.toContain('role="timer"');
        expect(markup).toContain(banner.title);
    });
});
