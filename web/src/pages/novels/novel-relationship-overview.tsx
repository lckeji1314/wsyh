import { useId, useMemo, useState } from "react";
import { Button, Input, Select } from "antd";
import { ArrowUpRight, List, Network, Search, Users } from "lucide-react";

import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import type { NovelPlanNode } from "@/services/api/novel";
import { filterNovelRelationships, projectNovelRelationships, type NovelRelationshipCharacter, type NovelRelationshipIssue, type NovelRelationshipProjection, type NovelRelationshipRecord, type NovelRelationshipSource } from "./novel-relationship-data";
import { NovelRelationshipGraph } from "./novel-relationship-graph";
import "./novel-relationship.css";

type Props = { nodes: NovelPlanNode[]; onOpenNode: (id: string) => void };
type View = "graph" | "list";
type Entity = NovelRelationshipCharacter | NovelRelationshipRecord;
const pageSize = 10;
const graphNodeLimit = 150;
const confirmationLabels = { unconfirmed: "尚未确认", changed: "有未确认修改", confirmed: "已确认" };
const fieldLabels: Record<string, string> = {
    identity: "身份与处境",
    personality: "性格与声音",
    goal: "目标与阻碍",
    arc: "成长或变化",
    relationship: "当前关系",
    development: "变化与张力",
};

function issueText(issue: NovelRelationshipIssue) {
    if (issue.code === "missing") return "引用档案已不可用";
    if (issue.code === "unconfirmed") return issue.referenceSource === "draft" ? "引用采用草稿" : "引用尚未确认";
    if (issue.code === "stale") return "引用需要重新核对";
    return issue.referenceRevision !== undefined && issue.currentRevision !== undefined ? `引用版本 ${issue.referenceRevision}，当前版本 ${issue.currentRevision}` : "引用内容已变化";
}

function ArchiveList({ title, entries, data, onOpenNode }: { title: string; entries: Entity[]; data: NovelRelationshipProjection; onOpenNode: Props["onOpenNode"] }) {
    const [page, setPage] = useState(1);
    const pages = Math.max(1, Math.ceil(entries.length / pageSize));
    const currentPage = Math.min(page, pages);
    const characters = new Map(data.characters.map((character) => [character.id, character]));

    return (
        <section className="novel-relationship-list-section" aria-label={title}>
            <h2>
                {title} · {entries.length}
            </h2>
            {!entries.length ? (
                <p className="novel-relationship-note">当前范围没有{title}。</p>
            ) : (
                <ul className="novel-relationship-list">
                    {entries.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((entry) => {
                        const fields = Object.entries(entry.fields).filter(([, value]) => value.trim());
                        const linkedCharacters = entry.kind === "relationship" ? entry.characterIds.map((id) => characters.get(id)).filter((character): character is NovelRelationshipCharacter => Boolean(character)) : [];
                        const linkedRelationships = entry.kind === "character" ? data.relationships.filter((relationship) => relationship.characterIds.includes(entry.id)) : [];
                        return (
                            <li key={entry.id} className="novel-relationship-record">
                                <div className="novel-relationship-heading">
                                    <h3>{entry.title || "未命名档案"}</h3>
                                    <Button icon={<ArrowUpRight className="size-4" aria-hidden />} onClick={() => onOpenNode(entry.id)} aria-label={`打开档案：${entry.title || "未命名档案"}`}>
                                        打开档案
                                    </Button>
                                </div>
                                <p className="novel-relationship-note">
                                    {data.source === "confirmed" ? "已确认版本" : "已保存草稿版本"} {entry.revision} · {confirmationLabels[entry.confirmation]}
                                </p>
                                {entry.kind === "relationship" ? (
                                    <div className="novel-relationship-links">
                                        <span className="novel-relationship-note">参与人物</span>
                                        {linkedCharacters.length ? (
                                            linkedCharacters.map((character) => (
                                                <Button key={character.id} onClick={() => onOpenNode(character.id)} aria-label={`打开人物档案：${character.title || "未命名人物"}`}>
                                                    {character.title || "未命名人物"}
                                                </Button>
                                            ))
                                        ) : (
                                            <span className="novel-relationship-note">此版本没有可用的参与人物。</span>
                                        )}
                                    </div>
                                ) : linkedRelationships.length ? (
                                    <div className="novel-relationship-links">
                                        <span className="novel-relationship-note">相关关系</span>
                                        {linkedRelationships.map((relationship) => (
                                            <Button key={relationship.id} onClick={() => onOpenNode(relationship.id)} aria-label={`打开关系档案：${relationship.title || "未命名关系"}`}>
                                                {relationship.title || "未命名关系"}
                                            </Button>
                                        ))}
                                    </div>
                                ) : (
                                    <p className="novel-relationship-note">当前范围尚无关联的关系档案。</p>
                                )}
                                {fields.length ? (
                                    <dl className="novel-relationship-fields">
                                        {fields.map(([key, value]) => (
                                            <div key={key}>
                                                <dt>{fieldLabels[key] || key}</dt>
                                                <dd>{value}</dd>
                                            </div>
                                        ))}
                                    </dl>
                                ) : (
                                    <p className="novel-relationship-note">此版本尚未填写档案内容。</p>
                                )}
                                {entry.issues.length ? (
                                    <Callout tone="warning">
                                        <p>待核对引用</p>
                                        <ul className="novel-relationship-issues">
                                            {entry.issues.map((issue, index) => (
                                                <li key={`${issue.nodeId}:${issue.code}:${index}`}>
                                                    {issue.title || "关联档案"}：{issueText(issue)}
                                                </li>
                                            ))}
                                        </ul>
                                    </Callout>
                                ) : null}
                            </li>
                        );
                    })}
                </ul>
            )}
            {pages > 1 ? (
                <nav className="novel-relationship-pagination" aria-label={`${title}分页`}>
                    <Button disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>
                        上一页
                    </Button>
                    <span role="status">
                        第 {currentPage} / {pages} 页，共 {entries.length} 条
                    </span>
                    <Button disabled={currentPage === pages} onClick={() => setPage(currentPage + 1)}>
                        下一页
                    </Button>
                </nav>
            ) : null}
        </section>
    );
}

