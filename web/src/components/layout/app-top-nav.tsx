import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";

import { BannerAnnouncementsSlider } from "@/components/layout/banner-announcements-slider";
import { ModelSetupGuide } from "@/components/layout/model-setup-guide";
import { WorkspaceSidebarNav } from "@/components/layout/workspace-sidebar-nav";
import { readWorkspaceSidebarCollapsed, writeWorkspaceSidebarCollapsed } from "@/components/layout/workspace-sidebar-state";
import { WorkspacePointerField } from "@/components/layout/workspace-pointer-field";
import { WorkspaceTopBar } from "@/components/layout/workspace-top-bar";
import { WorkspaceTopBarExtensionProvider } from "@/components/layout/workspace-top-bar-extension";
import { WorkspaceSidebarExtensionProvider } from "@/components/layout/workspace-sidebar-extension";
import { WorkspaceStorageLimitNotice } from "@/components/layout/workspace-storage-limit-notice";
import { WorkspaceWalletHost } from "@/components/layout/workspace-wallet-modal";
import { GenerationSuccessNotifier } from "@/components/layout/generation-success-notifier";
import { useWorkspaceDocumentTitle } from "@/hooks/use-workspace-document-title";
import { cn } from "@/lib/utils";
import { isSpatialWorkbenchPath, workspacePagePath } from "@/lib/workspace-routes";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useUserStore } from "@/stores/use-user-store";

const WorkspaceCommandPalette = lazy(() => import("@/components/layout/workspace-command-palette").then((module) => ({ default: module.WorkspaceCommandPalette })));
const CanvasDeleteProjectsDialog = lazy(() => import("@/components/canvas/canvas-delete-projects-dialog").then((module) => ({ default: module.CanvasDeleteProjectsDialog })));

