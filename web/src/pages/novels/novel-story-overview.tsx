import { useEffect, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Button, Input, Pagination } from "antd";
import { BookOpenText, RefreshCw, Search } from "lucide-react";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { getNovelStoryAnalysis, type NovelChapter, type NovelStoryAnalysisSummary, type NovelStoryEvidence } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";

type Props = {
    projectId: string;
    chapters: NovelChapter[];
    analyses: NovelStoryAnalysisSummary[];
    page: number;
    onPageChange: (page: number) => void;
    onOpenRecord: (chapterId: string, analysisId?: string, itemId?: string, source?: boolean) => void;
    onRefresh: () => Promise<unknown>;
    refreshing: boolean;
};

const pageSize = 10;
const eligible = (analysis: NovelStoryAnalysisSummary) => analysis.status === "ready" && analysis.reviewedRevision === analysis.revision && !analysis.stale;
const exactEvidence = (evidence: NovelStoryEvidence, source: string) =>
    evidence.match === "exact" && Number.isSafeInteger(evidence.from) && Number.isSafeInteger(evidence.to) && evidence.from >= 0 && evidence.to > evidence.from && evidence.to <= source.length && source.slice(evidence.from, evidence.to) === evidence.quote;
const analysisStatus = (analysis?: NovelStoryAnalysisSummary) => {
    if (!analysis) return "尚未提取";
    const status = { generating: "提取中", ready: "待核对", invalid: "待补全", failed: "提取失败", cancelled: "已取消" }[analysis.status];
    return analysis.stale ? `${status} · 来源正文已变化` : status;
};

