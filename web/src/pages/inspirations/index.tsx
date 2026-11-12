import { Alert, App, Button, Dropdown, Input } from "antd";
import { ArrowUpRight, ChevronDown, Download, Eye, EyeOff, Film, Heart, Image as ImageIcon, Import, MessageSquareText, MoreHorizontal, Pencil, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { PaginationBar } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { ToolButton } from "@/components/ui/base/buttons";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Tooltip } from "@/components/ui/base/tooltip";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { createClientUUID } from "@/lib/client-id";
import { catalogIdOf, inspirationSourceOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { isFreshInspiration, localDayKey, orderInspirationsForToday } from "@/lib/inspirations/daily-order";
import { resolveInspirations } from "@/lib/inspirations/resolve";
import { loadInspirationCatalog, type InspirationCatalog } from "@/services/inspiration-catalog";
import { useInspirationStore, type InspirationDraft } from "@/stores/use-inspiration-store";
import { useUserStore } from "@/stores/use-user-store";
import { InspirationCover, InspirationDetailModal } from "./inspiration-detail-modal";
import { InspirationEditorModal, type InspirationCategoryChoice } from "./inspiration-editor-modal";
import { useUserInspirations } from "./use-user-inspirations";
import "./inspirations.css";

type ViewFilter = "all" | "mine" | "public" | "favorites" | "hidden";
type ModeFilter = "all" | CreationInspiration["mode"];
const INSPIRATION_MODES = {
    image: { label: "图片", icon: ImageIcon },
    video: { label: "视频", icon: Film },
    text: { label: "文本", icon: MessageSquareText },
};
const MODE_OPTIONS: { value: ModeFilter; label: string }[] = [{ value: "all", label: "全部" }, ...(["image", "video", "text"] as const).map((value) => ({ value, label: INSPIRATION_MODES[value].label }))];

function collectCategoryChoices(items: CreationInspiration[], labelOf: (item: CreationInspiration) => string): InspirationCategoryChoice[] {
    const merged = new Map<string, { label: string; count: number }>();
    for (const item of items) {
        const value = item.category?.trim();
        if (!value) continue;
        const current = merged.get(value);
        merged.set(value, { label: current?.label ?? labelOf(item), count: (current?.count ?? 0) + 1 });
    }
    return [...merged.entries()].sort((left, right) => right[1].count - left[1].count || left[1].label.localeCompare(right[1].label, "zh-Hans-CN")).map(([value, { label }]) => ({ value, label }));
}

/** 标签页隔夜后回到前台时换成新的一天，推荐顺序随之轮换，不必刷新页面。 */
function useLocalDayKey(): string {
    const [dayKey, setDayKey] = useState(() => localDayKey());
    useEffect(() => {
        const refresh = () => {
            if (document.visibilityState === "visible") setDayKey(localDayKey());
        };
        document.addEventListener("visibilitychange", refresh);
        return () => document.removeEventListener("visibilitychange", refresh);
    }, []);
    return dayKey;
}

/** 导出文件名带上日期，重复导出不会互相覆盖。 */
function exportFileName() {
    return `yingce-inspirations-${new Date().toISOString().slice(0, 10)}.json`;
}

function downloadText(text: string, fileName: string) {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    URL.revokeObjectURL(url);
}

export function InspirationHall({ onUse }: { onUse: (item: CreationInspiration) => void }) {
    const userId = useUserStore((state) => state.user?.id);
    const sessionReady = useUserStore((state) => state.hydrated);
    if (!sessionReady) return <WorkspaceLoadingState label="正在准备灵感" rows={3} />;
    return <InspirationHallContent key={userId ?? "guest"} userId={userId} onUse={onUse} />;
}

function InspirationHallContent({ userId, onUse }: { userId: string | undefined; onUse: (item: CreationInspiration) => void }) {
    const { message, modal } = App.useApp();
    const { openAuth } = useAuthEntry();
    const inspirationSourcesVisible = useUserStore((state) => state.features.inspirationSourcesVisible);

    const overrides = useInspirationStore((state) => state.overrides);
    const hidden = useInspirationStore((state) => state.hidden);
    const favorites = useInspirationStore((state) => state.favorites);
    const hydrated = useInspirationStore((state) => state.hydrated);
    const hydrationError = useInspirationStore((state) => state.hydrationError);
    const updateEntry = useInspirationStore((state) => state.updateEntry);
    const removeEntry = useInspirationStore((state) => state.removeEntry);
    const restoreEntry = useInspirationStore((state) => state.restoreEntry);
    const toggleFavorite = useInspirationStore((state) => state.toggleFavorite);
    const exportPayload = useInspirationStore((state) => state.exportPayload);

    const [catalog, setCatalog] = useState<InspirationCatalog | null>(null);
    const [shouldLoadCatalog, setShouldLoadCatalog] = useState(false);
    const remote = useUserInspirations(userId, shouldLoadCatalog);
    const localReady = hydrated && !hydrationError;
    const [loadError, setLoadError] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const sectionRef = useRef<HTMLElement>(null);

    const [modeFilter, setModeFilter] = useState<ModeFilter>("all");
    const [category, setCategory] = useState("all");
    const [view, setView] = useState<ViewFilter>("all");
    const dayKey = useLocalDayKey();
    const [search, setSearch] = useState("");
    const debouncedSearch = useDebouncedValue(search, 250);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(30);

    const [detail, setDetail] = useState<CreationInspiration | null>(null);
    const [editorOpen, setEditorOpen] = useState(false);
    const [editing, setEditing] = useState<CreationInspiration | null>(null);
    const importRef = useRef<HTMLInputElement>(null);
    const createKey = useRef("");
    const openRequest = useRef(0);
    const confirmation = useRef<ReturnType<typeof modal.confirm> | null>(null);
    useEffect(
        () => () => {
            confirmation.current?.destroy();
        },
        [],
    );

    useEffect(() => {
        const section = sectionRef.current;
        if (!section) return;
        if (typeof IntersectionObserver === "undefined") {
            setShouldLoadCatalog(true);
            return;
        }
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (!entry?.isIntersecting) return;
                setShouldLoadCatalog(true);
                observer.disconnect();
            },
            { rootMargin: "240px" },
        );
        observer.observe(section);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        if (!shouldLoadCatalog) return;
        let cancelled = false;
        setLoadError("");
        loadInspirationCatalog()
            .then((loaded) => {
                if (!cancelled) setCatalog(loaded);
            })
            .catch((error) => {
                if (!cancelled) setLoadError(error instanceof Error ? error.message : "灵感目录加载失败");
            });
        return () => {
            cancelled = true;
        };
    }, [shouldLoadCatalog, reloadKey]);

    // 筛选条件或推荐日期一变就回第一页，否则会停在一个已经不存在的位置上。
    useEffect(() => {
        setPage(1);
    }, [modeFilter, category, view, debouncedSearch, pageSize, dayKey]);

    const overlay = useMemo(() => ({ overrides, hidden }), [hidden, overrides]);
    const serverEntries = remote.query.data ?? [];
    const resolved = useMemo(() => [...serverEntries.filter((item) => !hidden.includes(item.id)), ...resolveInspirations(catalog?.entries ?? [], overlay)], [catalog, overlay, serverEntries, hidden]);

    /** 隐藏态在合成结果里已经滤掉了，单独还原一份给「已隐藏」视图。 */
    const hiddenItems = useMemo(() => {
        const hiddenSet = new Set(hidden);
        return [...serverEntries, ...(catalog?.entries ?? [])].filter((item) => hiddenSet.has(catalogIdOf(item)));
    }, [catalog, hidden, serverEntries]);

    useEffect(() => {
        if (!detail?.ownerId || !remote.query.data) return;
        const current = remote.query.data.find((item) => item.id === detail.id);
        if (!current) setDetail(null);
        else if (current !== detail) setDetail(current);
    }, [detail, remote.query.data]);

    const categoryLabels = useMemo(() => {
        const map = new Map<string, Map<string, string>>();
        for (const [sourceId, options] of Object.entries(catalog?.categoriesBySource ?? {})) {
            map.set(sourceId, new Map(options.map((option) => [option.id, option.label])));
        }
        return map;
    }, [catalog]);

    const categoryLabel = useCallback(
        (item: CreationInspiration) => {
            const code = item.category?.trim();
            if (!code) return "未分类";
            return categoryLabels.get(item.sourceId ?? "original")?.get(code) ?? code;
        },
        [categoryLabels],
    );

    // 编辑器使用全部已有分类，浏览筛选只约束大厅中的内容。
    const categoryChoices = useMemo(() => collectCategoryChoices([...resolved, ...hiddenItems], categoryLabel), [categoryLabel, hiddenItems, resolved]);

    const visible = useMemo(() => {
        const pool = view === "hidden" ? hiddenItems : resolved;
        const keyword = debouncedSearch.trim().toLowerCase();
        const favoriteSet = new Set(favorites);
        const filtered = pool.filter((item) => {
            if (view === "favorites" && !favoriteSet.has(catalogIdOf(item))) return false;
            if (view === "mine" && !(userId && item.ownerId === userId)) return false;
            if (view === "public" && item.visibility !== "public") return false;
            if (modeFilter !== "all" && item.mode !== modeFilter) return false;
            if (category !== "all" && (item.category?.trim() ?? "") !== category) return false;
            if (!keyword) return true;
            const haystack = [item.title, item.description, item.category, categoryLabel(item), ...(item.tags ?? [])].join(" ").toLowerCase();
            return haystack.includes(keyword);
        });
        // 自建条目固定在最前，刚建好的条目不会被打散到后面几页；内置条目按当天顺序轮换，上新排在前面。
        const own = filtered.filter((item) => userId && item.ownerId === userId);
        const shared = filtered.filter((item) => item.ownerId && item.ownerId !== userId);
        const builtIn = filtered.filter((item) => !item.ownerId);
        return [...own, ...shared, ...orderInspirationsForToday(builtIn, dayKey, Date.now())];
    }, [view, resolved, hiddenItems, debouncedSearch, favorites, modeFilter, category, categoryLabel, dayKey, userId]);

    const lastPage = Math.max(1, Math.ceil(visible.length / pageSize));
    const currentPage = Math.min(page, lastPage);
    const paged = useMemo(() => visible.slice((currentPage - 1) * pageSize, currentPage * pageSize), [visible, currentPage, pageSize]);
    useEffect(() => {
        setPage((current) => Math.min(current, lastPage));
    }, [lastPage]);

    const handlePageChange = (next: number, size: number) => {
        setPage(next);
        setPageSize(size);
        window.requestAnimationFrame(() => {
            sectionRef.current?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
        });
    };

    const handleUse = useCallback(
        (item: CreationInspiration) => {
            setDetail(null);
            onUse(item);
        },
        [onUse],
    );

    const handleCopy = useCallback(
        (text: string, label: string) => {
            void navigator.clipboard.writeText(text).then(
                () => message.success(`${label}已复制`),
                () => message.error("复制失败，请手动选中文本"),
            );
        },
        [message],
    );

    const handleOpen = async (item: CreationInspiration) => {
        const request = ++openRequest.current;
        try {
            const current = await remote.detail(item);
            if (remote.isCurrent() && request === openRequest.current) setDetail(current);
        } catch (error) {
            if (!remote.isCurrent()) return;
            message.error(error instanceof Error ? error.message : "读取灵感失败，请重试");
            void remote.query.refetch();
        }
    };

    const handleDelete = (item: CreationInspiration) => {
        const id = catalogIdOf(item);
        const isOwner = Boolean(userId && item.ownerId === userId);
        const dialog = modal.confirm({
            className: "workspace-modal workspace-modal-compact",
            title: isOwner ? "删除这条灵感？" : "从库中隐藏这条灵感？",
            content: isOwner ? `「${item.title}」将从服务器删除，公开的内容也会停止展示。此操作不可撤销。` : `隐藏「${item.title}」只影响自己的当前浏览器，可在「已隐藏」中恢复。`,
            okText: isOwner ? "删除" : "隐藏",
            okButtonProps: { danger: true },
            cancelText: "保留",
            onOk: async () => {
                if (!remote.isCurrent()) {
                    dialog.destroy();
                    return;
                }
                try {
                    if (isOwner) await remote.remove(id);
                    else removeEntry(id);
                    if (!remote.isCurrent()) return;
                    if (detail && catalogIdOf(detail) === id) setDetail(null);
                    message.success(isOwner ? "已删除" : "已隐藏");
                } catch (error) {
                    if (remote.isCurrent()) message.error(error instanceof Error ? error.message : "删除失败，请重试");
                    throw error;
                }
            },
        });
        confirmation.current = dialog;
    };

    const handleSubmit = async (draft: InspirationDraft, visibility: "private" | "public") => {
        if (!remote.isCurrent()) throw new Error("登录状态已变化，请重新打开灵感后操作");
        if (editing && !editing.ownerId) {
            updateEntry(catalogIdOf(editing), draft);
            message.success("已保存到当前浏览器");
            setDetail((current) => (current && catalogIdOf(current) === catalogIdOf(editing) ? { ...current, ...draft } : current));
            setEditing(null);
            return;
        }
        await remote.save({ ...draft, visibility, ...(!editing ? { clientId: createKey.current } : {}) }, editing);
        // 新建后清掉筛选，确保用户立即看到刚创建的灵感。
        setModeFilter("all");
        setCategory("all");
        setView("all");
        setSearch("");
        setPage(1);
        message.success("灵感已保存到服务器");
    };

    const handleExport = useCallback(() => {
        downloadText(exportPayload(serverEntries.filter((item) => item.ownerId === userId)), exportFileName());
        message.success("已导出自己的灵感与本地偏好；重新导入时默认私有");
    }, [exportPayload, message, serverEntries, userId]);

    const handleImportFile = async (file: File) => {
        try {
            const text = await file.text();
            if (!remote.isCurrent()) return;
            const result = await remote.importFile(text);
            if (!remote.isCurrent()) return;
            resetFilters();
            message.success(`已导入服务器 ${result.saved} 条灵感${result.skipped ? `，跳过 ${result.skipped} 条无效数据` : ""}`);
        } catch (error) {
            if (remote.isCurrent()) message.error(error instanceof Error ? error.message : "导入失败，请重试");
        }
    };

    const hasFilters = Boolean(category !== "all" || view !== "all" || modeFilter !== "all" || search.trim());
    const resetFilters = () => {
        setModeFilter("all");
        setCategory("all");
        setView("all");
        setSearch("");
        setPage(1);
    };

    return (
        <section ref={sectionRef} id="creation-inspirations" className="inspiration-hall" aria-labelledby="inspiration-hall-title">
            <div className="inspiration-hall-toolbar">
                <div className="inspiration-hall-primary">
                    <h2 id="inspiration-hall-title" className="inspiration-hall-label">
                        灵感
                    </h2>
                    <SegmentedControl<ModeFilter> size="sm" options={MODE_OPTIONS} value={modeFilter} onChange={setModeFilter} ariaLabel="按创作类型筛选灵感" className="inspiration-hall-modes" />
                    <Dropdown
                        trigger={["click"]}
                        placement="bottomLeft"
                        menu={{
                            className: "inspiration-category-menu",
                            selectable: true,
                            selectedKeys: [category],
                            items: [{ label: "全部分类", key: "all" }, ...categoryChoices.map((choice) => ({ label: choice.label, key: choice.value }))],
                            onClick: ({ key }) => setCategory(key),
                        }}
                    >
                        <button type="button" className="inspiration-hall-category" data-active={category !== "all"} aria-label={`筛选分类：${categoryChoices.find((choice) => choice.value === category)?.label ?? "全部分类"}`} aria-haspopup="menu">
                            <span>{categoryChoices.find((choice) => choice.value === category)?.label ?? "分类"}</span>
                            <ChevronDown aria-hidden="true" />
                        </button>
                    </Dropdown>
                    <Dropdown
                        trigger={["click"]}
                        menu={{
                            selectable: true,
                            selectedKeys: [view],
                            items: [
                                { key: "all", label: "全部灵感" },
                                { key: "mine", label: "我的灵感" },
                                { key: "public", label: "用户公开灵感" },
                            ],
                            onClick: ({ key }) => setView(key as ViewFilter),
                        }}
                    >
                        <button type="button" className="inspiration-hall-category" data-active={view === "mine" || view === "public"} aria-label="筛选灵感范围" aria-haspopup="menu">
                            <span>{view === "mine" ? "我的灵感" : view === "public" ? "用户公开灵感" : "范围"}</span>
                            <ChevronDown aria-hidden="true" />
                        </button>
                    </Dropdown>
                </div>
                <div className="inspiration-hall-secondary">
                    <Input size="small" allowClear prefix={<Search className="size-3.5" />} placeholder="搜索灵感" aria-label="搜索灵感" value={search} onChange={(event) => setSearch(event.target.value)} className="inspiration-hall-search" />
                    <ToolButton
                        size="sm"
                        variant="ghost"
                        label="收藏"
                        icon={<Heart aria-hidden="true" fill={view === "favorites" ? "currentColor" : "none"} />}
                        active={view === "favorites"}
                        aria-label="我的收藏"
                        aria-pressed={view === "favorites"}
                        onClick={() => setView((current) => (current === "favorites" ? "all" : "favorites"))}
                        className="inspiration-hall-favorite"
                    />
                    {hasFilters ? (
                        <Tooltip title="重置筛选">
                            <ToolButton
                                size="sm"
                                variant="ghost"
                                data-icon-only
                                icon={
                                    <span aria-hidden="true">
                                        <RotateCcw />
                                    </span>
                                }
                                aria-label="重置筛选"
                                onClick={resetFilters}
                                className="inspiration-hall-clear"
                            />
                        </Tooltip>
                    ) : null}
                    <span className="inspiration-hall-count" role="status">
                        {shouldLoadCatalog && hydrated ? (view === "hidden" ? `已隐藏 ${visible.length.toLocaleString("zh-CN")} 条` : `${visible.length.toLocaleString("zh-CN")} 个灵感`) : null}
                    </span>
                </div>
                <div className="inspiration-hall-actions">
                    <Button
                        size="small"
                        disabled={remote.busy}
                        icon={<Plus className="size-3.5" />}
                        onClick={() => {
                            if (!userId) {
                                openAuth();
                                return;
                            }
                            createKey.current = createClientUUID();
                            setEditing(null);
                            setEditorOpen(true);
                        }}
                    >
                        新建灵感
                    </Button>
                    <Dropdown
                        trigger={["click"]}
                        placement="bottomRight"
                        menu={{
                            items: [
                                { key: "hidden", label: view === "hidden" ? "返回全部灵感" : "查看已隐藏", icon: view === "hidden" ? <Eye className="size-4" /> : <EyeOff className="size-4" />, disabled: !localReady },
                                { key: "import", label: "导入灵感文件", icon: <Import className="size-4" />, disabled: !localReady || remote.busy },
                                { key: "export", label: "导出我的灵感", icon: <Download className="size-4" />, disabled: !localReady || (Boolean(userId) && (remote.query.isPending || remote.query.isError)) },
                            ],
                            onClick: ({ key }) => {
                                if (key === "hidden") {
                                    resetFilters();
                                    setView(view === "hidden" ? "all" : "hidden");
                                }
                                if (key === "import") {
                                    if (!userId) openAuth();
                                    else importRef.current?.click();
                                }
                                if (key === "export") handleExport();
                            },
                        }}
                    >
                        <Button size="small" type="text" icon={<MoreHorizontal className="size-3.5" />} aria-label="更多灵感管理操作" title="更多操作" />
                    </Dropdown>
                </div>
            </div>

            <div className="inspiration-hall-results">
                {hydrationError ? (
                    <div className="mb-4">
                        <Alert type="warning" showIcon title="灵感偏好读取失败" description="收藏、隐藏与目录改写暂不可用，请刷新页面重试。服务器灵感仍可使用。" />
                    </div>
                ) : null}
                {remote.query.isError ? <WorkspaceErrorState compact title="服务器灵感加载失败" description={remote.query.error.message} onRetry={() => void remote.query.refetch()} /> : null}
                {loadError ? <WorkspaceErrorState compact title="外部灵感目录加载失败" description={loadError} onRetry={() => setReloadKey((key) => key + 1)} /> : null}
                {!shouldLoadCatalog ? (
                    <div className="inspiration-hall-deferred" aria-hidden="true" />
                ) : (!catalog && !loadError) || !hydrated || (Boolean(userId) && remote.query.isPending) ? (
                    <WorkspaceLoadingState label="正在准备灵感" rows={3} />
                ) : paged.length ? (
                    <>
                        <div className="inspiration-gallery">
                            {paged.map((item) => {
                                const id = catalogIdOf(item);
                                return (
                                    <InspirationCard
                                        key={id}
                                        item={item}
                                        favorite={favorites.includes(id)}
                                        hidden={view === "hidden"}
                                        showSources={inspirationSourcesVisible}
                                        canEdit={(!item.ownerId && localReady) || Boolean(item.ownerId && item.ownerId === userId)}
                                        canManage={localReady || Boolean(item.ownerId && item.ownerId === userId)}
                                        canFavorite={localReady}
                                        owned={Boolean(item.ownerId && item.ownerId === userId)}
                                        busy={remote.busy}
                                        categoryLabel={categoryLabel(item)}
                                        onOpen={() => void handleOpen(item)}
                                        onToggleFavorite={() => toggleFavorite(id)}
                                        onRestore={() => {
                                            restoreEntry(id);
                                            message.success("灵感已恢复显示");
                                        }}
                                        onEdit={() => {
                                            setEditing(item);
                                            setEditorOpen(true);
                                        }}
                                        onDelete={() => handleDelete(item)}
                                    />
                                );
                            })}
                        </div>
                        <PaginationBar current={currentPage} pageSize={pageSize} total={visible.length} pageSizeOptions={[30, 60, 90]} alwaysShow onChange={handlePageChange} />
                    </>
                ) : remote.query.isError || loadError ? null : (
                    <WorkspaceState
                        icon="empty"
                        kind={hasFilters ? "no-results" : "first-use"}
                        title={hasFilters && search.trim() ? `没有找到与“${search.trim()}”相关的灵感` : view === "favorites" ? "还没有收藏" : view === "hidden" ? "没有隐藏的条目" : "没有符合条件的灵感"}
                        description={
                            view === "favorites"
                                ? "点卡片右上角的爱心，把喜欢的创意留在这里。"
                                : view === "public"
                                  ? userId
                                      ? "还没有用户公开的灵感。新建时选择公开，即可分享给其他登录用户。"
                                      : "登录后可以查看用户公开的灵感。"
                                  : view === "mine"
                                    ? "点右上角「新建灵感」，保存自己的创意。"
                                    : catalog?.hallEnabled === false && !hasFilters
                                      ? "外部灵感目录已关闭，你仍可新建灵感或查看用户公开的内容。"
                                      : "试试其他类型、分类或关键词。"
                        }
                        action={hasFilters ? <Button onClick={resetFilters}>清除筛选</Button> : undefined}
                    />
                )}
            </div>

            <input
                ref={importRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void handleImportFile(file);
                }}
            />
            <InspirationDetailModal
                item={detail}
                canEdit={Boolean(detail && ((!detail.ownerId && localReady) || (detail.ownerId && detail.ownerId === userId)))}
                canManage={localReady || Boolean(detail?.ownerId && detail.ownerId === userId)}
                canFavorite={localReady}
                owned={Boolean(detail?.ownerId && detail.ownerId === userId)}
                busy={remote.busy}
                favorite={detail ? favorites.includes(catalogIdOf(detail)) : false}
                categoryLabel={categoryLabel}
                onClose={() => setDetail(null)}
                onUse={handleUse}
                onCopy={handleCopy}
                onToggleFavorite={(item) => toggleFavorite(catalogIdOf(item))}
                onEdit={(item) => {
                    setDetail(null);
                    setEditing(item);
                    setEditorOpen(true);
                }}
                onDelete={handleDelete}
            />
            <InspirationEditorModal
                open={editorOpen}
                item={editing}
                categoryOptions={categoryChoices}
                serverSave={!editing || Boolean(editing.ownerId)}
                onClose={() => {
                    setEditorOpen(false);
                    setEditing(null);
                }}
                onSubmit={handleSubmit}
            />
        </section>
    );
}