/** 已保存人物和关系的只读总览；复用工作台控件及 surface、foreground、space token。 */
export function NovelRelationshipOverview({ nodes, onOpenNode }: Props) {
    const [source, setSource] = useState<NovelRelationshipSource>("draft");
    const [view, setView] = useState<View>("graph");
    const [query, setQuery] = useState("");
    const [characterId, setCharacterId] = useState<string>();
    const searchId = useId();
    const focusId = useId();
    const projection = useMemo(() => projectNovelRelationships(nodes, source), [nodes, source]);
    const activeCharacterId = projection.characters.some((character) => character.id === characterId) ? characterId : undefined;
    const data = useMemo(() => filterNovelRelationships(projection, { query, characterId: activeCharacterId }), [projection, query, activeCharacterId]);
    const filtered = Boolean(query.trim() || activeCharacterId);
    const count = data.characters.length + data.relationships.length;
    const missingConfirmations = projection.omittedUnconfirmed.characters + projection.omittedUnconfirmed.relationships;
    const listKey = `${source}:${query}:${activeCharacterId ?? ""}`;
    const clearFilters = () => {
        setQuery("");
        setCharacterId(undefined);
    };

    return (
        <div className="novel-relationship-overview">
            <div className="novel-relationship-toolbar">
                <SegmentedControl<NovelRelationshipSource>
                    ariaLabel="关系数据版本"
                    value={source}
                    onChange={(next) => {
                        setSource(next);
                        setCharacterId(undefined);
                    }}
                    options={[
                        { value: "draft", label: "已保存草稿" },
                        { value: "confirmed", label: "已确认" },
                    ]}
                />
                <SegmentedControl<View>
                    ariaLabel="关系展示方式"
                    value={view}
                    onChange={setView}
                    options={[
                        { value: "graph", label: "关系图", icon: <Network className="size-4" aria-hidden /> },
                        { value: "list", label: "列表", icon: <List className="size-4" aria-hidden /> },
                    ]}
                />
            </div>
            <p className="novel-relationship-note">{source === "confirmed" ? "显示各档案当前已确认版本，人物信息取当前确认的人物档案；关系引用后发生的版本变化会单独标记。" : "显示已保存草稿，编辑器中尚未保存的修改不包含在内。"}</p>
            {source === "confirmed" && missingConfirmations > 0 ? (
                <p className="novel-relationship-note">
                    另有 {projection.omittedUnconfirmed.characters} 位人物、{projection.omittedUnconfirmed.relationships} 条关系尚未确认，可切换到已保存草稿查看。
                </p>
            ) : null}
            <div className="novel-relationship-filters">
                <label htmlFor={searchId}>
                    <span>搜索人物与关系</span>
                    <Input id={searchId} value={query} onChange={(event) => setQuery(event.target.value)} allowClear prefix={<Search className="size-4" aria-hidden />} placeholder="名称、关系或档案内容" />
                </label>
                <label htmlFor={focusId}>
                    <span>聚焦人物</span>
                    <Select
                        id={focusId}
                        aria-label="聚焦人物"
                        value={activeCharacterId}
                        onChange={setCharacterId}
                        allowClear
                        showSearch
                        optionFilterProp="label"
                        placeholder="全部人物"
                        options={projection.characters.map((character) => ({ value: character.id, label: character.title || "未命名人物" }))}
                    />
                </label>
            </div>
            <div className="novel-relationship-heading">
                <p role="status">
                    {filtered ? "当前范围" : "全部档案"}：{data.characters.length} 位人物 · {data.relationships.length} 条关系
                </p>
                {filtered ? <Button onClick={clearFilters}>清除筛选</Button> : null}
            </div>
            {!count ? (
                <EmptyState
                    icon={Users}
                    title={filtered ? "没有匹配的人物或关系" : source === "confirmed" ? "还没有已确认的人物或关系" : "还没有人物或关系档案"}
                    description={filtered ? "调整搜索内容或聚焦人物后重试。" : source === "confirmed" ? "在档案中确认内容，或切换到已保存草稿查看。" : "在大纲与设定中添加人物和关系，再在关系档案中关联参与人物。"}
                    action={filtered ? <Button onClick={clearFilters}>清除筛选</Button> : source === "confirmed" ? <Button onClick={() => setSource("draft")}>查看已保存草稿</Button> : undefined}
                />
            ) : view === "graph" ? (
                count > graphNodeLimit ? (
                    <Callout tone="info">
                        <p>
                            当前共有 {count} 个人物与关系节点，超过关系图的 {graphNodeLimit} 个节点显示范围。
                        </p>
                        <p>请搜索或聚焦人物缩小范围，或切换到列表查看全部档案。</p>
                        <Button onClick={() => setView("list")}>切换到列表</Button>
                    </Callout>
                ) : (
                    <NovelRelationshipGraph data={data} onOpenNode={onOpenNode} onShowList={() => setView("list")} />
                )
            ) : (
                <div className="novel-relationship-lists" key={listKey}>
                    <ArchiveList title="关系档案" entries={data.relationships} data={data} onOpenNode={onOpenNode} />
                    <ArchiveList title="人物档案" entries={data.characters} data={data} onOpenNode={onOpenNode} />
                </div>
            )}
        </div>
    );
}
