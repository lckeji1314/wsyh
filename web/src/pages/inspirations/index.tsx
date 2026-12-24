import { useQuery } from "@tanstack/react-query";
import { Alert, App, Button } from "antd";
import { Award, ChevronLeft, ChevronRight, Clock, Flame, Heart, Play, Plus, Sparkles, Workflow } from "lucide-react";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { UserAvatar } from "@/components/layout/user-avatar";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { createClientUUID } from "@/lib/client-id";
import { catalogIdOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { getInspirationSponsors, type InspirationSponsorCard as InspirationSponsorCardData } from "@/services/api/inspiration-sponsors";
import type { InspirationQuery, UserInspirationInput } from "@/services/api/inspirations";
import { ApiError } from "@/services/api/request";
import { useInspirationStore } from "@/stores/use-inspiration-store";
import { useUserStore, type LocalUser } from "@/stores/use-user-store";
import { lazyModal } from "@/components/ui/lazy-surface";
import { InspirationCover, isInspirationVideoWork, resolveInspirationAuthorName } from "./inspiration-cover";
import type { InspirationCategoryChoice } from "./inspiration-editor-modal";
import { InspirationSponsorCard } from "./inspiration-sponsor-card";
import { useUserInspirations } from "./use-user-inspirations";
import { useInspirationActions } from "./use-inspiration-actions";
import "./inspirations.css";

const InspirationDetailModal = lazyModal(async () => (await import("./inspiration-detail-modal")).InspirationDetailModal);
const InspirationEditorModal = lazyModal(async () => (await import("./inspiration-editor-modal")).InspirationEditorModal);

const PAGE_SIZE_OPTIONS = [24, 48, 72] as const;

type InspirationGallerySlot = { kind: "inspiration"; item: CreationInspiration } | { kind: "sponsor"; card: InspirationSponsorCardData };

function interleaveSponsorCards(items: CreationInspiration[], sponsors: InspirationSponsorCardData[]): InspirationGallerySlot[] {
    const slots: InspirationGallerySlot[] = items.map((item) => ({ kind: "inspiration", item }));
    if (!items.length || !sponsors.length) return slots;
    for (const card of sponsors) {
        const targetIndex = Math.min(Math.max(0, card.position - 1), slots.length);
        slots.splice(targetIndex, 0, { kind: "sponsor", card });
    }
    return slots;
}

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
    return item.status === "approved" && (item.mode === "canvas" || item.hasCanvas || Boolean(item.references?.length) || Boolean(item.hasReferences));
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

    const favorites = useInspirationStore((state) => state.favorites);
    const hydrated = useInspirationStore((state) => state.hydrated);
    const hydrationError = useInspirationStore((state) => state.hydrationError);
    const { share: handleShare, toggleFavorite: handleToggleFavorite } = useInspirationActions();

    const [shouldLoad, setShouldLoad] = useState(false);
    const localReady = hydrated && !hydrationError;
    const sectionRef = useRef<HTMLElement>(null);

    const [feedTab, setFeedTab] = useState<InspirationFeedTab>("recommended");
    const [mediaFilter, setMediaFilter] = useState<InspirationMediaFilter>("all");
    const [category, setCategory] = useState("all");
    const [search, setSearch] = useState("");
    const debouncedSearch = useDebouncedValue(search, 250);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState<number>(24);

    const serverQueryText = debouncedSearch.trim().slice(0, 100);
    const serverCategory = category === "all" ? undefined : category.trim().slice(0, 80) || undefined;
    const favoriteFilterIds = feedTab === "favorites" ? favorites : undefined;
    const remoteParams = useMemo<InspirationQuery>(
        () => ({
            page,
            pageSize,
            media: mediaFilter,
            feed: feedTab,
            ...(favoriteFilterIds ? { favoriteIds: favoriteFilterIds } : {}),
            ...(serverQueryText ? { q: serverQueryText } : {}),
            ...(serverCategory ? { category: serverCategory } : {}),
        }),
        [page, pageSize, serverCategory, serverQueryText, mediaFilter, feedTab, favoriteFilterIds],
    );
    const remote = useUserInspirations(userId, shouldLoad, remoteParams);
    const sponsorsQuery = useQuery({
        queryKey: ["inspiration-sponsors", userId ?? "guest"],
        queryFn: ({ signal }) => getInspirationSponsors(signal).then((result) => result.entries),
        enabled: shouldLoad,
        staleTime: 60_000,
    });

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
            setShouldLoad(true);
            return;
        }
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (!entry?.isIntersecting) return;
                setShouldLoad(true);
                observer.disconnect();
            },
            { rootMargin: "240px" },
        );
        observer.observe(section);
        return () => observer.disconnect();
    }, []);

    // 筛选条件一变就回第一页，避免停在不存在的位置。
    useEffect(() => {
        setPage(1);
    }, [feedTab, mediaFilter, category, debouncedSearch, pageSize, favoriteFilterIds]);

    const entries = useMemo<CreationInspiration[]>(() => (remote.query.data ?? []).map((item) => ({ ...item, prompt: "" })), [remote.query.data]);
    const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

    useEffect(() => {
        if (!detail?.ownerId || !remote.query.data) return;
        const current = remote.query.data.find((item) => item.id === detail.id);
        if (current && (current.revision !== detail.revision || current.status !== detail.status)) {
            detailController.current?.abort();
            setDetail(null);
            message.info("灵感已更新，请重新打开");
        }
    }, [detail, remote.query.data, message]);

    const categoryLabel = useCallback((item: CreationInspiration) => item.category?.trim() || "未分类", []);

    // 保留已观测到的分类选项，避免翻页或选中某个分类后无法切回其他分类。
    const [knownCategories, setKnownCategories] = useState<InspirationCategoryChoice[]>([]);
    const pageCategories = useMemo(() => collectCategoryChoices(entries, categoryLabel), [categoryLabel, entries]);
    useEffect(() => {
        if (!pageCategories.length) return;
        setKnownCategories((previous) => {
            const merged = new Map(previous.map((item) => [item.value, item.label]));
            let changed = false;
            for (const choice of pageCategories) {
                if (!merged.has(choice.value)) {
                    merged.set(choice.value, choice.label);
                    changed = true;
                }
            }
            if (!changed) return previous;
            return [...merged.entries()].sort((left, right) => left[1].localeCompare(right[1], "zh-Hans-CN")).map(([value, label]) => ({ value, label }));
        });
    }, [pageCategories]);
    const categoryChoices = useMemo(() => {
        if (category === "all" || knownCategories.some((item) => item.value === category)) return knownCategories;
        return [{ value: category, label: category }, ...knownCategories];
    }, [category, knownCategories]);
    const activeSponsors = useMemo(() => {
        if (page !== 1 || feedTab === "favorites" || mediaFilter !== "all" || category !== "all" || Boolean(serverQueryText)) return [];
        return sponsorsQuery.data ?? [];
    }, [category, feedTab, mediaFilter, page, serverQueryText, sponsorsQuery.data]);

    const galleryItems = useMemo(() => interleaveSponsorCards(entries, activeSponsors), [activeSponsors, entries]);
    const hasMore = Boolean(remote.pagination?.hasMore);

    const handlePageChange = (next: number, size: number) => {
        const clampedPage = Math.max(1, Math.min(10000, next));
        setPage(clampedPage);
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
        { key: "canvas", label: "画布同款" },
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
                        <Alert type="warning" showIcon title="灵感偏好读取失败" description="点赞收藏暂不可用，请刷新页面重试。服务器灵感仍可使用。" />
                    </div>
                ) : null}
                {remote.query.isError ? <WorkspaceErrorState compact title="服务器灵感加载失败" description={remote.query.error.message} onRetry={() => void remote.query.refetch()} /> : null}
                {!shouldLoad ? (
                    <div className="inspiration-hall-deferred" aria-hidden="true" />
                ) : !hydrated || remote.query.isPending ? (
                    <div className="inspiration-gallery" role="status" aria-label="正在准备灵感">
                        {Array.from({ length: 8 }, (_, index) => (
                            <div key={index} className="inspiration-card-skeleton" aria-hidden="true">
                                <span className="inspiration-card-skeleton-cover" />
                                <span className="inspiration-card-skeleton-title" />
                                <span className="inspiration-card-skeleton-meta" />
                            </div>
                        ))}
                    </div>
                ) : galleryItems.length ? (
                    <>
                        <div className="inspiration-gallery">
                            {galleryItems.map((slot) => {
                                if (slot.kind === "sponsor") {
                                    return <InspirationSponsorCard key={`sponsor-${slot.card.id}-${slot.card.revision}`} card={slot.card} />;
                                }
                                const item = slot.item;
                                const id = catalogIdOf(item);
                                const owned = Boolean(item.ownerId && item.ownerId === userId);
                                return <InspirationCard key={id} item={item} category={categoryLabel(item)} authorName={resolveInspirationAuthorName(item)} owned={owned} currentUser={owned ? currentUser : null} onOpen={() => void handleOpen(item)} />;
                            })}
                        </div>
                        <nav className="inspiration-pagination" aria-label="灵感分页">
                            <div className="inspiration-pagination-actions">
                                <div className="inspiration-pagination-sizes" role="group" aria-label="每页显示条数">
                                    {PAGE_SIZE_OPTIONS.map((size) => (
                                        <button key={size} type="button" aria-pressed={pageSize === size} disabled={remote.query.isFetching} onClick={() => handlePageChange(1, size)}>
                                            {size} 条/页
                                        </button>
                                    ))}
                                </div>
                                <Button size="small" icon={<ChevronLeft className="size-3.5" />} disabled={page <= 1 || remote.query.isFetching} onClick={() => handlePageChange(page - 1, pageSize)}>
                                    上一页
                                </Button>
                                <span className="inspiration-pagination-page">{page}</span>
                                <Button size="small" disabled={!hasMore || remote.query.isFetching} onClick={() => handlePageChange(page + 1, pageSize)}>
                                    <span className="inline-flex items-center gap-1">
                                        <span>下一页</span>
                                        <ChevronRight className="size-3.5" aria-hidden="true" />
                                    </span>
                                </Button>
                            </div>
                        </nav>
                    </>
                ) : remote.query.isError ? null : (
                    <WorkspaceState
                        icon="empty"
                        kind={hasFilters || page > 1 ? "no-results" : "first-use"}
                        title={
                            page > 1
                                ? `第 ${page} 页暂无更多灵感`
                                : feedTab === "favorites" && !favorites.length
                                  ? "还没有点赞收藏的灵感"
                                  : hasFilters && search.trim()
                                    ? `没有找到与“${search.trim()}”相关的灵感`
                                    : hasFilters
                                      ? "当前筛选下暂无匹配灵感"
                                      : "还没有用户发布的灵感"
                        }
                        description={
                            page > 1
                                ? "可以返回上一页继续浏览，或调整筛选条件。"
                                : feedTab === "favorites" && !favorites.length
                                  ? "浏览喜欢的大片或画布模板时点击心形图标，就能在这里随时回看。"
                                  : hasFilters
                                    ? "试试切换其他类型、分类或清空搜索词。"
                                    : "发布你的图片、视频或画布作品，审核通过后会展示在这里。"
                        }
                        action={
                            page > 1 ? (
                                <Button onClick={() => handlePageChange(page - 1, pageSize)}>返回上一页</Button>
                            ) : hasFilters ? (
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
                open={Boolean(detail)}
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

function InspirationCard({ item, category, authorName, owned, currentUser, onOpen }: { item: CreationInspiration; category: string; authorName: string; owned: boolean; currentUser: LocalUser | null; onOpen: () => void }) {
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
                    {(() => {
                        const normalized = item.category?.trim() || "";
                        return normalized && normalized !== "未分类" && normalized.toLowerCase() !== "uncategorized" ? <span className="inspiration-card-category">{category}</span> : null;
                    })()}
                    {isCanvas ? (
                        <span className="inspiration-card-pill" data-kind="canvas">
                            <Workflow aria-hidden="true" />
                            画布同款
                        </span>
                    ) : isFeaturedInspiration(item) ? (
                        <span className="inspiration-card-pill" data-kind="featured">
                            精选
                        </span>
                    ) : null}
                    {canPreviewVideo ? (
                        <video
                            ref={videoRef}
                            className={`inspiration-card-video${previewing ? " is-playing" : ""}`}
                            src={item.workUrl}
                            // preload="none" does not defer a poster. The cover owns loading until hover.
                            poster={previewing ? item.image || undefined : undefined}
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
