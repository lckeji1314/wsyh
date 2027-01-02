import { useDeferredValue, useEffect, useRef, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Dropdown } from "antd";
import { ArrowUpRight, BookOpenText, ClipboardPaste, Clapperboard, ExternalLink, FileUp, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { agentCommandRef } from "@/lib/agent-page-controls";
import { Link, useNavigate } from "react-router";

import { CollectionToolbar } from "@/components/layout/collection-toolbar";
import { PaginationBar, WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceNoResultsState } from "@/components/layout/workspace-state";
import { deleteDrama, listDramas, type DramaListItem, type DramaStatus } from "@/services/api/drama";

import { DRAMA_SOURCE_ACCEPT, formatCredits, MediaThumb, onDramaRadioKeyDown, STATUS_LABEL } from "./drama-shared";
import { dramaSummaryQuery } from "@/lib/drama/drama-summary-query";
import { preloadWorkspaceRoute } from "@/lib/workspace-route-modules";
import { MagnetDotField } from "@/components/ui/product/magnet-dot-field";
import { RelativeTime } from "@/components/ui/product/relative-time";
import "./drama.css";

const PAGE_SIZES = [24, 48, 96];
const PIPELINE = ["解析章节", "建立角色、道具与场景", "分集改编与段提示词", "按剧情段生成视频", "合成成片"];
const STATUS_FILTERS: Array<{ value: DramaStatus | "all"; label: string }> = [
    { value: "all", label: "全部" },
    { value: "running", label: "制作中" },
    { value: "paused", label: "已暂停" },
    { value: "completed", label: "已完成" },
    { value: "draft", label: "未开始" },
];

export default function DramaListPage() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const { message, modal } = App.useApp();
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
    const [keyword, setKeyword] = useState("");
    const [status, setStatus] = useState<DramaStatus | "all">("all");
    const [dragging, setDragging] = useState(false);
    const fileRef = useRef<HTMLInputElement>(null);
    const search = useDeferredValue(keyword.trim());
    useEffect(() => setPage(1), [search, status, pageSize]);

    const query = useQuery({
        queryKey: ["dramas", { page, pageSize, search, status }],
        queryFn: ({ signal }) => listDramas({ page, pageSize, q: search || undefined, status: status === "all" ? undefined : status }, signal),
        placeholderData: keepPreviousData,
        refetchInterval: (state) => (state.state.data?.items.some((item) => item.status === "running") ? 8_000 : false),
    });
    const remove = useMutation({
        mutationFn: deleteDrama,
        onSuccess: () => {
            message.success("作品已删除");
            void queryClient.invalidateQueries({ queryKey: ["dramas"] });
        },
        onError: (error) => message.error(error instanceof Error ? error.message : "删除失败"),
    });
    const data = query.data;
    const counts = data?.statusCounts || {};
    const total = counts.all ?? 0;
    const filtered = Boolean(search || status !== "all");
    const openFile = (file: File) => navigate("/projects/new", { state: { file } });
    const confirmDelete = (item: DramaListItem) => {
        modal.confirm({
            title: `删除《${item.project.name}》？`,
            content: "小说原文、剧本、分镜与成片记录都会删除。此操作无法撤销。",
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            centered: true,
            onOk: () => remove.mutateAsync(item.project.id),
        });
    };
    // 整页都能拖入小说：列表页不再单独放一块上传区占位置。
    const dragProps = {
        onDragOver: (event: DragEvent) => {
            if (event.dataTransfer.types.includes("Files")) {
                event.preventDefault();
                setDragging(true);
            }
        },
        onDragLeave: (event: DragEvent) => {
            if (event.currentTarget === event.target) setDragging(false);
        },
        onDrop: (event: DragEvent) => {
            event.preventDefault();
            setDragging(false);
            const file = event.dataTransfer.files?.[0];
            if (file) openFile(file);
        },
    };

    const actions = (
        <div className="collection-header-actions">
            <Button ref={agentCommandRef("pasteScript")} icon={<ClipboardPaste />} onClick={() => navigate("/projects/new?paste=1")}>
                粘贴正文
            </Button>
            <Button type="primary" icon={<Plus />} onClick={() => fileRef.current?.click()}>
                导入文件
            </Button>
        </div>
    );

    return (
        <WorkspacePage className="studio-collection-page drama-library">
            <div className="drama-root" {...dragProps}>
                <header className="studio-command-bar" aria-label="短剧工坊顶栏">
                    <div className="studio-command-left">
                        <h1 className="studio-command-title">
                            {t("nav.tools.projects")}
                            <span className="studio-command-divider" aria-hidden="true" />
                        </h1>
                        {!query.isLoading && total ? (
                            <div className="drama-library-status" role="radiogroup" aria-label="按状态筛选" onKeyDown={onDramaRadioKeyDown}>
                                {STATUS_FILTERS.map((item) => {
                                    const count = item.value === "all" ? total : counts[item.value] || 0;
                                    if (item.value !== "all" && !count && status !== item.value) return null;
                                    return (
                                        <button
                                            key={item.value}
                                            type="button"
                                            role="radio"
                                            aria-checked={status === item.value}
                                            tabIndex={status === item.value ? 0 : -1}
                                            className={`drama-library-status-item is-${item.value}`}
                                            onClick={() => setStatus(item.value)}
                                        >
                                            {item.value !== "all" ? <span className="drama-dot" /> : null}
                                            {item.label}
                                            <b>{count}</b>
                                        </button>
                                    );
                                })}
                            </div>
                        ) : (
                            <span className="drama-command-note">长篇改编、角色定妆与分集成片流水线</span>
                        )}
                    </div>

                    {!query.isLoading && total ? (
                        <CollectionToolbar
                            label="短剧浏览工具"
                            active={filtered}
                            onReset={() => {
                                setKeyword("");
                                setStatus("all");
                            }}
                            trailing={
                                <div className="collection-header-actions">
                                    <span className="studio-command-divider" aria-hidden="true" />
                                    <Button ref={agentCommandRef("pasteScript")} icon={<ClipboardPaste />} onClick={() => navigate("/projects/new?paste=1")}>
                                        粘贴正文
                                    </Button>
                                    <Button type="primary" icon={<Plus />} onClick={() => fileRef.current?.click()}>
                                        导入文件
                                    </Button>
                                </div>
                            }
                        >
                            <ListSearchInput value={keyword} placeholder="搜索作品名" aria-label="搜索作品名" onValueChange={setKeyword} />
                        </CollectionToolbar>
                    ) : query.isLoading || (query.isError && !data) ? (
                        actions
                    ) : (
                        <div className="collection-header-actions">
                            <Button ref={agentCommandRef("pasteScript")} icon={<ClipboardPaste />} onClick={() => navigate("/projects/new?paste=1")}>
                                粘贴正文
                            </Button>
                            <Button type="primary" icon={<Plus />} onClick={() => fileRef.current?.click()}>
                                导入文件
                            </Button>
                        </div>
                    )}
                </header>

                {query.isLoading ? (
                    <WorkspaceLoadingState label="正在读取作品" variant="projects" gridClassName="drama-library-grid" rows={6} />
                ) : query.isError && !data ? (
                    <WorkspaceErrorState description="作品列表暂时无法读取。" onRetry={() => void query.refetch()} />
                ) : !total ? (
                    <UploadHero onPick={() => fileRef.current?.click()} onPaste={() => navigate("/projects/new?paste=1")} />
                ) : data?.items.length ? (
                    <>
                        <div className={`drama-library-grid ${query.isPlaceholderData ? "is-stale" : ""}`}>
                            {data.items.map((item) => (
                                <DramaCard key={item.project.id} item={item} onDelete={() => confirmDelete(item)} />
                            ))}
                        </div>
                        <PaginationBar
                            current={page}
                            pageSize={pageSize}
                            total={data.total}
                            itemLabel="部"
                            pageSizeOptions={PAGE_SIZES}
                            onChange={(next, size) => {
                                setPage(next);
                                setPageSize(size);
                            }}
                        />
                    </>
                ) : (
                    <WorkspaceNoResultsState
                        icon="projects"
                        query={keyword}
                        description="换一个作品名，或清除状态筛选。"
                        onClear={() => {
                            setKeyword("");
                            setStatus("all");
                        }}
                    />
                )}

                {dragging ? (
                    <div className="drama-library-drop" aria-hidden>
                        <div>
                            <FileUp className="size-8" />
                            <strong>松开即可开始新短剧</strong>
                            <span>TXT / Markdown，自动识别编码与章节</span>
                        </div>
                    </div>
                ) : null}
                <input
                    ref={fileRef}
                    type="file"
                    accept={DRAMA_SOURCE_ACCEPT}
                    className="hidden"
                    onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) openFile(file);
                        event.target.value = "";
                    }}
                />
            </div>
        </WorkspacePage>
    );
}

