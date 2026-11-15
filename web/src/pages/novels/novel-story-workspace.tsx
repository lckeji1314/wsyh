import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { Button, Select } from "antd";
import { BookOpenText } from "lucide-react";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { EmptyState } from "@/components/ui/product/empty-state";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Callout } from "@/components/ui/product/callout";
import { getNovelStory, type NovelChapter, type NovelProject } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";
import type { AgentNovelChapterState } from "@/stores/use-global-agent-store";
import { NovelStoryEditor, novelStoryStatus } from "./novel-story-editor";
import { NovelStoryOverview } from "./novel-story-overview";
import "./novel-story.css";

export function NovelStoryWorkspace({
    project,
    chapters,
    onOpenChapter,
    onEditorStateChange,
}: {
    project: NovelProject;
    chapters: NovelChapter[];
    onOpenChapter: (id: string) => void;
    onEditorStateChange?: (state: AgentNovelChapterState | undefined) => void;
}) {
    const userId = useUserStore((state) => state.user?.id);
    const [params, setParams] = useSearchParams();
    const client = useQueryClient();
    const query = useQuery({
        queryKey: ["novel-story", userId, project.id],
        queryFn: ({ signal }) => getNovelStory(project.id, signal),
        enabled: Boolean(userId),
        retry: false,
        refetchInterval: (state) => (state.state.data?.analyses.some((item) => item.status === "generating" || item.providerCancelStatus === "requested") ? 3000 : false),
    });
    const chapterId = params.get("storyChapter") ?? chapters[0]?.id;
    const chapter = chapters.find((item) => item.id === chapterId);
    const analyses = query.data?.analyses.filter((item) => item.chapterId === chapterId) ?? [];
    const analysisId = params.get("storyRecord") ?? analyses[0]?.id;
    const overview = params.get("storyView") === "overview";
    const rawPage = Number(params.get("storyPage") ?? 1);
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    useEffect(() => {
        if (query.data) void client.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
    }, [query.data, userId, project.id, client]);
    const choose = (field: "storyChapter" | "storyRecord", value: string) =>
        setParams((current) => {
            const next = new URLSearchParams(current);
            next.set("view", "story");
            next.delete("storyView");
            next.delete("storyItem");
            next.delete("storyEvidence");
            next.set(field, value);
            if (field === "storyChapter") next.delete("storyRecord");
            return next;
        });
    if (!query.data) return query.isError ? <WorkspaceErrorState title="无法读取故事账本" description={query.error.message} onRetry={() => void query.refetch()} /> : <WorkspaceLoadingState label="正在读取故事账本" />;
    return (
        <div className="novel-story-workspace">
            <aside className="novel-story-sidebar" aria-label="故事账本章节">
                <h2>故事账本</h2>
                <p className="novel-story-note">从已保存正文提取记录，核对后可供后续章节引用。</p>
                <SegmentedControl
                    ariaLabel="故事账本视图"
                    value={overview ? "overview" : "editor"}
                    options={[
                        { value: "editor", label: "逐章编辑" },
                        { value: "overview", label: "情节总览" },
                    ]}
                    block
                    onChange={(view) =>
                        setParams((current) => {
                            const next = new URLSearchParams(current);
                            if (view === "overview") next.set("storyView", "overview");
                            else next.delete("storyView");
                            next.delete("storyItem");
                            next.delete("storyEvidence");
                            return next;
                        })
                    }
                />
                <label className="novel-field novel-story-mobile">
                    <span>章节</span>
                    <Select aria-label="选择故事账本章节" value={chapterId} onChange={(id) => choose("storyChapter", id)} options={chapters.map((item) => ({ value: item.id, label: `${item.number}. ${item.title || "未命名章节"}` }))} />
                </label>
                <nav className="novel-story-chapters" aria-label="故事账本目录">
                    {chapters.map((item) => {
                        const records = query.data.analyses.filter((analysis) => analysis.chapterId === item.id);
                        const reviewed = records.find((analysis) => analysis.status === "ready" && analysis.reviewedRevision === analysis.revision && !analysis.stale);
                        return (
                            <button type="button" className="novel-chapter-item" key={item.id} aria-current={!overview && chapterId === item.id ? "page" : undefined} onClick={() => choose("storyChapter", item.id)}>
                                <span className="novel-chapter-number">第 {item.number} 章</span>
                                <span className="novel-chapter-title">{item.title || "未命名章节"}</span>
                                <span className="novel-chapter-count">
                                    {records.some((analysis) => analysis.status === "generating") ? "提取中" : reviewed ? `${reviewed.itemCount} 项已核对` : records.length ? novelStoryStatus(records[0]) : "尚未提取"}
                                </span>
                            </button>
                        );
                    })}
                </nav>
            </aside>
            <main className="novel-story-main" aria-label={overview ? "情节与伏笔总览" : "故事记录编辑"}>
                {query.isError ? (
                    <Callout tone="error" role="alert" action={<Button onClick={() => void query.refetch()}>重新读取目录</Button>}>
                        故事记录目录更新失败，当前显示上次读取的内容。
                    </Callout>
                ) : null}
                {overview ? (
                    <NovelStoryOverview
                        key={`${userId}:${project.id}`}
                        projectId={project.id}
                        chapters={chapters}
                        analyses={query.data.analyses}
                        page={page}
                        onPageChange={(value) =>
                            setParams((current) => {
                                const next = new URLSearchParams(current);
                                next.set("storyPage", String(value));
                                return next;
                            })
                        }
                        refreshing={query.isFetching}
                        onRefresh={() => query.refetch({ throwOnError: true })}
                        onOpenRecord={(targetChapter, targetAnalysis, targetItem, source) =>
                            setParams((current) => {
                                const next = new URLSearchParams(current);
                                next.delete("storyView");
                                next.set("storyChapter", targetChapter);
                                if (targetAnalysis) next.set("storyRecord", targetAnalysis);
                                else next.delete("storyRecord");
                                if (targetItem) next.set("storyItem", targetItem);
                                else next.delete("storyItem");
                                if (source && targetItem) next.set("storyEvidence", "1");
                                else next.delete("storyEvidence");
                                return next;
                            })
                        }
                    />
                ) : chapter ? (
                    <NovelStoryEditor
                        key={`${userId}:${chapter.id}`}
                        project={project}
                        chapter={chapter}
                        analyses={analyses}
                        categories={query.data.categories}
                        analysisId={analysisId}
                        itemId={params.get("storyItem") ?? undefined}
                        sourceRequested={params.get("storyEvidence") === "1"}
                        onSelectAnalysis={(id) => choose("storyRecord", id)}
                        onOpenChapter={() => onOpenChapter(chapter.id)}
                        onEditorStateChange={onEditorStateChange}
                    />
                ) : chapters.length ? (
                    <WorkspaceErrorState title="章节不存在" description="请从目录重新选择章节。" onRetry={() => choose("storyChapter", chapters[0].id)} />
                ) : (
                    <EmptyState
                        icon={BookOpenText}
                        title="先完成第一章正文"
                        description="故事账本记录正文中已经发生的事件、人物变化和伏笔。保存章节后，可在这里提取并核对。"
                        action={
                            <Button
                                onClick={() =>
                                    setParams((current) => {
                                        const next = new URLSearchParams(current);
                                        next.set("view", "body");
                                        return next;
                                    })
                                }
                            >
                                返回正文
                            </Button>
                        }
                    />
                )}
            </main>
        </div>
    );
}
