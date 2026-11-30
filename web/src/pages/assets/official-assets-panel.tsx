import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Tag } from "antd";
import { AudioLines, Check, Clapperboard, ExternalLink, Image as ImageIcon, LayoutGrid, LoaderCircle, Plus, RotateCcw, UserRound } from "lucide-react";

import { AssetLibraryCard, AssetLibraryCardMedia } from "@/components/assets/asset-library-card";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { PaginationBar } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceNoResultsState, WorkspaceState } from "@/components/layout/workspace-state";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { Select } from "@/components/ui/base/select";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useResourceAccessRevision, useResourceMediaRefresh } from "@/hooks/use-resource-access-revision";
import { ASSET_CATEGORY_OPTIONS, assetCategoryLabel, type AssetCategory } from "@/lib/asset-category";
import { formatBytes } from "@/lib/image-utils";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { fetchOfficialAsset, fetchOfficialAssets, importOfficialAssetToLibrary, type OfficialAsset, type OfficialAssetPage } from "@/services/api/official-assets";
import { getResourceAccess, resolveResourceAccessURL } from "@/services/api/resources";
import { useUserStore } from "@/stores/use-user-store";
import { assetGridCardMinWidth, assetGridDensityOptions, parseAssetGridDensity, type AssetGridDensity } from "./asset-grid-density";
import { formatAssetClock } from "./asset-library-format";
import "./assets.css";

const officialMedia = {
    image: { label: "图片", icon: ImageIcon },
    video: { label: "视频", icon: Clapperboard },
    audio: { label: "音频", icon: AudioLines },
    entity: { label: "角色", icon: UserRound },
} as const;
// 当前公开列表接口仅支持图片、视频筛选，其它媒体仍由“全部素材”返回。
const officialKinds = [
    { value: "all", label: "全部素材", icon: LayoutGrid },
    { value: "image", ...officialMedia.image },
    { value: "video", ...officialMedia.video },
] as const;
type OfficialKindFilter = (typeof officialKinds)[number]["value"];
type OfficialCategoryFilter = Exclude<AssetCategory, "ark"> | "all";
const officialCategories = ASSET_CATEGORY_OPTIONS.filter((item) => item.value !== "ark");
const officialListKey = "official-assets-library";
const officialDetailKey = "official-asset-detail";

type OfficialAssetsPanelProps = {
    gridDensity: AssetGridDensity;
    onGridDensityChange: (value: AssetGridDensity) => void;
    onImported: () => void;
};

export function OfficialAssetsPanel(props: OfficialAssetsPanelProps) {
    const userId = useUserStore((state) => state.user?.id || "");
    return <OfficialAssetsContent key={userId} {...props} userId={userId} />;
}