export function AppWorkspaceShell({ children }: { children: ReactNode }) {
    const { t } = useTranslation();
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    const [mobileSidebarExpanded, setMobileSidebarExpanded] = useState(false);
    const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(readWorkspaceSidebarCollapsed);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const stageRef = useRef<HTMLDivElement>(null);
    const userId = useUserStore((state) => state.user?.id);
    const sessionHydrated = useUserStore((state) => state.hydrated);
    const deleteDialogOpen = useCanvasUiStore((state) => state.deleteProjectIds.length > 0);
    useWorkspaceDocumentTitle();

    useEffect(() => {
        const clearDeleteDialog = () => useCanvasUiStore.getState().setDeleteProjectIds([]);
        const unsubscribe = useUserStore.subscribe((state, previous) => {
            if (!state.hydrated || state.user?.id !== previous.user?.id) clearDeleteDialog();
        });
        return () => {
            unsubscribe();
            clearDeleteDialog();
        };
    }, []);

    const pagePath = workspacePagePath(pathname);
    const dramaStudio = pagePath !== "/projects/new" && /^\/projects\/[^/]+(?:\/e\/[^/]+)?$/.test(pagePath);
    const params = new URLSearchParams(search);
    const episodeCut = dramaStudio && pagePath.includes("/e/") && params.get("tab") === "final" && !["cast", "inbox", "settings"].includes(params.get("view") ?? "");
    const hideChrome = pathname.startsWith("/admin") || /^\/canvas\/[^/]+/.test(pagePath) || dramaStudio;
    const showGlobalTopBar = !hideChrome;
    const pointerField = showGlobalTopBar && !/^\/(?:toolbox(?:\/|$)|ecommerce(?:\/|$)|skills\/[^/]+\/edit(?:\/|$)|projects\/new(?:\/|$))/.test(pagePath);
    const spatialWorkbench = isSpatialWorkbenchPath(pathname);
    const creationWorkspace = pagePath === "/" || pagePath === "/create";
    const teamWorkspace = pathname.startsWith("/teams/");

    useEffect(() => {
        if (dramaStudio) setMobileSidebarExpanded(false);
    }, [dramaStudio]);

    const isMobileViewport = () => window.innerWidth < 1024;

    const toggleSidebar = () => {
        if (isMobileViewport()) {
            setMobileSidebarExpanded((current) => !current);
            return;
        }
        setDesktopSidebarCollapsed((current) => {
            const next = !current;
            writeWorkspaceSidebarCollapsed(next);
            return next;
        });
    };

    const expandDesktopSidebar = () => {
        setDesktopSidebarCollapsed(false);
        writeWorkspaceSidebarCollapsed(false);
    };

    const collapseSidebar = () => {
        if (isMobileViewport()) {
            setMobileSidebarExpanded(false);
            return;
        }
        setDesktopSidebarCollapsed(true);
        writeWorkspaceSidebarCollapsed(true);
    };

    const handleNavClick = () => {
        if (isMobileViewport()) setMobileSidebarExpanded(false);
    };

    // ⌘K / Ctrl+K 全局呼出搜索面板。
    useEffect(() => {
        const handler = (event: KeyboardEvent) => {
            if (teamWorkspace) return;
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
                event.preventDefault();
                setPaletteOpen((open) => !open);
            }
        };
        window.addEventListener("keydown", handler);
        return () => window.removeEventListener("keydown", handler);
    }, [teamWorkspace]);

    useEffect(() => {
        const handleWorkspaceNavigation = (rawEvent: Event) => {
            const event = rawEvent as CustomEvent<{ to?: string }>;
            if (!event.detail?.to) return;
            event.preventDefault();
            navigate(event.detail.to);
        };
        window.addEventListener("workspace:navigate", handleWorkspaceNavigation);
        return () => window.removeEventListener("workspace:navigate", handleWorkspaceNavigation);
    }, [navigate]);

    return (
        <>
            <WorkspaceTopBarExtensionProvider>
                <WorkspaceSidebarExtensionProvider collapsed={desktopSidebarCollapsed && !mobileSidebarExpanded} onExpand={expandDesktopSidebar} onNavigate={handleNavClick}>
                    <div className={cn("app-workspace-shell flex h-dvh min-h-0 w-full flex-col overflow-hidden", spatialWorkbench && "is-spatial", creationWorkspace && "is-creation-workspace")}>
                        {!hideChrome && mobileSidebarExpanded ? <button type="button" className="app-workspace-sidebar-scrim lg:hidden" aria-label={t("shell.collapseSidebar")} onClick={() => setMobileSidebarExpanded(false)} /> : null}

                        {showGlobalTopBar ? <BannerAnnouncementsSlider /> : null}

                        <div className="app-workspace-main-row flex min-h-0 min-w-0 flex-1 overflow-hidden">
                            {!hideChrome ? (
                                <aside className={cn("app-workspace-sidebar flex h-full shrink-0 flex-col overflow-hidden", mobileSidebarExpanded && "is-mobile-expanded", desktopSidebarCollapsed && !mobileSidebarExpanded && "is-collapsed")}>
                                    <WorkspaceSidebarNav collapsed={desktopSidebarCollapsed && !mobileSidebarExpanded} onNavigate={handleNavClick} onOpenSearch={() => setPaletteOpen(true)} onExpand={expandDesktopSidebar} onCollapse={collapseSidebar} />
                                </aside>
                            ) : null}

                            <div ref={stageRef} className={cn("app-workspace-stage relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", pointerField && "has-pointer-field")}>
                                {pointerField ? <WorkspacePointerField stageRef={stageRef} routeKey={pagePath} /> : null}
                                {showGlobalTopBar ? <WorkspaceTopBar sidebarOpen={isMobileViewport() ? mobileSidebarExpanded : !desktopSidebarCollapsed} onToggleSidebar={toggleSidebar} /> : null}
                                <div className={cn("relative min-h-0 min-w-0 flex-1 overflow-hidden", showGlobalTopBar && "workspace-route-content")}>{children}</div>
                            </div>
                        </div>

                        {paletteOpen && !teamWorkspace ? (
                            <Suspense fallback={null}>
                                <WorkspaceCommandPalette open onClose={() => setPaletteOpen(false)} />
                            </Suspense>
                        ) : null}
                    </div>
                </WorkspaceSidebarExtensionProvider>
            </WorkspaceTopBarExtensionProvider>
            {sessionHydrated && deleteDialogOpen ? (
                <Suspense fallback={null}>
                    <CanvasDeleteProjectsDialog key={userId || "guest"} />
                </Suspense>
            ) : null}
            <WorkspaceWalletHost />
            <WorkspaceStorageLimitNotice />
            <GenerationSuccessNotifier />
            <ModelSetupGuide hidden={episodeCut || pathname === "/login" || pathname === "/register" || pathname.startsWith("/admin") || pathname.startsWith("/teams")} />
        </>
    );
}
