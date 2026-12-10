import { Alert, App, Button } from "antd";
import { Award, Clock, Flame, Heart, Play, Plus, Sparkles, Workflow } from "lucide-react";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";

import { PaginationBar } from "@/components/layout/workspace-page";
import { UserAvatar } from "@/components/layout/user-avatar";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { createClientUUID } from "@/lib/client-id";
import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { isFreshInspiration, localDayKey, orderInspirationsByLatest, orderInspirationsForToday } from "@/lib/inspirations/daily-order";
import { resolveInspirations } from "@/lib/inspirations/resolve";
import { loadInspirationCatalog, type InspirationCatalog } from "@/services/inspiration-catalog";
import type { UserInspirationInput } from "@/services/api/inspirations";
import { ApiError } from "@/services/api/request";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useInspirationStore } from "@/stores/use-inspiration-store";
import { useUserStore, type LocalUser } from "@/stores/use-user-store";
import { InspirationCover, InspirationDetailModal, isInspirationVideoWork, resolveInspirationAuthorName } from "./inspiration-detail-modal";
import { InspirationEditorModal, type InspirationCategoryChoice } from "./inspiration-editor-modal";
import { useUserInspirations } from "./use-user-inspirations";
import "./inspirations.css";

type InspirationFeedTab = "recommended" | "featured" | "latest" | "favorites";
type InspirationMediaFilter = "all" | "video" | "image" | "canvas";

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

function isFeaturedInspiration(item: CreationInspiration): boolean {
    if (item.featured) return true;
    if (item.ownerId && item.status === "approved" && (item.mode === "canvas" || item.hasCanvas || Boolean(item.references?.length) || item.hasReferences)) return true;
    return !item.ownerId && Boolean(item.references?.length);
}