function OfficialAssetsContent({ userId, gridDensity, onGridDensityChange, onImported }: OfficialAssetsPanelProps & { userId: string }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [keyword, setKeyword] = useState("");
    const search = useDebouncedValue(keyword.trim(), 250);
    const [kind, setKind] = useState<OfficialKindFilter>("all");
    const [category, setCategory] = useState<OfficialCategoryFilter>("all");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(40);
    const [detailId, setDetailId] = useState<string | null>(null);
    const [importing, setImporting] = useState<string[]>([]);
    const inFlight = useRef(new Set<string>());
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const list = useQuery({
        queryKey: [officialListKey, userId, page, pageSize, kind, category, search],
        queryFn: ({ signal }) => fetchOfficialAssets({ page, pageSize, mediaType: kind, category, q: search || undefined }, signal),
        enabled: Boolean(userId),
        placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === userId ? previous : undefined),
        retry: false,
    });
    const total = list.data?.total ?? 0;
    const filtered = Boolean(keyword.trim() || kind !== "all" || category !== "all");
    const clearFilters = () => {
        setKeyword("");
        setKind("all");
        setCategory("all");
        setPage(1);
    };
    useEffect(() => {
        if (!list.isSuccess || list.isPlaceholderData) return;
        const lastPage = Math.max(1, Math.ceil(total / pageSize));
        if (page > lastPage) setPage(lastPage);
    }, [list.isSuccess, list.isPlaceholderData, page, pageSize, total]);

    const importAsset = async (asset: OfficialAsset) => {
        if (!userId || asset.imported || asset.mediaType === "entity" || inFlight.current.has(asset.id)) return;
        let session: ReturnType<typeof captureUserSession>;
        try {
            session = captureUserSession();
        } catch {
            message.error("账号状态已变化，请刷新页面后重试。");
            return;
        }
        const isCurrent = () => {
            if (useUserStore.getState().user?.id !== userId) return false;
            try {
                assertCurrentUserSession(session);
                return true;
            } catch {
                return false;
            }
        };
        inFlight.current.add(asset.id);
        setImporting((ids) => [...ids, asset.id]);
        try {
            let result: Awaited<ReturnType<typeof importOfficialAssetToLibrary>>;
            try {
                result = await importOfficialAssetToLibrary(asset.id);
            } catch (error) {
                if (isCurrent() && mounted.current) message.error(error instanceof Error ? error.message : "加入素材失败，请重试。");
                return;
            }
            if (!isCurrent()) return;
            // 取消导入前发出的读取，避免其旧 imported 值覆盖已确认的加入状态。
            await Promise.allSettled([queryClient.cancelQueries({ queryKey: [officialListKey, userId] }), queryClient.cancelQueries({ queryKey: [officialDetailKey, userId, asset.id], exact: true })]);
            if (!isCurrent()) return;
            queryClient.setQueriesData<OfficialAssetPage>({ queryKey: [officialListKey, userId] }, (current) => (current ? { ...current, items: current.items.map((item) => (item.id === asset.id ? { ...item, imported: true } : item)) } : current));
            queryClient.setQueryData<OfficialAsset>([officialDetailKey, userId, asset.id], (current) => (current ? { ...current, imported: true } : current));
            if (mounted.current) message.success(result.alreadyImported ? "此素材已在我的素材中。" : "已加入我的素材。");
            // 导入已由服务端确认；列表刷新不是这次写操作的成功条件。
            void queryClient.invalidateQueries({ queryKey: ["asset-library", userId] }).catch(() => undefined);
            void queryClient.invalidateQueries({ queryKey: [officialListKey, userId] }).catch(() => undefined);
            void queryClient.invalidateQueries({ queryKey: [officialDetailKey, userId, asset.id], exact: true }).catch(() => undefined);
            try {
                onImported();
            } catch {
                if (mounted.current) message.warning("素材已加入，个人素材列表暂未刷新，请稍后重试。");
            }
        } finally {
            inFlight.current.delete(asset.id);
            if (isCurrent() && mounted.current) setImporting((ids) => ids.filter((id) => id !== asset.id));
        }
    };

    return (
        <>
            <nav className="asset-workspace-kind-nav" aria-label="官方素材类型">
                {officialKinds.map(({ value, label, icon: Icon }) => {
                    const counts = list.data?.kindCounts;
                    const count = counts ? (value === "all" ? Object.keys(officialMedia).reduce((sum, mediaType) => sum + (counts[mediaType] || 0), 0) : counts[value] || 0) : undefined;
                    return (
                        <button
                            key={value}
                            type="button"
                            aria-pressed={kind === value}
                            onClick={() => {
                                setKind(value);
                                setPage(1);
                            }}
                        >
                            <Icon aria-hidden="true" />
                            <span>{label}</span>
                            {count !== undefined ? <small>{count}</small> : null}
                        </button>
                    );
                })}
            </nav>
            <div className="asset-workspace-toolbar">
                <div className="asset-workspace-filters">
                    <ListSearchInput
                        aria-label="搜索官方素材"
                        placeholder="搜索名称、简介或标签"
                        value={keyword}
                        onValueChange={(value) => {
                            setKeyword(value);
                            setPage(1);
                        }}
                    />
                    <Select<OfficialCategoryFilter>
                        ariaLabel="官方素材业务分类"
                        className="asset-category-select"
                        value={category}
                        options={[{ value: "all", label: "全部业务分类" }, ...officialCategories]}
                        onChange={(value) => {
                            setCategory(value);
                            setPage(1);
                        }}
                    />
                    {filtered ? (
                        <Button type="text" onClick={clearFilters}>
                            清除筛选
                        </Button>
                    ) : null}
                </div>
                <div className="asset-workspace-view-tools">
                    <span className="official-assets-count" aria-live="polite">
                        {list.isPending ? "读取中" : list.isError ? "暂不可用" : `${total} 个素材`}
                    </span>
                    <Select
                        ariaLabel="官方素材显示密度"
                        className="asset-density-select"
                        value={gridDensity}
                        prefix={<LayoutGrid aria-hidden="true" />}
                        options={assetGridDensityOptions}
                        onChange={(value) => onGridDensityChange(parseAssetGridDensity(value))}
                    />
                </div>
            </div>
            <section className="asset-workspace-results" aria-label="官方素材" aria-busy={list.isFetching}>
                {!userId ? (
                    <WorkspaceState compact icon="assets" title="登录后查看官方素材" description="登录后可浏览官方素材并加入个人素材库。" />
                ) : list.isPending ? (
                    <div className="asset-workspace-loading" role="status">
                        <LoaderCircle aria-hidden="true" />
                        正在读取官方素材…
                    </div>
                ) : list.isError ? (
                    <WorkspaceErrorState compact title="官方素材暂不可用" description={list.error instanceof Error ? list.error.message : "暂时无法读取官方素材，请稍后重试。"} onRetry={() => void list.refetch()} />
                ) : list.data?.items.length ? (
                    <>
                        {list.isFetching ? (
                            <span className="asset-workspace-refresh" role="status">
                                <LoaderCircle aria-hidden="true" />
                                刷新中
                            </span>
                        ) : null}
                        <div className="asset-workspace-grid" style={{ "--asset-card-min-width": `${assetGridCardMinWidth[gridDensity]}px` } as CSSProperties}>
                            {list.data.items.map((asset) => (
                                <OfficialAssetCard key={asset.id} asset={asset} importing={importing.includes(asset.id)} disabled={list.isPlaceholderData} onOpen={() => setDetailId(asset.id)} onImport={() => void importAsset(asset)} />
                            ))}
                        </div>
                    </>
                ) : filtered ? (
                    <WorkspaceNoResultsState compact icon="assets" query={keyword} description="没有符合当前筛选条件的官方素材。" onClear={clearFilters} />
                ) : (
                    <WorkspaceState compact icon="assets" title="暂无官方素材" description="官方素材发布后会显示在这里。" />
                )}
                {list.isSuccess ? (
                    <PaginationBar
                        current={page}
                        pageSize={pageSize}
                        total={total}
                        pageSizeOptions={[40, 80, 120]}
                        onChange={(nextPage, nextSize) => {
                            setPage(nextSize === pageSize ? nextPage : 1);
                            setPageSize(nextSize);
                        }}
                    />
                ) : null}
            </section>
            {detailId ? <OfficialAssetDetail key={`${userId}:${detailId}`} id={detailId} userId={userId} importing={importing.includes(detailId)} onClose={() => setDetailId(null)} onImport={(asset) => void importAsset(asset)} /> : null}
        </>
    );
}

