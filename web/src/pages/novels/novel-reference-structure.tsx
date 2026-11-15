import { useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Button, Input, Select, Table, Tree, type TreeDataNode } from "antd";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { BookOpenText } from "lucide-react";
import { getNovelReferenceEntry, type NovelReferenceBookWorkspace, type NovelReferenceEntrySummary, type NovelReferenceKind, type NovelReferenceSchema, type NovelReferenceStructureInput, type NovelReferenceStructureKind } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";

const structureKinds: NovelReferenceStructureKind[] = ["unit", "volume", "book", "characters"];
const parentKinds: Record<NovelReferenceStructureKind, NovelReferenceKind[]> = { unit: ["chapter"], volume: ["unit"], book: ["volume", "unit"], characters: ["chapter", "unit"] };

export function referenceStructureIssue(value: NovelReferenceStructureInput, workspace: NovelReferenceBookWorkspace) {
    if (!value.title.trim()) return "请填写结构名称。";
    if (!value.inputRefs.length || value.inputRefs.length > 20) return "请选择 1 至 20 项已核对依据。";
    const chapters = new Set<string>();
    let level: NovelReferenceKind | undefined;
    for (const ref of value.inputRefs) {
        const entry = workspace.entries.find((item) => item.id === ref.entryId);
        if (!entry || entry.status !== "ready" || entry.stale || entry.reviewedRevision !== entry.revision || ref.revision !== entry.revision) return "所选依据已变化或尚未核对，请重新选择当前已核对版本。";
        if (!parentKinds[value.kind].includes(entry.kind) || (level && level !== entry.kind)) return "请选择同一层级的分析依据。";
        level = entry.kind;
        for (const id of entry.chapterIds) {
            if (chapters.has(id)) return "所选依据覆盖了重复章节，请保留一组不重叠的范围。";
            chapters.add(id);
        }
    }
    if (value.kind === "book" && (chapters.size !== workspace.chapters.length || workspace.chapters.some((chapter) => !chapters.has(chapter.id)))) return "全书骨架需覆盖这部参考作品的全部已导入章节。";
    if (value.kind === "unit" || value.kind === "volume") {
        const numbers = workspace.chapters
            .filter((chapter) => chapters.has(chapter.id))
            .map((chapter) => chapter.number)
            .sort((a, b) => a - b);
        if (numbers.some((number, index) => index > 0 && number !== numbers[index - 1] + 1)) return "剧情单元和分卷需覆盖连续的来源章节序号。";
    }
    return null;
}

