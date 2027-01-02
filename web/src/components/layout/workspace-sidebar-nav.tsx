import { ChevronRight, Clapperboard, Image as ImageIcon, PanelLeftClose, ShoppingBag, UserRound, Users, Wallet } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";

import { BrandLogoFrame } from "@/components/brand/brand-logo";
import { Kbd } from "@/components/ui/base/kbd";
import { navigationTools, type NavigationToolSlug } from "@/constant/navigation-tools";
import { useWorkspaceLogout } from "@/hooks/use-workspace-logout";
import { aceternityMotion } from "@/lib/aceternity-motion";
import { cn } from "@/lib/utils";
import { preloadWorkspaceRoute } from "@/lib/workspace-route-modules";
import { useUserStore, type FeatureAvailability } from "@/stores/use-user-store";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { LanguageMenu } from "./language-menu";
import { SystemAnnouncementCenter } from "./system-announcement-center";
import { WorkspaceAccountMenu } from "./workspace-account-menu";
import { WorkspaceSidebarCheckin } from "./workspace-sidebar-checkin";
import { WorkspaceSidebarExtensionSlot } from "./workspace-sidebar-extension";
import { mediaParseQuery } from "@/services/api/media-parse";
import { trackSiteTrafficAction } from "@/services/site-traffic";
import { WorkspaceSidebarHistory } from "./workspace-sidebar-history";
import { teamIdFromPath } from "@/lib/team-query-keys";
import "./workspace-sidebar-history.css";

export type WorkspaceNavItem = {
    id: string;
    title: string;
    icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
    to?: string;
    shortcut?: string;
    badge?: string | number;
    tag?: "New" | "Hot";
    action?: "logout";
    children?: WorkspaceNavItem[];
};

type WorkspaceNavGroup = {
    heading?: string;
    items: WorkspaceNavItem[];
};

// 收起侧栏时只显示短名称。
const COLLAPSED_TITLE_KEYS: Record<string, string> = {
    home: "nav.collapsed.home",
    projects: "nav.collapsed.projects",
    canvas: "nav.collapsed.canvas",
    ecommerce: "create.shell.shopShort",
    "digital-human": "create.shell.avatarsShort",
    "team-members": "create.shell.membersShort",
    "team-wallet": "shell.credits",
    remake: "nav.collapsed.remake",
    assets: "nav.collapsed.assets",
    skills: "nav.collapsed.skills",
    plugins: "nav.collapsed.plugins",
    mcp: "nav.collapsed.mcp",
    tasks: "nav.collapsed.tasks",
};

function toolItem(slug: NavigationToolSlug, to: string, t: TFunction): WorkspaceNavItem {
    const tool = navigationTools.find((item) => item.slug === slug);
    return { id: slug, title: tool ? t(tool.labelKey) : slug, icon: tool?.icon, to };
}

function buildNav(features: FeatureAvailability, isGuest: boolean, t: TFunction, showParser: boolean): WorkspaceNavGroup[] {
    const studioItems: WorkspaceNavItem[] = [
        ...(features.shortDramaEnabled ? [{ ...toolItem("projects", "/projects", t), title: t("nav.sidebar.projects") }] : []),
        ...(features.ecommerceEnabled || isGuest ? [{ id: "ecommerce", title: t("nav.sidebar.ecommerce"), icon: ShoppingBag, to: "/ecommerce" }] : []),
        { id: "digital-human", title: t("nav.sidebar.digitalHuman"), icon: UserRound, to: "/digital-human", tag: "New" },
        ...(!isGuest || showParser ? [{ id: "remake", title: t("nav.sidebar.remake"), icon: Clapperboard, to: isGuest ? "/toolbox/media-parse" : "/remake" }] : []),
    ];
    return [
        {
            items: [
                { ...toolItem("create", "/", t), id: "home", title: t("nav.sidebar.home") },
                { ...toolItem("canvas", "/canvas", t), title: t("nav.sidebar.canvas") },
            ],
        },
        ...(studioItems.length
            ? [
                  {
                      heading: t("nav.sidebar.headingStudios"),
                      items: studioItems,
                  },
              ]
            : []),
        {
            heading: t("nav.sidebar.headingTools"),
            items: [
                { ...toolItem("skills", "/skills", t), title: t("nav.sidebar.skills") },
                { ...toolItem("assets", "/assets", t), title: t("nav.sidebar.assets") },
                { ...toolItem("mcp", "/mcp", t), title: t("nav.sidebar.mcp") },
                ...(features.pluginCenterEnabled && !isGuest ? [{ ...toolItem("plugins", "/plugins", t), title: t("nav.sidebar.plugins") }] : []),
                ...(!isGuest && features.taskCenterEnabled ? [{ id: "tasks", title: t("nav.sidebar.history"), icon: ImageIcon, to: "/tasks" }] : []),
            ],
        },
    ];
}