export function NovelStoryOverview({ projectId, chapters, analyses, page, onPageChange, onOpenRecord, onRefresh, refreshing }: Props) {
    const userId = useUserStore((state) => state.user?.id);
    const [category, setCategory] = useState<"all" | "event" | "foreshadow">("all");
    const [search, setSearch] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [reloading, setReloading] = useState(false);
    const pending = useRef(false);
    const mounted = useRef(true);
    const orderedChapters = [...chapters].sort((left, right) => left.number - right.number || left.id.localeCompare(right.id));
    const currentPage = Math.min(Number.isSafeInteger(page) && page > 0 ? page : 1, Math.max(1, Math.ceil(orderedChapters.length / pageSize)));
    const visibleChapters = orderedChapters.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const orderedAnalyses = analyses.filter((analysis) => analysis.projectId === projectId).sort((left, right) => (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0) || left.id.localeCompare(right.id));
    const selected = visibleChapters.map((chapter) => {
        const records = orderedAnalyses.filter((analysis) => analysis.chapterId === chapter.id);
        return { chapter, summary: records.find(eligible), latest: records[0] };
    });
    const visibleAnalyses = selected.flatMap(({ summary }) => (summary ? [summary] : []));
    const queries = useQueries({
        queries: visibleAnalyses.map((summary) => ({
            queryKey: ["novel-story-analysis", userId, projectId, summary.id],
            queryFn: ({ signal }: { signal: AbortSignal }) => getNovelStoryAnalysis(projectId, summary.id, signal),
            enabled: Boolean(userId),
            retry: false,
        })),
    });
    const keywords = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const rows = selected.map(({ chapter, summary, latest }) => {
        const query = summary ? queries[visibleAnalyses.findIndex((analysis) => analysis.id === summary.id)] : undefined;
        const data = query?.data;
        const analysis = data?.analysis;
        const valid = Boolean(
            userId &&
            summary &&
            analysis &&
            analysis.id === summary.id &&
            analysis.projectId === projectId &&
            analysis.chapterId === chapter.id &&
            analysis.revision === summary.revision &&
            analysis.sourceRevision === summary.sourceRevision &&
            analysis.sourceContentHash === summary.sourceContentHash &&
            eligible(analysis) &&
            data?.sourceAvailable !== false &&
            data?.sourceContent === chapter.content,
        );
        const state = !summary ? "gap" : query?.isError ? "error" : !data ? "loading" : valid ? "ready" : "changed";
        const items =
            state === "ready"
                ? analysis!.items.filter(
                      (item) =>
                          (item.category === "event" || item.category === "foreshadow") &&
                          (category === "all" || item.category === category) &&
                          keywords.every((word) => `${item.title}\n${item.content}\n${item.evidence.map((evidence) => evidence.quote).join("\n")}`.toLocaleLowerCase().includes(word)),
                  )
                : [];
        return { chapter, summary, latest, query, data, analysis, state, items };
    });
    const loadedCount = rows.filter((row) => row.state === "ready").length;
    const loadingCount = rows.filter((row) => row.state === "loading").length;
    const gapCount = rows.length - loadedCount - loadingCount;
    const matchCount = rows.reduce((total, row) => total + row.items.length, 0);
    const filtered = Boolean(search.trim() || category !== "all");
    const scope = `${userId}:${projectId}:${currentPage}`;
    const scopeRef = useRef(scope);
    scopeRef.current = scope;

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        setError(null);
    }, [scope]);

    const refresh = async () => {
        if (pending.current || !userId) return;
        pending.current = true;
        setReloading(true);
        setError(null);
        const startedScope = scopeRef.current;
        try {
            const results = await Promise.allSettled([onRefresh(), ...queries.map((query) => query.refetch({ throwOnError: true }))]);
            const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
            if (failed && mounted.current && scopeRef.current === startedScope) setError(failed.reason instanceof Error ? failed.reason.message : "部分记录刷新失败，请在对应章节重新读取。");
        } finally {
            pending.current = false;
            if (mounted.current) setReloading(false);
        }
    };

    return (
        <section className="novel-story-form" aria-label="情节与伏笔总览">
            <div className="novel-story-heading">
                <div>
                    <h2>情节与伏笔总览</h2>
                    <p className="novel-story-note">按章节顺序查看已核对记录。章节顺序不代表故事内时间，伏笔是否兑现请结合正文核对。</p>
                </div>
                <Button icon={<RefreshCw className="size-4" />} loading={reloading || refreshing} disabled={!userId} onClick={() => void refresh()}>
                    刷新记录
                </Button>
            </div>
            {error ? (
                <Callout tone="error" role="alert">
                    {error}
                </Callout>
            ) : null}
            {!chapters.length ? (
                <EmptyState icon={BookOpenText} title="还没有章节" description="保存正文并提取、核对故事记录后，可在这里按章查看事件和伏笔。" />
            ) : (
                <>
                    <div className="novel-story-grid">
                        <div className="novel-field">
                            <span>记录类型</span>
                            <SegmentedControl
                                ariaLabel="总览记录类型"
                                value={category}
                                onChange={setCategory}
                                block
                                options={[
                                    { value: "all", label: "全部" },
                                    { value: "event", label: "时间与事件" },
                                    { value: "foreshadow", label: "伏笔" },
                                ]}
                            />
                        </div>
                        <label className="novel-field">
                            <span>搜索当前页</span>
                            <Input aria-label="搜索当前页情节记录" prefix={<Search className="size-4" />} value={search} onChange={(event) => setSearch(event.target.value)} allowClear placeholder="搜索标题、内容或原文引文" />
                        </label>
                    </div>
                    <div className="novel-story-heading">
                        <p className="text-body" role="status">
                            第 {visibleChapters[0].number} 至 {visibleChapters.at(-1)!.number} 章：已读取 {loadedCount} / {rows.length} 章，{loadingCount} 章读取中，{gapCount} 章待处理。当前匹配 {matchCount} 条。
                        </p>
                        <Pagination aria-label="情节总览章节分页" current={currentPage} pageSize={pageSize} total={orderedChapters.length} showSizeChanger={false} responsive onChange={onPageChange} />
                    </div>
                    <p className="novel-story-note">每页最多 10 章；搜索仅覆盖当前页已读取的记录。每章使用最新一份有效且已核对的分析，未提取或未通过核对的章节会列出待处理原因。</p>
                    {loadedCount > 0 && !matchCount && !loadingCount ? (
                        <EmptyState
                            size="compact"
                            icon={Search}
                            title={filtered ? "当前页已读取记录中没有匹配结果" : "已读取的分析未记录事件或伏笔"}
                            description={gapCount ? "仍有章节待处理，当前结果不代表本页完整内容。" : filtered ? "试试其他关键词或类型，也可翻页查看其他章节。" : "这表示所选分析中没有此类记录，不代表正文没有相关内容。"}
                            action={
                                filtered ? (
                                    <Button
                                        onClick={() => {
                                            setSearch("");
                                            setCategory("all");
                                        }}
                                    >
                                        清除筛选
                                    </Button>
                                ) : undefined
                            }
                        />
                    ) : null}
                    <div className="novel-story-records">
                        {rows.map(({ chapter, summary, latest, query, data, analysis, state, items }) => (
                            <section className="novel-story-record" key={chapter.id} aria-label={`第 ${chapter.number} 章情节记录`}>
                                <div className="novel-story-heading">
                                    <div>
                                        <h3>
                                            第 {chapter.number} 章 · {chapter.title || "未命名章节"}
                                        </h3>
                                        <p className="novel-story-note">
                                            {state === "ready"
                                                ? `已核对 · 分析 v${analysis!.revision} · 来源正文 v${analysis!.sourceRevision}`
                                                : state === "gap"
                                                  ? analysisStatus(latest)
                                                  : state === "error"
                                                    ? "记录读取失败"
                                                    : state === "loading"
                                                      ? "正在读取已核对记录"
                                                      : "记录或来源已变化"}
                                        </p>
                                    </div>
                                    <Button onClick={() => onOpenRecord(chapter.id, summary?.id ?? latest?.id)}>{summary ? "核对来源记录" : latest ? "处理故事记录" : "提取本章记录"}</Button>
                                </div>
                                {summary && latest && latest.id !== summary.id ? <p className="novel-story-note">另有较新的分析：{analysisStatus(latest)}。当前仍展示上方注明的已核对版本。</p> : null}
                                {state === "gap" ? (
                                    <p className="text-body">本章暂无可用于总览的已核对记录，请先处理故事记录。</p>
                                ) : state === "loading" ? (
                                    <p role="status" className="text-body">
                                        读取完成后显示本章内容，暂不计入搜索结果。
                                    </p>
                                ) : state === "error" ? (
                                    <Callout
                                        tone="error"
                                        role="alert"
                                        action={
                                            <Button loading={query?.isFetching} onClick={() => void query?.refetch()}>
                                                重新读取本章
                                            </Button>
                                        }
                                    >
                                        {query?.error instanceof Error ? query.error.message : "无法读取本章记录，请重试。"}
                                    </Callout>
                                ) : state === "changed" ? (
                                    <Callout
                                        tone="warning"
                                        action={
                                            <Button loading={reloading || refreshing} onClick={() => void refresh()}>
                                                刷新并重新核对
                                            </Button>
                                        }
                                    >
                                        分析版本、核对状态或来源正文已变化，本章内容暂不计入总览。请刷新记录，或进入来源重新核对。
                                    </Callout>
                                ) : items.length ? (
                                    <ul className="flex min-w-0 flex-col gap-5">
                                        {items.map((item) => {
                                            const matchedEvidence = item.evidence.find((evidence) => exactEvidence(evidence, data!.sourceContent));
                                            return (
                                                <li className="flex min-w-0 flex-col gap-2" key={item.id}>
                                                    <h4 className="break-words font-medium">{item.title}</h4>
                                                    <p className="novel-story-note">
                                                        {item.category === "event" ? "时间与事件" : "伏笔"} · {item.basis === "fact" ? "正文事实" : "分析推断"} · {item.origin === "ai" ? "AI 提取" : "人工编辑"}
                                                    </p>
                                                    <p className="novel-story-prose">{item.content}</p>
                                                    {item.evidence.length ? (
                                                        <details className="min-w-0">
                                                            <summary className="cursor-pointer">原文依据 · {item.evidence.length} 处</summary>
                                                            <div className="mt-3 flex flex-col gap-3">
                                                                {item.evidence.map((evidence, index) => (
                                                                    <div key={index}>
                                                                        <p className="novel-story-note">{exactEvidence(evidence, data!.sourceContent) ? "原文已匹配" : "原文未匹配"}</p>
                                                                        <blockquote className="novel-story-prose">{evidence.quote}</blockquote>
                                                                    </div>
                                                                ))}
                                                            </div>
                                                        </details>
                                                    ) : (
                                                        <p className="novel-story-note">此条记录未附原文引文。</p>
                                                    )}
                                                    <div className="novel-story-actions">
                                                        <Button onClick={() => onOpenRecord(chapter.id, summary!.id, item.id)}>查看记录</Button>
                                                        {matchedEvidence ? <Button onClick={() => onOpenRecord(chapter.id, summary!.id, item.id, true)}>定位原文</Button> : null}
                                                    </div>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                ) : (
                                    <p className="text-body">{filtered ? "本章已读取记录中没有符合当前筛选的条目。" : "这份分析未记录事件或伏笔。"}</p>
                                )}
                            </section>
                        ))}
                    </div>
                </>
            )}
        </section>
    );
}
