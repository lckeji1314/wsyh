import type { WorkbenchKind, WorkbenchTool } from "@/services/api/workbench";

import { workbenchCategoryLabel } from "./workbench-catalog";

/**
 * 通用创作与电商出品的页面级预设：画幅用途提示、灵感短语与场景细分。
 * 这些只是帮助用户更快写出可用的提示词和选对画幅，最终参数仍以所选模型能力为准。
 */

export type RatioUsage = { label: string; title: string };

const ECOMMERCE_IMAGE_RATIO_USAGE: Record<string, RatioUsage> = {
    "1:1": { label: "主图", title: "淘宝 / 天猫 / 京东 / 拼多多 / 亚马逊商品主图" },
    "3:4": { label: "服饰主图", title: "天猫服饰主图、小红书笔记封面" },
    "4:3": { label: "横版", title: "横版商品图、详情页配图" },
    "9:16": { label: "竖屏", title: "抖音 / 快手 / 视频号竖屏、开屏与直播间海报" },
    "16:9": { label: "横幅", title: "详情页首屏、店铺 Banner" },
    "2:3": { label: "海报", title: "竖版海报、详情长图分屏" },
    "3:2": { label: "横版", title: "横版海报与图文配图" },
    "4:5": { label: "信息流", title: "社媒信息流竖图" },
    "5:4": { label: "横版", title: "横版商品图" },
    "21:9": { label: "通栏", title: "店铺通栏横幅" },
};

const ECOMMERCE_VIDEO_RATIO_USAGE: Record<string, RatioUsage> = {
    "9:16": { label: "竖屏短视频", title: "抖音 / 快手 / 视频号投放与直播切片" },
    "1:1": { label: "主图视频", title: "淘宝 / 京东商品主图视频" },
    "3:4": { label: "种草竖版", title: "小红书视频笔记、服饰主图视频" },
    "4:3": { label: "横版", title: "横版商品展示" },
    "16:9": { label: "详情横屏", title: "详情页视频、店铺首页横屏" },
    "21:9": { label: "宽银幕", title: "品牌片头与店铺通栏" },
    adaptive: { label: "跟随素材", title: "按参考素材的画幅生成" },
};

const GENERAL_RATIO_USAGE: Record<string, RatioUsage> = {
    "1:1": { label: "方形", title: "方形构图、头像与内容封面" },
    "3:4": { label: "竖版", title: "人物肖像、竖版封面与画面" },
    "4:3": { label: "横版", title: "横向构图、场景与故事画面" },
    "9:16": { label: "竖屏", title: "手机全屏、竖屏短片与人物展示" },
    "16:9": { label: "宽屏", title: "横屏视频、分镜与场景创作" },
    "2:3": { label: "竖版海报", title: "竖向人物构图与海报" },
    "3:2": { label: "横版摄影", title: "风景、纪实与横向画面" },
    "4:5": { label: "竖版", title: "竖版画面与社交内容" },
    "5:4": { label: "横版", title: "静物、肖像与横向构图" },
    "21:9": { label: "宽银幕", title: "电影感镜头与宽幅场景" },
    adaptive: { label: "跟随素材", title: "按参考素材的画幅生成" },
};

function normalizedRatio(value: string) {
    return value.trim().replace("：", ":");
}

export function workbenchRatioUsage(kind: WorkbenchKind, ratio: string, ecommerce = false): RatioUsage | undefined {
    const key = normalizedRatio(ratio);
    if (kind !== "image" && kind !== "video") return undefined;
    if (!ecommerce) return GENERAL_RATIO_USAGE[key];
    return kind === "image" ? ECOMMERCE_IMAGE_RATIO_USAGE[key] : ECOMMERCE_VIDEO_RATIO_USAGE[key];
}

export const WORKBENCH_SPEC_TIPS: Record<WorkbenchKind, string> = {
    image: "按用途选择画幅与清晰度，可批量生成后比较结果。",
    video: "按内容选择画幅与时长；声音和参考素材以模型支持范围为准。",
    audio: "选择配音工具，填写文本或上传参考音频；生成方式以所选模型为准。",
    model: "选择文字、单图或多视图建模，多视图素材应保持主体一致。",
};

export const ECOMMERCE_SPEC_TIPS = {
    image: "商品主图可先尝试方形画幅，再按实际投放位置调整比例与清晰度。",
    video: "先展示商品与核心卖点，再安排使用场景；画幅与时长按实际投放位置调整。",
};

export type InspirationGroup = { key: string; label: string; phrases: string[] };