function matchesMediaFilter(item: CreationInspiration, filter: InspirationMediaFilter): boolean {
    if (filter === "all") return true;
    if (filter === "canvas") return item.mode === "canvas" || Boolean(item.canvasId || item.hasCanvas);
    if (filter === "video") return isInspirationVideoWork(item) || item.mode === "video";
    return item.mode === "image" || ((item.mode === "canvas" || Boolean(item.canvasId)) && item.workKind === "image");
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
    const currentUser = useUserStore((state) => state.user);
    const brandName = useAppearanceStore((state) => state.appearance.brandName);

    const overrides = useInspirationStore((state) => state.overrides);
    const favorites = useInspirationStore((state) => state.favorites);
    const hydrated = useInspirationStore((state) => state.hydrated);
    const hydrationError = useInspirationStore((state) => state.hydrationError);
    const toggleFavorite = useInspirationStore((state) => state.toggleFavorite);

    const [catalog, setCatalog] = useState<InspirationCatalog | null>(null);
    const [shouldLoadCatalog, setShouldLoadCatalog] = useState(false);
    const remote = useUserInspirations(userId, shouldLoadCatalog);
    const localReady = hydrated && !hydrationError;
    const [loadError, setLoadError] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const sectionRef = useRef<HTMLElement>(null);

    const [feedTab, setFeedTab] = useState<InspirationFeedTab>("recommended");
    const [mediaFilter, setMediaFilter] = useState<InspirationMediaFilter>("all");
    const [category, setCategory] = useState("all");
    const [searchParams, setSearchParams] = useSearchParams();
    const sharedHandled = useRef("");
    const dayKey = useLocalDayKey();
    const [search, setSearch] = useState("");
    const debouncedSearch = useDebouncedValue(search, 250);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(30);

    const [detail, setDetail] = useState<CreationInspiration | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [detailError, setDetailError] = useState("");
    const [editorOpen, setEditorOpen] = useState(false);
    const [editing, setEditing] = useState<CreationInspiration | null>(null);
    const createKey = useRef("");
    const detailController = useRef<AbortController | null>(null);
    const confirmation = useRef<ReturnType<typeof modal.confirm> | null>(null);
    useEffect(
        () => () => {
            confirmation.current?.destroy();
            detailController.current?.abort();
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
    }, [feedTab, mediaFilter, category, debouncedSearch, pageSize, dayKey]);

    const overlay = useMemo(() => ({ overrides }), [overrides]);
    const serverEntries = useMemo<CreationInspiration[]>(() => (remote.query.data ?? []).map((item) => ({ ...item, prompt: "" })), [remote.query.data]);
    const resolved = useMemo<CreationInspiration[]>(() => [...serverEntries, ...resolveInspirations(catalog?.entries ?? [], overlay)], [catalog, overlay, serverEntries]);
    const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

    useEffect(() => {
        if (!detail?.ownerId || !remote.query.data) return;
        const current = remote.query.data.find((item) => item.id === detail.id);
        if (!current || current.revision !== detail.revision || current.status !== detail.status) {
            detailController.current?.abort();
            setDetail(null);
            message.info(current ? "灵感已更新，请重新打开" : "灵感已不可见");
        }
    }, [detail, remote.query.data, message]);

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
    const hasCanvasEntries = useMemo(() => resolved.some((item) => item.mode === "canvas" || Boolean(item.canvasId || item.hasCanvas)), [resolved]);

    const nowMs = Date.now();
    const visible = useMemo(() => {
        const keyword = debouncedSearch.trim().toLowerCase();
        const filtered = resolved.filter((item) => {
            if (feedTab === "favorites" && !favoriteSet.has(catalogIdOf(item))) return false;
            if (feedTab === "featured" && !isFeaturedInspiration(item)) return false;
            if (!matchesMediaFilter(item, mediaFilter)) return false;
            if (category !== "all" && (item.category?.trim() ?? "") !== category) return false;
            if (!keyword) return true;
            const haystack = [item.title, item.prompt, item.category, categoryLabel(item)].join(" ").toLowerCase();
            return haystack.includes(keyword);
        });

        if (feedTab === "favorites") {
            const orderMap = new Map(favorites.map((id, index) => [id, index]));
            return [...filtered].sort((left, right) => (orderMap.get(catalogIdOf(left)) ?? 0) - (orderMap.get(catalogIdOf(right)) ?? 0));
        }

        if (feedTab === "latest") {
            const ownAndShared = filtered.filter((item) => Boolean(item.ownerId));
            const builtIn = filtered.filter((item) => !item.ownerId);
            return [...ownAndShared, ...orderInspirationsByLatest(builtIn, dayKey)];
        }

        if (feedTab === "featured") {
            const own = filtered.filter((item) => userId && item.ownerId === userId);
            const shared = filtered.filter((item) => item.ownerId && item.ownerId !== userId);
            const explicitFeatured = filtered.filter((item) => !item.ownerId && item.featured);
            const richReference = filtered.filter((item) => !item.ownerId && !item.featured);
            return [...own, ...shared, ...orderInspirationsForToday(explicitFeatured, dayKey, nowMs), ...orderInspirationsForToday(richReference, dayKey, nowMs)];
        }

        // 每日推荐：自建条目固定在最前，刚建好的条目不会被打散到后面几页；内置条目按当天顺序轮换，上新排在前面。
        const own = filtered.filter((item) => userId && item.ownerId === userId);
        const shared = filtered.filter((item) => item.ownerId && item.ownerId !== userId);
        const builtIn = filtered.filter((item) => !item.ownerId);
        return [...own, ...shared, ...orderInspirationsForToday(builtIn, dayKey, nowMs)];
    }, [resolved, debouncedSearch, feedTab, favoriteSet, favorites, mediaFilter, category, categoryLabel, dayKey, userId, nowMs]);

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
            if (item.mode === "canvas" || item.canvasId) {
                if (!item.id || !item.canvasPrepared || !item.canvas || !item.revision) return;
                navigate(`/inspirations/${encodeURIComponent(item.id)}/canvas?revision=${item.revision}`);
                return;
            }
            onUse(item);
        },
        [navigate, onUse],
    );

    const handleOpen = async (item: CreationInspiration) => {
        detailController.current?.abort();
        const controller = new AbortController();
        detailController.current = controller;
        setDetail(item);
        setDetailError("");
        setDetailLoading(Boolean(item.ownerId));
        try {
            const current = await remote.detail(item, controller.signal);
            if (remote.isCurrent() && !controller.signal.aborted) {
                setDetail(current);
                setDetailLoading(false);
            }
        } catch (error) {
            if (!remote.isCurrent() || controller.signal.aborted) return;
            setDetailLoading(false);
            if (error instanceof ApiError && (error.status === 404 || error.code === 404)) {
                setDetail(null);
                message.error("灵感已不可见");
            } else {
                setDetailError(error instanceof Error ? error.message : "读取灵感失败，请重试");
            }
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
        if (editing && editing.ownerId !== userId) throw new Error("只能编辑自己的灵感作品");
        await remote.save({ ...draft, ...(!editing ? { clientId: createKey.current } : {}) }, editing);
        // 新建后清掉筛选，确保用户立即看到刚创建的灵感。
        setFeedTab("recommended");
        setMediaFilter("all");
        setCategory("all");
        setSearch("");
        setPage(1);
        message.success("已提交审核，通过后会公开展示");
    };

    const handleShare = useCallback(
        async (item: CreationInspiration) => {
            if (item.ownerId && item.status !== "approved") return;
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

    const openCreator = () => {
        if (!userId) {
            openAuth();
            return;
        }
        createKey.current = createClientUUID();
        setEditing(null);
        setEditorOpen(true);
    };

    const hasFilters = Boolean(feedTab !== "recommended" || mediaFilter !== "all" || category !== "all" || search.trim());
    const resetFilters = () => {
        setFeedTab("recommended");
        setMediaFilter("all");
        setCategory("all");
        setSearch("");
        setPage(1);
    };

    const feedTabs: { key: InspirationFeedTab; label: string; icon: typeof Flame; badge?: number }[] = [
        { key: "recommended", label: "每日推荐", icon: Sparkles },
        { key: "featured", label: "精选佳作", icon: Award },
        { key: "latest", label: "最新上架", icon: Clock },
        ...(localReady ? [{ key: "favorites" as const, label: "我的点赞", icon: Heart, badge: favorites.length || undefined }] : []),
    ];

    const mediaFilters: { key: InspirationMediaFilter; label: string }[] = [
        { key: "all", label: "全部" },
        { key: "video", label: "视频" },
        { key: "image", label: "图片" },
        ...(hasCanvasEntries || Boolean(userId) ? [{ key: "canvas" as const, label: "画布同款" }] : []),
    ];

    return (
        <section ref={sectionRef} id="creation-inspirations" className="inspiration-hall" aria-label="灵感">
            <div className="inspiration-hall-head">
                <div className="inspiration-hall-feeds" role="group" aria-label="灵感推荐与排序">
                    {feedTabs.map(({ key, label, icon: Icon, badge }) => (
                        <button key={key} type="button" className="inspiration-feed-tab" aria-pressed={feedTab === key} onClick={() => setFeedTab(key)}>
                            <Icon aria-hidden="true" />
                            <span>{label}</span>
                            {badge ? <small>{badge}</small> : null}
                        </button>
                    ))}
                </div>
                <div className="inspiration-hall-controls">
                    <div className="inspiration-hall-media-switch" role="group" aria-label="按作品类型筛选">
                        {mediaFilters.map((option) => (
                            <button key={option.key} type="button" aria-pressed={mediaFilter === option.key} onClick={() => setMediaFilter(option.key)}>
                                {option.label}
                            </button>
                        ))}
                    </div>
                    <ListSearchInput size="small" placeholder="搜索灵感" aria-label="搜索灵感" value={search} onValueChange={setSearch} className="inspiration-hall-search" />
                    <Button size="small" type="primary" disabled={remote.busy} icon={<Plus className="size-3.5" />} onClick={openCreator}>
                        发布灵感
                    </Button>
                </div>
            </div>

            {categoryChoices.length ? (
                <div className="inspiration-hall-toolbar">
                    <div className="inspiration-hall-categories" role="group" aria-label="按分类筛选灵感">
                        <button type="button" aria-pressed={category === "all"} onClick={() => setCategory("all")}>
                            全部分类
                        </button>
                        {categoryChoices.map((choice) => (
                            <button key={choice.value} type="button" aria-pressed={category === choice.value} onClick={() => setCategory(choice.value)}>
                                {choice.label}
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}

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
                                const owned = Boolean(item.ownerId && item.ownerId === userId);
                                return (
                                    <InspirationCard
                                        key={id}
                                        item={item}
                                        category={categoryLabel(item)}
                                        authorName={resolveInspirationAuthorName(item, brandName)}
                                        owned={owned}
                                        currentUser={owned ? currentUser : null}
                                        fresh={isFreshInspiration(item, nowMs)}
                                        onOpen={() => void handleOpen(item)}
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
                        title={feedTab === "favorites" && !favorites.length ? "还没有点赞收藏的灵感" : hasFilters && search.trim() ? `没有找到与“${search.trim()}”相关的灵感` : hasFilters ? "当前筛选下暂无匹配灵感" : "暂无灵感内容"}
                        description={feedTab === "favorites" && !favorites.length ? "浏览喜欢的大片或画布模板时点击心形图标，就能在这里随时回看。" : hasFilters ? "试试切换其他类型、分类或清空搜索词。" : undefined}
                        action={
                            hasFilters ? (
                                <Button onClick={resetFilters}>查看全部推荐</Button>
                            ) : (
                                <Button type="primary" icon={<Plus className="size-3.5" />} onClick={openCreator}>
                                    发布灵感
                                </Button>
                            )
                        }
                    />
                )}
            </div>
            <InspirationDetailModal
                item={detail}
                detailLoading={detailLoading}
                detailError={detailError}
                onRetryDetail={() => {
                    if (detail) void handleOpen(detail);
                }}
                canFavorite={localReady}
                busy={remote.busy}
                favorite={detail ? favoriteSet.has(catalogIdOf(detail)) : false}
                onClose={() => {
                    detailController.current?.abort();
                    setDetail(null);
                }}
                onUse={handleUse}
                onShare={(item) => void handleShare(item)}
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
                onClose={() => {
                    setEditorOpen(false);
                    setEditing(null);
                }}
                onSubmit={handleSubmit}
            />
        </section>
    );
}

function InspirationCardAvatar({ avatarUrl, authorName, currentUser }: { avatarUrl?: string; authorName: string; currentUser: LocalUser | null }) {
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        setFailed(false);
    }, [avatarUrl]);

    if (currentUser) {
        return <UserAvatar user={currentUser} className="inspiration-card-avatar" iconClassName="size-3" />;
    }
    const initial = Array.from(authorName.replace(/^@+/, "").trim())[0]?.toUpperCase() || "创";
    return (
        <span className="inspiration-card-avatar" aria-hidden="true">
            {avatarUrl && !failed ? <img src={avatarUrl} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : <span>{initial}</span>}
        </span>
    );
}

function InspirationCard({ item, category, authorName, owned, currentUser, fresh, onOpen }: { item: CreationInspiration; category: string; authorName: string; owned: boolean; currentUser: LocalUser | null; fresh: boolean; onOpen: () => void }) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const [previewing, setPreviewing] = useState(false);
    const [videoFailed, setVideoFailed] = useState(false);
    const isVideo = isInspirationVideoWork(item);
    const isCanvas = item.mode === "canvas" || Boolean(item.canvasId);
    const canPreviewVideo = isVideo && Boolean(item.workUrl) && !videoFailed;

    useEffect(() => {
        setVideoFailed(false);
        setPreviewing(false);
    }, [item.workUrl]);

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
                aria-label={`查看灵感：${item.title}（${authorName}）`}
                aria-haspopup="dialog"
                onClick={onOpen}
                onMouseEnter={() => {
                    if (canPreviewVideo) setPreviewing(true);
                }}
                onMouseLeave={() => setPreviewing(false)}
            >
                <span className="inspiration-card-cover">
                    <InspirationCover key={`${item.image}|${item.workUrl ?? ""}`} image={item.image} fallbackVideoUrl={isVideo ? item.workUrl : undefined} defer />
                    <span className="inspiration-card-category">{category}</span>
                    {isCanvas ? (
                        <span className="inspiration-card-pill" data-kind="canvas">
                            <Workflow aria-hidden="true" />
                            画布同款
                        </span>
                    ) : item.featured ? (
                        <span className="inspiration-card-pill" data-kind="featured">
                            精选
                        </span>
                    ) : fresh ? (
                        <span className="inspiration-card-pill" data-kind="fresh">
                            上新
                        </span>
                    ) : null}
                    {canPreviewVideo ? (
                        <video
                            ref={videoRef}
                            className={`inspiration-card-video${previewing ? " is-playing" : ""}`}
                            src={item.workUrl}
                            poster={item.image || undefined}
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
                <span className="inspiration-card-body">
                    <span className="inspiration-card-title">{item.title}</span>
                    <span className="inspiration-card-meta">
                        <span className="inspiration-card-author">
                            <InspirationCardAvatar avatarUrl={item.author?.avatarUrl} authorName={authorName} currentUser={currentUser} />
                            <span className="inspiration-card-author-name">{authorName}</span>
                        </span>
                        {owned && item.status && item.status !== "approved" ? (
                            <span className="inspiration-card-review" data-status={item.status}>
                                {item.status === "rejected" ? "未通过" : "审核中"}
                            </span>
                        ) : null}
                    </span>
                </span>
            </button>
        </article>
    );
}

export default InspirationHall;
