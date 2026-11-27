import { Alert, App, Button } from "antd";
import { Heart, Play, Plus, Share2 } from "lucide-react";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";

import { PaginationBar } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { Tooltip } from "@/components/ui/base/tooltip";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { createClientUUID } from "@/lib/client-id";
import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { localDayKey, orderInspirationsForToday } from "@/lib/inspirations/daily-order";
import { resolveInspirations } from "@/lib/inspirations/resolve";
import { loadInspirationCatalog, type InspirationCatalog } from "@/services/inspiration-catalog";
import type { UserInspirationInput } from "@/services/api/inspirations";
import { useInspirationStore } from "@/stores/use-inspiration-store";
import { useUserStore } from "@/stores/use-user-store";
import { InspirationCover, InspirationDetailModal } from "./inspiration-detail-modal";
import { InspirationEditorModal, type InspirationCategoryChoice } from "./inspiration-editor-modal";
import { useUserInspirations } from "./use-user-inspirations";
import "./inspirations.css";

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

export function InspirationHall({ onUse }: { onUse: (item: CreationInspiration) => void }) {
    const userId = useUserStore((state) => state.user?.id);
    const sessionReady = useUserStore((state) => state.hydrated);
    if (!sessionReady) return <WorkspaceLoadingState label="正在准备灵感" rows={3} />;
    return <InspirationHallContent key={userId ?? "guest"} userId={userId} onUse={onUse} />;
}

