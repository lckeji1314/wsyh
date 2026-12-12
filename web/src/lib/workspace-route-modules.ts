import type { ReactNode } from "react";
import { isGuestWorkspacePath } from "@/lib/guest-workspace";
import { preloadableLazy } from "@/lib/preloadable-lazy";
import type { FeatureAvailability } from "@/stores/use-user-store";

// 用户端页面统一在这里声明：路由渲染和导航意图预取用同一个组件实例，
// 预取完成后切换页面同步渲染，不再闪出加载提示。
export const workspaceRoutePages = {
    assets: preloadableLazy(() => import("@/pages/assets")),
    canvas: preloadableLazy(() => import("@/pages/canvas")),
    canvasProject: preloadableLazy(() => import("@/pages/canvas/project")),
    create: preloadableLazy(() => import("@/pages/create")),
    ecommerce: preloadableLazy(() => import("@/pages/ecommerce")),
    imageWorkbench: preloadableLazy(() => import("@/pages/workbench/image-workbench-route")),
    videoWorkbench: preloadableLazy(() => import("@/pages/workbench/video-workbench-page")),
    audioWorkbench: preloadableLazy(() => import("@/pages/workbench/audio-workbench-page")),
    modelWorkbench: preloadableLazy(() => import("@/pages/workbench/model-workbench-page")),
    projects: preloadableLazy(() => import("@/pages/projects")),
    projectDetail: preloadableLazy(() => import("@/pages/projects/detail")),
    projectCreate: preloadableLazy(() => import("@/pages/projects/create")),
    skills: preloadableLazy(() => import("@/pages/skills")),
    skillWorkbench: preloadableLazy(() => import("@/pages/skills/skill-workbench-route")),
    plugins: preloadableLazy(() => import("@/pages/plugins")),
    mcp: preloadableLazy(() => import("@/pages/mcp")),
    eagleLibrary: preloadableLazy(() => import("@/pages/plugins/eagle")),
    tasks: preloadableLazy(() => import("@/pages/tasks")),
    settings: preloadableLazy(() => import("@/pages/settings")),
    referral: preloadableLazy(() => import("@/pages/referral")),
};

type LoadIntent = "preview" | "navigate";

export function canPrefetchWorkspace() {
    if (typeof navigator === "undefined") return true;
    const { connection, onLine } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
    return onLine !== false && !connection?.saveData && connection?.effectiveType !== "2g" && connection?.effectiveType !== "slow-2g";
}

export function loadCanvasProjectPage(intent: LoadIntent = "preview") {
    if (intent === "preview" && !canPrefetchWorkspace()) return Promise.resolve();
    return workspaceRoutePages.canvasProject.preload();
}

export const UserLayout = preloadableLazy(() => import("@/layouts/user-layout"));
export const ClientRootInit = preloadableLazy<{ children: ReactNode }>(() => import("@/components/layout/client-root-init").then((module) => ({ default: module.ClientRootInit })));

// Only download code here: RequireAuth, team checks and session hydration still own mounting.
export function preloadInitialWorkspace({ pathname, search }: Pick<Location, "pathname" | "search">, authenticated: boolean) {
    if (authenticated) void ClientRootInit.preload().catch(() => undefined);
    if (isGuestWorkspacePath(pathname)) {
        if (new URLSearchParams(search).get("inspiration")) return true; // Redirects to a public page.
    } else if (!authenticated || !/^\/canvas(?:\/[^/]+)?\/?$/.test(pathname)) {
        return false;
    }
    void UserLayout.preload().catch(() => undefined);
    preloadWorkspaceRoute(pathname, "navigate");
    return true;
}
export function firstEnabledWorkbenchKind(features: FeatureAvailability): "image" | "video" | "audio" | "model" | undefined {
    if (features.imageWorkbenchEnabled) return "image";
    if (features.videoWorkbenchEnabled) return "video";
    if (features.audioWorkbenchEnabled) return "audio";
    if (features.modelWorkbenchEnabled) return "model";
    return undefined;
}

const workspaceRouteSlugs: Record<string, keyof typeof workspaceRoutePages> = {
    create: "create",
    canvas: "canvas",
    assets: "assets",
    projects: "projects",
    tasks: "tasks",
    skills: "skills",
    plugins: "plugins",
    mcp: "mcp",
    settings: "settings",
    referral: "referral",
    ecommerce: "ecommerce",
};

function warm(key: keyof typeof workspaceRoutePages) {
    // 预取失败不打断交互；真正打开页面时会重新拉取并交给路由错误页。
    void workspaceRoutePages[key].preload().catch(() => undefined);
}

export function preloadWorkspaceRoute(pathnameOrSlug: string, intent: LoadIntent = "preview") {
    if (intent === "preview" && !canPrefetchWorkspace()) return;
    // 根路径就是创作页，预加载时仍映射到其内部模块名。
    const segments = pathnameOrSlug.split(/[?#]/, 1)[0].split("/").filter(Boolean);
    const slug = segments[0] || "create";
    // A direct project link needs the editor, not the canvas library.
    if (slug === "canvas" && segments.length > 1) {
        if (segments.length === 2) warm("canvasProject");
        return;
    }
    if (slug === "projects" && segments.length > 1) {
        warm(segments[1] === "new" ? "projectCreate" : "projectDetail");
        return;
    }
    if (slug === "skills" && segments[2] === "edit") {
        warm("skillWorkbench");
        return;
    }
    if (slug === "plugins" && segments[1] === "eagle") {
        warm("eagleLibrary");
        return;
    }
    if (slug === "toolbox") {
        if (segments[1] === "image") warm("imageWorkbench");
        if (segments[1] === "video") warm("videoWorkbench");
        if (segments[1] === "audio") warm("audioWorkbench");
        if (segments[1] === "model") warm("modelWorkbench");
        return;
    }
    const key = workspaceRouteSlugs[slug];
    if (key) warm(key);
}
