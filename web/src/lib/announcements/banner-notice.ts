/**
 * 首页常驻通知条的「通知类型」与「标题图标素材」模型。
 *
 * 通知类型只描述内容语义；视觉由样式模板与完整配色共同决定。
 * 图标素材是 emoji 字符：它就是普通文本，随 TitleRuns 的文本分段一起存储与渲染，
 * 因此可以插到标题任意位置、跟随分段样式、参与关键字检索，后端不需要单独字段或白名单。
 *
 * 本模块只放纯数据与纯函数，不 import 任何组件。
 */

import { bannerTitleContrastRatio } from "./banner-title";

export type BannerNoticeType = "notice" | "activity" | "update" | "warning";

/** 未指定类型时的兜底：平台公告。 */
export const BANNER_NOTICE_DEFAULT_TYPE: BannerNoticeType = "notice";

export const BANNER_NOTICE_TYPES: {
    key: BannerNoticeType;
    label: string;
    hint: string;
}[] = [
    { key: "notice", label: "公告", hint: "平台公告、规则与流程变更" },
    { key: "activity", label: "活动", hint: "运营活动、限时促销与福利" },
    { key: "update", label: "更新", hint: "版本发布、功能上新与改版" },
    { key: "warning", label: "警告", hint: "维护窗口、风险与服务异常" },
];

const BANNER_NOTICE_TYPE_KEYS = new Set<string>(BANNER_NOTICE_TYPES.map((item) => item.key));

/** 未知 / 空内容分类回落到公告，不影响视觉模板。 */
export function normalizeBannerNoticeType(value?: string | null): BannerNoticeType {
    const raw = (value || "").trim().toLowerCase();
    return BANNER_NOTICE_TYPE_KEYS.has(raw) ? (raw as BannerNoticeType) : BANNER_NOTICE_DEFAULT_TYPE;
}

export function bannerNoticeTypeMeta(value?: string | null) {
    const key = normalizeBannerNoticeType(value);
    return BANNER_NOTICE_TYPES.find((item) => item.key === key) as (typeof BANNER_NOTICE_TYPES)[number];
}

export function bannerNoticeTypeLabel(value?: string | null) {
    return bannerNoticeTypeMeta(value).label;
}

export function bannerNoticeTypeHint(value?: string | null) {
    return bannerNoticeTypeMeta(value).hint;
}

/** 合法类型键，供后端白名单与前端一致性测试使用。 */
export const BANNER_NOTICE_TYPE_VALUES = BANNER_NOTICE_TYPES.map((item) => item.key);

export type BannerStylePreset = "aurora" | "ocean" | "sunset" | "festival" | "graphite" | "fireworks" | "premiere" | "winter" | "blossom" | "obsidian";
export type BannerPalette = { background: string; gradient: string; foreground: string; accent: string };
export type BannerCountdownMode = "none" | "start" | "end";

export const BANNER_STYLE_DEFAULT_PRESET: BannerStylePreset = "graphite";
export const BANNER_STYLE_PRESETS: readonly { key: BannerStylePreset; label: string; palette: BannerPalette }[] = [
    { key: "aurora", label: "蓝青极光", palette: { background: "#092F35", gradient: "#123E4A", foreground: "#F1FDFF", accent: "#6EE7DB" } },
    { key: "ocean", label: "深海鎏金", palette: { background: "#0B1931", gradient: "#173651", foreground: "#F6F9FF", accent: "#E6C783" } },
    { key: "sunset", label: "暖金日落", palette: { background: "#40261D", gradient: "#613C26", foreground: "#FFF8EE", accent: "#FFD59A" } },
    { key: "festival", label: "节庆朱红", palette: { background: "#451B21", gradient: "#712A33", foreground: "#FFF6EF", accent: "#FFCF88" } },
    { key: "graphite", label: "极简石墨", palette: { background: "#1D222A", gradient: "#30363F", foreground: "#F7F9FC", accent: "#D7DEE8" } },
    { key: "fireworks", label: "夜紫烟花", palette: { background: "#241736", gradient: "#3B2355", foreground: "#FCF6FF", accent: "#F3D39A" } },
    { key: "premiere", label: "电影首映", palette: { background: "#30141D", gradient: "#4A2330", foreground: "#FFF5EC", accent: "#EBC49C" } },
    { key: "winter", label: "银蓝冬日", palette: { background: "#E7F1F8", gradient: "#D5E6F0", foreground: "#183D53", accent: "#2E6787" } },
    { key: "blossom", label: "奶油花笺", palette: { background: "#FBF5E8", gradient: "#F0E9D7", foreground: "#354735", accent: "#64734B" } },
    { key: "obsidian", label: "黑金礼遇", palette: { background: "#151511", gradient: "#2A261C", foreground: "#FFF7E6", accent: "#D7B872" } },
];

export function bannerStylePresetMeta(preset: BannerStylePreset) {
    return BANNER_STYLE_PRESETS.find((item) => item.key === preset)!;
}

export function resolveBannerPalette(banner: { stylePreset: BannerStylePreset; palette: BannerPalette | null }): BannerPalette {
    return banner.palette ?? bannerStylePresetMeta(banner.stylePreset).palette;
}

export function isBannerPalette(value: Partial<BannerPalette> | null | undefined): value is BannerPalette {
    return Boolean(value && [value.background, value.gradient, value.foreground, value.accent].every((color) => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)));
}

