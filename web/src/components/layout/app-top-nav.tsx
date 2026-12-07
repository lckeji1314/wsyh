import { lazy, Suspense, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";

import { useMembershipBoundary } from "@/components/payment/membership";
import { BannerAnnouncementsSlider } from "@/components/layout/banner-announcements-slider";
import { ModelSetupGuide } from "@/components/layout/model-setup-guide";
import { WorkspaceSidebarNav } from "@/components/layout/workspace-sidebar-nav";
import { readWorkspaceSidebarCollapsed, writeWorkspaceSidebarCollapsed } from "@/components/layout/workspace-sidebar-state";
import { WorkspaceTopBar } from "@/components/layout/workspace-top-bar";
import { WorkspaceTopBarExtensionProvider } from "@/components/layout/workspace-top-bar-extension";
import { WorkspaceSidebarExtensionProvider } from "@/components/layout/workspace-sidebar-extension";
import { WorkspaceStorageLimitNotice } from "@/components/layout/workspace-storage-limit-notice";
import { GenerationSuccessNotifier } from "@/components/layout/generation-success-notifier";
import { useWorkspaceDocumentTitle } from "@/hooks/use-workspace-document-title";
import { preloadableLazy } from "@/lib/preloadable-lazy";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";
import { openWorkspaceWallet, WORKSPACE_WALLET_OPEN_EVENT, type WorkspaceWalletOpenDetail } from "@/lib/workspace-wallet";
import { isSpatialWorkbenchPath, workspacePagePath } from "@/lib/workspace-routes";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useUserStore } from "@/stores/use-user-store";

const CanvasDeleteProjectsDialog = lazy(() => import("@/components/canvas/canvas-delete-projects-dialog").then((module) => ({ default: module.CanvasDeleteProjectsDialog })));
type WorkspaceWalletModalProps = ComponentProps<typeof import("@/components/layout/workspace-wallet-modal").WorkspaceWalletModal>;
const LazyWorkspaceWalletModal = preloadableLazy<WorkspaceWalletModalProps>(() => import("@/components/layout/workspace-wallet-modal").then((module) => ({ default: module.WorkspaceWalletModal })));

export const preloadWorkspaceWalletModal = LazyWorkspaceWalletModal.preload;

function DeferredWorkspaceWalletHost() {
    useMembershipBoundary();
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const loggedIn = useUserStore((state) => Boolean(state.user));
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    const [open, setOpen] = useState(false);
    const [requested, setRequested] = useState(false);
    const [openDetail, setOpenDetail] = useState<WorkspaceWalletOpenDetail>({});

    useEffect(() => {
        const handleOpen = (raw: Event) => {
            setOpenDetail((raw as CustomEvent<WorkspaceWalletOpenDetail>).detail || {});
            setRequested(true);
            setOpen(true);
        };
        window.addEventListener(WORKSPACE_WALLET_OPEN_EVENT, handleOpen);
        return () => window.removeEventListener(WORKSPACE_WALLET_OPEN_EVENT, handleOpen);
    }, []);

    useEffect(() => {
        if (pathname !== "/wallet") return;
        const params = new URLSearchParams(search);
        const tabParam = params.get("tab");
        const categoryParam = params.get("category");
        openWorkspaceWallet({
            tab: tabParam === "topup" || tabParam === "redeem" || tabParam === "income" || tabParam === "history" || tabParam === "orders" ? tabParam : undefined,
            category: categoryParam === "credits" || categoryParam === "storage" || categoryParam === "membership" ? categoryParam : undefined,
            paymentOrderId: params.get("paymentOrder") || undefined,
            paymentInvalid: params.get("payment") === "invalid",
        });
        navigate("/", { replace: true });
    }, [navigate, pathname, search]);

    if (!loggedIn || !requested) return null;
    return (
        <Suspense fallback={null}>
            <LazyWorkspaceWalletModal
                open={open}
                creditsEnabled={creditsEnabled}
                initialTab={openDetail.tab}
                initialCategory={openDetail.category}
                pendingPaymentOrderId={openDetail.paymentOrderId}
                paymentInvalid={openDetail.paymentInvalid}
                onClose={() => {
                    setOpen(false);
                    setOpenDetail({});
                }}
            />
        </Suspense>
    );
}