function WorkspaceBrand({ collapsed, notification, onNavigate, onExpand, onCollapse }: { collapsed: boolean; notification?: ReactNode; onNavigate: () => void; onExpand: () => void; onCollapse: () => void }) {
    const appearance = useAppearanceStore((state) => state.appearance);
    const { t } = useTranslation();
    const expandRef = useRef<HTMLButtonElement>(null);
    const collapseRef = useRef<HTMLButtonElement>(null);
    const focusAfterToggle = useRef<"expand" | "collapse" | null>(null);

    useLayoutEffect(() => {
        const destination = focusAfterToggle.current;
        focusAfterToggle.current = null;
        if (destination === "expand" && collapsed) expandRef.current?.focus({ preventScroll: true });
        if (destination === "collapse" && !collapsed) collapseRef.current?.focus({ preventScroll: true });
    }, [collapsed]);
    const mark = <BrandLogoFrame className="app-workspace-brand-mark grid shrink-0 place-items-center" logoClassName="size-6 object-contain" alt="" />;
    return (
        <div className={cn("app-workspace-sidebar-brand-row relative shrink-0", collapsed && "is-collapsed")}>
            {collapsed ? (
                <button
                    ref={expandRef}
                    type="button"
                    className="app-workspace-sidebar-brand-button group"
                    aria-label={t("shell.expandSidebarMenu")}
                    title={t("shell.expandSidebarMenu")}
                    aria-expanded={false}
                    onClick={() => {
                        focusAfterToggle.current = document.activeElement === expandRef.current ? "collapse" : null;
                        onExpand();
                    }}
                >
                    {mark}
                </button>
            ) : (
                <>
                    <Link to="/" onClick={onNavigate} className="app-workspace-sidebar-brand-button group" aria-label={t("shell.brandHome", { brand: appearance.brandName })}>
                        {mark}
                        <span className="app-workspace-brand-wordmark truncate">{appearance.brandName}</span>
                    </Link>
                    {notification}
                    <button
                        ref={collapseRef}
                        type="button"
                        className="app-workspace-sidebar-collapse-toggle"
                        aria-label={t("shell.collapseSidebar")}
                        title={t("shell.collapseSidebar")}
                        aria-expanded={true}
                        onClick={() => {
                            focusAfterToggle.current = document.activeElement === collapseRef.current ? "expand" : null;
                            onCollapse();
                        }}
                    >
                        <PanelLeftClose aria-hidden="true" />
                    </button>
                </>
            )}
        </div>
    );
}

