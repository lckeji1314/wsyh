import { useQueries, useQuery } from "@tanstack/react-query";
import { Button, Select } from "antd";
import { X } from "lucide-react";
import { Link } from "react-router";
import { Callout } from "@/components/ui/product/callout";
import { getNovelStory, getNovelStoryAnalysis, type NovelChapter, type NovelStoryAnalysisSummary, type NovelStoryRef, type NovelStorySource } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";

type Props = { projectId: string; chapter: NovelChapter; value: NovelStoryRef[]; onChange: (refs: NovelStoryRef[]) => void; disabled?: boolean };

export function NovelStoryPicker({ projectId, chapter, value, onChange, disabled }: Props) {
    const userId = useUserStore((state) => state.user?.id);
    const catalog = useQuery({ queryKey: ["novel-story", userId, projectId], queryFn: ({ signal }) => getNovelStory(projectId, signal), enabled: Boolean(userId), retry: false });
    const selected = useQueries({
        queries: value.map((ref) => ({
            queryKey: ["novel-story-analysis", userId, projectId, ref.analysisId],
            queryFn: ({ signal }: { signal: AbortSignal }) => getNovelStoryAnalysis(projectId, ref.analysisId, signal),
            enabled: Boolean(userId),
            retry: false,
        })),
    });
    const analyses = catalog.data?.analyses ?? [];
    const eligible = (entry: NovelStoryAnalysisSummary) => entry.status === "ready" && entry.reviewedRevision === entry.revision && !entry.stale && entry.chapterNumber < chapter.number && entry.chapterId !== chapter.id;
    const selectedChapters = new Set(
        value.flatMap((ref, index) => {
            const item = selected[index]?.data?.analysis ?? analyses.find((entry) => entry.id === ref.analysisId);
            return item ? [item.chapterId] : [];
        }),
    );
    return (
        <section className="novel-assistant-form" aria-label="前文故事记录">
            <h3>前文故事记录</h3>
            <p className="novel-assistant-note">选择已核对的前章记录，每章使用一份。人物知情与推断会保留各自标记。</p>
            {catalog.isError ? (
                <Callout tone="error" role="alert" action={<Button onClick={() => void catalog.refetch()}>重新加载</Button>}>
                    {catalog.error.message}
                </Callout>
            ) : null}
            <label className="novel-field">
                <span>已核对的前文记录</span>
                <Select
                    aria-label="已核对的前文记录"
                    mode="multiple"
                    maxCount={20}
                    disabled={disabled || catalog.isPending || catalog.isError}
                    loading={catalog.isFetching}
                    value={value.map((ref) => ref.analysisId)}
                    optionFilterProp="label"
                    placeholder="选择本次写作需要的前文记录"
                    options={analyses
                        .filter((entry) => eligible(entry) || value.some((ref) => ref.analysisId === entry.id))
                        .map((entry) => ({
                            value: entry.id,
                            label: `第 ${entry.chapterNumber} 章 · ${entry.chapterTitle || "未命名"} · 分析 v${value.find((ref) => ref.analysisId === entry.id)?.revision ?? entry.revision} · ${new Date(entry.createdAt).toLocaleString()}`,
                            disabled: !eligible(entry) || (selectedChapters.has(entry.chapterId) && !value.some((ref) => ref.analysisId === entry.id)),
                        }))}
                    onChange={(ids: string[]) =>
                        onChange(
                            ids.flatMap((id) => {
                                const retained = value.find((ref) => ref.analysisId === id);
                                const entry = analyses.find((item) => item.id === id && eligible(item));
                                return retained ? [retained] : entry ? [{ analysisId: id, revision: entry.revision }] : [];
                            }),
                        )
                    }
                />
            </label>
            {value.map((ref, index) => {
                const query = selected[index];
                const entry = query.data?.analysis;
                const saved = entry?.revision === ref.revision ? entry : query.data?.versions.find((version) => version.revision === ref.revision);
                const current = entry && eligible(entry) && entry.revision === ref.revision;
                return (
                    <div key={ref.analysisId} className="flex min-w-0 flex-col gap-2">
                        <div className="novel-toolbar-actions">
                            <span className="min-w-0 flex-1 break-words">
                                {entry ? `第 ${entry.chapterNumber} 章 · ${entry.chapterTitle || "未命名"}` : "所选故事记录"} · 分析 v{ref.revision}
                            </span>
                            <Button
                                type="text"
                                aria-label={`移除故事记录 ${entry?.chapterTitle || ref.analysisId}`}
                                icon={<X className="size-4" />}
                                disabled={disabled}
                                onClick={() => onChange(value.filter((item) => item.analysisId !== ref.analysisId))}
                            />
                        </div>
                        {query.isPending ? (
                            <p role="status">正在读取故事记录</p>
                        ) : query.isError ? (
                            <Callout tone="error" role="alert" action={<Button onClick={() => void query.refetch()}>重新读取</Button>}>
                                {query.error.message}
                            </Callout>
                        ) : !current ? (
                            <Callout tone="warning">
                                <p>所选版本、来源正文或章节顺序已变化，生成前需要更新选择并核对。</p>
                                {entry && eligible(entry) && entry.revision !== ref.revision ? (
                                    <Button disabled={disabled} onClick={() => onChange(value.map((item) => (item.analysisId === ref.analysisId ? { ...item, revision: entry.revision } : item)))}>
                                        更新为已核对的 v{entry.revision}
                                    </Button>
                                ) : null}
                            </Callout>
                        ) : null}
                        {saved ? (
                            <details>
                                <summary className="cursor-pointer">查看所选版本 · {saved.items.length} 条记录</summary>
                                <ul className="mt-3 flex flex-col gap-3">
                                    {saved.items.map((item) => (
                                        <li key={item.id} className="whitespace-pre-wrap break-words">
                                            <strong>{item.title}</strong> · {item.basis === "fact" ? "正文事实" : "推断"}
                                            <p>{item.content}</p>
                                        </li>
                                    ))}
                                </ul>
                            </details>
                        ) : null}
                        {entry ? <Link to={`/novels/${encodeURIComponent(projectId)}?view=story&storyChapter=${encodeURIComponent(entry.chapterId)}&storyRecord=${encodeURIComponent(entry.id)}`}>核对来源与依据</Link> : null}
                    </div>
                );
            })}
            <Link to={`/novels/${encodeURIComponent(projectId)}?view=story`}>打开故事账本</Link>
        </section>
    );
}

export function NovelStorySources({ sources }: { sources?: NovelStorySource[] }) {
    if (!sources?.length) return null;
    return (
        <details className="novel-assistant-form">
            <summary className="cursor-pointer">本次参考的故事记录 · {sources.length} 章</summary>
            <ul className="flex flex-col gap-3">
                {sources.map((source) => (
                    <li key={source.analysisId}>
                        <details>
                            <summary className="cursor-pointer break-words">
                                第 {source.chapterNumber} 章 · {source.chapterTitle || "未命名"} · 分析 v{source.revision} · 来源正文 v{source.sourceRevision}
                            </summary>
                            <ul className="mt-3 flex flex-col gap-3">
                                {source.items.map((item) => (
                                    <li key={item.id} className="whitespace-pre-wrap break-words">
                                        <strong>{item.title}</strong> · {item.basis === "fact" ? "正文事实" : "推断"}
                                        <p>{item.content}</p>
                                    </li>
                                ))}
                            </ul>
                        </details>
                    </li>
                ))}
            </ul>
        </details>
    );
}