export const ECOMMERCE_INSPIRATIONS: Record<WorkbenchKind, InspirationGroup[]> = {
    audio: [],
    model: [],
    image: [
        { key: "background", label: "背景", phrases: ["纯白无缝背景", "浅灰影棚背景", "大理石台面", "原木桌面", "绿植与自然光", "简约居家场景", "户外阳光", "节日氛围布景"] },
        { key: "light", label: "光线", phrases: ["柔和棚拍光", "自然窗光", "侧逆光勾勒轮廓", "高调明亮", "低调质感光", "真实接触阴影"] },
        { key: "composition", label: "构图", phrases: ["商品居中完整呈现", "45° 俯拍", "平视正面", "微距细节特写", "一侧留白便于排版", "多件组合陈列"] },
        { key: "style", label: "风格", phrases: ["极简高级感", "清新日系", "奢华质感", "科技未来感", "国潮配色", "温暖生活感"] },
    ],
    video: [
        { key: "camera", label: "运镜", phrases: ["镜头缓慢推近", "环绕商品展示", "平稳横移", "俯拍缓慢下降", "固定机位", "低角度跟拍"] },
        { key: "rhythm", label: "节奏", phrases: ["节奏舒缓", "轻快明亮", "开场 3 秒内露出商品", "结尾定格 1 秒"] },
        { key: "light", label: "光影", phrases: ["柔和棚拍光", "光线缓慢扫过商品表面", "自然窗光", "侧逆光勾边"] },
        { key: "mood", label: "氛围", phrases: ["高级质感", "清新自然", "温暖居家", "科技感", "节日喜庆"] },
    ],
};

export const WORKBENCH_INSPIRATIONS: Record<WorkbenchKind, InspirationGroup[]> = {
    audio: [],
    model: [],
    image: [
        { key: "background", label: "背景", phrases: ["纯色背景", "简约室内", "林间小路", "城市街景", "开阔远景", "自然光环境", "未来空间", "梦境场景"] },
        { key: "light", label: "光线", phrases: ["柔和漫射光", "自然窗光", "侧逆光勾勒轮廓", "高调明亮", "低调质感光", "真实接触阴影"] },
        { key: "composition", label: "构图", phrases: ["主体居中完整呈现", "45° 俯拍", "平视正面", "微距细节特写", "一侧留白便于排版", "前中后景层次分明"] },
        { key: "style", label: "风格", phrases: ["写实摄影", "手绘插画", "电影感", "科技未来感", "国潮配色", "温暖生活感"] },
    ],
    video: [
        { key: "camera", label: "运镜", phrases: ["镜头缓慢推近", "围绕主体环绕", "平稳横移", "俯拍缓慢下降", "固定机位", "低角度跟拍"] },
        { key: "rhythm", label: "节奏", phrases: ["节奏舒缓", "轻快明亮", "开场建立环境与人物", "动作由慢到快", "结尾定格 1 秒"] },
        { key: "light", label: "光影", phrases: ["柔和漫射光", "光线随主体移动", "自然窗光", "侧逆光勾边"] },
        { key: "mood", label: "氛围", phrases: ["平静克制", "悬念渐起", "清新自然", "温暖日常", "未来感", "梦境氛围"] },
    ],
};

export type SceneFacet = { key: string; label: string; keywords: string[] };

export const WORKBENCH_SCENE_FACETS: Record<WorkbenchKind, SceneFacet[]> = {
    audio: [],
    model: [],
    image: [
        { key: "hero", label: "主图白底", keywords: ["主图", "白底", "柔影", "换背景", "陈列", "套系"] },
        { key: "model", label: "模特上身", keywords: ["模特", "上身", "上脚", "佩戴", "手持", "穿搭"] },
        { key: "detail", label: "细节材质", keywords: ["细节", "微距", "质地", "面料", "工艺", "尺寸", "色号"] },
        { key: "scene", label: "场景氛围", keywords: ["场景", "氛围", "空间", "生活方式", "静物", "软装", "故事"] },
        { key: "marketing", label: "详情营销", keywords: ["详情", "活动", "海报", "广告", "封面", "卖点", "变体"] },
    ],
    video: [
        { key: "showcase", label: "商品展示", keywords: ["英雄", "环绕", "推进", "揭示", "聚光", "静帧", "收尾"] },
        { key: "model", label: "模特动态", keywords: ["模特", "步态", "通勤", "转身", "面料"] },
        { key: "detail", label: "细节特写", keywords: ["微距", "细节", "特写", "微光", "滴管", "喷雾", "热气"] },
        { key: "usage", label: "使用演示", keywords: ["使用", "开箱", "冲煮", "功能", "演示"] },
        { key: "ads", label: "短视频投放", keywords: ["钩子", "竖屏", "对照", "短片"] },
    ],
};