/** 还没有作品时的上传引导；有作品后整页都可拖入，不再常驻占位。 */
function UploadHero({ onPick, onPaste }: { onPick: () => void; onPaste: () => void }) {
    const heroRef = useRef<HTMLDivElement>(null);
    return (
        <div ref={heroRef} className="drama-drop drama-library-hero">
            <MagnetDotField spacing={22} fallbackColumns={44} fallbackRows={16} radius={146} maxPull={11} dotSize={3} baseOpacity={0.21} listenRef={heroRef} className="drama-drop-magnet" />
            <span className="drama-drop-icon">
                <BookOpenText className="size-7" />
            </span>
            <h2>从小说、剧本或分镜开始做短剧</h2>
            <p>拖入 TXT、Markdown 文稿或粘贴正文。已有分镜可直接导入 XLSX、CSV、TSV 或 JSON，保留镜号、分段和台词。</p>
            <div className="flex flex-wrap justify-center gap-2">
                <Button type="primary" size="large" icon={<FileUp className="size-4" />} onClick={onPick}>
                    选择文件
                </Button>
                <Button size="large" icon={<ClipboardPaste className="size-4" />} onClick={onPaste}>
                    粘贴正文
                </Button>
            </div>
            <div className="drama-drop-steps">
                {PIPELINE.map((step, index) => (
                    <span key={step}>
                        <b>{index + 1}</b>
                        {step}
                    </span>
                ))}
            </div>
        </div>
    );
}

