import { useMemo, useRef, useState } from "react";
import { Button, Input, Select } from "antd";
import { ArrowLeft, ArrowUpRight, BookOpenText, Search } from "lucide-react";

import { WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import type { NovelPlanDraft, NovelPlanKind, NovelPlanning, NovelPlanNode } from "@/services/api/novel";
import "./novel-setting-lookup.css";

type Props = {
    open: boolean;
    initialSearch: string;
    planning: NovelPlanning | undefined;
    loading: boolean;
    error: string | null;
    onRetry: () => void;
    content: string;
    locatingDisabled: boolean;
    onLocate: (range: { from: number; to: number; text: string }, baseline: string) => void;
    onOpenArchive: (nodeId: string) => void;
    onClose: () => void;
    afterOpenChange: (open: boolean) => void;
};
type Version = "draft" | "confirmed";
const settingKinds: { value: NovelPlanKind; label: string }[] = [
    { value: "character", label: "人物" },
    { value: "location", label: "地点" },
    { value: "organization", label: "组织" },
    { value: "world", label: "世界规则" },
    { value: "relationship", label: "人物关系" },
];
const issueLabels = { unconfirmed: "尚未确认", changed: "内容已变化", stale: "引用需要重新核对" };
const nodeStatus = (node: NovelPlanNode) => (!node.confirmedRevision ? "未确认" : node.confirmedRevision !== node.revision ? "有未确认修改" : "已确认");
const matchesSearch = (draft: NovelPlanDraft | null, query: string) => Boolean(draft && [draft.title, ...Object.values(draft.fields)].some((value) => value.toLocaleLowerCase().includes(query)));
const pageSize = 10;
const matchLimit = 200;

export function NovelSettingLookup({ open, initialSearch, planning, loading, error, onRetry, content, locatingDisabled, onLocate, onOpenArchive, onClose, afterOpenChange }: Props) {
    const [search, setSearch] = useState(initialSearch);
    const [kind, setKind] = useState<string>("all");
    const [trail, setTrail] = useState<{ id: string; version: Version }[]>([]);
    const [resultPage, setResultPage] = useState(1);
    const [matchPage, setMatchPage] = useState(1);
    const searchRef = useRef<React.ComponentRef<typeof Input>>(null);
    const headingRef = useRef<HTMLHeadingElement>(null);
    const selected = trail.at(-1);
    const node = planning?.nodes.find((item) => item.id === selected?.id);
    const draft = node && (selected?.version === "confirmed" ? node.confirmed : node.draft);
    const query = search.trim().toLocaleLowerCase();
    const results = useMemo(
        () => (planning?.nodes ?? []).filter((item) => settingKinds.some(({ value }) => value === item.kind) && (kind === "all" || item.kind === kind) && (!query || matchesSearch(item.draft, query) || matchesSearch(item.confirmed, query))),
        [planning, kind, query],
    );
    const pages = Math.max(1, Math.ceil(results.length / pageSize));
    const currentPage = Math.min(resultPage, pages);
    const title = draft?.title.trim() ?? "";
    const matches = useMemo(() => {
        const ranges: { from: number; to: number; text: string }[] = [];
        if (!title) return { ranges, truncated: false };
        let from = content.indexOf(title);
        while (from !== -1 && ranges.length < matchLimit) {
            ranges.push({ from, to: from + title.length, text: title });
            from = content.indexOf(title, from + title.length);
        }
        return { ranges, truncated: from !== -1 };
    }, [content, title]);
    const matchPages = Math.max(1, Math.ceil(matches.ranges.length / pageSize));
    const currentMatchPage = Math.min(matchPage, matchPages);
    const labelFor = (value: NovelPlanKind) => settingKinds.find((item) => item.value === value)?.label ?? planning?.schemas.find((item) => item.kind === value)?.label ?? "规划档案";
    const showNode = (id: string, version: Version) => {
        setTrail((current) => [...current, { id, version }]);
        setMatchPage(1);
        requestAnimationFrame(() => headingRef.current?.focus());
    };
    const goBack = () => {
        setTrail((current) => current.slice(0, -1));
        setMatchPage(1);
        requestAnimationFrame(() => (trail.length > 1 ? headingRef.current?.focus() : searchRef.current?.focus()));
    };

    return (
        <AppDrawer
            title="设定速查"
            open={open}
            onClose={onClose}
            size="large"
            className="novel-setting-lookup-drawer"
            afterOpenChange={(visible) => {
                if (visible) searchRef.current?.focus();
                afterOpenChange(visible);
            }}
        >
            <div className="novel-setting-lookup">
                {error ? (
                    <Callout tone="error" role="alert">
                        <p>{error}</p>
                        {planning ? <p>当前显示上次加载的档案。</p> : null}
                        <Button onClick={onRetry} loading={loading}>
                            重新加载
                        </Button>
                    </Callout>
                ) : null}
                {!planning && loading ? (
                    <WorkspaceLoadingState label="正在加载设定" />
                ) : !planning ? null : selected ? (
                    <>
                        <div className="novel-setting-lookup-heading">
                            <Button icon={<ArrowLeft className="size-4" />} onClick={goBack}>
                                {trail.length > 1 ? "返回上一档案" : "返回结果"}
                            </Button>
                            {node ? (
                                <Button icon={<ArrowUpRight className="size-4" />} onClick={() => onOpenArchive(node.id)}>
                                    打开档案
                                </Button>
                            ) : null}
                        </div>
                        {!node ? (
                            <EmptyState
                                icon={BookOpenText}
                                title="档案已不可用"
                                description="返回结果选择其他档案，或重新加载设定。"
                                action={
                                    <Button onClick={onRetry} loading={loading}>
                                        重新加载
                                    </Button>
                                }
                            />
                        ) : (
                            <>
                                <h2 ref={headingRef} tabIndex={-1}>
                                    {draft?.title || "未命名档案"}
                                </h2>
                                <p className="novel-setting-lookup-note">
                                    {labelFor(node.kind)} · {nodeStatus(node)}
                                    {node.issues.length ? " · 待核对引用" : ""}
                                </p>
                                <SegmentedControl<Version>
                                    ariaLabel="设定版本"
                                    value={selected.version}
                                    onChange={(version) => {
                                        setTrail((current) => current.map((entry, index) => (index === current.length - 1 ? { ...entry, version } : entry)));
                                        setMatchPage(1);
                                    }}
                                    options={[
                                        { value: "draft", label: "当前草稿" },
                                        { value: "confirmed", label: "已确认", disabled: !node.confirmed },
                                    ]}
                                    block
                                />
                                <p className="novel-setting-lookup-note">{selected.version === "confirmed" ? `已确认版本 ${node.confirmedRevision}` : `已保存草稿 · 版本 ${node.revision}`}</p>
                                {node.issues.length ? (
                                    <Callout tone="warning">
                                        <p>此档案的引用需要核对。</p>
                                        <ul>
                                            {node.issues.map((issue, index) => (
                                                <li key={`${issue.nodeId}:${index}`}>
                                                    {issue.title || "关联档案"}：{issueLabels[issue.reason]}
                                                </li>
                                            ))}
                                        </ul>
                                    </Callout>
                                ) : null}
                                {draft ? (
                                    <>
                                        <dl className="novel-setting-lookup-fields">
                                            {Object.entries(draft.fields)
                                                .filter(([, value]) => value.trim())
                                                .map(([key, value]) => (
                                                    <div key={key}>
                                                        <dt>{planning.schemas.find((schema) => schema.kind === node.kind)?.fields.find((field) => field.key === key)?.label || key}</dt>
                                                        <dd>{value}</dd>
                                                    </div>
                                                ))}
                                        </dl>
                                        {!Object.values(draft.fields).some((value) => value.trim()) ? <p className="novel-setting-lookup-note">此版本尚未填写设定内容。</p> : null}
                                        <section className="novel-setting-lookup-section" aria-label="关联档案">
                                            <h3>关联档案</h3>
                                            {draft.referenceIds.length ? (
                                                <>
                                                    <p className="novel-setting-lookup-note">查阅关联档案的最新保存版本；历史引用版本可在档案中查看。</p>
                                                    <ul className="novel-setting-lookup-references">
                                                        {draft.referenceIds.map((id) => {
                                                            const reference = planning.nodes.find((item) => item.id === id);
                                                            const version: Version = selected.version === "confirmed" && reference?.confirmed ? "confirmed" : "draft";
                                                            const referenceDraft = version === "confirmed" ? reference?.confirmed : reference?.draft;
                                                            return (
                                                                <li key={id}>
                                                                    {reference ? (
                                                                        <Button onClick={() => showNode(id, version)}>
                                                                            {referenceDraft?.title || "未命名档案"} · {labelFor(reference.kind)} · {version === "confirmed" ? "已确认" : "当前草稿"}
                                                                        </Button>
                                                                    ) : (
                                                                        <span className="novel-setting-lookup-note">关联档案已不可用</span>
                                                                    )}
                                                                </li>
                                                            );
                                                        })}
                                                    </ul>
                                                </>
                                            ) : (
                                                <p className="novel-setting-lookup-note">此版本没有关联档案。</p>
                                            )}
                                        </section>
                                        <section className="novel-setting-lookup-section" aria-label="正文匹配">
                                            <h3>正文匹配</h3>
                                            <p className="novel-setting-lookup-note">按当前版本名称精确查找，包含未保存正文；同名文字不代表同一人物或设定。</p>
                                            {matches.ranges.length ? (
                                                <>
                                                    <p role="status">{matches.truncated ? `仅列出前 ${matchLimit} 处匹配` : `找到 ${matches.ranges.length} 处匹配`}</p>
                                                    <ol className="novel-setting-lookup-matches" start={(currentMatchPage - 1) * pageSize + 1}>
                                                        {matches.ranges.slice((currentMatchPage - 1) * pageSize, currentMatchPage * pageSize).map((range, index) => (
                                                            <li key={range.from}>
                                                                <button type="button" disabled={locatingDisabled} onClick={() => onLocate(range, content)} aria-label={`定位第 ${(currentMatchPage - 1) * pageSize + index + 1} 处：${range.text}`}>
                                                                    {range.from > 28 ? "…" : ""}
                                                                    {Array.from(content.slice(Math.max(0, range.from - 96), range.from))
                                                                        .slice(-28)
                                                                        .join("")}
                                                                    <mark>{range.text}</mark>
                                                                    {Array.from(content.slice(range.to, range.to + 96))
                                                                        .slice(0, 28)
                                                                        .join("")}
                                                                    {content.length - range.to > 28 ? "…" : ""}
                                                                </button>
                                                            </li>
                                                        ))}
                                                    </ol>
                                                    {matchPages > 1 ? (
                                                        <div className="novel-setting-lookup-pagination">
                                                            <Button disabled={currentMatchPage === 1} onClick={() => setMatchPage(currentMatchPage - 1)}>
                                                                上一页匹配
                                                            </Button>
                                                            <span>
                                                                {currentMatchPage} / {matchPages}
                                                            </span>
                                                            <Button disabled={currentMatchPage === matchPages} onClick={() => setMatchPage(currentMatchPage + 1)}>
                                                                下一页匹配
                                                            </Button>
                                                        </div>
                                                    ) : null}
                                                </>
                                            ) : (
                                                <p className="novel-setting-lookup-note">当前正文中未找到此版本名称。</p>
                                            )}
                                        </section>
                                    </>
                                ) : (
                                    <p className="novel-setting-lookup-note">此档案还没有已确认版本。</p>
                                )}
                            </>
                        )}
                    </>
                ) : (
                    <>
                        <div className="novel-setting-lookup-filters">
                            <label>
                                <span>搜索设定</span>
                                <Input
                                    ref={searchRef}
                                    aria-label="搜索设定"
                                    value={search}
                                    onChange={(event) => {
                                        setSearch(event.target.value);
                                        setResultPage(1);
                                    }}
                                    allowClear
                                    prefix={<Search className="size-4" aria-hidden />}
                                    placeholder="人物、地点或设定内容"
                                />
                            </label>
                            <label>
                                <span>设定类型</span>
                                <Select
                                    aria-label="设定类型"
                                    value={kind}
                                    onChange={(value) => {
                                        setKind(value);
                                        setResultPage(1);
                                    }}
                                    options={[{ value: "all", label: "全部类型" }, ...settingKinds]}
                                />
                            </label>
                        </div>
                        <p className="novel-setting-lookup-note">查阅大纲与设定中已保存的设定，可切换草稿与已确认版本。</p>
                        <p role="status">
                            {results.length} 份档案{loading ? " · 更新中" : ""}
                        </p>
                        {results.length ? (
                            <>
                                <ul className="novel-setting-lookup-results">
                                    {results.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((item) => {
                                        const version: Version = query && !matchesSearch(item.draft, query) && matchesSearch(item.confirmed, query) ? "confirmed" : "draft";
                                        const result = version === "confirmed" ? item.confirmed! : item.draft;
                                        return (
                                            <li key={item.id}>
                                                <button type="button" onClick={() => showNode(item.id, version)}>
                                                    <strong>{result.title || "未命名档案"}</strong>
                                                    <span className="novel-setting-lookup-note">
                                                        {labelFor(item.kind)} · {nodeStatus(item)}
                                                        {item.issues.length ? " · 待核对引用" : ""}
                                                        {version === "confirmed" ? " · 匹配已确认版本" : ""}
                                                    </span>
                                                    <span className="novel-setting-lookup-preview">{Object.values(result.fields).find((value) => value.trim()) || "尚未填写设定内容"}</span>
                                                </button>
                                            </li>
                                        );
                                    })}
                                </ul>
                                {pages > 1 ? (
                                    <div className="novel-setting-lookup-pagination">
                                        <Button disabled={currentPage === 1} onClick={() => setResultPage(currentPage - 1)}>
                                            上一页
                                        </Button>
                                        <span>
                                            {currentPage} / {pages}
                                        </span>
                                        <Button disabled={currentPage === pages} onClick={() => setResultPage(currentPage + 1)}>
                                            下一页
                                        </Button>
                                    </div>
                                ) : null}
                            </>
                        ) : (
                            <EmptyState
                                icon={BookOpenText}
                                title={search || kind !== "all" ? "没有匹配的设定" : "暂无设定档案"}
                                description={search || kind !== "all" ? "换个关键词或调整类型后再试。" : "在大纲与设定中保存人物、地点、组织、世界规则或人物关系后，可在这里查阅。"}
                            />
                        )}
                    </>
                )}
            </div>
        </AppDrawer>
    );
}
