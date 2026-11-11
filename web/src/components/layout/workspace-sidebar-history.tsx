import { useInfiniteQuery } from "@tanstack/react-query";
import { App, Dropdown, Input } from "antd";
import { ChevronDown, ChevronUp, Download, FileText, Image as ImageIcon, LoaderCircle, MoreHorizontal, PanelsTopLeft, Pencil, Pin, PinOff, Plus, Search, Trash2, Video } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { cn } from "@/lib/utils";
import { loadCanvasProjectPage } from "@/lib/workspace-route-modules";
import { listRemoteCanvasProjectsPage, type CanvasLibrarySummary } from "@/services/api/user-data";
import { resolveBackendApiUrl } from "@/stores/use-config-store";
import { useCreationSidebarHistory, type CreationSidebarHistorySource } from "@/hooks/use-creation-sidebar-history";
import { useSidebarCanvasActions } from "@/hooks/use-sidebar-canvas-actions";
import { useUserStore } from "@/stores/use-user-store";
import { CanvasNodeType } from "@/types/canvas";

const PAGE_SIZE = 5;

function HistorySection({ title, action, children, loading }: { title: string; action?: ReactNode; children: ReactNode; loading?: boolean }) {
    return (
        <section className="workspace-history-section" aria-label={title} aria-busy={loading || undefined}>
            <header className="workspace-history-heading">
                <h2>{title}</h2>
                {action}
            </header>
            {children}
        </section>
    );
}

function HistorySkeleton() {
    return (
        <div className="workspace-history-list" aria-hidden="true">
            {Array.from({ length: PAGE_SIZE }, (_, index) => (
                <div className="workspace-history-skeleton" key={index}>
                    <span />
                    <span />
                </div>
            ))}
        </div>
    );
}

function HistoryPagination({ hasMore, expanded, loading, failed, onMore, onCollapse }: { hasMore: boolean; expanded: boolean; loading?: boolean; failed?: boolean; onMore: () => void; onCollapse: () => void }) {
    const { t } = useTranslation();
    if (!hasMore && !expanded && !failed) return null;
    return (
        <div className="workspace-history-pagination">
            {hasMore || failed ? (
                <button type="button" className="workspace-history-more" onClick={onMore} disabled={loading}>
                    {loading ? <LoaderCircle className="animate-spin" aria-hidden /> : <ChevronDown aria-hidden />}
                    <span>{t(loading ? "nav.sidebar.loading" : failed ? "common.retry" : "nav.sidebar.loadMore")}</span>
                </button>
            ) : (
                <span />
            )}
            {expanded ? (
                <button type="button" className="workspace-history-more" onClick={onCollapse} disabled={loading}>
                    <ChevronUp aria-hidden />
                    <span>{t("nav.sidebar.showLess")}</span>
                </button>
            ) : null}
        </div>
    );
}

const conversationIcons = { video: Video, image: ImageIcon, text: FileText };