function InspirationCard({
    item,
    favorite,
    hidden,
    showSources,
    canEdit,
    canManage,
    canFavorite,
    owned,
    busy,
    categoryLabel,
    onOpen,
    onToggleFavorite,
    onRestore,
    onEdit,
    onDelete,
}: {
    item: CreationInspiration;
    favorite: boolean;
    hidden: boolean;
    showSources: boolean;
    canEdit: boolean;
    canManage: boolean;
    canFavorite: boolean;
    owned: boolean;
    busy: boolean;
    categoryLabel: string;
    onOpen: () => void;
    onToggleFavorite: () => void;
    onRestore: () => void;
    onEdit: () => void;
    onDelete: () => void;
}) {
    const [menuOpen, setMenuOpen] = useState(false);
    const favoriteLabel = favorite ? "取消收藏" : "收藏";
    const { label: modeLabel, icon: ModeIcon } = INSPIRATION_MODES[item.mode];
    return (
        <article className="inspiration-card" data-mode={item.mode}>
            <button type="button" className="inspiration-card-open" aria-label={`查看灵感：${item.title}`} aria-haspopup="dialog" onClick={onOpen}>
                <span className="inspiration-card-cover">
                    <InspirationCover key={item.image} image={item.image} />
                    <span className="inspiration-card-mode">
                        <ModeIcon aria-hidden="true" />
                        {modeLabel}
                    </span>
                    {isFreshInspiration(item, Date.now()) ? <span className="inspiration-card-new">新</span> : null}
                    <span className="inspiration-card-reveal" aria-hidden="true">
                        查看提示词
                        <ArrowUpRight />
                    </span>
                </span>
                <span className="inspiration-card-body">
                    <strong className="inspiration-card-title">{item.title}</strong>
                    {item.description ? <span className="inspiration-card-desc">{item.description}</span> : null}
                    <span className="inspiration-card-tags">
                        {item.ownerId ? <span className="inspiration-card-tag">{item.visibility === "public" ? "公开" : "私有 · 仅自己"}</span> : null}
                        <span className="inspiration-card-tag is-category">{categoryLabel}</span>
                        {item.ratio ? <span className="inspiration-card-tag">{item.ratio}</span> : null}
                        {[...new Set(item.tags ?? [])]
                            .filter((tag) => tag !== categoryLabel && tag !== item.category)
                            .slice(0, 2)
                            .map((tag) => (
                                <span key={tag} className="inspiration-card-tag">
                                    {tag}
                                </span>
                            ))}
                    </span>
                    {showSources ? (
                        <span className="inspiration-card-source">
                            {inspirationSourceOf(item)?.label ?? "未标注来源"}
                            {item.credit ? ` · ${item.credit}` : ""}
                        </span>
                    ) : null}
                </span>
            </button>
            <div className="inspiration-card-actions">
                <Tooltip title={favoriteLabel}>
                    <button type="button" data-icon-only className="inspiration-card-action" disabled={!canFavorite || busy} aria-label={`${favoriteLabel}：${item.title}`} aria-pressed={favorite} onClick={onToggleFavorite}>
                        <span aria-hidden="true">
                            <Heart className="size-3.5" fill={favorite ? "currentColor" : "none"} />
                        </span>
                    </button>
                </Tooltip>
                {hidden ? (
                    <Tooltip title="恢复显示">
                        <button type="button" data-icon-only className="inspiration-card-action" aria-label={`恢复显示：${item.title}`} onClick={onRestore}>
                            <span aria-hidden="true">
                                <RotateCcw className="size-3.5" />
                            </span>
                        </button>
                    </Tooltip>
                ) : canManage ? (
                    <Dropdown
                        trigger={["click"]}
                        placement="bottomRight"
                        open={menuOpen}
                        onOpenChange={setMenuOpen}
                        menu={{
                            items: [
                                ...(canEdit ? [{ key: "edit", icon: <Pencil className="size-3.5" />, label: "编辑", onClick: onEdit, disabled: busy }] : []),
                                { key: "delete", icon: <Trash2 className="size-3.5" />, label: owned ? "删除" : "隐藏", danger: owned, onClick: onDelete, disabled: busy },
                            ],
                        }}
                    >
                        <button type="button" data-icon-only className="inspiration-card-action" aria-label={`更多灵感操作：${item.title}`} aria-haspopup="menu" aria-expanded={menuOpen}>
                            <span aria-hidden="true">
                                <MoreHorizontal className="size-3.5" />
                            </span>
                        </button>
                    </Dropdown>
                ) : null}
            </div>
        </article>
    );
}

export default InspirationHall;