function toolSearchText(tool: WorkbenchTool) {
    return `${tool.name} ${tool.subtitle || ""} ${tool.description || ""} ${(tool.searchKeywords || []).join(" ")}`.toLocaleLowerCase();
}

export function toolMatchesFacet(tool: WorkbenchTool, facet: SceneFacet) {
    const name = `${tool.name} ${tool.subtitle || ""}`.toLocaleLowerCase();
    return facet.keywords.some((keyword) => name.includes(keyword.toLocaleLowerCase()));
}

export function filterWorkbenchTools(tools: WorkbenchTool[], category: string, query: string, facet?: SceneFacet) {
    const normalized = query.trim().toLocaleLowerCase();
    return tools.filter(
        (tool) =>
            (category === "all" || (category === "recommended" ? tool.recommended || tool.categoryId === category : tool.categoryId === category)) &&
            (!facet || toolMatchesFacet(tool, facet)) &&
            (!normalized || `${toolSearchText(tool)} ${workbenchCategoryLabel(tool.categoryId).toLocaleLowerCase()}`.includes(normalized)),
    );
}

/** 通用目录按创作内容组织；后台目录的原始顺序不变。未知分类排在最后。 */
const PAGE_CATEGORY_ORDER = ["recommended", "people", "scene", "short-video", "drama-character", "drama-scene", "storyboard", "enhancement", "ecommerce", "product"];

export function workbenchPageCategories(tools: WorkbenchTool[]) {
    const present = new Set(tools.map((tool) => tool.categoryId));
    const hasRecommended = tools.some((tool) => tool.recommended);
    const known = PAGE_CATEGORY_ORDER.filter((id) => (id === "recommended" ? hasRecommended : present.has(id)));
    const unknown = [...present].filter((id) => !PAGE_CATEGORY_ORDER.includes(id));
    return [...known, ...unknown].map((value) => ({ value, label: value === "recommended" ? "推荐" : workbenchCategoryLabel(value) }));
}

/** 通用入口尊重后台推荐和排序，电商入口额外优先商品场景。 */
export function workbenchQuickTools(tools: WorkbenchTool[], limit = 6, ecommerce = false) {
    const score = (tool: WorkbenchTool) => (tool.recommended ? 0 : 2) + (ecommerce && tool.categoryId !== "ecommerce" && tool.categoryId !== "product" ? 1 : 0);
    return [...tools].sort((a, b) => score(a) - score(b) || (a.recommendationOrder ?? a.sortOrder) - (b.recommendationOrder ?? b.sortOrder)).slice(0, limit);
}

export type SceneTone = "product" | "people" | "scene" | "detail" | "marketing" | "video" | "creative";

const SCENE_TONE_RULES: Array<[SceneTone, RegExp]> = [
    ["people", /模特|人物|上身|上脚|穿搭|佩戴|手持/],
    ["detail", /细节|微距|质地|面料|工艺|特写/],
    ["marketing", /详情|活动|海报|广告|封面|卖点|钩子/],
    ["scene", /场景|氛围|空间|背景|生活|静物/],
    ["product", /主图|商品|白底|电商|包装|陈列|套图/],
];

/**
 * 场景图标与分类色：只用于工具字形 tile，按钮和选中态仍用全站中性色。
 * 先按名称判断，名称没有线索时才看副标题；说明里常出现“细节”“背景”等泛化词，不能决定分类。
 */
export function workbenchSceneTone(tool: WorkbenchTool | null, kind: WorkbenchKind): SceneTone {
    if (!tool) return "creative";
    for (const source of [tool.name, isModelIdLike(tool.subtitle) ? "" : tool.subtitle || ""]) {
        const match = SCENE_TONE_RULES.find(([, pattern]) => pattern.test(source));
        if (match) return match[0];
    }
    return kind === "video" ? "video" : "creative";
}

/** 后台副标题有时误填成模型 ID，展示时回退到说明文字，避免把内部标识露给用户。 */
export function isModelIdLike(value: string | undefined) {
    if (!value) return true;
    const normalized = value.trim();
    if (!normalized) return true;
    return /^[a-z0-9][a-z0-9._-]{1,40}$/i.test(normalized) && /[._-]/.test(normalized);
}

export function workbenchToolSubtitle(tool: WorkbenchTool) {
    return isModelIdLike(tool.subtitle) ? tool.description || "" : tool.subtitle || tool.description || "";
}