function HistoryRow({
    title,
    to,
    thumbnail,
    kind = "conversation",
    current = false,
    disabled = false,
    actionsDisabled = false,
    pinned = false,
    onNavigate,
    onSelect,
    onPrefetch,
    onRename,
    onTogglePin,
    onExport,
    onDelete,
}: {
    title: string;
    to: string;
    thumbnail: ReactNode;
    kind?: "conversation" | "canvas";
    current?: boolean;
    disabled?: boolean;
    actionsDisabled?: boolean;
    pinned?: boolean;
    onNavigate: () => void;
    onSelect?: () => void;
    onPrefetch?: () => void;
    onRename: (title: string) => Promise<void>;
    onTogglePin?: () => Promise<void>;
    onExport: () => void | Promise<void>;
    onDelete: () => void;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [renaming, setRenaming] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const [pending, setPending] = useState(false);
    const pendingRef = useRef(false);
    const cancelRenameRef = useRef(false);
    const inputRef = useRef<HTMLInputElement>(null);
    const unavailable = actionsDisabled || pending;

    const runAction = async (action: () => void | Promise<void>, fallback: string) => {
        if (pendingRef.current || actionsDisabled) return;
        pendingRef.current = true;
        setPending(true);
        try {
            await action();
        } catch (error) {
            message.error(error instanceof Error ? error.message : fallback);
        } finally {
            pendingRef.current = false;
            setPending(false);
        }
    };
    const beginRename = () => {
        cancelRenameRef.current = false;
        setMenuOpen(false);
        setRenaming(true);
    };
    const commitRename = () => {
        if (cancelRenameRef.current) return;
        const value = inputRef.current?.value.trim() || "";
        if (!value || value === title) {
            setRenaming(false);
            return;
        }
        void runAction(async () => {
            await onRename(value);
            setRenaming(false);
        }, t("create.page.renameFailed"));
    };

    return (
        <li className={cn("workspace-history-row", current && "is-active", menuOpen && "is-menu-open")} aria-busy={pending || undefined}>
            {renaming ? (
                <input
                    ref={inputRef}
                    className="workspace-history-rename-input"
                    defaultValue={title}
                    aria-label={t(kind === "canvas" ? "canvasB.folderCard.canvasName" : "create.history.renameLabel")}
                    maxLength={120}
                    autoFocus
                    readOnly={pending}
                    onFocus={(event) => event.currentTarget.select()}
                    onBlur={commitRename}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") {
                            event.preventDefault();
                            event.currentTarget.blur();
                        } else if (event.key === "Escape" && !pending) {
                            event.preventDefault();
                            cancelRenameRef.current = true;
                            setRenaming(false);
                        }
                    }}
                />
            ) : (
                <>
                    <Link
                        to={to}
                        className={cn("workspace-history-item", current && "is-active")}
                        aria-current={current ? "page" : undefined}
                        aria-disabled={disabled || pending || undefined}
                        title={disabled ? t("nav.sidebar.switchUnavailable") : title}
                        onPointerEnter={onPrefetch}
                        onFocus={onPrefetch}
                        onClick={(event) => {
                            if (disabled || pending) {
                                event.preventDefault();
                                return;
                            }
                            if (onSelect && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
                                event.preventDefault();
                                onSelect();
                            }
                            onNavigate();
                        }}
                    >
                        {thumbnail}
                        <span className="workspace-history-title">{title}</span>
                        {pinned ? <Pin className="workspace-history-pin" aria-label={t("create.history.pinned")} /> : null}
                    </Link>
                    <div className="workspace-history-row-controls">
                        <button type="button" className="workspace-history-rename-action" aria-label={t("create.history.rename")} title={t("create.history.rename")} disabled={unavailable} onClick={beginRename}>
                            <Pencil aria-hidden />
                        </button>
                        <Dropdown
                            trigger={["click"]}
                            placement="bottomRight"
                            open={menuOpen}
                            onOpenChange={setMenuOpen}
                            menu={{
                                items: [
                                    ...(onTogglePin ? [{ key: "pin", label: t(pinned ? "create.history.unpin" : "create.history.pin"), icon: pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" /> }] : []),
                                    { key: "rename", label: t("create.history.rename"), icon: <Pencil className="size-3.5" /> },
                                    { key: "export", label: t(kind === "canvas" ? "canvasB.folderCard.exportCanvas" : "create.history.export"), icon: <Download className="size-3.5" /> },
                                    { key: "delete", label: t(kind === "canvas" ? "common.delete" : "create.history.delete"), danger: true, icon: <Trash2 className="size-3.5" /> },
                                ],
                                onClick: ({ key }) => {
                                    setMenuOpen(false);
                                    if (unavailable) return;
                                    if (key === "rename") beginRename();
                                    else if (key === "pin" && onTogglePin) void runAction(onTogglePin, t("create.history.pinFailed"));
                                    else if (key === "export") void runAction(onExport, t("canvasB.common.exportFailed"));
                                    else if (key === "delete") void runAction(onDelete, t(kind === "canvas" ? "canvasA.deleteProjects.failed" : "create.page.deleteFailed"));
                                },
                            }}
                        >
                            <button
                                type="button"
                                className="workspace-history-actions"
                                aria-label={t(kind === "canvas" ? "canvasB.folderCard.canvasActions" : "create.history.moreActions", { title })}
                                aria-haspopup="menu"
                                aria-expanded={menuOpen}
                                disabled={unavailable}
                            >
                                {pending ? <LoaderCircle className="animate-spin" aria-hidden /> : <MoreHorizontal aria-hidden />}
                            </button>
                        </Dropdown>
                    </div>
                </>
            )}
        </li>
    );
}

function ConversationHistory({ userId, onNavigate, source }: { userId: string; onNavigate: () => void; source?: CreationSidebarHistorySource }) {
    const { t } = useTranslation();
    const history = useCreationSidebarHistory(userId, source);
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
    const [keyword, setKeyword] = useState("");
    const query = keyword.trim().toLowerCase();
    const visibleItems = useMemo(() => (query ? history.items.filter((item) => item.searchable.includes(query)) : history.items), [history.items, query]);
    return (
        <HistorySection
            title={t("nav.sidebar.conversations")}
            loading={history.loading}
            action={
                <Link
                    to="/?conversation=new"
                    className="product-icon-button"
                    aria-label={t("nav.sidebar.newConversation")}
                    title={t(history.canSelect ? "nav.sidebar.newConversation" : "nav.sidebar.switchUnavailable")}
                    aria-disabled={!history.canSelect || undefined}
                    onClick={(event) => {
                        if (!history.canSelect) {
                            event.preventDefault();
                            return;
                        }
                        if (history.onNew && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
                            event.preventDefault();
                            history.onNew();
                        }
                        setKeyword("");
                        setVisibleCount(PAGE_SIZE);
                        onNavigate();
                    }}
                >
                    <Plus aria-hidden />
                </Link>
            }
        >
            <Input
                className="workspace-history-search"
                prefix={<Search aria-hidden />}
                allowClear
                value={keyword}
                placeholder={t("create.history.searchPlaceholder")}
                aria-label={t("create.history.searchLabel")}
                onChange={(event) => {
                    setKeyword(event.target.value);
                    setVisibleCount(PAGE_SIZE);
                }}
            />
            {history.loading ? <HistorySkeleton /> : null}
            {history.error ? (
                <div className="workspace-history-state" role="alert">
                    <span>{t("nav.sidebar.historyFailed")}</span>
                    <button type="button" className="workspace-history-more" disabled={history.loading} onClick={history.refetch}>
                        {t("common.retry")}
                    </button>
                </div>
            ) : null}
            <ul className="workspace-history-list">
                {visibleItems.slice(0, visibleCount).map((item) => {
                    const current = item.id === history.activeId;
                    const disabled = !current && !history.canSelect;
                    const Icon = conversationIcons[item.mode];
                    return (
                        <HistoryRow
                            key={item.id}
                            title={item.title || t("nav.sidebar.newConversation")}
                            to={`/?conversation=${encodeURIComponent(item.id)}`}
                            current={current}
                            disabled={disabled}
                            actionsDisabled={!history.canSelect}
                            pinned={Boolean(item.pinnedAt)}
                            onNavigate={onNavigate}
                            onSelect={history.onSelect ? () => history.onSelect!(item.id) : undefined}
                            onRename={(title) => history.rename(item.id, title)}
                            onTogglePin={() => history.togglePin(item.id)}
                            onExport={() => history.exportConversation(item.id)}
                            onDelete={() => history.deleteConversation(item.id)}
                            thumbnail={
                                <span className="workspace-history-thumb" role="img" aria-label={t(`create.mode.${item.mode}`)}>
                                    <Icon aria-hidden />
                                </span>
                            }
                        />
                    );
                })}
            </ul>
            {!history.loading && !visibleItems.length && !history.error ? (
                <p className="workspace-history-state" role="status">
                    {t(query ? "create.history.noMatch" : "nav.sidebar.noConversations")}
                </p>
            ) : null}
            <HistoryPagination hasMore={visibleItems.length > visibleCount} expanded={visibleCount > PAGE_SIZE} onMore={() => setVisibleCount((count) => count + PAGE_SIZE)} onCollapse={() => setVisibleCount(PAGE_SIZE)} />
        </HistorySection>
    );
}

function CanvasThumbnail({ project }: { project: CanvasLibrarySummary }) {
    const image = project.previewNodes.find((node) => node.type === CanvasNodeType.Image && (node.metadata?.storageKey || node.metadata?.previewContent || node.metadata?.content));
    const fallback = <PanelsTopLeft />;
    return (
        <span className="workspace-history-thumb" aria-hidden>
            {image ? (
                <CachedResourceImage storageKey={image.metadata?.storageKey} src={resolveBackendApiUrl(image.metadata?.previewContent || image.metadata?.content || "")} variant="thumbnail" alt="" loading="lazy" decoding="async" fallback={fallback} />
            ) : (
                fallback
            )}
        </span>
    );
}

function CanvasHistory({ userId, onNavigate }: { userId: string; onNavigate: () => void }) {
    const { t } = useTranslation();
    const actions = useSidebarCanvasActions(userId);
    const hydrated = useUserStore((state) => state.hydrated);
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
    const loadingMore = useRef(false);
    const query = useInfiniteQuery({
        queryKey: ["canvas-library", userId, "sidebar", "updated", PAGE_SIZE],
        queryFn: ({ pageParam, signal }) => listRemoteCanvasProjectsPage({ page: pageParam, pageSize: PAGE_SIZE, sort: "updated", signal }),
        initialPageParam: 1,
        getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
        enabled: hydrated,
    });
    // 更新排序的分页可能重叠：保留首次出现的最新摘要，避免重复条目。
    const projects = useMemo(() => {
        const unique = new Map<string, CanvasLibrarySummary>();
        for (const page of query.data?.pages ?? []) for (const project of page.projects) if (!unique.has(project.id)) unique.set(project.id, project);
        return [...unique.values()];
    }, [query.data]);
    const loadMore = async () => {
        if (query.isFetching || loadingMore.current) return;
        if (projects.length >= visibleCount + PAGE_SIZE || !query.hasNextPage) {
            setVisibleCount((count) => count + PAGE_SIZE);
            return;
        }
        loadingMore.current = true;
        try {
            const result = await query.fetchNextPage();
            if (!result.isError) setVisibleCount((count) => count + PAGE_SIZE);
        } finally {
            loadingMore.current = false;
        }
    };
    const preload = () => {
        void loadCanvasProjectPage();
    };
    return (
        <HistorySection
            title={t("nav.sidebar.canvases")}
            loading={query.isPending || query.isFetchingNextPage}
            action={
                <Link to="/canvas" className="workspace-history-all" onClick={onNavigate}>
                    {t("nav.sidebar.viewAll")}
                </Link>
            }
        >
            {query.isPending ? (
                <HistorySkeleton />
            ) : (
                <ul className="workspace-history-list">
                    {projects.slice(0, visibleCount).map((project) => (
                        <HistoryRow
                            key={project.id}
                            kind="canvas"
                            title={project.title || t("create.recent.untitledCanvas")}
                            to={`/canvas/${encodeURIComponent(project.id)}`}
                            thumbnail={<CanvasThumbnail project={project} />}
                            actionsDisabled={Boolean(actions.busyId)}
                            onNavigate={onNavigate}
                            onPrefetch={preload}
                            onRename={(title) => actions.rename(project.id, title)}
                            onExport={() => actions.exportProject(project.id)}
                            onDelete={() => actions.deleteProject(project.id)}
                        />
                    ))}
                </ul>
            )}
            {query.isError ? (
                <div className="workspace-history-state" role="alert">
                    <span>{t("nav.sidebar.canvasesFailed")}</span>
                    {!query.isFetchNextPageError ? (
                        <button type="button" className="workspace-history-more" disabled={query.isFetching} onClick={() => void query.refetch()}>
                            {t("common.retry")}
                        </button>
                    ) : null}
                </div>
            ) : !query.isPending && !projects.length ? (
                <p className="workspace-history-state">{t("nav.sidebar.noCanvases")}</p>
            ) : null}
            <HistoryPagination
                hasMore={projects.length > visibleCount || Boolean(query.hasNextPage)}
                expanded={visibleCount > PAGE_SIZE}
                loading={query.isFetching}
                failed={query.isFetchNextPageError}
                onMore={() => void loadMore()}
                onCollapse={() => setVisibleCount(PAGE_SIZE)}
            />
        </HistorySection>
    );
}

export function WorkspaceSidebarHistory({ userId, onNavigate, conversationSource }: { userId: string; onNavigate: () => void; conversationSource?: CreationSidebarHistorySource }) {
    return (
        <div className="workspace-sidebar-history">
            <ConversationHistory key={`conversations-${userId}`} userId={userId} onNavigate={onNavigate} source={conversationSource} />
            <CanvasHistory key={`canvases-${userId}`} userId={userId} onNavigate={onNavigate} />
        </div>
    );
}