/** 正文必须在渐变的两个端点均可读；accent 用作按钮底色与装饰。 */
export function bannerPaletteContrast(palette: Partial<BannerPalette> | null | undefined): { foreground: number | null; valid: boolean } {
    if (!isBannerPalette(palette)) return { foreground: null, valid: false };
    const foreground = Math.min(bannerTitleContrastRatio(palette.foreground, palette.background)!, bannerTitleContrastRatio(palette.foreground, palette.gradient)!);
    return { foreground, valid: foreground >= 4.5 };
}

export function bannerAccentForeground(accent: string): "#000000" | "#FFFFFF" {
    return (bannerTitleContrastRatio("#000000", accent) ?? 0) >= (bannerTitleContrastRatio("#FFFFFF", accent) ?? 0) ? "#000000" : "#FFFFFF";
}

export function bannerCountdownParts(banner: { countdownMode: BannerCountdownMode; countdownAt: string | null }, now = Date.now()) {
    if (banner.countdownMode === "none" || !banner.countdownAt) return null;
    const target = Date.parse(banner.countdownAt);
    if (!Number.isFinite(target) || !Number.isFinite(now)) return null;
    const totalSeconds = Math.max(0, Math.ceil((target - now) / 1000));
    return {
        mode: banner.countdownMode,
        expired: target <= now,
        totalSeconds,
        days: Math.floor(totalSeconds / 86400),
        hours: Math.floor((totalSeconds % 86400) / 3600),
        minutes: Math.floor((totalSeconds % 3600) / 60),
        seconds: totalSeconds % 60,
    };
}

/**
 * 标题可插入的 emoji 图标素材，按用途分组。
 * 每项的 char 会作为普通文本插进标题（跟随光标处的字号 / 颜色样式），label 供搜索与 aria 标注。
 */
export const BANNER_NOTICE_EMOJI_GROUPS: { key: string; label: string; emoji: { char: string; label: string }[] }[] = [
    {
        key: "notice",
        label: "通知",
        emoji: [
            { char: "📢", label: "喇叭" },
            { char: "📣", label: "扩音" },
            { char: "🔔", label: "铃铛" },
            { char: "📮", label: "邮筒" },
            { char: "📌", label: "图钉" },
            { char: "📄", label: "文件" },
            { char: "📝", label: "备注" },
            { char: "📰", label: "快讯" },
            { char: "🗓️", label: "日历" },
            { char: "⏰", label: "闹钟" },
            { char: "🕐", label: "时钟" },
            { char: "🎯", label: "目标" },
        ],
    },
    {
        key: "celebrate",
        label: "庆祝",
        emoji: [
            { char: "🎉", label: "撒花" },
            { char: "🎊", label: "礼花" },
            { char: "🎈", label: "气球" },
            { char: "🎁", label: "礼物" },
            { char: "🎂", label: "蛋糕" },
            { char: "🥳", label: "狂欢" },
            { char: "🏆", label: "奖杯" },
            { char: "🥇", label: "金牌" },
            { char: "👑", label: "皇冠" },
            { char: "💎", label: "宝石" },
            { char: "✨", label: "闪光" },
            { char: "⭐", label: "星星" },
        ],
    },
    {
        key: "hot",
        label: "热门",
        emoji: [
            { char: "🔥", label: "热门" },
            { char: "🚀", label: "火箭" },
            { char: "⚡", label: "闪电" },
            { char: "💥", label: "爆炸" },
            { char: "🌟", label: "亮星" },
            { char: "💫", label: "星晕" },
            { char: "🌈", label: "彩虹" },
            { char: "☀️", label: "太阳" },
            { char: "🌙", label: "月亮" },
            { char: "❤️", label: "红心" },
            { char: "💯", label: "满分" },
            { char: "👍", label: "点赞" },
        ],
    },
    {
        key: "commerce",
        label: "商业",
        emoji: [
            { char: "💰", label: "钱袋" },
            { char: "💸", label: "飞钱" },
            { char: "💳", label: "银行卡" },
            { char: "🏦", label: "银行" },
            { char: "🛒", label: "购物车" },
            { char: "🛍️", label: "购物袋" },
            { char: "🏷️", label: "价签" },
            { char: "💼", label: "公文包" },
            { char: "📈", label: "上涨" },
            { char: "📉", label: "下跌" },
            { char: "🎫", label: "票券" },
            { char: "🎟️", label: "门票" },
        ],
    },
    {
        key: "status",
        label: "状态",
        emoji: [
            { char: "✅", label: "完成" },
            { char: "❌", label: "取消" },
            { char: "⚠️", label: "警告" },
            { char: "⛔", label: "禁止" },
            { char: "🚫", label: "禁用" },
            { char: "❓", label: "疑问" },
            { char: "❗", label: "感叹" },
            { char: "⏳", label: "等待" },
            { char: "🔄", label: "刷新" },
            { char: "🔧", label: "扳手" },
            { char: "🔒", label: "上锁" },
            { char: "🐞", label: "缺陷" },
        ],
    },
];

/** 扁平化的 emoji 清单，顺序与分组一致。 */
export const BANNER_NOTICE_EMOJIS = BANNER_NOTICE_EMOJI_GROUPS.flatMap((group) => group.emoji.map((item) => ({ ...item, group: group.key, groupLabel: group.label })));

/** 按关键字过滤（匹配中文名、分组名或字符本身），空关键字返回全量。 */
export function searchBannerNoticeEmojis(keyword: string) {
    const query = keyword.trim().toLowerCase();
    if (!query) return BANNER_NOTICE_EMOJIS;
    return BANNER_NOTICE_EMOJIS.filter((item) => item.char.includes(query) || item.label.includes(query) || item.groupLabel.includes(query));
}