export function NovelReferenceStructureInputs({
    value,
    onChange,
    workspace,
    schemas,
    disabled,
}: {
    value: NovelReferenceStructureInput;
    onChange: (value: NovelReferenceStructureInput) => void;
    workspace: NovelReferenceBookWorkspace;
    schemas: NovelReferenceSchema[];
    disabled: boolean;
}) {
    const [chosenLevel, setChosenLevel] = useState<NovelReferenceKind>();
    const allowed = parentKinds[value.kind];
    const selected = value.inputRefs.map((ref) => workspace.entries.find((entry) => entry.id === ref.entryId)).filter((entry): entry is NovelReferenceEntrySummary => Boolean(entry));
    const level = selected[0]?.kind ?? (chosenLevel && allowed.includes(chosenLevel) ? chosenLevel : allowed[0]);
    const eligible = workspace.entries.filter((entry) => entry.kind === level && entry.status === "ready" && entry.reviewedRevision === entry.revision && !entry.stale);
    const options = workspace.entries.filter((entry) => eligible.includes(entry) || value.inputRefs.some((ref) => ref.entryId === entry.id));
    const coverage = new Set(selected.flatMap((entry) => entry.chapterIds));
    const issue = value.inputRefs.length ? referenceStructureIssue(value, workspace) : null;
    const label = (kind: NovelReferenceKind) => schemas.find((schema) => schema.kind === kind)?.label ?? kind;
    return (
        <div className="novel-reference-form">
            <div className="novel-reference-grid">
                <label className="novel-field">
                    <span>结构类型</span>
                    <Select
                        aria-label="结构分析类型"
                        disabled={disabled}
                        value={value.kind}
                        options={structureKinds.map((kind) => ({ value: kind, label: label(kind) }))}
                        onChange={(kind: NovelReferenceStructureKind) => {
                            setChosenLevel(undefined);
                            onChange({ kind, title: "", inputRefs: [] });
                        }}
                    />
                </label>
                <label className="novel-field">
                    <span>结构名称</span>
                    <Input aria-label="结构分析名称" disabled={disabled} value={value.title} maxLength={200} placeholder="为这段结构命名" onChange={(event) => onChange({ ...value, title: event.target.value })} />
                </label>
            </div>
            {allowed.length > 1 ? (
                <label className="novel-field">
                    <span>依据层级</span>
                    <Select
                        aria-label="结构依据层级"
                        disabled={disabled}
                        value={level}
                        options={allowed.map((kind) => ({ value: kind, label: label(kind) }))}
                        onChange={(kind) => {
                            setChosenLevel(kind);
                            onChange({ ...value, inputRefs: [] });
                        }}
                    />
                </label>
            ) : null}
            <label className="novel-field">
                <span>已核对的{label(level)}（最多 20 项）</span>
                <Select
                    aria-label="结构分析依据"
                    disabled={disabled}
                    mode="multiple"
                    maxCount={20}
                    optionFilterProp="label"
                    value={value.inputRefs.map((ref) => ref.entryId)}
                    placeholder="选择同层且覆盖范围不重叠的条目"
                    options={options.map((entry) => ({ value: entry.id, label: `${entry.title} · v${entry.revision} · ${entry.chapterIds.length} 章${entry.stale ? " · 依据已变化" : ""}`, disabled: !eligible.includes(entry) }))}
                    onChange={(ids: string[]) =>
                        onChange({
                            ...value,
                            inputRefs: ids.flatMap((id) => {
                                const retained = value.inputRefs.find((ref) => ref.entryId === id);
                                const entry = eligible.find((item) => item.id === id);
                                return retained ? [retained] : entry ? [{ entryId: id, revision: entry.revision }] : [];
                            }),
                        })
                    }
                />
            </label>
            {issue ? <Callout tone="warning">{issue}</Callout> : null}
            <p className="novel-reference-note">
                本次覆盖已导入的 {coverage.size} / {workspace.chapters.length} 章。结构分析使用已核对的分析条目，每次生成一项结构结果。
            </p>
            {!eligible.length ? <Callout>请先完成并核对{label(level)}，再分析这一层结构。</Callout> : null}
            {selected.length ? (
                <ul className="novel-reference-dependencies">
                    {value.inputRefs.map((ref) => {
                        const entry = selected.find((item) => item.id === ref.entryId);
                        return (
                            <li key={ref.entryId}>
                                {entry?.title ?? "不可用条目"} · 选择版本 v{ref.revision} · 来源序号{" "}
                                {workspace.chapters
                                    .filter((chapter) => entry?.chapterIds.includes(chapter.id))
                                    .map((chapter) => chapter.number)
                                    .join("、")}
                            </li>
                        );
                    })}
                </ul>
            ) : null}
        </div>
    );
}

export function NovelReferenceStructureResults({ workspace, schemas, selectedId, onSelect }: { workspace: NovelReferenceBookWorkspace; schemas: NovelReferenceSchema[]; selectedId?: string; onSelect: (entry: NovelReferenceEntrySummary) => void }) {
    const entries = workspace.entries.filter((entry) => structureKinds.includes(entry.kind as NovelReferenceStructureKind));
    const selectedKeys: string[] = [];
    const build = (entry: NovelReferenceEntrySummary, path: string[], revision = entry.revision): TreeDataNode => ({
        key: (() => {
            const key = [...path, entry.id].join("/");
            if (entry.id === selectedId) selectedKeys.push(key);
            return key;
        })(),
        title: (
            <span>
                {entry.title} · v{revision}
                {revision !== entry.revision ? `（当前 v${entry.revision}）` : ""} ·{" "}
                {entry.stale || revision !== entry.revision
                    ? "依据已变化"
                    : entry.status === "generating"
                      ? "分析中"
                      : entry.status === "failed"
                        ? "失败"
                        : entry.status === "cancelled"
                          ? "已取消"
                          : entry.status === "invalid"
                            ? "待补全"
                            : entry.reviewedRevision === entry.revision
                              ? "已核对"
                              : "待核对"}{" "}
                · {entry.chapterIds.length} 章
            </span>
        ),
        children: path.includes(entry.id)
            ? []
            : entry.inputRefs.flatMap((ref) => {
                  const child = workspace.entries.find((item) => item.id === ref.entryId);
                  return child ? [build(child, [...path, entry.id], ref.revision)] : [{ key: [...path, entry.id, ref.entryId].join("/"), title: `不可用依据 · v${ref.revision}`, selectable: false }];
              }),
    });
    const treeData = structureKinds.flatMap((kind) => {
        const items = entries.filter((entry) => entry.kind === kind);
        return items.length ? [{ key: kind, title: schemas.find((schema) => schema.kind === kind)?.label ?? kind, selectable: false, children: items.map((entry) => build(entry, [kind])) }] : [];
    });
    return (
        <section className="novel-reference-form" aria-label="结构分析结果">
            <h2>结构结果与依据</h2>
            {entries.length ? (
                <Tree
                    className="novel-reference-tree"
                    blockNode
                    defaultExpandAll
                    treeData={treeData}
                    selectedKeys={selectedKeys}
                    onSelect={(_, info) => {
                        const id = String(info.node.key).split("/").at(-1);
                        const entry = workspace.entries.find((item) => item.id === id);
                        if (entry) onSelect(entry);
                    }}
                />
            ) : (
                <EmptyState size="compact" icon={BookOpenText} title="还没有结构结果" description="选择已核对的参考内容，生成后可在这里查看来源、编辑和核对。" />
            )}
        </section>
    );
}

