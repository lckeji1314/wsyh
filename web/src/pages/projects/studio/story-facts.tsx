import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Segmented, Select } from "antd";
import { History, Plus, RefreshCw } from "lucide-react";
import { factKey, factLabel, factLocation, factStatuses, isTimelineConflict, issueTouchesFact, reviseFact, sortStoryFacts, timelineRangeLabel } from "@/lib/drama/story-facts";
import { getActiveUserScope } from "@/lib/user-scope";
import type { DramaShot } from "@/services/api/drama";
import { getDramaFactHistory, getDramaStory, saveDramaFact, type DramaFact, type DramaFactDraft, type DramaStoryIssue } from "@/services/api/drama-story";
import { ApiError } from "@/services/api/request";
import { StoryFactEditor, type StorySources } from "./story-facts-editor";
import "./story-facts.css";

type Props = StorySources & {
    projectId: string;
    timelineFactIds?: string[];
    navigation: ReactNode;
    onLocate: (shot: DramaShot) => void;
};

function HistoryList({ projectId, fact }: { projectId: string; fact: DramaFact }) {
    const [open, setOpen] = useState(false);
    const history = useQuery({
        queryKey: ["drama", projectId, "story-history", getActiveUserScope(), fact.id, fact.revision],
        queryFn: ({ signal }) => getDramaFactHistory(projectId, fact.id, signal),
        enabled: open,
        gcTime: 0,
        retry: false,
    });
    return (
        <div className="story-fact-history">
            <Button aria-expanded={open} type="text" size="small" icon={<History size={14} />} onClick={() => setOpen(!open)}>
                {open ? "收起历史" : "修订历史"}
            </Button>
            {open &&
                (history.isError ? (
                    <Button size="small" onClick={() => void history.refetch()}>
                        历史读取失败，重试
                    </Button>
                ) : history.isPending ? (
                    "正在读取历史…"
                ) : (
                    history.data.facts.map((item) => (
                        <div key={item.revision}>
                            <small>
                                V{item.revision} · {factStatuses[item.status]} · {factLocation(item)} · 故事序 {item.storyOrder}
                            </small>
                            <strong>{factLabel(item)}</strong>
                            <span>{item.value}</span>
                            {item.sourceText && <p>来源 · {item.sourceText}</p>}
                            {item.reason && <p>记录原因 · {item.reason}</p>}
                        </div>
                    ))
                ))}
        </div>
    );
}

function Issue({ issue }: { issue: DramaStoryIssue }) {
    const range = timelineRangeLabel(issue);
    return (
        <section className="story-fact-warning" data-level={issue.severity}>
            <strong>
                {issue.severity === "block" ? "阻塞" : "提醒"} · {issue.message}
            </strong>
            {range && <p>影响范围 · {range}</p>}
            {issue.suggestion && <p>{issue.suggestion}</p>}
        </section>
    );
}

const groups = ["事实与候选", "候选", "需复核", "人物与观众知情", "伏笔与回收", "已撤回"];

function matchesGroup(fact: DramaFact, group: string) {
    if (group === "已撤回" || fact.status === "withdrawn") return group === "已撤回" && fact.status === "withdrawn";
    if (group === "候选") return fact.status === "candidate";
    if (group === "需复核") return fact.sourceStale;
    if (group === "人物与观众知情") return fact.predicate === "knowledge" || fact.predicate === "audience";
    if (group === "伏笔与回收") return fact.predicate === "thread" || fact.predicate === "payoff";
    return true;
}

