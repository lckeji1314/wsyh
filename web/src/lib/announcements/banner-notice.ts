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

export type BannerStylePreset =
    | "aurora"
    | "ocean"
    | "sunset"
    | "festival"
    | "graphite"
    | "fireworks"
    | "premiere"
    | "winter"
    | "blossom"
    | "obsidian"
    | "nebula"
    | "cyber"
    | "champagne"
    | "emerald"
    | "coral"
    | "spring"
    | "lantern"
    | "sakura"
    | "dragonboat"
    | "qixi"
    | "midautumn"
    | "national"
    | "carnival";
export type BannerStylePresetGroup = "classic" | "commerce" | "holiday";
export type BannerPalette = { background: string; gradient: string; foreground: string; accent: string };
export type BannerCountdownMode = "none" | "start" | "end" | "auto" | "weekly";

export type BannerRecurringSchedule = {
    /** 1=周一 ... 7=周日 */
    weekdays: number[];
    /** 0..1439（从 00:00 起的分钟数） */
    startMinute: number;
    /** 1..1440（1440 表示当日 24:00） */
    endMinute: number;
    /** 活动前预热展示时长（小时）：0=活动外隐藏，168=全周常驻显示「距开始」 */
    warmupHours: number;
    /** 全天活动且勾选相邻星期（如周四、周五）时，合并为一段连续活动窗口 */
    adjacentContinuous: boolean;
};

export const BANNER_WEEKDAY_OPTIONS: readonly { value: number; label: string; shortLabel: string }[] = [
    { value: 1, label: "每周一", shortLabel: "周一" },
    { value: 2, label: "每周二", shortLabel: "周二" },
    { value: 3, label: "每周三", shortLabel: "周三" },
    { value: 4, label: "每周四", shortLabel: "周四" },
    { value: 5, label: "每周五", shortLabel: "周五" },
    { value: 6, label: "每周六", shortLabel: "周六" },
    { value: 7, label: "每周日", shortLabel: "周日" },
];

export const BANNER_QUICK_LINKS: readonly { key: string; label: string; link: string; defaultCta: string; hint: string }[] = [
    { key: "topup-credits", label: "打开积分充值", link: "/wallet?tab=topup&category=credits", defaultCta: "立即充值", hint: "点击直接弹出积分充值窗口" },
    { key: "topup-storage", label: "打开存储扩容", link: "/wallet?tab=topup&category=storage", defaultCta: "扩容空间", hint: "点击直接弹出存储空间套餐窗口" },
    { key: "daily-checkin", label: "立即签到领积分", link: "/wallet?action=checkin", defaultCta: "立即签到", hint: "点击直接领取今日签到积分（已签则打开积分明细）" },
    { key: "redeem", label: "兑换码中心", link: "/wallet?tab=redeem", defaultCta: "去兑换", hint: "点击直接弹出兑换码窗口" },
];

export const BANNER_STYLE_PRESET_GROUPS: readonly { key: BannerStylePresetGroup; label: string }[] = [
    { key: "classic", label: "常规与科技" },
    { key: "commerce", label: "尊享与大促" },
    { key: "holiday", label: "全年佳节限定" },
];

