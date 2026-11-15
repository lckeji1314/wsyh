import { useEffect, useRef, useState } from "react";
import { Button, Input, Pagination, Progress, Select } from "antd";
import { BookOpenText, RefreshCw, Search } from "lucide-react";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import type { NovelChapter, NovelProject } from "@/services/api/novel";
import "./novel-writing-progress.css";

type Props = {
    project: NovelProject;
    chapters: NovelChapter[];
    onOpenChapter: (id: string) => void;
    onRefresh: () => Promise<unknown>;
    refreshing: boolean;
    refreshError?: string;
};

type ChapterFilter = "all" | "empty" | "under" | "reached";
const pageSize = 20;
const differenceText = (actual: number, target: number) => (actual < target ? `还差 ${(target - actual).toLocaleString()} 字` : actual > target ? `超出 ${(actual - target).toLocaleString()} 字` : "已达到目标字数");

export function NovelWritingProgress({ project, chapters, onOpenChapter, onRefresh, refreshing, refreshError }: Props) {
    const [search, setSearch] = useState("");
    const [filter, setFilter] = useState<ChapterFilter>("all");
    const [page, setPage] = useState(1);
    const [error, setError] = useState<string | null>(null);
    const [reloading, setReloading] = useState(false);
    const pending = useRef(false);
    const mounted = useRef(true);
    const projectRef = useRef(project.id);
    projectRef.current = project.id;
    const wordsPerChapter = project.settings.wordsPerChapter;
    const target = project.settings.chapterCount * wordsPerChapter;
    const rows = chapters
        .filter((chapter) => chapter.projectId === project.id)
        .map((chapter) => ({ chapter, hasContent: Boolean(chapter.content.trim()) }))
        .sort((left, right) => left.chapter.number - right.chapter.number || left.chapter.id.localeCompare(right.chapter.id));
    const totalWords = rows.reduce((sum, { chapter }) => sum + chapter.wordCount, 0);
    const withContent = rows.filter((row) => row.hasContent).length;
    const reached = rows.filter(({ chapter, hasContent }) => hasContent && chapter.wordCount >= wordsPerChapter).length;
    const percent = (totalWords / target) * 100;
    const percentText = percent.toLocaleString(undefined, { maximumFractionDigits: 1 });
    const keywords = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const filtered = rows.filter(
        ({ chapter, hasContent }) =>
            (filter === "all" || (filter === "empty" ? !hasContent : hasContent && (filter === "under" ? chapter.wordCount < wordsPerChapter : chapter.wordCount >= wordsPerChapter))) &&
            keywords.every((word) => `第 ${chapter.number} 章 ${chapter.title}`.toLocaleLowerCase().includes(word)),
    );
    const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)));
    const visible = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const clearFilters = () => {
        setSearch("");
        setFilter("all");
        setPage(1);
    };

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const refresh = async () => {
        if (pending.current || refreshing) return;
        pending.current = true;
        setReloading(true);
        setError(null);
        const startedProject = project.id;
        try {
            await onRefresh();
        } catch (cause) {
            if (mounted.current && projectRef.current === startedProject) setError(cause instanceof Error ? cause.message : "无法刷新写作进度，请重试。");
        } finally {
            pending.current = false;
            if (mounted.current) setReloading(false);
        }
    };

    return (
        <div className="novel-writing-progress" aria-label="写作进度与字数对照">
            <section className="novel-writing-progress-section" aria-label="全书字数">
                <div className="novel-writing-progress-heading">
                    <h2>全书字数</h2>
                    <Button icon={<RefreshCw className="size-4" />} loading={reloading || refreshing} onClick={() => void refresh()}>
                        刷新进度
                    </Button>
                </div>
                {refreshError || error ? (
                    <Callout tone="error" role="alert">
                        {refreshError || error} 当前显示上次读取的数据，请重新刷新。
                    </Callout>
                ) : null}
                <div className="novel-writing-progress-heading">
                    <p>
                        已保存 <strong>{totalWords.toLocaleString()}</strong> 字 / 目标 {target.toLocaleString()} 字
                    </p>
                    <span className="novel-writing-progress-number">{percentText}%</span>
                </div>
                <Progress percent={Math.min(100, percent)} showInfo={false} status="normal" aria-label="全书字数目标进度" aria-valuetext={`已保存 ${totalWords.toLocaleString()} 字，目标 ${target.toLocaleString()} 字，${percentText}%`} />
                <p>{differenceText(totalWords, target)}</p>
                <p className="novel-writing-progress-note">
                    目标 {project.settings.chapterCount.toLocaleString()} 章 × {wordsPerChapter.toLocaleString()} 字；新增章节不改变全书目标。
                </p>
                <dl className="novel-writing-progress-counts">
                    <div>
                        <dt>已建章节</dt>
                        <dd>{rows.length.toLocaleString()} 章</dd>
                    </div>
                    <div>
                        <dt>有正文</dt>
                        <dd>{withContent.toLocaleString()} 章</dd>
                    </div>
                    <div>
                        <dt>空章</dt>
                        <dd>{(rows.length - withContent).toLocaleString()} 章</dd>
                    </div>
                    <div>
                        <dt>达到字数</dt>
                        <dd>{reached.toLocaleString()} 章</dd>
                    </div>
                </dl>
                <p className="novel-writing-progress-note">按已保存正文统计字数（含空白）；候选稿和未保存编辑不计入。达到目标字数不代表完稿。</p>
            </section>
            <section className="novel-writing-progress-section" aria-label="章节字数对照">
                <h2>章节字数</h2>
                {!rows.length ? (
                    <EmptyState icon={BookOpenText} size="compact" title="还没有章节" description="创建章节并保存正文后，可在这里对照各章字数。" />
                ) : (
                    <>
                        <div className="novel-writing-progress-filters">
                            <label className="novel-field">
                                <span>搜索全书章节</span>
                                <Input
                                    aria-label="搜索全书章节"
                                    prefix={<Search className="size-4" />}
                                    value={search}
                                    allowClear
                                    placeholder="搜索章节标题或编号"
                                    onChange={(event) => {
                                        setSearch(event.target.value);
                                        setPage(1);
                                    }}
                                />
                            </label>
                            <div className="novel-field">
                                <span>字数状态</span>
                                <Select<ChapterFilter>
                                    aria-label="筛选章节字数状态"
                                    value={filter}
                                    onChange={(value) => {
                                        setFilter(value);
                                        setPage(1);
                                    }}
                                    options={[
                                        { value: "all", label: "全部章节" },
                                        { value: "empty", label: "空章" },
                                        { value: "under", label: "有正文未达字数" },
                                        { value: "reached", label: "达到字数" },
                                    ]}
                                />
                            </div>
                        </div>
                        <p className="novel-writing-progress-note" role="status">
                            共 {filtered.length.toLocaleString()} 章符合条件；搜索和筛选覆盖全书，每页最多 20 章。
                        </p>
                        {!filtered.length ? (
                            <EmptyState icon={Search} size="compact" title="没有符合条件的章节" description="试试其他关键词或字数状态。" action={<Button onClick={clearFilters}>清除筛选</Button>} />
                        ) : (
                            <>
                                <ul className="novel-writing-progress-list">
                                    {visible.map(({ chapter, hasContent }) => (
                                        <li className="novel-writing-progress-row" key={chapter.id}>
                                            <div className="novel-writing-progress-chapter">
                                                <h3>
                                                    第 {chapter.number} 章 · {chapter.title || "未命名章节"}
                                                </h3>
                                                <span className="novel-writing-progress-note">{hasContent ? (chapter.wordCount >= wordsPerChapter ? "达到字数" : "有正文未达字数") : "空章"}</span>
                                            </div>
                                            <div className="novel-writing-progress-chapter">
                                                <p className="novel-writing-progress-number">
                                                    {chapter.wordCount.toLocaleString()} / {wordsPerChapter.toLocaleString()} 字
                                                </p>
                                                <span className="novel-writing-progress-note">{differenceText(chapter.wordCount, wordsPerChapter)}</span>
                                            </div>
                                            <Button aria-label={`打开第 ${chapter.number} 章${chapter.title ? ` ${chapter.title}` : ""}`} onClick={() => onOpenChapter(chapter.id)}>
                                                打开章节
                                            </Button>
                                        </li>
                                    ))}
                                </ul>
                                <Pagination aria-label="写作进度章节分页" current={currentPage} pageSize={pageSize} total={filtered.length} showSizeChanger={false} responsive onChange={setPage} />
                            </>
                        )}
                    </>
                )}
            </section>
        </div>
    );
}