export function StoryFacts({ projectId, navigation, onLocate, timelineFactIds, ...sources }: Props) {
    const { episodes, current, others } = sources;
    const { message, modal } = App.useApp();
    const queries = useQueryClient();
    const [activeId, setActiveId] = useState(current.episode.id);
    const selectedEpisode = episodes.find((row) => row.id === activeId) || episodes.find((row) => row.id === current.episode.id) || episodes[0];
    const [order, setOrder] = useState<"story" | "screen">("screen");
    const [group, setGroup] = useState(groups[0]);
    const [search, setSearch] = useState("");
    const [focus, setFocus] = useState("");
    const [limit, setLimit] = useState(40);
    const [editor, setEditor] = useState<{ entry?: DramaFact }>();
    const [reviewIssues, setReviewIssues] = useState(!!timelineFactIds);
    const story = useQuery({
        queryKey: ["drama", projectId, "story", getActiveUserScope(), selectedEpisode?.id, selectedEpisode?.revision],
        queryFn: ({ signal }) => getDramaStory(projectId, selectedEpisode.id, signal),
        enabled: !!selectedEpisode,
        retry: false,
        gcTime: 0,
    });
    const facts = useMemo(() => sortStoryFacts(story.data?.facts ?? [], order), [story.data, order]);
    const topics = useMemo(() => Array.from(new Set(facts.flatMap((fact) => (fact.topic && fact.status !== "withdrawn" ? [fact.topic] : [])))), [facts]);
    const visible = useMemo(() => {
        const query = search.trim().toLowerCase();
        return facts.filter((row) => matchesGroup(row, group) && (!query || [factLabel(row), row.value, factLocation(row)].join(" ").toLowerCase().includes(query)));
    }, [facts, group, search]);
    const issues = useMemo(() => {
        const priority = (issue: DramaStoryIssue) => {
            if (!isTimelineConflict(issue.code)) return 0;
            return issue.factIds.some((id) => timelineFactIds?.includes(id)) ? 2 : 1;
        };
        return [...(story.data?.issues ?? [])].sort((a, b) => priority(b) - priority(a));
    }, [story.data, timelineFactIds]);
    const conflicts = issues.filter((item) => isTimelineConflict(item.code));
    const active = visible.find((row) => factKey(row) === focus) || visible[0];
    const shot = active?.shotId && (active.episodeId === current.episode.id ? current : others[active.episodeId])?.shots.find((item) => item.id === active.shotId && !item.deleteAfter);
    const linked = active?.topic ? facts.filter((item) => item !== active && item.topic === active.topic && item.status !== "withdrawn") : [];
    const mutation = useMutation({
        mutationFn: ({ draft, entry }: { draft: DramaFactDraft; entry?: DramaFact }) => saveDramaFact(projectId, draft, entry),
        onSuccess: async (saved) => {
            setEditor(undefined);
            setGroup(groups[0]);
            setSearch("");
            setFocus(saved.status === "withdrawn" ? "" : factKey(saved));
            setReviewIssues(false);
            void message.success(saved.status === "withdrawn" ? "已撤回，原记录仍可查看" : saved.status === "candidate" ? "已另存为候选，不参与制作" : "剧情事实已保存至项目");
            await queries.invalidateQueries({ queryKey: ["drama", projectId] });
        },
        onError: (error) => {
            if (error instanceof ApiError && error.status === 409) void story.refetch();
            void message.error(error.message || "剧情事实保存失败");
        },
    });
    const edit = (entry?: DramaFact) => {
        mutation.reset();
        setEditor({ entry });
    };
    const withdraw = (entry: DramaFact) => {
        modal.confirm({
            title: entry.id ? "撤回这条事实？" : "忽略这个候选？",
            content: `${factLocation(entry)} · ${factLabel(entry)} · 故事序 ${entry.storyOrder} · ${entry.value}`,
            okText: entry.id ? "撤回事实" : "忽略候选",
            cancelText: "取消",
            onOk: () => mutation.mutateAsync({ entry, draft: { ...reviseFact(entry), status: "withdrawn", sourceHash: entry.sourceHash } }),
        });
    };
    const selectFact = (item: DramaFact) => {
        setGroup(item.status === "withdrawn" ? "已撤回" : groups[0]);
        setSearch("");
        setFocus(factKey(item));
        setReviewIssues(false);
    };
    return (
        <div className="continuity-desk story-facts">
            <div className="continuity-register">
                {navigation}
                <div className="story-fact-tools">
                    <Select
                        aria-label="提取候选的分集"
                        value={selectedEpisode?.id}
                        showSearch={{ optionFilterProp: "label" }}
                        options={episodes.map((row) => ({ value: row.id, label: "第 " + row.number + " 集 · " + row.title }))}
                        onChange={(id) => {
                            setActiveId(id);
                            setFocus("");
                            setLimit(40);
                        }}
                    />
                    <Button aria-label="刷新剧情事实" icon={<RefreshCw size={15} />} loading={story.isFetching} onClick={() => void story.refetch()} />
                    <Button icon={<Plus size={15} />} disabled={!selectedEpisode || mutation.isPending} onClick={() => edit()}>
                        新增事实
                    </Button>
                </div>
                <p role="status">已保存事实来自全剧。候选仅提取所选集，确认后才用于后续制作。</p>
                {conflicts.length > 0 && !reviewIssues && (
                    <Button danger size="small" onClick={() => setReviewIssues(true)}>
                        核对时序冲突 · {conflicts.length} 处
                    </Button>
                )}
                <div className="story-fact-tools">
                    <Input
                        allowClear
                        aria-label="查找剧情事实"
                        placeholder="查人物、道具或主题"
                        value={search}
                        onChange={(event) => {
                            setSearch(event.target.value);
                            setReviewIssues(false);
                            setLimit(40);
                        }}
                    />
                    <Select
                        aria-label="筛选剧情事实"
                        value={group}
                        options={groups.map((value) => ({ value, label: value }))}
                        onChange={(value) => {
                            setGroup(value);
                            setReviewIssues(false);
                            setLimit(40);
                        }}
                    />
                </div>
                <div className="story-fact-tools">
                    <Segmented<"screen" | "story">
                        aria-label="剧情排序"
                        options={[
                            { value: "screen", label: "播出顺序" },
                            { value: "story", label: "故事顺序" },
                        ]}
                        value={order}
                        onChange={setOrder}
                    />
                    <Button aria-pressed={reviewIssues} size="small" onClick={() => setReviewIssues(!reviewIssues)}>
                        {reviewIssues ? "返回事实" : `核对问题 ${issues.length}`}
                    </Button>
                </div>
                {story.isError ? (
                    <p role="alert">读取失败，请刷新后再试。{story.error.message}</p>
                ) : story.isPending ? (
                    <p role="status">正在核对剧情来源…</p>
                ) : (
                    <>
                        {story.data.truncated && <p role="status">部分资料尚未列出，请缩小核对范围。</p>}
                        <p>
                            {visible.length} 条记录 · {order === "screen" ? "观众按集、镜顺序获知" : "角色按事件发生先后获知"}
                        </p>
                        {visible.slice(0, limit).map((item) => (
                            <button
                                className="continuity-ticket"
                                key={factKey(item)}
                                type="button"
                                aria-pressed={!reviewIssues && active === item}
                                onClick={() => {
                                    setFocus(factKey(item));
                                    setReviewIssues(false);
                                }}
                            >
                                <small>
                                    {factLocation(item)} · 故事序 {item.storyOrder} · {item.sourceStale ? "来源已变" : factStatuses[item.status]}
                                </small>
                                <strong>{factLabel(item)}</strong>
                                <span>{item.value}</span>
                            </button>
                        ))}
                        {visible.length > limit && (
                            <Button size="small" onClick={() => setLimit(limit + 40)}>
                                显示更多
                            </Button>
                        )}
                        {!visible.length && <p>没有匹配的记录，可切换分集或新增事实。</p>}
                    </>
                )}
            </div>
            <div className="continuity-inspect">
                {reviewIssues ? (
                    <>
                        <strong>跨集核对</strong>
                        {!!timelineFactIds?.length && story.isSuccess && !conflicts.some((issue) => issue.factIds.some((id) => timelineFactIds.includes(id))) && <p role="status">预检时的冲突标注已变化，请按当前记录核对。</p>}
                        {!issues.length && story.isSuccess && <p>当前已记录的事实中暂无规则冲突。</p>}
                        {issues.map((issue, index) => {
                            const timeline = isTimelineConflict(issue.code);
                            const proof = facts.filter((item) => issueTouchesFact(issue, item) && (!timeline || (item.predicate === "timeline" && item.status === "confirmed" && !item.sourceStale)));
                            const source = (issue.episodeId === current.episode.id ? current : others[issue.episodeId])?.shots.find((item) => item.id === issue.shotId && !item.deleteAfter);
                            return (
                                <div key={issue.code + index}>
                                    <Issue issue={issue} />
                                    {proof.map((item) =>
                                        timeline ? (
                                            <section key={factKey(item)} className="story-fact-proof">
                                                <strong>
                                                    {factLocation(item)} · 故事序 {item.storyOrder} · V{item.revision}
                                                </strong>
                                                <span>{item.value}</span>
                                                <p>来源 · {item.sourceText || "无文字摘录"}</p>
                                                <div className="story-fact-tools">
                                                    <Button size="small" onClick={() => selectFact(item)}>
                                                        查看记录
                                                    </Button>
                                                    <Button size="small" onClick={() => edit(item)} disabled={mutation.isPending || story.isError}>
                                                        修正事实
                                                    </Button>
                                                    <Button size="small" onClick={() => withdraw(item)} disabled={mutation.isPending || story.isError}>
                                                        撤回事实
                                                    </Button>
                                                </div>
                                            </section>
                                        ) : (
                                            <button key={factKey(item)} className="story-fact-related" type="button" onClick={() => selectFact(item)}>
                                                {factLocation(item)} · {factLabel(item)} · {item.value}
                                            </button>
                                        ),
                                    )}
                                    {source && (
                                        <Button size="small" onClick={() => onLocate(source)}>
                                            定位到分镜
                                        </Button>
                                    )}
                                </div>
                            );
                        })}
                    </>
                ) : active ? (
                    <>
                        <div className="story-fact-tools">
                            <strong>{factLabel(active)}</strong>
                            <small>
                                {active.revision ? `V${active.revision} · ` : ""}
                                {factStatuses[active.status]}
                            </small>
                        </div>
                        <div className="story-fact-value">{active.value}</div>
                        <dl className="story-fact-meta">
                            <dt>播出位置</dt>
                            <dd>{factLocation(active)}</dd>
                            <dt>故事序</dt>
                            <dd>
                                {active.storyOrder}
                                {active.untilOrder && active.predicate !== "timeline" ? (active.predicate === "thread" ? ` · 最迟回收序 ${active.untilOrder}` : ` 至 ${active.untilOrder}`) : ""}
                            </dd>
                            <dt>记录方式</dt>
                            <dd>{active.origin === "derived" ? "分镜提取" : "人工记录"}</dd>
                            {active.reason && (
                                <>
                                    <dt>原因</dt>
                                    <dd>{active.reason}</dd>
                                </>
                            )}
                        </dl>
                        <div className="story-fact-tools">
                            <strong>来源证据</strong>
                            {shot && (
                                <Button size="small" onClick={() => onLocate(shot)}>
                                    定位到分镜
                                </Button>
                            )}
                        </div>
                        <p className="story-fact-evidence">{active.sourceText || "当前来源没有文字摘录"}</p>
                        {active.sourceStale && (
                            <section className="story-fact-warning" data-level="block">
                                <strong>来源已变化，请重新核对</strong>
                                <p>{active.currentSourceText || "原镜头或分集已移除"}</p>
                            </section>
                        )}
                        {issues
                            .filter((issue) => issueTouchesFact(issue, active))
                            .map((issue, index) => (
                                <Issue key={issue.code + index} issue={issue} />
                            ))}
                        <div className="story-fact-tools">
                            <Button type="primary" onClick={() => edit(active)} disabled={mutation.isPending || story.isError}>
                                {active.status === "candidate" ? "核对并确认" : active.status === "withdrawn" ? "重新确认" : "修正事实"}
                            </Button>
                            {active.status !== "withdrawn" && (
                                <Button disabled={mutation.isPending || story.isError} onClick={() => withdraw(active)}>
                                    {active.id ? "撤回事实" : "忽略候选"}
                                </Button>
                            )}
                        </div>
                        {!!linked.length && (
                            <div>
                                <strong>同一主题 · {active.topic}</strong>
                                {linked.map((item) => (
                                    <button key={factKey(item)} type="button" className="story-fact-related" onClick={() => selectFact(item)}>
                                        {factLocation(item)} · {factLabel(item)} · {item.value}
                                    </button>
                                ))}
                            </div>
                        )}
                        {active.id && <HistoryList key={active.id} fact={active} projectId={projectId} />}
                    </>
                ) : (
                    <p>选择一条记录查看剧情来源、关联线索和修订历史。</p>
                )}
            </div>
            {editor && selectedEpisode && (
                <StoryFactEditor
                    {...sources}
                    entry={editor.entry}
                    selectedEpisode={selectedEpisode}
                    topics={topics}
                    facts={facts}
                    timelineConflict={mutation.error instanceof ApiError && mutation.error.reason === "drama_timeline_conflict"}
                    refreshing={story.isFetching}
                    onRefresh={() => void story.refetch()}
                    saving={mutation.isPending}
                    failure={mutation.error?.message}
                    onClose={() => setEditor(undefined)}
                    onSave={(draft) => mutation.mutate({ entry: draft.status === "candidate" ? undefined : editor.entry, draft })}
                />
            )}
        </div>
    );
}