function NavItem({ item, activeId, onSelect, onLogout, level = 0, collapsed = false }: { item: WorkspaceNavItem; activeId: string; onSelect: (id: string) => void; onLogout: () => void; level?: number; collapsed?: boolean }) {
    const { t } = useTranslation();
    const isActive = activeId === item.id || (item.id === "settings" && activeId.startsWith("settings:"));
    const hasChildren = Boolean(item.children?.length);
    const [isOpen, setIsOpen] = useState(false);
    const reducedMotion = useReducedMotion();

    // 激活分支自动展开（如设置分区子项），保证当前位置可见。
    useEffect(() => {
        if (isActive && hasChildren) setIsOpen(true);
    }, [isActive, hasChildren]);

    const Icon = item.icon;
    const rowStyle = !collapsed && level ? ({ paddingLeft: `${level * 12 + 8}px` } as CSSProperties) : undefined;

    const collapsedTitle = COLLAPSED_TITLE_KEYS[item.id] ? t(COLLAPSED_TITLE_KEYS[item.id]) : item.title;
    const rowContent = (
        <>
            <span className="app-workspace-nav-main flex min-w-0 items-center gap-2">
                {Icon ? (
                    <span className="app-workspace-nav-icon" aria-hidden>
                        <Icon className="size-4.5 shrink-0" strokeWidth={1.8} />
                    </span>
                ) : (
                    <span className="size-1.5 shrink-0 rounded-full bg-current opacity-40" aria-hidden />
                )}
                <span className="app-workspace-nav-title truncate">{collapsed ? collapsedTitle : item.title}</span>
            </span>
            <span className="app-workspace-nav-meta flex shrink-0 items-center gap-2">
                {item.shortcut ? <Kbd className="invisible inline-flex group-hover:visible group-focus-within:visible">{item.shortcut}</Kbd> : null}
                {item.badge !== undefined ? <span className="flex min-w-5 items-center justify-center rounded-full bg-primary/10 px-2 py-0.5 text-[var(--fs-tiny)] font-medium tabular-nums text-primary">{item.badge}</span> : null}
                {!collapsed && item.tag ? (
                    <span className="app-workspace-nav-tag" data-kind={item.tag}>
                        {t(item.tag === "New" ? "create.shell.newTag" : "create.shell.hotTag")}
                    </span>
                ) : null}
                {hasChildren ? <ChevronRight className={cn("size-3.5 shrink-0 text-foreground/40 transition-transform duration-200", isOpen && "rotate-90")} strokeWidth={2} /> : null}
            </span>
        </>
    );

    const rowClassName = cn("app-workspace-nav-link group relative isolate flex w-full items-center justify-between gap-2 select-none", collapsed && "is-collapsed", isActive && "is-active");
    const activePill = isActive ? <motion.span layoutId="workspace-nav-active-pill" className="app-workspace-nav-active-pill" aria-hidden transition={{ duration: reducedMotion ? 0 : 0.18, ease: aceternityMotion.easing.enter }} /> : null;

    const handleClick = () => {
        if (item.action === "logout") {
            onLogout();
            return;
        }
        if (hasChildren) {
            setIsOpen((open) => !open);
            return;
        }
        if (item.to === "/" || item.to === "/create") trackSiteTrafficAction("open_create");
        if (item.to === "/ecommerce") trackSiteTrafficAction("open_ecommerce");
        onSelect(item.id);
    };

    // 局部 const：闭包内 TS 保留窄化，供 preload 回调使用。
    const linkTo = item.to;

    return (
        <div className="flex w-full flex-col">
            {linkTo ? (
                <Link
                    to={linkTo}
                    aria-current={isActive ? "page" : undefined}
                    className={rowClassName}
                    data-nav-id={item.id}
                    style={rowStyle}
                    aria-label={collapsed ? item.title : undefined}
                    title={collapsed ? item.title : undefined}
                    onClick={handleClick}
                    onFocus={() => preloadWorkspaceRoute(linkTo)}
                    onPointerDown={() => preloadWorkspaceRoute(linkTo, "navigate")}
                    onPointerEnter={() => preloadWorkspaceRoute(linkTo)}
                >
                    {activePill}
                    {rowContent}
                </Link>
            ) : (
                <button
                    type="button"
                    className={rowClassName}
                    data-nav-id={item.id}
                    style={rowStyle}
                    aria-label={collapsed ? item.title : undefined}
                    title={collapsed ? item.title : undefined}
                    onClick={handleClick}
                    aria-expanded={hasChildren ? isOpen : undefined}
                >
                    {activePill}
                    {rowContent}
                </button>
            )}

            {hasChildren && !collapsed ? (
                <div className={cn("grid transition-[grid-template-rows,opacity] duration-200 ease-in-out", isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}>
                    <div className="relative flex min-h-0 flex-col gap-0.5 overflow-hidden pt-0.5">
                        {item.children!.map((child) => (
                            <NavItem key={child.id} item={child} activeId={activeId} onSelect={onSelect} onLogout={onLogout} level={level + 1} collapsed={false} />
                        ))}
                    </div>
                </div>
            ) : null}
        </div>
    );
}

function NavGroup({ group, activeId, onNavigate, onLogout, collapsed }: { group: WorkspaceNavGroup; activeId: string; onNavigate: () => void; onLogout: () => void; collapsed: boolean }) {
    return (
        <div className="app-workspace-nav-group flex shrink-0 flex-col" data-nav-group-heading={group.heading || ""}>
            {!collapsed && group.heading ? <div className="app-workspace-nav-group-label">{group.heading}</div> : null}
            <div className="flex flex-col gap-0.5">
                {group.items.map((item) => (
                    <NavItem key={item.id} item={item} activeId={activeId} onSelect={onNavigate} onLogout={onLogout} collapsed={collapsed} />
                ))}
            </div>
        </div>
    );
}

export function workspaceNavActiveId(pathname: string, section?: string | null) {
    const [slug = "home", tool] = pathname.split("/").filter(Boolean);
    if (slug === "create") return "home";
    if (slug === "toolbox" && tool === "media-parse") return "remake";
    return slug === "settings" && section ? `settings:${section}` : slug;
}

export function WorkspaceSidebarNav({ collapsed, mobileViewport, drawerOpen, onNavigate, onExpand, onCollapse }: { collapsed: boolean; mobileViewport: boolean; drawerOpen: boolean; onNavigate: () => void; onExpand: () => void; onCollapse: () => void }) {
    const { pathname } = useLocation();
    const [searchParams] = useSearchParams();
    const features = useUserStore((state) => state.features);
    const user = useUserStore((state) => state.user);
    const { handleLogout } = useWorkspaceLogout();
    const { t, i18n } = useTranslation();
    const teamId = features.teamsEnabled ? teamIdFromPath(pathname) : undefined;
    const { data: parser } = useQuery({ ...mediaParseQuery, enabled: !user && !teamIdFromPath(pathname) });
    const showParser = parser?.enabled === true;
    const personalGroups = useMemo(() => buildNav(features, !user, t, showParser), [features, user, t, i18n.language, showParser]);
    const base = teamId ? `/teams/${encodeURIComponent(teamId)}` : "";
    const groups = useMemo<WorkspaceNavGroup[]>(
        () =>
            teamId
                ? [
                      {
                          items: [
                              ...personalGroups
                                  .flatMap((group) => group.items)
                                  .filter((item) => item.id === "canvas" || item.id === "assets" || (features.creditsEnabled && item.id === "home"))
                                  .map((item) => ({ ...item, to: `${base}${item.id === "home" ? "/create" : item.to}` })),
                              { id: "team-members", title: t("create.shell.teamMembers"), icon: Users, to: `${base}/members` },
                              ...(features.creditsEnabled ? [{ id: "team-wallet", title: t("create.shell.teamCredits"), icon: Wallet, to: `${base}/wallet` }] : []),
                          ],
                      },
                  ]
                : personalGroups,
        [base, features.creditsEnabled, personalGroups, teamId, t],
    );
    const section = pathname.slice(base.length).split("/")[1];
    const activeId = teamId && (section === "members" || section === "wallet") ? `team-${section}` : pathname === "/teams" ? "teams" : workspaceNavActiveId(pathname.slice(base.length) || "/canvas", searchParams.get("section"));

    const scrollRef = useRef<HTMLDivElement>(null);
    const sectionsRef = useRef<HTMLDivElement>(null);
    const scrollFrameRef = useRef(0);
    const [scrollState, setScrollState] = useState({ hasTopFade: false, hasBottomFade: false });
    const updateScrollState = useCallback(() => {
        const element = scrollRef.current;
        if (!element) return;
        const { scrollTop, scrollHeight, clientHeight } = element;
        const next = {
            hasTopFade: scrollTop > 0,
            hasBottomFade: scrollTop + clientHeight < scrollHeight - 1,
        };
        setScrollState((previous) => (previous.hasTopFade === next.hasTopFade && previous.hasBottomFade === next.hasBottomFade ? previous : next));
    }, []);
    const handleScroll = useCallback(() => {
        if (scrollFrameRef.current) return;
        scrollFrameRef.current = window.requestAnimationFrame(() => {
            scrollFrameRef.current = 0;
            updateScrollState();
        });
    }, [updateScrollState]);
    useEffect(() => {
        handleScroll();
        const element = scrollRef.current;
        if (!element) return;
        const observer = new MutationObserver(handleScroll);
        observer.observe(element, { childList: true, subtree: true });
        const resizeObserver = new ResizeObserver(handleScroll);
        resizeObserver.observe(element);
        if (sectionsRef.current) resizeObserver.observe(sectionsRef.current);
        return () => {
            observer.disconnect();
            resizeObserver.disconnect();
            if (scrollFrameRef.current) window.cancelAnimationFrame(scrollFrameRef.current);
            scrollFrameRef.current = 0;
        };
    }, [groups, handleScroll]);

    // 移动端由顶栏承载公告与账户，抽屉打开时才挂载积分入口。
    const notification = !mobileViewport && user ? <SystemAnnouncementCenter key={`announcements-${user.id}`} userId={user.id} className="app-workspace-sidebar-notification" autoOpen /> : null;
    const showCredits = Boolean(user && features.creditsEnabled && (!mobileViewport || drawerOpen));

    return (
        <div className={cn("app-workspace-sidebar-nav flex h-full shrink-0 flex-col", collapsed && "is-collapsed")}>
            <WorkspaceBrand collapsed={collapsed} notification={collapsed ? null : notification} onNavigate={onNavigate} onExpand={onExpand} onCollapse={onCollapse} />

            <LayoutGroup id="workspace-sidebar-nav">
                <div
                    ref={scrollRef}
                    onScroll={handleScroll}
                    className={cn(
                        "app-workspace-sidebar-scroll-area flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pb-3 pt-4",
                        collapsed && "is-collapsed",
                        scrollState.hasTopFade && "has-top-fade",
                        scrollState.hasBottomFade && "has-bottom-fade",
                    )}
                >
                    <div ref={sectionsRef} className="app-workspace-sidebar-sections">
                        <nav className="app-workspace-sidebar-navigation" aria-label={t("nav.sections.create")}>
                            {groups.map((group, index) => (
                                <NavGroup key={index} group={group} activeId={activeId} onNavigate={onNavigate} onLogout={() => void handleLogout()} collapsed={collapsed} />
                            ))}
                        </nav>
                        {!teamId && activeId === "home" ? <WorkspaceSidebarExtensionSlot /> : null}
                        {!collapsed && user && !teamId && activeId !== "home" ? <WorkspaceSidebarHistory key={user.id} userId={user.id} onNavigate={onNavigate} /> : null}
                    </div>
                </div>
            </LayoutGroup>

            {(!mobileViewport || showCredits) && (
                <div className="app-workspace-sidebar-footer">
                    {collapsed && notification}
                    {showCredits && <WorkspaceSidebarCheckin key={`credits-${user?.id}`} collapsed={collapsed} onNavigate={onNavigate} />}
                    {!mobileViewport && (
                        <div className="app-workspace-sidebar-identity">
                            <WorkspaceAccountMenu variant="sidebar" collapsed={collapsed} />
                            {!user && <LanguageMenu variant="sidebar" />}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