function OfficialAssetCard({ asset, importing, disabled, onOpen, onImport }: { asset: OfficialAsset; importing: boolean; disabled: boolean; onOpen: () => void; onImport: () => void }) {
    const referenceOnly = asset.mediaType === "entity";
    const importLabel = referenceOnly ? "请在画布中引用" : asset.imported ? "已加入" : "加入我的素材";
    return (
        <AssetLibraryCard className="asset-browser-card official-asset-card">
            <AssetLibraryCardMedia className="assets-cover asset-browser-cover">
                <button type="button" className="assets-cover-link" aria-label={`查看官方素材：${asset.title}`} onClick={onOpen}>
                    <OfficialAssetImage asset={asset} />
                </button>
            </AssetLibraryCardMedia>
            <div className="asset-browser-info">
                <button type="button" className="asset-browser-open" onClick={onOpen}>
                    <h2 className="asset-browser-title" title={asset.title}>
                        {asset.title}
                    </h2>
                    <div className="asset-browser-summary" title={asset.description || undefined}>
                        {officialAssetSummary(asset)}
                    </div>
                </button>
            </div>
            <div className="official-asset-card-meta">
                <span>{assetCategoryLabel(asset.category)}</span>
                <span title={asset.sourceName || undefined}>{asset.sourceName || "来源未提供"}</span>
            </div>
            <div className="official-asset-card-actions">
                <Button size="small" onClick={onOpen} aria-label={`查看 ${asset.title} 详情`}>
                    详情
                </Button>
                <Button
                    size="small"
                    icon={referenceOnly ? undefined : asset.imported ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
                    loading={importing}
                    disabled={referenceOnly || asset.imported || disabled}
                    onClick={onImport}
                    aria-label={`${importLabel}：${asset.title}`}
                >
                    {importLabel}
                </Button>
            </div>
        </AssetLibraryCard>
    );
}

function OfficialAssetImage({ asset, detail = false }: { asset: OfficialAsset; detail?: boolean }) {
    const [attempt, setAttempt] = useState(0);
    const Icon = officialMedia[asset.mediaType].icon;
    const storageKey = asset.coverStorageKey || (asset.mediaType === "image" && asset.resourceId ? `resource:${asset.resourceId}` : "");
    const fallback = (
        <div className="assets-cover-fallback official-asset-preview-state">
            <Icon aria-hidden="true" />
            <span>{storageKey ? "预览暂不可用" : "暂无封面"}</span>
            {detail && storageKey ? (
                <Button size="small" icon={<RotateCcw aria-hidden="true" />} onClick={() => setAttempt((value) => value + 1)}>
                    重试预览
                </Button>
            ) : null}
        </div>
    );
    if (!storageKey) return fallback;
    return (
        <CachedResourceImage
            key={`${storageKey}:${attempt}`}
            storageKey={storageKey}
            alt={detail ? asset.title : ""}
            eager={detail}
            variant={detail ? "original" : "thumbnail"}
            className={detail ? "asset-archive-preview-media" : "assets-cover-media"}
            fallback={fallback}
            loadingFallback={
                <div className="official-asset-preview-state" role={detail ? "status" : undefined}>
                    正在加载预览…
                </div>
            }
        />
    );
}

function OfficialAssetDetail({ id, userId, importing, onClose, onImport }: { id: string; userId: string; importing: boolean; onClose: () => void; onImport: (asset: OfficialAsset) => void }) {
    const detail = useQuery({ queryKey: [officialDetailKey, userId, id], queryFn: ({ signal }) => fetchOfficialAsset(id, signal), staleTime: 0, gcTime: 0, refetchOnMount: "always", retry: false });
    // 每次打开都重新确认发布状态；请求期间或下架后不展示缓存中的旧授权说明。
    const asset = detail.isSuccess && !detail.isFetching ? detail.data : undefined;
    const sourceUrl = safeSourceURL(asset?.sourceUrl || "");
    return (
        <AppDrawer className="asset-inspector" rootClassName="asset-inspector-root" title="官方素材详情" open size={480} onClose={onClose}>
            {detail.isFetching || detail.isPending ? (
                <div className="asset-workspace-loading" role="status">
                    <LoaderCircle aria-hidden="true" />
                    正在读取素材详情…
                </div>
            ) : detail.isError ? (
                <WorkspaceErrorState compact title="无法查看此素材" description={detail.error instanceof Error ? detail.error.message : "此素材可能已下架，请刷新后重试。"} onRetry={() => void detail.refetch()} />
            ) : asset ? (
                <div className="asset-inspector-content">
                    <div className="asset-inspector-preview official-asset-detail-preview">
                        {asset.mediaType === "video" || asset.mediaType === "audio" ? <OfficialPlayableMedia key={`${userId}:${asset.resourceId}`} asset={asset} userId={userId} /> : <OfficialAssetImage asset={asset} detail />}
                    </div>
                    <header className="asset-archive-header">
                        <div>
                            <h2 className="asset-archive-title">{asset.title}</h2>
                            <p className="asset-archive-subtitle">
                                {assetCategoryLabel(asset.category)} · {officialMedia[asset.mediaType].label}
                            </p>
                        </div>
                    </header>
                    {asset.description ? <p className="asset-archive-section-body">{asset.description}</p> : null}
                    {asset.tags.length ? (
                        <div className="asset-inspector-tags">
                            {asset.tags.map((tag) => (
                                <Tag key={tag}>{tag}</Tag>
                            ))}
                        </div>
                    ) : null}
                    <div className="asset-archive-actions">
                        <Button
                            type="primary"
                            loading={importing}
                            disabled={asset.imported || asset.mediaType === "entity"}
                            icon={asset.mediaType === "entity" ? undefined : asset.imported ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
                            onClick={() => onImport(asset)}
                        >
                            {asset.mediaType === "entity" ? "请在画布中引用" : asset.imported ? "已加入我的素材" : "加入我的素材"}
                        </Button>
                    </div>
                    {asset.mediaType === "entity" ? <p className="asset-archive-section-body">此类资产设定请在画布的素材选择器中引用。</p> : null}
                    <section className="asset-inspector-section" aria-label="来源与授权">
                        <h3 className="asset-inspector-section-title">来源与授权</h3>
                        {sourceUrl ? (
                            <a className="official-asset-source-link" href={sourceUrl} target="_blank" rel="noopener noreferrer">
                                {asset.sourceName || new URL(sourceUrl).hostname}
                                <ExternalLink aria-hidden="true" />
                            </a>
                        ) : (
                            <p className="asset-archive-section-body">{asset.sourceName || "来源未提供"}</p>
                        )}
                        <dl className="official-asset-notes">
                            <div>
                                <dt>授权说明</dt>
                                <dd>{asset.licenseNote.trim() || "尚未提供授权说明，使用前请确认授权范围。"}</dd>
                            </div>
                            <div>
                                <dt>使用说明</dt>
                                <dd>{asset.usageNote.trim() || "尚未提供使用说明。"}</dd>
                            </div>
                        </dl>
                    </section>
                    <section className="asset-inspector-section" aria-label="素材规格">
                        <h3 className="asset-inspector-section-title">素材规格</h3>
                        <dl className="asset-archive-facts">
                            <div className="asset-archive-fact">
                                <dt className="asset-archive-fact-label">类型</dt>
                                <dd className="asset-archive-fact-value">{officialMedia[asset.mediaType].label}</dd>
                            </div>
                            <div className="asset-archive-fact">
                                <dt className="asset-archive-fact-label">大小</dt>
                                <dd className="asset-archive-fact-value">{asset.size > 0 ? formatBytes(asset.size) : "未提供"}</dd>
                            </div>
                            {asset.mediaType !== "audio" ? (
                                <div className="asset-archive-fact">
                                    <dt className="asset-archive-fact-label">尺寸</dt>
                                    <dd className="asset-archive-fact-value">{asset.width > 1 && asset.height > 1 ? `${asset.width} × ${asset.height}` : "未提供"}</dd>
                                </div>
                            ) : null}
                            {asset.mediaType === "video" || asset.mediaType === "audio" ? (
                                <div className="asset-archive-fact">
                                    <dt className="asset-archive-fact-label">时长</dt>
                                    <dd className="asset-archive-fact-value">{formatAssetClock(asset.durationMs) || "未提供"}</dd>
                                </div>
                            ) : null}
                        </dl>
                    </section>
                </div>
            ) : null}
        </AppDrawer>
    );
}

function OfficialPlayableMedia({ asset, userId }: { asset: OfficialAsset; userId: string }) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const audioRef = useRef<HTMLAudioElement>(null);
    const revision = useResourceAccessRevision();
    const [url, setUrl] = useState("");
    const [error, setError] = useState("");
    const [attempt, setAttempt] = useState(0);
    const [loading, setLoading] = useState(true);
    const storageKey = asset.resourceId ? `resource:${asset.resourceId}` : "";
    useResourceMediaRefresh(() => videoRef.current || audioRef.current, `${userId}:${storageKey}`);
    useEffect(() => {
        let active = true;
        setLoading(true);
        setError("");
        const load = async () => {
            const variant = attempt ? "original" : "playback";
            const access = await getResourceAccess(storageKey, "display", variant, "", { forceRefresh: attempt > 0 }).catch((cause) => {
                if (variant === "original") throw cause;
                return getResourceAccess(storageKey, "display", "original");
            });
            const next = resolveResourceAccessURL(access.url);
            if (!next) throw new Error("素材预览地址暂不可用");
            if (active && useUserStore.getState().user?.id === userId) setUrl(next);
        };
        void load()
            .catch(() => {
                if (active) setError("无法加载此素材，请重试。");
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
        };
    }, [attempt, revision, storageKey, userId]);
    return (
        <>
            {loading && !url ? (
                <div className="official-asset-preview-state" role="status">
                    正在加载预览…
                </div>
            ) : null}
            {url ? (
                asset.mediaType === "audio" ? (
                    <audio
                        key={attempt}
                        ref={audioRef}
                        src={url}
                        aria-label={asset.title}
                        controls
                        preload="metadata"
                        hidden={Boolean(error)}
                        onLoadedData={() => setError("")}
                        onError={() => setError("此音频暂时无法播放，请重试。")}
                        className="official-asset-audio"
                    />
                ) : (
                    <video
                        key={attempt}
                        ref={videoRef}
                        src={url}
                        aria-label={asset.title}
                        controls
                        playsInline
                        preload="metadata"
                        hidden={Boolean(error)}
                        onLoadedData={() => setError("")}
                        onError={() => setError("此视频暂时无法播放，请重试。")}
                        className="asset-archive-preview-media"
                    />
                )
            ) : null}
            {error ? (
                <div className="official-asset-preview-state" role="alert">
                    <span>{error}</span>
                    <Button size="small" disabled={loading} icon={<RotateCcw aria-hidden="true" />} onClick={() => setAttempt((value) => value + 1)}>
                        重试预览
                    </Button>
                </div>
            ) : null}
        </>
    );
}

function officialAssetSummary(asset: OfficialAsset) {
    const type = officialMedia[asset.mediaType].label;
    const dimensions = asset.width > 1 && asset.height > 1 ? `${asset.width} × ${asset.height}` : "";
    const duration = formatAssetClock(asset.durationMs);
    return [type, asset.mediaType === "audio" ? duration : dimensions, asset.mediaType === "video" ? duration : ""].filter(Boolean).join(" · ");
}

function safeSourceURL(value: string) {
    try {
        const url = new URL(value);
        return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : undefined;
    } catch {
        return undefined;
    }
}