export function NovelReferenceStatistics({ projectId, workspace, onSelect }: { projectId: string; workspace: NovelReferenceBookWorkspace; onSelect: (entry: NovelReferenceEntrySummary) => void }) {
    const userId = useUserStore((state) => state.user?.id);
    const [page, setPage] = useState(1);
    const chapters = [...workspace.chapters].sort((a, b) => a.number - b.number);
    const reviewed = workspace.entries.filter((entry) => entry.kind === "chapter" && entry.status === "ready" && entry.reviewedRevision === entry.revision && !entry.stale).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const chapterCards = new Map(chapters.map((chapter) => [chapter.id, reviewed.find((entry) => entry.chapterId === chapter.id)]));
    const currentPage = Math.min(page, Math.max(1, Math.ceil(chapters.length / 20)));
    const visible = chapters.slice((currentPage - 1) * 20, currentPage * 20);
    const visibleCards = visible.flatMap((chapter) => {
        const entry = chapterCards.get(chapter.id);
        return entry ? [entry] : [];
    });
    const queries = useQueries({
        queries: visibleCards.map((entry) => ({
            queryKey: ["novel-reference-entry", userId, projectId, entry.id],
            queryFn: ({ signal }: { signal: AbortSignal }) => getNovelReferenceEntry(projectId, entry.id, signal),
            enabled: Boolean(userId),
            retry: false,
        })),
    });
    const reviewedCount = chapters.filter((chapter) => chapterCards.get(chapter.id)).length;
    const wordCount = chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0);
    return (
        <section className="novel-reference-form" aria-label="参考结构统计">
            <h2>已导入范围统计</h2>
            <p>
                已导入 {chapters.length} 章，共 {wordCount.toLocaleString()} 字；当前有效且已核对的章卡覆盖 {reviewedCount} / {chapters.length} 章。
            </p>
            <p className="novel-reference-note">转折和悬念来自已核对章卡。未分析或依据过期的章节不计为已覆盖；这里不代表原作品全书。</p>
            <div className="novel-reference-table">
                <Table
                    rowKey="id"
                    dataSource={visible}
                    pagination={{ current: currentPage, pageSize: 20, total: chapters.length, showSizeChanger: false, onChange: setPage }}
                    locale={{ emptyText: <EmptyState size="compact" title="没有已导入章节" /> }}
                    columns={[
                        { title: "来源章节", key: "title", render: (_, chapter) => `${chapter.number}. ${chapter.title}` },
                        { title: "字数", dataIndex: "wordCount", render: (count: number) => count.toLocaleString() },
                        {
                            title: "核对与结构",
                            key: "analysis",
                            render: (_, chapter) => {
                                const summary = chapterCards.get(chapter.id);
                                if (!summary) return "尚无有效章卡";
                                const query = queries[visibleCards.findIndex((entry) => entry.id === summary.id)];
                                const entry = query.data?.entry;
                                if (query.isError) return <Button onClick={() => void query.refetch()}>重新读取章卡</Button>;
                                if (!entry) return <span role="status">读取章卡…</span>;
                                if (entry.stale || entry.reviewedRevision !== entry.revision || entry.status !== "ready") return "章卡已变化，请重新核对";
                                return (
                                    <div className="novel-reference-stat-text">
                                        <Button type="link" onClick={() => onSelect(summary)}>
                                            查看章卡 v{entry.revision}
                                        </Button>
                                        <p>
                                            <strong>转折：</strong>
                                            {entry.fields.turningPoint || "未记录"}
                                        </p>
                                        <p>
                                            <strong>悬念：</strong>
                                            {entry.fields.hook || "未记录"}
                                        </p>
                                    </div>
                                );
                            },
                        },
                    ]}
                />
            </div>
            <h3>结构结果覆盖</h3>
            <ul className="novel-reference-dependencies">
                {structureKinds.map((kind) => {
                    const items = workspace.entries.filter((entry) => entry.kind === kind && entry.status === "ready" && entry.reviewedRevision === entry.revision && !entry.stale);
                    const covered = new Set(items.flatMap((entry) => entry.chapterIds));
                    return (
                        <li key={kind}>
                            {{ unit: "剧情单元", volume: "分卷", book: "全书骨架", characters: "人物功能谱" }[kind]}：{items.length} 项已核对结果，覆盖 {covered.size} / {chapters.length} 章
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}
