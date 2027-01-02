import type { FeatureAvailability } from "@/stores/use-user-store";
import { creationCanvasTools, type CanvasTool } from "./canvas-tools";
import { workbenchLink } from "./workbench-links";

export type ToolDestination = { kind: "page"; to: string; label: string } | { kind: "canvas"; action: CanvasTool; label: string } | { kind: "composer" | "prompt"; label: string };

type ToolFeatures = Pick<FeatureAvailability, "ecommerceEnabled" | "imageWorkbenchEnabled" | "videoWorkbenchEnabled">;

const commerce = new Map([
    ["商品作图", "/ecommerce"],
    ["商品档案", "/ecommerce?scene=product"],
    ["电商详情页", "/ecommerce?scene=detail"],
    ["详情图", "/ecommerce?scene=detail"],
    ["营销中心", "/ecommerce?scene=marketing"],
]);

export function resolveCreationTool(title: string, features: ToolFeatures, showParser: boolean): ToolDestination {
    const scene = features.ecommerceEnabled && commerce.get(title);
    if (scene) return { kind: "page", to: scene, label: "电商影棚" };
    if (title === "素材解析" && showParser) return { kind: "page", to: "/toolbox/media-parse", label: "链接解析" };
    const link = workbenchLink(title);
    if (link?.startsWith("/toolbox/image") && features.imageWorkbenchEnabled) return { kind: "page", to: link, label: "图片工作台" };
    if (link?.startsWith("/toolbox/video") && features.videoWorkbenchEnabled) return { kind: "page", to: link, label: "视频工作台" };
    const action = creationCanvasTools[title];
    if (action) return { kind: "canvas", action, label: "画布工具" };
    if (title === "对话生图" || title === "视频创作") return { kind: "composer", label: title === "视频创作" ? "视频生成" : "图片生成" };
    return { kind: "prompt", label: "提示词" };
}

export function toolHint(title: string, destination: ToolDestination) {
    if (destination.kind === "canvas") return `${title} · 选择素材，在新画布中打开`;
    if (destination.kind === "prompt") return `填入「${title}」提示词`;
    return `${title} · 打开${destination.label}`;
}

// 本地首页保留原来的生成与画布入口。菜单只展示可直接打开的工具。
const toolTitles = [
    "视频复刻",
    "智能拉片",
    "视频剪辑",
    "图片抠图",
    "换装",
    "高清放大",
    "局部重绘",
    "智能重绘",
    "商品档案",
    "电商详情页",
    "营销中心",
    "商品作图",
    "换背景",
    "角色设定",
    "分镜九宫格",
    "视频创作",
    "商品展示",
    "穿搭展示",
    "场景空镜",
    "角色短剧",
    "素材解析",
];

export function creationToolGroups(features: ToolFeatures, showParser: boolean) {
    const groups = new Map<string, string[]>();
    for (const title of toolTitles) {
        const target = resolveCreationTool(title, features, showParser);
        if (target.kind !== "canvas" && target.kind !== "page") continue;
        const entries = groups.get(target.label) ?? [];
        entries.push(title);
        groups.set(target.label, entries);
    }
    return Array.from(groups, ([label, titles]) => ({ label, titles }));
}
