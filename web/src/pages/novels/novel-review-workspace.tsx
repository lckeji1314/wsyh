import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { Button, Input, Pagination, Select } from "antd";
import { ClipboardCheck, RefreshCw, Search } from "lucide-react";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceNoResultsState } from "@/components/layout/workspace-state";
import { StatusBadge } from "@/components/ui/base/badges";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { getNovelReview, type NovelChapter, type NovelReviewEntry, type NovelReviewKind, type NovelReviewState, type NovelReviewTarget } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";
import "./novel-review.css";

const kinds: Record<NovelReviewKind, string> = { planning: "规划", candidates: "候选稿", story: "故事账本", audit: "审校" };
const states: Record<NovelReviewState, { label: string; tone: "neutral" | "warning" | "loading" | "error" }> = {
    pending: { label: "待核对", tone: "neutral" },
    stale: { label: "依据已变化", tone: "warning" },
    running: { label: "进行中", tone: "loading" },
    failed: { label: "执行失败", tone: "error" },
    sync: { label: "结果待同步", tone: "warning" },
};
const pageSize = 20;

function actionLabel(entry: NovelReviewEntry) {
    if (entry.state === "sync") return "查看并同步";
    if (entry.target.candidateId) return "查看候选稿";
    if (entry.target.reportId) return "查看审校";
    if (entry.target.analysisId) return "查看故事记录";
    return "查看规划";
}