export function AppWorkspaceShell({ children }: { children: ReactNode }) {
    const { t } = useTranslation();
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    const [mobileSidebarExpanded, setMobileSidebarExpanded] = useState(false);
    const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(readWorkspaceSidebarCollapsed);
    const userId = useUserStore((state) => state.user?.id);
    const sessionHydrated = useUserStore((state) => state.hydrated);
    const deleteDialogOpen = useCanvasUiStore((state) => state.deleteProjectIds.length > 0);
    const mobileViewport = useMediaQuery("(max-width: 1023px)");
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
    const spatialWorkbench = isSpatialWorkbenchPath(pathname);
    const creationWorkspace = pagePath === "/" || pagePath === "/create";
    const studioAurora = !hideChrome && !creationWorkspace && !/^\/(?:assets|skills|inspirations|settings|login|register)(?:\/|$)/.test(pagePath);
    const effectiveSidebarCollapsed = !mobileViewport && desktopSidebarCollapsed;

    useEffect(() => {
        setMobileSidebarExpanded(false);
    }, [pathname, search, mobileViewport]);

    useEffect(() => {
        if (!mobileViewport || !mobileSidebarExpanded) return;
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            setMobileSidebarExpanded(false);
            document.querySelector<HTMLButtonElement>(".app-workspace-mobile-menu")?.focus();
        };
        window.addEventListener("keydown", closeOnEscape);
        return () => window.removeEventListener("keydown", closeOnEscape);
    }, [mobileViewport, mobileSidebarExpanded]);

    const toggleSidebar = () => {
        if (mobileViewport) {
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
        if (mobileViewport) {
            setMobileSidebarExpanded(false);
            return;
        }
        setDesktopSidebarCollapsed(true);
        writeWorkspaceSidebarCollapsed(true);
    };

    const handleNavClick = () => {
        if (mobileViewport) setMobileSidebarExpanded(false);
    };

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
                <WorkspaceSidebarExtensionProvider collapsed={effectiveSidebarCollapsed} onExpand={expandDesktopSidebar} onNavigate={handleNavClick}>
                    <div className={cn("app-workspace-shell flex h-dvh min-h-0 w-full flex-col overflow-hidden", spatialWorkbench && "is-spatial", creationWorkspace && "is-creation-workspace", studioAurora && "is-studio-aurora")}>
                        {!hideChrome && mobileSidebarExpanded ? <button type="button" className="app-workspace-sidebar-scrim lg:hidden" aria-label={t("shell.collapseSidebar")} onClick={() => setMobileSidebarExpanded(false)} /> : null}

                        {showGlobalTopBar ? <BannerAnnouncementsSlider /> : null}

                        <div className="app-workspace-main-row flex min-h-0 min-w-0 flex-1 overflow-hidden">
                            {!hideChrome ? (
                                <aside className={cn("app-workspace-sidebar flex h-full shrink-0 flex-col overflow-hidden", mobileSidebarExpanded && "is-mobile-expanded", effectiveSidebarCollapsed && "is-collapsed")}>
                                    <WorkspaceSidebarNav collapsed={effectiveSidebarCollapsed} onNavigate={handleNavClick} onExpand={expandDesktopSidebar} onCollapse={collapseSidebar} />
                                </aside>
                            ) : null}

                            <div className="app-workspace-stage relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                                {studioAurora ? (
                                    <div className="creation-aurora-backdrop is-studio" aria-hidden="true">
                                        <span className="creation-aurora-orb is-1" />
                                        <span className="creation-aurora-orb is-2" />
                                        <span className="creation-aurora-orb is-3" />
                                        <span className="creation-aurora-orb is-4" />
                                        <span className="creation-aurora-frost" />
                                    </div>
                                ) : null}
                                {showGlobalTopBar ? <WorkspaceTopBar sidebarOpen={mobileViewport ? mobileSidebarExpanded : !effectiveSidebarCollapsed} onToggleSidebar={toggleSidebar} /> : null}
                                <div className={cn("relative min-h-0 min-w-0 flex-1 overflow-hidden", studioAurora && "z-10", showGlobalTopBar && "workspace-route-content")}>{children}</div>
                            </div>
                        </div>
                    </div>
                </WorkspaceSidebarExtensionProvider>
            </WorkspaceTopBarExtensionProvider>
            {sessionHydrated && deleteDialogOpen ? (
                <Suspense fallback={null}>
                    <CanvasDeleteProjectsDialog key={userId || "guest"} />
                </Suspense>
            ) : null}
            <DeferredWorkspaceWalletHost />
            <WorkspaceStorageLimitNotice />
            <GenerationSuccessNotifier />
            <ModelSetupGuide hidden={episodeCut || pathname === "/login" || pathname === "/register" || pathname.startsWith("/admin") || pathname.startsWith("/teams")} />
        </>
    );
}