function InspirationHallContent({ userId, onUse }: { userId: string | undefined; onUse: (item: CreationInspiration) => void }) {
    const { message, modal } = App.useApp();
    const { openAuth } = useAuthEntry();
    const navigate = useNavigate();

    const overrides = useInspirationStore((state) => state.overrides);
    const favorites = useInspirationStore((state) => state.favorites);
    const hydrated = useInspirationStore((state) => state.hydrated);
    const hydrationError = useInspirationStore((state) => state.hydrationError);
    const updateEntry = useInspirationStore((state) => state.updateEntry);
    const toggleFavorite = useInspirationStore((state) => state.toggleFavorite);

    const [catalog, setCatalog] = useState<InspirationCatalog | null>(null);
    const [shouldLoadCatalog, setShouldLoadCatalog] = useState(false);
    const remote = useUserInspirations(userId, shouldLoadCatalog);
    const localReady = hydrated && !hydrationError;
    const [loadError, setLoadError] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const sectionRef = useRef<HTMLElement>(null);

    const [category, setCategory] = useState("all");
    const [searchParams, setSearchParams] = useSearchParams();
    const sharedHandled = useRef("");
    const dayKey = useLocalDayKey();
    const [search, setSearch] = useState("");
    const debouncedSearch = useDebouncedValue(search, 250);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(30);

    const [detail, setDetail] = useState<CreationInspiration | null>(null);
    const [editorOpen, setEditorOpen] = useState(false);
    const [editing, setEditing] = useState<CreationInspiration | null>(null);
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
    }, [category, debouncedSearch, pageSize, dayKey]);

    const overlay = useMemo(() => ({ overrides }), [overrides]);
    const serverEntries = remote.query.data ?? [];
    const resolved = useMemo(() => [...serverEntries, ...resolveInspirations(catalog?.entries ?? [], overlay)], [catalog, overlay, serverEntries]);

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
    const categoryChoices = useMemo(() => collectCategoryChoices(resolved, categoryLabel), [categoryLabel, resolved]);

    const visible = useMemo(() => {
        const keyword = debouncedSearch.trim().toLowerCase();
        const filtered = resolved.filter((item) => {
            if (category !== "all" && (item.category?.trim() ?? "") !== category) return false;
            if (!keyword) return true;
            const haystack = [item.title, item.description, item.category, categoryLabel(item)].join(" ").toLowerCase();
            return haystack.includes(keyword);
        });
        // 自建条目固定在最前，刚建好的条目不会被打散到后面几页；内置条目按当天顺序轮换，上新排在前面。
        const own = filtered.filter((item) => userId && item.ownerId === userId);
        const shared = filtered.filter((item) => item.ownerId && item.ownerId !== userId);
        const builtIn = filtered.filter((item) => !item.ownerId);
        return [...own, ...shared, ...orderInspirationsForToday(builtIn, dayKey, Date.now())];
    }, [resolved, debouncedSearch, category, categoryLabel, dayKey, userId]);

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
            if (item.canvas?.token) {
                navigate(`/share/canvas/${encodeURIComponent(item.canvas.token)}`);
                return;
            }
            onUse(item);
        },
        [navigate, onUse],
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

    // 分享链接里的 inspiration 参数：目录就绪后打开对应详情，再把参数从地址栏移除，避免刷新重复弹出。
    useEffect(() => {
        const shared = searchParams.get("inspiration");
        if (!shared || sharedHandled.current === shared || !resolved.length) return;
        const item = resolved.find((entry) => catalogIdOf(entry) === shared);
        if (!item) return;
        sharedHandled.current = shared;
        void handleOpen(item);
        const next = new URLSearchParams(searchParams);
        next.delete("inspiration");
        setSearchParams(next, { replace: true });
    }, [resolved, searchParams, setSearchParams]);

    const handleDelete = (item: CreationInspiration) => {
        const id = catalogIdOf(item);
        if (!userId || item.ownerId !== userId) return;
        const dialog = modal.confirm({
            className: "workspace-modal workspace-modal-compact",
            title: "删除这条灵感？",
            content: `「${item.title}」将从服务器删除，公开的内容也会停止展示。此操作不可撤销。`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "保留",
            onOk: async () => {
                if (!remote.isCurrent()) {
                    dialog.destroy();
                    return;
                }
                try {
                    await remote.remove(id);
                    if (!remote.isCurrent()) return;
                    if (detail && catalogIdOf(detail) === id) setDetail(null);
                    message.success("已删除");
                } catch (error) {
                    if (remote.isCurrent()) message.error(error instanceof Error ? error.message : "删除失败，请重试");
                    throw error;
                }
            },
        });
        confirmation.current = dialog;
    };

    const handleSubmit = async (draft: UserInspirationInput) => {
        if (!remote.isCurrent()) throw new Error("登录状态已变化，请重新打开灵感后操作");
        if (editing && !editing.ownerId) {
            const patch = {
                title: draft.title,
                description: draft.description,
                image: draft.image,
                mode: draft.mode,
                prompt: draft.prompt,
                category: draft.category,
                references: draft.references,
            };
            updateEntry(catalogIdOf(editing), patch);
            message.success("已保存到当前浏览器");
            setDetail((current) => (current && catalogIdOf(current) === catalogIdOf(editing) ? { ...current, ...patch } : current));
            setEditing(null);
            return;
        }
        await remote.save({ ...draft, ...(!editing ? { clientId: createKey.current } : {}) }, editing);
        // 新建后清掉筛选，确保用户立即看到刚创建的灵感。
        setCategory("all");
        setSearch("");
        setPage(1);
        message.success(editing ? "修改已保存" : "灵感已发布");
    };

    const handleShare = useCallback(
        async (item: CreationInspiration) => {
            const url = `${window.location.origin}${window.location.pathname}?inspiration=${encodeURIComponent(catalogIdOf(item))}#creation-inspirations`;
            try {
                await navigator.clipboard.writeText(`${item.title}\n${url}`);
                message.success("分享链接已复制");
            } catch {
                message.error("复制失败，请手动复制地址栏链接");
            }
        },
        [message],
    );

    const handleToggleFavorite = useCallback(
        (item: CreationInspiration) => {
            const id = catalogIdOf(item);
            const willFavorite = !favorites.includes(id);
            toggleFavorite(id);
            if (willFavorite) message.success("点赞成功");
        },
        [favorites, message, toggleFavorite],
    );

    const hasFilters = Boolean(category !== "all" || search.trim());
    const resetFilters = () => {
        setCategory("all");
        setSearch("");
        setPage(1);
    };

    return (
        <section ref={sectionRef} id="creation-inspirations" className="inspiration-hall" aria-label="灵感">
            <div className="inspiration-hall-toolbar">
                {categoryChoices.length ? (
                    <div className="inspiration-hall-categories" role="group" aria-label="按分类筛选灵感">
                        <button type="button" aria-pressed={category === "all"} onClick={() => setCategory("all")}>
                            全部
                        </button>
                        {categoryChoices.map((choice) => (
                            <button key={choice.value} type="button" aria-pressed={category === choice.value} onClick={() => setCategory(choice.value)}>
                                {choice.label}
                            </button>
                        ))}
                    </div>
                ) : null}
                <div className="inspiration-hall-secondary">
                    <ListSearchInput size="small" placeholder="搜索灵感" aria-label="搜索灵感" value={search} onValueChange={setSearch} className="inspiration-hall-search" />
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
                </div>
            </div>
            <div className="inspiration-hall-results">
                {hydrationError ? (
                    <div className="mb-4">
                        <Alert type="warning" showIcon title="灵感偏好读取失败" description="收藏与目录改写暂不可用，请刷新页面重试。服务器灵感仍可使用。" />
                    </div>
                ) : null}
                {remote.query.isError ? <WorkspaceErrorState compact title="服务器灵感加载失败" description={remote.query.error.message} onRetry={() => void remote.query.refetch()} /> : null}
                {loadError ? <WorkspaceErrorState compact title="外部灵感目录加载失败" description={loadError} onRetry={() => setReloadKey((key) => key + 1)} /> : null}
                {!shouldLoadCatalog ? (
                    <div className="inspiration-hall-deferred" aria-hidden="true" />
                ) : (!catalog && !loadError) || !hydrated || remote.query.isPending ? (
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
                                        canFavorite={localReady}
                                        busy={remote.busy}
                                        onOpen={() => void handleOpen(item)}
                                        onToggleFavorite={() => handleToggleFavorite(item)}
                                        onShare={() => void handleShare(item)}
                                    />
                                );
                            })}
                        </div>
                        <PaginationBar current={currentPage} pageSize={pageSize} total={visible.length} pageSizeOptions={[30, 60, 90]} onChange={handlePageChange} />
                    </>
                ) : remote.query.isError || loadError ? null : (
                    <WorkspaceState
                        icon="empty"
                        kind={hasFilters ? "no-results" : "first-use"}
                        title={hasFilters && search.trim() ? `没有找到与“${search.trim()}”相关的灵感` : "没有符合条件的灵感"}
                        description={catalog?.hallEnabled === false && !hasFilters ? "外部灵感目录已关闭，你仍可新建灵感。" : "试试其他分类或关键词。"}
                        action={hasFilters ? <Button onClick={resetFilters}>清除筛选</Button> : undefined}
                    />
                )}
            </div>
            <InspirationDetailModal
                item={detail}
                canEdit={Boolean(detail && ((!detail.ownerId && localReady) || (detail.ownerId && detail.ownerId === userId)))}
                canManage={Boolean(detail?.ownerId && detail.ownerId === userId)}
                canFavorite={localReady}
                owned={Boolean(detail?.ownerId && detail.ownerId === userId)}
                busy={remote.busy}
                favorite={detail ? favorites.includes(catalogIdOf(detail)) : false}
                categoryLabel={categoryLabel}
                onClose={() => setDetail(null)}
                onUse={handleUse}
                onCopy={handleCopy}
                onToggleFavorite={handleToggleFavorite}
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
    canFavorite,
    busy,
    onOpen,
    onToggleFavorite,
    onShare,
}: {
    item: CreationInspiration;
    favorite: boolean;
    canFavorite: boolean;
    busy: boolean;
    onOpen: () => void;
    onToggleFavorite: () => void;
    onShare: () => void;
}) {
    const favoriteLabel = favorite ? "取消收藏" : "收藏";
    const videoRef = useRef<HTMLVideoElement>(null);
    const [previewing, setPreviewing] = useState(false);
    const [videoFailed, setVideoFailed] = useState(false);
    const canPreviewVideo = item.mode === "video" && Boolean(item.workUrl) && !videoFailed;

    useEffect(() => {
        const video = videoRef.current;
        if (!video || !previewing || !canPreviewVideo) {
            video?.pause();
            return;
        }
        video.currentTime = 0;
        const started = video.play();
        if (started) started.catch(() => setPreviewing(false));
    }, [canPreviewVideo, previewing]);

    return (
        <article className="inspiration-card" data-mode={item.mode}>
            <button
                type="button"
                className="inspiration-card-open"
                aria-label={`查看灵感：${item.title}`}
                aria-haspopup="dialog"
                onClick={onOpen}
                onMouseEnter={() => {
                    if (canPreviewVideo) setPreviewing(true);
                }}
                onMouseLeave={() => setPreviewing(false)}
            >
                <span className="inspiration-card-cover">
                    <InspirationCover key={item.image} image={item.image} />
                    {canPreviewVideo ? (
                        <video
                            ref={videoRef}
                            className={`inspiration-card-video${previewing ? " is-playing" : ""}`}
                            src={item.workUrl}
                            poster={item.image}
                            muted
                            loop
                            playsInline
                            preload="none"
                            aria-hidden="true"
                            tabIndex={-1}
                            onError={() => setVideoFailed(true)}
                        />
                    ) : null}
                    {canPreviewVideo && !previewing ? (
                        <span className="inspiration-card-play" aria-hidden="true">
                            <Play className="size-3.5" fill="currentColor" />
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
                <Tooltip title="分享">
                    <button type="button" data-icon-only className="inspiration-card-action" disabled={busy} aria-label={`分享：${item.title}`} onClick={onShare}>
                        <span aria-hidden="true">
                            <Share2 className="size-3.5" />
                        </span>
                    </button>
                </Tooltip>
            </div>
        </article>
    );
}

export default InspirationHall;