export function NovelReviewWorkspace({ projectId, chapters, onOpen }: { projectId: string; chapters: NovelChapter[]; onOpen: (target: NovelReviewTarget) => void }) {
    const userId = useUserStore((state) => state.user?.id);
    const [params, setParams] = useSearchParams();
    const query = useQuery({
        queryKey: ["novel-review", userId, projectId],
        queryFn: ({ signal }) => getNovelReview(projectId, signal),
        enabled: Boolean(userId),
        retry: false,
        refetchOnMount: "always",
        refetchInterval: (state) => (state.state.data?.counts.activeTasks ? 3000 : false),
    });
    const type = params.get("reviewType") || "all";
    const state = params.get("reviewState") || "all";
    const chapterId = params.get("reviewChapter") || "all";
    const search = params.get("reviewSearch") || "";
    const keyword = search.trim().toLocaleLowerCase();
    const reviewItem = params.get("reviewItem");
    const headingRef = useRef<HTMLHeadingElement>(null);
    const itemRefs = useRef(new Map<string, HTMLElement>());
    const restoredItem = useRef<string | null>(null);
    const items = query.data?.items ?? [];
    const filtered = items.filter((item) => {
        if (type !== "all" && item.kind !== type) return false;
        if (state !== "all" && !item.states.includes(state as NovelReviewState)) return false;
        if (chapterId === "unassigned" ? Boolean(item.chapterId) : chapterId !== "all" && item.chapterId !== chapterId) return false;
        return !keyword || [item.title, ...item.reasons, ...item.entries.map((entry) => entry.title)].join(" ").toLocaleLowerCase().includes(keyword);
    });
    const requestedPage = Number(params.get("reviewPage") || 1);
    const page = Math.min(Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1, Math.max(1, Math.ceil(filtered.length / pageSize)));
    const visible = filtered.slice((page - 1) * pageSize, page * pageSize);
    const hasFilters = type !== "all" || state !== "all" || chapterId !== "all" || Boolean(search);
    const changeFilter = (key: string, value: string) =>
        setParams(
            (current) => {
                const next = new URLSearchParams(current);
                if (value && value !== "all") next.set(key, value);
                else next.delete(key);
                if (key !== "reviewPage") next.delete("reviewPage");
                next.delete("reviewItem");
                return next;
            },
            { replace: true },
        );
    const clearFilters = () =>
        setParams(
            (current) => {
                const next = new URLSearchParams(current);
                for (const key of Array.from(next.keys())) if (key.startsWith("review")) next.delete(key);
                return next;
            },
            { replace: true },
        );

    useEffect(() => {
        if (!query.data || query.isFetching || !reviewItem || restoredItem.current === reviewItem) return;
        restoredItem.current = reviewItem;
        const element = itemRefs.current.get(reviewItem) ?? headingRef.current;
        element?.focus({ preventScroll: true });
        element?.scrollIntoView({ block: "nearest", behavior: "instant" });
    }, [query.data, query.isFetching, reviewItem]);

    if (!query.data) return query.isError ? <WorkspaceErrorState title="无法读取核对事项" description={query.error.message} onRetry={() => void query.refetch()} /> : <WorkspaceLoadingState label="正在读取核对事项" />;

    return (
        <main className="novel-review-workspace" aria-label="核对中心">
            <header className="novel-review-heading">
                <div>
                    <h2 ref={headingRef} tabIndex={-1}>
                        核对中心
                    </h2>
                    <p className="novel-review-note">查看已有待处理记录，进入对应页面核对、修改或选择候选稿。</p>
                </div>
                <Button icon={<RefreshCw className="size-4" aria-hidden />} loading={query.isFetching} onClick={() => void query.refetch()}>
                    刷新事项
                </Button>
            </header>
            <div className="novel-review-filters" role="search" aria-label="筛选核对事项">
                <label className="novel-field">
                    <span>类型</span>
                    <Select aria-label="核对事项类型" value={type} onChange={(value) => changeFilter("reviewType", value)} options={[{ value: "all", label: "全部类型" }, ...Object.entries(kinds).map(([value, label]) => ({ value, label }))]} />
                </label>
                <label className="novel-field">
                    <span>状态</span>
                    <Select
                        aria-label="核对事项状态"
                        value={state}
                        onChange={(value) => changeFilter("reviewState", value)}
                        options={[{ value: "all", label: "全部状态" }, ...Object.entries(states).map(([value, option]) => ({ value, label: option.label }))]}
                    />
                </label>
                <label className="novel-field">
                    <span>章节</span>
                    <Select
                        aria-label="核对事项章节"
                        value={chapterId}
                        showSearch
                        optionFilterProp="label"
                        onChange={(value) => changeFilter("reviewChapter", value)}
                        options={[{ value: "all", label: "全部章节" }, { value: "unassigned", label: "未关联章节" }, ...chapters.map((chapter) => ({ value: chapter.id, label: `${chapter.number}. ${chapter.title || "未命名章节"}` }))]}
                    />
                </label>
                <label className="novel-field">
                    <span>搜索</span>
                    <Input aria-label="搜索核对事项" value={search} allowClear prefix={<Search className="size-4" aria-hidden />} placeholder="名称或核对原因" onChange={(event) => changeFilter("reviewSearch", event.target.value)} />
                </label>
            </div>
            {query.isError ? (
                <Callout tone="error" role="alert">
                    刷新失败：{query.error.message}。当前显示上次读取的记录，可重新刷新。
                </Callout>
            ) : null}
            <div className="novel-review-summary" role="status" aria-live="polite">
                <span>{hasFilters ? `${filtered.length} 组符合筛选，共 ${items.length} 组事项` : `${items.length} 组事项`}</span>
                {hasFilters ? <Button onClick={clearFilters}>清除筛选</Button> : null}
            </div>
            {filtered.some((item) => item.kind === "audit") ? <p className="novel-review-note">审校数量按报告中的问题记录计，同一疑点可能重复；新报告不会自动关闭旧记录。</p> : null}
            {items.length === 0 ? (
                <EmptyState icon={ClipboardCheck} title="暂无待核对事项" description="未确认规划、待选择候选稿和已有分析中的待处理记录会出现在这里。尚未进行故事分析或审校的章节不计为问题。" />
            ) : filtered.length === 0 ? (
                <WorkspaceNoResultsState compact title="没有符合筛选的事项" description="调整类型、状态、章节或搜索内容，再查看待处理记录。" onClear={clearFilters} clearLabel="清除筛选" />
            ) : (
                <div className="novel-review-list">
                    {visible.map((item) => {
                        const matchingEntries = state === "all" ? item.entries : item.entries.filter((entry) => entry.state === state);
                        const entries = matchingEntries.length ? matchingEntries : item.entries;
                        const first = entries[0];
                        const chapter = chapters.find((chapter) => chapter.id === item.chapterId);
                        const currentCount = item.entries.reduce((total, entry) => total + (entry.historical ? 0 : entry.count), 0);
                        const historicalCount = item.entries.reduce((total, entry) => total + (entry.historical ? entry.count : 0), 0);
                        return (
                            <article
                                className="novel-review-item"
                                key={item.id}
                                tabIndex={-1}
                                ref={(element) => {
                                    if (element) itemRefs.current.set(item.id, element);
                                    else itemRefs.current.delete(item.id);
                                }}
                                aria-label={`${kinds[item.kind]}：${item.title}`}
                            >
                                <div className="novel-review-heading">
                                    <div className="novel-review-item-title">
                                        <h3>{item.title}</h3>
                                        <span className="novel-review-note">
                                            {kinds[item.kind]}
                                            {chapter ? ` · 第 ${chapter.number} 章` : ""} · <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time>
                                        </span>
                                    </div>
                                    {first ? <Button onClick={() => onOpen({ ...first.target, reviewItem: item.id })}>{actionLabel(first)}</Button> : null}
                                </div>
                                <div className="novel-review-states">
                                    {item.states.map((value) => (
                                        <StatusBadge key={value} tone={states[value].tone} label={states[value].label} />
                                    ))}
                                    {item.kind === "audit" ? (
                                        <span className="novel-review-note">
                                            {currentCount} 条当前问题记录 · {historicalCount} 条历史问题记录
                                        </span>
                                    ) : item.kind === "candidates" ? (
                                        <span className="novel-review-note">
                                            {currentCount + historicalCount} 份待选择候选稿{historicalCount ? ` · ${historicalCount} 份依据已变化` : ""}
                                        </span>
                                    ) : null}
                                </div>
                                {item.reasons.length ? <p className="novel-review-reasons">{item.reasons.join("；")}</p> : null}
                                {entries.length > 1 ? (
                                    <details className="novel-review-records">
                                        <summary>查看 {entries.length} 份相关记录</summary>
                                        <ul>
                                            {entries.map((entry) => (
                                                <li key={entry.id}>
                                                    <div>
                                                        <span>{entry.title}</span>
                                                        <span className="novel-review-note">
                                                            <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
                                                            {entry.revision ? ` · v${entry.revision}` : ""}
                                                        </span>
                                                        <span className="novel-review-note">
                                                            {states[entry.state].label}
                                                            {entry.historical ? " · 历史记录" : ""}
                                                            {item.kind === "audit" && entry.count > 0 ? ` · ${entry.count} 条问题记录` : ""}
                                                        </span>
                                                    </div>
                                                    <Button onClick={() => onOpen({ ...entry.target, reviewItem: item.id })} aria-label={`${actionLabel(entry)}：${entry.title}`}>
                                                        {actionLabel(entry)}
                                                    </Button>
                                                </li>
                                            ))}
                                        </ul>
                                    </details>
                                ) : null}
                            </article>
                        );
                    })}
                </div>
            )}
            {filtered.length > pageSize ? (
                <Pagination
                    className="novel-review-pagination"
                    current={page}
                    pageSize={pageSize}
                    total={filtered.length}
                    showSizeChanger={false}
                    onChange={(value) => {
                        changeFilter("reviewPage", String(value));
                        headingRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
                    }}
                />
            ) : null}
        </main>
    );
}