function DramaCover({ item }: { item: DramaListItem }) {
    const covers = (item.coverResourceIds?.length ? item.coverResourceIds : item.coverResourceId ? [item.coverResourceId] : []).slice(0, 4);
    if (!covers.length) {
        const cleanTitle = item.project.name.replace(/^[\s【\[《「『(（"'“‘]+/, "").trim();
        const slateMark = cleanTitle.slice(0, 1) || "剧";
        return (
            <div className="drama-library-cover is-empty">
                <div className="drama-library-slate" aria-hidden="true">
                    <span className="drama-library-slate-tile">
                        <Clapperboard className="size-5" />
                    </span>
                    <span className="drama-library-slate-caption">{item.aspectRatio ? `SLATE · ${item.aspectRatio}` : `SLATE · ${slateMark}`}</span>
                </div>
            </div>
        );
    }
    return (
        <div className={`drama-library-cover is-${covers.length}`}>
            {covers.map((id) => (
                <span key={id}>
                    <MediaThumb resourceId={id} alt="" />
                </span>
            ))}
        </div>
    );
}

function DramaCard({ item, onDelete }: { item: DramaListItem; onDelete: () => void }) {
    const queryClient = useQueryClient();
    const slots = Math.min(20, item.episodeCount);
    const needsAction = item.status === "paused" && Boolean(item.pauseReason);
    // 保存了创建页表单的草稿回到创建页继续编辑，其余进入制作台。
    const href = item.hasDraftForm ? `/projects/new?draft=${encodeURIComponent(item.project.id)}` : `/projects/${item.project.id}`;
    const preload = (event: { type: string }) => {
        preloadWorkspaceRoute(href, event.type === "pointerdown" ? "navigate" : "preview");
        if (!item.hasDraftForm) void queryClient.prefetchQuery(dramaSummaryQuery(item.project.id));
    };
    const stage = item.episodeCount ? `${item.doneCount}/${item.episodeCount} 集成片` : item.status === "running" ? "正在改编小说" : item.status === "draft" ? "尚未开始" : "等待分集";
    return (
        <article className={`drama-library-card is-${item.status}`}>
            <Link to={href} viewTransition onPointerEnter={preload} onFocus={preload} onPointerDown={preload} className="drama-library-open" aria-label={`打开《${item.project.name}》，${stage}`}>
                <DramaCover item={item} />
                <span className={`drama-chip drama-library-badge is-${needsAction ? "paused" : item.status}`}>
                    <span className="drama-dot" />
                    {needsAction ? "需要处理" : STATUS_LABEL[item.status]}
                </span>
                <div className="drama-library-body">
                    <div className="drama-library-title-row">
                        <h3 title={item.project.name}>{item.project.name}</h3>
                        <ArrowUpRight className="drama-library-arrow size-3.5" aria-hidden="true" />
                    </div>
                    <div className="drama-library-meta">
                        {item.styleName ? <span>{item.styleName}</span> : null}
                        <span>{item.aspectRatio}</span>
                        <RelativeTime value={item.updatedAt || item.project.updatedAt} />
                    </div>
                    <div className="drama-library-progress">
                        <span className="drama-library-progress-text">
                            <b>{stage}</b>
                            {item.spentMicrocredits ? <span>{formatCredits(item.spentMicrocredits)} 积分</span> : null}
                        </span>
                        {slots > 0 && (
                            <span className="drama-library-segments" aria-hidden>
                                {Array.from({ length: slots }, (_, index) => (
                                    <span key={index}>
                                        <i style={{ transform: `scaleX(${Math.min(1, Math.max(0, (item.doneCount * slots) / item.episodeCount - index))})` }} />
                                    </span>
                                ))}
                            </span>
                        )}
                    </div>
                    {needsAction ? (
                        <p className="drama-library-alert" title={item.pauseReason}>
                            {item.pauseReason}
                        </p>
                    ) : null}
                </div>
            </Link>
            <div className="drama-library-menu">
                <Dropdown
                    trigger={["click"]}
                    placement="bottomRight"
                    menu={{
                        items: [
                            {
                                key: "open",
                                icon: <ExternalLink className="size-3.5" />,
                                label: (
                                    <Link to={href} viewTransition onPointerEnter={preload} onFocus={preload} onPointerDown={preload}>
                                        {item.hasDraftForm ? "编辑草稿" : "打开制作台"}
                                    </Link>
                                ),
                            },
                            { type: "divider" },
                            { key: "delete", danger: true, icon: <Trash2 className="size-3.5" />, label: "删除作品", onClick: onDelete },
                        ],
                    }}
                >
                    <button type="button" className="product-icon-button" aria-label={`${item.project.name} 更多操作`}>
                        <MoreHorizontal />
                    </button>
                </Dropdown>
            </div>
        </article>
    );
}
