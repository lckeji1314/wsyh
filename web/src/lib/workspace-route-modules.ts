import type { ReactNode } from "react";
import { isGuestWorkspacePath } from "@/lib/guest-workspace";
import { preloadableLazy } from "@/lib/preloadable-lazy";

// 用户端页面统一在这里声明：路由渲染和导航意图预取用同一个组件实例，
// 预取完成后切换页面同步渲染，不再闪出加载提示。
export const workspaceRoutePages = {
    assets: preloadableLazy(() => import("@/pages/assets")),
    canvas: preloadableLazy(() => import("@/pages/canvas")),
    canvasProject: preloadableLazy(() => import("@/pages/canvas/project")),
    create: preloadableLazy(() => import("@/pages/create")),
    ecommerce: preloadableLazy(() => import("@/pages/ecommerce")),
    remake: preloadableLazy(() => import("@/pages/remake")),
    digitalHuman: preloadableLazy(() => import("@/pages/digital-human")),
    mediaParse: preloadableLazy(() => import("@/pages/workbench/media-parse-page")),
    projects: preloadableLazy(() => import("@/pages/projects")),
    projectDetail: preloadableLazy(() => import("@/pages/projects/detail")),
    projectCreate: preloadableLazy(() => import("@/pages/projects/create")),
    skills: preloadableLazy(() => import("@/pages/skills")),
    skillWorkbench: preloadableLazy(() => import("@/pages/skills/skill-workbench-route")),
    plugins: preloadableLazy(() => import("@/pages/plugins")),
    mcp: preloadableLazy(() => import("@/pages/mcp")),
    eagleLibrary: preloadableLazy(() => import("@/pages/plugins/eagle")),
    bridge: preloadableLazy(() => import("@/pages/bridge")),
    bridgePair: preloadableLazy(() => import("@/pages/bridge/pair")),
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
    } else if (!authenticated) {
        return false;
    }
    const page = workspaceRoutePage(pathname);
    if (!page) return false;
    void UserLayout.preload().catch(() => undefined);
    warm(page);
    return true;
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
    bridge: "bridge",
    settings: "settings",
    referral: "referral",
    ecommerce: "ecommerce",
    remake: "remake",
    "digital-human": "digitalHuman",
};

function warm(key: keyof typeof workspaceRoutePages) {
    // 预取失败不打断交互；真正打开页面时会重新拉取并交给路由错误页。
    void workspaceRoutePages[key].preload().catch(() => undefined);
}

export function preloadWorkspaceRoute(pathnameOrSlug: string, intent: LoadIntent = "preview") {
    if (intent === "preview" && !canPrefetchWorkspace()) return;
    const page = workspaceRoutePage(pathnameOrSlug);
    if (page) warm(page);
}

// 直达和站内导航只预载同一个目标，团队、管理和分享入口仍交给各自的路由守卫。
function workspaceRoutePage(pathnameOrSlug: string): keyof typeof workspaceRoutePages | undefined {
    // 根路径就是创作页，预加载时仍映射到其内部模块名。
    const segments = pathnameOrSlug.split(/[?#]/, 1)[0].split("/").filter(Boolean);
    const slug = segments[0] || "create";
    // A direct project link needs the editor, not the canvas library.
    if (slug === "canvas" && segments.length > 1) {
        return segments.length === 2 ? "canvasProject" : undefined;
    }
    if (slug === "projects" && segments.length > 1) {
        return segments[1] === "new" ? "projectCreate" : "projectDetail";
    }
    if (slug === "skills" && segments[2] === "edit") {
        return "skillWorkbench";
    }
    if (slug === "plugins" && segments[1] === "eagle") {
        return "eagleLibrary";
    }
    if (slug === "bridge" && segments[1] === "pair") return "bridgePair";
    if (slug === "toolbox" && segments[1] === "media-parse") return "mediaParse";
    return segments.length <= 1 && Object.hasOwn(workspaceRouteSlugs, slug) ? workspaceRouteSlugs[slug] : undefined;
}