export const BANNER_STYLE_DEFAULT_PRESET: BannerStylePreset = "graphite";
export const BANNER_STYLE_PRESETS: readonly { key: BannerStylePreset; group: BannerStylePresetGroup; label: string; palette: BannerPalette }[] = [
    { key: "graphite", group: "classic", label: "极简石墨", palette: { background: "#1D222A", gradient: "#30363F", foreground: "#F7F9FC", accent: "#D7DEE8" } },
    { key: "aurora", group: "classic", label: "蓝青极光", palette: { background: "#092F35", gradient: "#123E4A", foreground: "#F1FDFF", accent: "#6EE7DB" } },
    { key: "ocean", group: "classic", label: "深海鎏金", palette: { background: "#0B1931", gradient: "#173651", foreground: "#F6F9FF", accent: "#E6C783" } },
    { key: "nebula", group: "classic", label: "星云幻彩", palette: { background: "#16113A", gradient: "#2C1B58", foreground: "#F8F7FF", accent: "#7CF3FF" } },
    { key: "cyber", group: "classic", label: "赛博霓虹", palette: { background: "#081922", gradient: "#122E3A", foreground: "#F2FFFC", accent: "#3BF5C4" } },
    { key: "emerald", group: "classic", label: "翡翠流萤", palette: { background: "#0A2922", gradient: "#134438", foreground: "#F2FFF9", accent: "#7CF2B9" } },
    { key: "winter", group: "classic", label: "银蓝冬日", palette: { background: "#E7F1F8", gradient: "#D5E6F0", foreground: "#183D53", accent: "#2E6787" } },
    { key: "blossom", group: "classic", label: "奶油花笺", palette: { background: "#FBF5E8", gradient: "#F0E9D7", foreground: "#354735", accent: "#64734B" } },
    { key: "obsidian", group: "commerce", label: "黑金礼遇", palette: { background: "#151511", gradient: "#2A261C", foreground: "#FFF7E6", accent: "#D7B872" } },
    { key: "champagne", group: "commerce", label: "流光香槟", palette: { background: "#FDF7EC", gradient: "#F4E5CA", foreground: "#2F200B", accent: "#9A6214" } },
    { key: "coral", group: "commerce", label: "炽焰狂欢", palette: { background: "#4C1222", gradient: "#7C1F35", foreground: "#FFF6F5", accent: "#FFD479" } },
    { key: "premiere", group: "commerce", label: "电影首映", palette: { background: "#30141D", gradient: "#4A2330", foreground: "#FFF5EC", accent: "#EBC49C" } },
    { key: "sunset", group: "commerce", label: "暖金日落", palette: { background: "#40261D", gradient: "#613C26", foreground: "#FFF8EE", accent: "#FFD59A" } },
    { key: "festival", group: "commerce", label: "节庆朱红", palette: { background: "#451B21", gradient: "#712A33", foreground: "#FFF6EF", accent: "#FFCF88" } },
    { key: "fireworks", group: "commerce", label: "夜紫烟花", palette: { background: "#241736", gradient: "#3B2355", foreground: "#FCF6FF", accent: "#F3D39A" } },
    { key: "spring", group: "holiday", label: "新春赤金", palette: { background: "#5E0B15", gradient: "#8E1622", foreground: "#FFF7EC", accent: "#FFD166" } },
    { key: "lantern", group: "holiday", label: "元宵花灯", palette: { background: "#3D1424", gradient: "#6B2338", foreground: "#FFF6EE", accent: "#FFB56B" } },
    { key: "sakura", group: "holiday", label: "春樱漫舞", palette: { background: "#FFF2F5", gradient: "#FCE2E9", foreground: "#4A192C", accent: "#B8295C" } },
    { key: "dragonboat", group: "holiday", label: "端午苍翠", palette: { background: "#0B332B", gradient: "#155243", foreground: "#F2FFF9", accent: "#E8C97A" } },
    { key: "qixi", group: "holiday", label: "七夕星鹊", palette: { background: "#1D1542", gradient: "#382266", foreground: "#FAF7FF", accent: "#FF9EBB" } },
    { key: "midautumn", group: "holiday", label: "中秋月华", palette: { background: "#0E1C36", gradient: "#1E355E", foreground: "#FFF9EC", accent: "#F6D275" } },
    { key: "national", group: "holiday", label: "盛世华诞", palette: { background: "#630D12", gradient: "#941818", foreground: "#FFFBEB", accent: "#FDE047" } },
    { key: "carnival", group: "holiday", label: "岁末狂欢", palette: { background: "#2E0F38", gradient: "#5B1647", foreground: "#FFF5FC", accent: "#47F5D0" } },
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

const BEIJING_OFFSET_MS = 8 * 3600_000;

/**
 * 计算按周循环时间表在任意时刻的前台展示状态（按北京时间 UTC+8 计算，与后端 resolveWeeklyBannerSchedule 同源）。
 */
export function resolveWeeklyBannerSchedule(schedule: BannerRecurringSchedule | null | undefined, now = Date.now()): { visible: boolean; mode: "start" | "end"; targetMs: number } | null {
    if (!schedule || !Array.isArray(schedule.weekdays) || !schedule.weekdays.length || !Number.isFinite(now)) return null;
    const startMinute = Math.trunc(schedule.startMinute);
    const endMinute = Math.trunc(schedule.endMinute);
    if (startMinute < 0 || endMinute <= startMinute || endMinute > 1440) return null;
    const daySet = new Set(schedule.weekdays.map((d) => Math.trunc(d)).filter((d) => d >= 1 && d <= 7));
    if (!daySet.size) return null;

    // 转换到 UTC+8 自然日零点（再转回 UTC 毫秒数），不受浏览器所在机器时区影响
    const bjShifted = new Date(now + BEIJING_OFFSET_MS);
    const bjMidnightUtcMs = Date.UTC(bjShifted.getUTCFullYear(), bjShifted.getUTCMonth(), bjShifted.getUTCDate()) - BEIJING_OFFSET_MS;

    const raw: { start: number; end: number }[] = [];
    for (let offset = -8; offset <= 15; offset++) {
        const dayStartMs = bjMidnightUtcMs + offset * 86_400_000;
        const bjDay = new Date(dayStartMs + BEIJING_OFFSET_MS).getUTCDay();
        const isoWeekday = bjDay === 0 ? 7 : bjDay;
        if (!daySet.has(isoWeekday)) continue;
        raw.push({
            start: dayStartMs + startMinute * 60_000,
            end: dayStartMs + endMinute * 60_000,
        });
    }
    if (!raw.length) return null;

    const canMerge = Boolean(schedule.adjacentContinuous && startMinute === 0 && endMinute === 1440);
    const merged: { start: number; end: number }[] = [];
    for (const win of raw) {
        const last = merged[merged.length - 1];
        if (canMerge && last && last.end === win.start) {
            last.end = win.end;
        } else {
            merged.push({ ...win });
        }
    }

    const warmupHours = Math.max(0, Math.min(168, Math.trunc(schedule.warmupHours || 0)));
    for (const win of merged) {
        if (now >= win.start && now < win.end) {
            return { visible: true, mode: "end", targetMs: win.end };
        }
        if (win.start > now) {
            if (warmupHours <= 0) return { visible: false, mode: "start", targetMs: win.start };
            const warmupStart = win.start - warmupHours * 3600_000;
            if (now >= warmupStart) return { visible: true, mode: "start", targetMs: win.start };
            return { visible: false, mode: "start", targetMs: warmupStart };
        }
    }
    return null;
}

export type BannerCountdownInput = {
    countdownMode: BannerCountdownMode;
    countdownAt: string | null;
    endsAt?: string | null;
    schedule?: BannerRecurringSchedule | null;
};

export function bannerCountdownParts(banner: BannerCountdownInput, now = Date.now()) {
    if (!Number.isFinite(now) || banner.countdownMode === "none") return null;
    let resolvedMode: "start" | "end";
    let target: number;

    if (banner.countdownMode === "weekly") {
        const state = resolveWeeklyBannerSchedule(banner.schedule, now);
        if (!state || !state.visible) return null;
        resolvedMode = state.mode;
        target = state.targetMs;
    } else if (banner.countdownMode === "auto") {
        if (!banner.countdownAt) return null;
        const startTarget = Date.parse(banner.countdownAt);
        const endTarget = banner.endsAt ? Date.parse(banner.endsAt) : Number.NaN;
        if (!Number.isFinite(startTarget)) return null;
        if (startTarget > now) {
            resolvedMode = "start";
            target = startTarget;
        } else if (Number.isFinite(endTarget)) {
            resolvedMode = "end";
            target = endTarget;
        } else {
            return null;
        }
    } else {
        if (!banner.countdownAt) return null;
        target = Date.parse(banner.countdownAt);
        if (!Number.isFinite(target)) return null;
        resolvedMode = banner.countdownMode;
    }

    const totalSeconds = Math.max(0, Math.ceil((target - now) / 1000));
    return {
        mode: resolvedMode,
        expired: target <= now,
        totalSeconds,
        days: Math.floor(totalSeconds / 86400),
        hours: Math.floor((totalSeconds % 86400) / 3600),
        minutes: Math.floor((totalSeconds % 3600) / 60),
        seconds: totalSeconds % 60,
    };
}

export function isBannerCurrentlyVisible(
    banner: {
        startsAt?: string | null;
        endsAt?: string | null;
        countdownMode: BannerCountdownMode;
        countdownAt: string | null;
        schedule?: BannerRecurringSchedule | null;
    },
    now = Date.now(),
): boolean {
    if (banner.startsAt && Date.parse(banner.startsAt) > now) return false;
    if (banner.endsAt && Date.parse(banner.endsAt) <= now) return false;
    if (banner.countdownMode === "end") {
        return Boolean(banner.countdownAt && Date.parse(banner.countdownAt) > now);
    }
    if (banner.countdownMode === "auto") {
        if (banner.endsAt) return Date.parse(banner.endsAt) > now;
        return Boolean(banner.countdownAt && Date.parse(banner.countdownAt) > now);
    }
    if (banner.countdownMode === "weekly") {
        return Boolean(resolveWeeklyBannerSchedule(banner.schedule, now)?.visible);
    }
    return true;
}

export type BannerRecommendedTitleColor = {
    color: string;
    label: string;
    contrast: number;
};

const DARK_BG_CANDIDATE_SWATCHES: readonly { color: string; label: string }[] = [
    { color: "#FFE58F", label: "流光暖金" },
    { color: "#FFD166", label: "琥珀金黄" },
    { color: "#7CF3FF", label: "冰晶极光" },
    { color: "#7CF2B9", label: "翡翠薄荷" },
    { color: "#FFB56B", label: "落日珊瑚" },
    { color: "#FF9EBB", label: "星云樱粉" },
    { color: "#D3ADF7", label: "幻彩星紫" },
    { color: "#FFFFFF", label: "纯净亮白" },
];

const LIGHT_BG_CANDIDATE_SWATCHES: readonly { color: string; label: string }[] = [
    { color: "#B8295C", label: "绯红醒目" },
    { color: "#9A4D08", label: "焦糖琥珀" },
    { color: "#0F5B78", label: "深海青蓝" },
    { color: "#1E5E3A", label: "苍翠松绿" },
    { color: "#5B2C86", label: "皇家深紫" },
    { color: "#991B1B", label: "庆典朱红" },
    { color: "#1D222A", label: "极简深墨" },
];

/**
 * 根据当前选中的常驻通知模板（或自定义背景渐变）自动推荐一组高对比度（≥ 4.5:1）标题重点字配色。
 * 第一项为当前模板默认正文色，第二项优先放入当前模板专属强调色（若对比度达标），随后补充协调高对比色。
 */
export function recommendedBannerTitleColors(banner: { stylePreset: BannerStylePreset; palette: BannerPalette | null }): BannerRecommendedTitleColor[] {
    const palette = resolveBannerPalette(banner);
    const minRatio = (hex: string) => {
        const r1 = bannerTitleContrastRatio(hex, palette.background);
        const r2 = bannerTitleContrastRatio(hex, palette.gradient);
        if (r1 === null || r2 === null) return 0;
        return Math.min(r1, r2);
    };
    const isLightSurface = (bannerTitleContrastRatio("#000000", palette.background) ?? 0) >= (bannerTitleContrastRatio("#FFFFFF", palette.background) ?? 0);
    const candidates: { color: string; label: string }[] = [
        { color: palette.foreground.toUpperCase(), label: "模板正文原色" },
        { color: palette.accent.toUpperCase(), label: "模板专属强调色" },
        ...(isLightSurface ? LIGHT_BG_CANDIDATE_SWATCHES : DARK_BG_CANDIDATE_SWATCHES),
    ];

    const seen = new Set<string>();
    const results: BannerRecommendedTitleColor[] = [];
    for (const item of candidates) {
        const hex = item.color.toUpperCase();
        if (seen.has(hex)) continue;
        const contrast = minRatio(hex);
        if (contrast < 4.5) continue;
        seen.add(hex);
        results.push({ color: hex, label: item.label, contrast: Number(contrast.toFixed(1)) });
        if (results.length >= 8) break;
    }
    return results;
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
        key: "festival",
        label: "佳节",
        emoji: [
            { char: "🧧", label: "红包" },
            { char: "🧨", label: "爆竹" },
            { char: "🏮", label: "灯笼" },
            { char: "🥮", label: "月饼" },
            { char: "🌕", label: "满月" },
            { char: "🐉", label: "祥龙" },
            { char: "🌸", label: "樱花" },
            { char: "🎄", label: "圣诞树" },
            { char: "🎆", label: "烟花" },
            { char: "🥂", label: "举杯" },
            { char: "🍊", label: "大吉" },
            { char: "🎋", label: "祈福竹" },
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
