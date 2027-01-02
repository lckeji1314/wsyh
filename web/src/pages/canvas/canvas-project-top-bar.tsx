import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Clapperboard, CloudDownload, CopyPlus, Ellipsis, Focus, Folder, ImagePlus, Workflow, LoaderCircle, PanelsLeftBottom, Search, Share2 } from "lucide-react";
import { Button, Dropdown } from "antd";
import { Link } from "react-router";
import { workspacePath } from "@/lib/workspace-routes";
import { AntTooltip as Tooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { BrandLogo } from "@/components/brand/brand-logo";

import { WorkspaceAccountMenu } from "@/components/layout/workspace-account-menu";
import { WorkspaceCreditGiftMark } from "@/components/layout/workspace-credit-gift-mark";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";
import type { CanvasContextSummary } from "@/lib/canvas/canvas-context-summary";
import { canvasDockStyle } from "@/lib/canvas/canvas-aceternity-style";
import type { CanvasShortDramaProgress } from "@/lib/canvas/canvas-short-drama";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { CanvasProjectTabs, type CanvasProjectTabsProps } from "./canvas-project-tabs";
import { useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { lazyModal } from "@/components/ui/lazy-surface";

const CanvasShortcutsModal = lazyModal(async () => (await import("./canvas-shortcuts-modal")).CanvasShortcutsModal);

export type CanvasProjectView = "canvas" | "assets";

type CanvasProjectHeadingProps = CanvasProjectTabsProps & {
    syncIcon?: ReactNode;
    projectContext?: CanvasContextSummary & { projectId: string; projectName: string; kind?: "drama" };
};

type CanvasTopBarProps = Pick<CanvasProjectHeadingProps, "view" | "onViewChange" | "onOpenSearch"> & {
    projectHeading?: ReactNode;
    onImportLibTV: () => void;
    onImportTapNow: () => void;
    onImportJimeng: () => void;
    onImportCanvas?: () => void;
    onShare?: () => void;
    shortcutRequestNonce: number;
    onEnterFocusMode: () => void;
    shortDramaGuide?: { progress: CanvasShortDramaProgress; collapsed: boolean; onToggle: () => void };
};

export function CanvasProjectHeading({ syncIcon, projectContext, ...tabs }: CanvasProjectHeadingProps) {
    const theme = canvasThemes[useCanvasThemeStore((state) => state.theme)];
    const projectName = projectContext?.projectName.trim() || "未命名项目";
    const projectHint = projectContext?.kind === "drama" ? `打开短剧制作台：${projectName}` : `返回项目：${projectName}`;
    const projectLabel = (
        <>
            <Folder size={15} aria-hidden />
            <span>{projectName}</span>
        </>
    );

    return (
        <div
            className="canvas-project-title-slot pointer-events-auto"
            data-canvas-no-zoom
            style={
                {
                    color: `var(--canvas-frame-ink, ${theme.node.text})`,
                    "--canvas-project-muted": `var(--canvas-frame-muted, ${theme.node.muted})`,
                    "--canvas-project-divider": theme.toolbar.border,
                    "--dock-command-hover": theme.toolbar.itemHover,
                } as CSSProperties
            }
        >
            <Link to={workspacePath("/")} className="canvas-topbar-home-link" aria-label="返回创作台" title="返回创作台">
                <BrandLogo className="size-5" />
            </Link>
            <span className="canvas-topbar-project-divider is-home" aria-hidden />
            {projectContext ? (
                <Link to={workspacePath(`/projects/${encodeURIComponent(projectContext.projectId)}`)} className="canvas-topbar-project-name" title={projectHint} aria-label={projectHint}>
                    {projectLabel}
                </Link>
            ) : (
                <button type="button" className="canvas-topbar-project-name" title="独立画布，返回画布库" aria-label="未命名项目，返回画布库" disabled={!tabs.ready} onClick={() => void tabs.onNavigate({ type: "library" })}>
                    {projectLabel}
                </button>
            )}
            <span className="canvas-topbar-project-divider" aria-hidden />
            <CanvasProjectTabs key={tabs.scope} {...tabs} />
            {syncIcon ? <div className="canvas-topbar-sync">{syncIcon}</div> : null}
            {projectContext ? (
                <button type="button" className="canvas-topbar-project-context" onClick={tabs.onOpenSearch} title="搜索并定位章节或镜头">
                    {projectContext.chapterLabel || `${projectContext.nodeCount} 个节点`}
                    {projectContext.shotLabel ? ` · ${projectContext.shotLabel}` : ""}
                    {projectContext.selectedCount ? ` · 已选 ${projectContext.selectedCount}` : ""}
                </button>
            ) : null}
        </div>
    );
}

export function CanvasTopBar({ projectHeading, view, onViewChange, onOpenSearch, onImportLibTV, onImportTapNow, onImportJimeng, onImportCanvas, onShare, shortcutRequestNonce, onEnterFocusMode, shortDramaGuide }: CanvasTopBarProps) {
    const theme = canvasThemes[useCanvasThemeStore((state) => state.theme)];
    const dockStyle = { ...canvasDockStyle(theme, theme.node.text), background: undefined, boxShadow: undefined, borderColor: undefined };
    const user = useUserStore((state) => state.user);
    const shareLabel = user?.role === "admin" ? "发布与分享" : "分享画布";
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const teamsEnabled = useUserStore((state) => state.features.teamsEnabled);
    const compact = useMediaQuery("(max-width: 767px)");
    const { availableMicrocredits, refreshing } = useWalletBalance(user?.id || "", creditsEnabled);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [importMenuOpen, setImportMenuOpen] = useState(false);

    useEffect(() => {
        if (shortcutRequestNonce > 0) setShortcutsOpen(true);
    }, [shortcutRequestNonce]);

    return (
        <>
            <header aria-label="画布顶部功能区" className="canvas-topbar pointer-events-none absolute inset-x-0 top-0 z-[var(--z-toolbar)] grid h-[var(--canvas-topbar-h)] grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center">
                <div className="canvas-topbar-heading-track min-w-0">{projectHeading}</div>

                <CanvasViewSwitch view={view} onChange={onViewChange} dockStyle={dockStyle} theme={theme} />

                <div className="canvas-topbar-cluster canvas-topbar-tools-cluster pointer-events-auto col-start-3 row-start-1 flex items-center gap-2 justify-self-end" style={dockStyle}>
                    {compact ? (
                        <div className="canvas-topbar-desktop-actions contents">
                            <Dropdown
                                trigger={["click"]}
                                placement="bottomRight"
                                rootClassName="canvas-mobile-actions-menu"
                                menu={{
                                    style: { maxHeight: "calc(100dvh - var(--canvas-topbar-h) - var(--space-4))", overflowY: "auto", overscrollBehavior: "contain" },
                                    items: [
                                        { key: "search", icon: <Search className="size-4" />, label: "搜索节点", onClick: onOpenSearch },
                                        { key: "focus", icon: <Focus className="size-4" />, label: "进入专注模式", onClick: onEnterFocusMode },
                                        ...(onShare ? [{ key: "share", icon: <Share2 className="size-4" />, label: shareLabel, onClick: onShare }] : []),
                                        ...(shortDramaGuide ? [{ key: "guide", icon: <Clapperboard className="size-4" />, label: shortDramaGuide.collapsed ? "展开短剧流程" : "收起短剧流程", onClick: shortDramaGuide.onToggle }] : []),
                                        { type: "divider" },
                                        ...(onImportCanvas ? [{ key: "canvas-zip", icon: <CopyPlus className="size-4" />, label: "导入画布 ZIP", onClick: onImportCanvas }] : []),
                                        { key: "libtv", icon: <CopyPlus className="size-4" />, label: "导入 LibTV 画布", onClick: onImportLibTV },
                                        { key: "tapnow", icon: <CloudDownload className="size-4" />, label: "导入 TapNow 画布", onClick: onImportTapNow },
                                        { key: "jimeng", icon: <ImagePlus className="size-4" />, label: "导入即梦画布", onClick: onImportJimeng },
                                    ],
                                }}
                            >
                                <button type="button" className="canvas-topbar-action canvas-mobile-actions-trigger grid place-items-center rounded-full" aria-label="画布操作">
                                    <Ellipsis className="size-5" />
                                </button>
                            </Dropdown>
                            <WorkspaceAccountMenu showWallet={creditsEnabled} showSpaceCredits={creditsEnabled && teamsEnabled} />
                        </div>
                    ) : (
                        <div className="canvas-topbar-desktop-actions contents">
                            <div className="canvas-topbar-island">
                                <CanvasTopBarTooltip label="搜索画布节点">
                                    <Button type="text" className="canvas-topbar-action" icon={<Search className="size-4" />} onClick={onOpenSearch} aria-label="搜索画布节点" />
                                </CanvasTopBarTooltip>
                                <CanvasTopBarTooltip label="导入第三方画布" suppressed={importMenuOpen}>
                                    <Dropdown
                                        trigger={["click"]}
                                        placement="bottomRight"
                                        onOpenChange={setImportMenuOpen}
                                        menu={{
                                            items: [
                                                ...(onImportCanvas ? [{ key: "canvas-zip", icon: <CopyPlus className="size-4" />, label: "导入画布 ZIP", onClick: onImportCanvas }] : []),
                                                { key: "libtv", icon: <CopyPlus className="size-4" />, label: "导入 LibTV 画布", onClick: onImportLibTV },
                                                { key: "tapnow", icon: <CloudDownload className="size-4" />, label: "导入 TapNow 画布", onClick: onImportTapNow },
                                                { key: "jimeng", icon: <ImagePlus className="size-4" />, label: "导入即梦画布", onClick: onImportJimeng },
                                            ],
                                        }}
                                    >
                                        <Button type="text" className="canvas-topbar-action canvas-topbar-import-button" icon={<CloudDownload className="size-4" />} aria-label="导入第三方画布">
                                            <span className="hidden xl:inline">导入</span>
                                        </Button>
                                    </Dropdown>
                                </CanvasTopBarTooltip>
                                <CanvasTopBarTooltip label="进入专注模式（Shift + Ctrl/Cmd + F）">
                                    <Button type="text" className="canvas-topbar-action" icon={<Focus className="size-4" />} onClick={onEnterFocusMode} aria-label="进入专注模式" />
                                </CanvasTopBarTooltip>
                                {shortDramaGuide ? (
                                    <CanvasTopBarTooltip label={shortDramaGuide.collapsed ? "展开短剧流程" : "收起短剧流程"}>
                                        <Button
                                            type="text"
                                            className="canvas-topbar-action px-2"
                                            style={{ color: theme.node.text, background: shortDramaGuide.collapsed ? undefined : theme.toolbar.activeBg }}
                                            icon={<Clapperboard className="size-4" />}
                                            onClick={shortDramaGuide.onToggle}
                                            aria-label="短剧流程"
                                            aria-pressed={!shortDramaGuide.collapsed}
                                        >
                                            <span className="tabular-nums">{shortDramaGuide.progress.completedCount}/5</span>
                                        </Button>
                                    </CanvasTopBarTooltip>
                                ) : null}
                            </div>

                            <div className="canvas-topbar-island">
                                {user && creditsEnabled ? (
                                    <CanvasTopBarTooltip label="打开积分中心">
                                        <button
                                            type="button"
                                            className="canvas-topbar-action canvas-topbar-wallet inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs tabular-nums"
                                            aria-label="打开积分中心"
                                            onClick={() => openWorkspaceWallet()}
                                        >
                                            {refreshing && availableMicrocredits === null ? <LoaderCircle className="size-3.5 animate-spin opacity-60" /> : <WorkspaceCreditGiftMark className="is-compact" />}
                                            <span>{availableMicrocredits === null ? "--" : (availableMicrocredits / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 3 })}</span>
                                        </button>
                                    </CanvasTopBarTooltip>
                                ) : null}
                                {user && <WorkspaceAccountMenu showSpaceCredits={creditsEnabled && teamsEnabled} />}
                                {onShare && (
                                    <CanvasTopBarTooltip label={shareLabel}>
                                        <button
                                            type="button"
                                            className="canvas-topbar-action canvas-topbar-share inline-flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-lg px-3 text-xs"
                                            style={{ "--share-ink": theme.canvas.background, "--share-bg": theme.node.text } as CSSProperties}
                                            onClick={onShare}
                                            aria-label={shareLabel}
                                        >
                                            {shareLabel}
                                        </button>
                                    </CanvasTopBarTooltip>
                                )}
                            </div>
                        </div>
                    )}
                </div>
            </header>
            <CanvasShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </>
    );
}

function CanvasViewSwitch({ view, onChange, dockStyle, theme }: { view: CanvasProjectView; onChange: (view: CanvasProjectView) => void; dockStyle: CSSProperties; theme: CanvasTheme }) {
    return (
        <div
            role="group"
            aria-label="切换画布与资产视图"
            className="canvas-topbar-view-switch pointer-events-auto col-start-2 row-start-1 inline-flex items-center justify-self-center"
            style={{ ...dockStyle, color: `var(--canvas-frame-ink, ${theme.node.text})` }}
        >
            <button type="button" className="canvas-topbar-view-segment" aria-pressed={view === "canvas"} aria-label="切换到画布视图" onClick={() => onChange("canvas")}>
                <Workflow className="size-3.5" aria-hidden />
                <span>画布</span>
            </button>
            <button type="button" className="canvas-topbar-view-segment" aria-pressed={view === "assets"} aria-label="切换到资产视图" onClick={() => onChange("assets")}>
                <PanelsLeftBottom className="size-3.5" aria-hidden />
                <span>资产</span>
            </button>
        </div>
    );
}

function CanvasTopBarTooltip({ label, suppressed = false, children }: { label: string; suppressed?: boolean; children: ReactNode }) {
    return (
        <Tooltip title={suppressed ? null : label} placement="bottom" mouseLeaveDelay={0} styles={{ root: { pointerEvents: "none" } }}>
            <span className="relative inline-flex">{children}</span>
        </Tooltip>
    );
}
