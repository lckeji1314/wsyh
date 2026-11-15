import { useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Button, Input, Select } from "antd";
import { Plus, X } from "lucide-react";
import { Link } from "react-router";
import { Callout } from "@/components/ui/product/callout";
import { getNovelReferenceBook, getNovelReferenceEntry, getNovelReferences, type NovelPlanKind, type NovelReferenceEntry, type NovelReferenceKind, type NovelReferenceRef, type NovelReferenceSource } from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";

type ReferenceMode = NovelReferenceRef["mode"];
const modeLabels: Record<ReferenceMode, string> = { method: "借鉴写法", style: "学习文风", rhythm: "借鉴节奏", structure: "结构对位", character: "人物功能" };
const structureKinds: Partial<Record<NovelPlanKind, NovelReferenceKind>> = { outline: "book", volume: "volume", unit: "unit", chapter: "chapter" };
const targetLabels: Partial<Record<NovelPlanKind, string>> = { outline: "总纲", volume: "卷", unit: "单元", chapter: "章" };
const purposeRequired = (mode: ReferenceMode) => mode === "rhythm" || mode === "structure" || mode === "character";
const refKey = (ref: NovelReferenceRef) => `${ref.entryId}:${ref.mode}`;
function matchesUse(kind: NovelReferenceKind, mode: ReferenceMode, targetKind: NovelPlanKind) {
    if (mode === "structure") return kind === structureKinds[targetKind];
    if (mode === "rhythm") return ["chapter", "unit", "volume", "book"].includes(kind);
    return kind === (mode === "character" ? "characters" : mode);
}

type Props = { projectId: string; value: NovelReferenceRef[]; onChange?: (value: NovelReferenceRef[]) => void; targetKind?: NovelPlanKind; disabled?: boolean; readOnly?: boolean };

export function NovelReferencePicker({ projectId, value, onChange, targetKind = "chapter", disabled, readOnly }: Props) {
    const userId = useUserStore((state) => state.user?.id);
    const [chosenBook, setChosenBook] = useState<string>();
    const [mode, setMode] = useState<ReferenceMode>("method");
    const [entryId, setEntryId] = useState<string>();
    const catalog = useQuery({ queryKey: ["novel-references", userId, projectId], queryFn: ({ signal }) => getNovelReferences(projectId, signal), enabled: Boolean(userId), retry: false });
    const selectedIds = [...new Set(value.map((ref) => ref.entryId))];
    const selected = useQueries({
        queries: selectedIds.map((id) => ({
            queryKey: ["novel-reference-entry", userId, projectId, id],
            queryFn: ({ signal }: { signal: AbortSignal }) => getNovelReferenceEntry(projectId, id, signal),
            enabled: Boolean(userId),
            retry: false,
        })),
    });
    const bookId = chosenBook ?? selected[0]?.data?.entry.bookId ?? catalog.data?.books[0]?.id;
    const book = useQuery({ queryKey: ["novel-reference-source", userId, projectId, bookId], queryFn: ({ signal }) => getNovelReferenceBook(projectId, bookId!, signal), enabled: Boolean(userId && bookId && !readOnly), retry: false });
    const browsing = useQuery({
        queryKey: ["novel-reference-entry", userId, projectId, entryId],
        queryFn: ({ signal }) => getNovelReferenceEntry(projectId, entryId!, signal),
        enabled: Boolean(userId && entryId && !readOnly),
        retry: false,
    });
    const fieldsFor = (kind: NovelReferenceKind, use: ReferenceMode) => {
        if (use === "rhythm") return [{ key: "rhythm", label: "可借鉴的节奏" }];
        if (use === "structure") return [{ key: "structure", label: "可借鉴的结构" }];
        if (use === "character") return [{ key: "functions", label: "可借鉴的人物作用" }];
        return catalog.data?.schemas.find((item) => item.kind === kind)?.fields ?? [];
    };
    const usable = (entry: NovelReferenceEntry, use: ReferenceMode) => {
        const fields = fieldsFor(entry.kind, use);
        return entry.status === "ready" && entry.reviewedRevision === entry.revision && !entry.stale && matchesUse(entry.kind, use, targetKind) && fields.length > 0 && fields.every((field) => entry.fields[field.key]?.trim());
    };
    const eligible = (book.data?.entries ?? []).filter((entry) => entry.status === "ready" && entry.reviewedRevision === entry.revision && !entry.stale && matchesUse(entry.kind, mode, targetKind));
    const chosen = browsing.data?.entry;
    const canAdd = Boolean(
        chosen && chosen.bookId === bookId && usable(chosen, mode) && !value.some((ref) => ref.entryId === chosen.id && ref.mode === mode) && (mode !== "structure" || !value.some((ref) => ref.mode === "structure")) && value.length < 20,
    );
    const groups = new Map<string, NovelReferenceRef[]>();
    for (const ref of value) {
        const entry = selected[selectedIds.indexOf(ref.entryId)]?.data?.entry;
        const id = entry?.bookId ?? "";
        groups.set(id, [...(groups.get(id) ?? []), ref]);
    }
    const changeRef = (ref: NovelReferenceRef, patch: Partial<NovelReferenceRef>) => onChange?.(value.map((item) => (refKey(item) === refKey(ref) ? { ...item, ...patch } : item)));

    return (
        <section className="novel-assistant-form" aria-label="参考作品引用">
            <h3>{readOnly ? "保存的参考选择" : "拆书参考资料"}</h3>
            {!readOnly ? <p className="novel-assistant-note">可组合多部作品的已核对条目，分别说明用于本作的哪些内容。结构来源与当前规划层级对应，每项规划选择一个主要结构来源。</p> : null}
            {catalog.isError ? (
                <Callout
                    tone="error"
                    role="alert"
                    action={
                        <Button disabled={disabled} onClick={() => void catalog.refetch()}>
                            重新加载
                        </Button>
                    }
                >
                    {catalog.error.message}
                </Callout>
            ) : null}
            {!readOnly &&
                (catalog.isPending ? (
                    <p role="status">正在加载参考资料</p>
                ) : catalog.data?.books.length ? (
                    <>
                        <div className="novel-assistant-fields">
                            <label className="novel-field">
                                <span>参考作品</span>
                                <Select
                                    aria-label="参考作品"
                                    value={bookId}
                                    disabled={disabled}
                                    options={catalog.data.books.map((item) => ({ value: item.id, label: item.title }))}
                                    onChange={(id) => {
                                        setChosenBook(id);
                                        setEntryId(undefined);
                                    }}
                                />
                            </label>
                            <label className="novel-field">
                                <span>引用用途</span>
                                <Select
                                    aria-label="引用用途"
                                    value={mode}
                                    disabled={disabled}
                                    options={(Object.keys(modeLabels) as ReferenceMode[]).filter((key) => key !== "structure" || structureKinds[targetKind]).map((key) => ({ value: key, label: modeLabels[key] }))}
                                    onChange={(next) => {
                                        setMode(next);
                                        setEntryId(undefined);
                                    }}
                                />
                            </label>
                        </div>
                        {book.isError ? (
                            <Callout
                                tone="error"
                                role="alert"
                                action={
                                    <Button disabled={disabled} onClick={() => void book.refetch()}>
                                        重新加载
                                    </Button>
                                }
                            >
                                {book.error.message}
                            </Callout>
                        ) : null}
                        <label className="novel-field">
                            <span>{mode === "structure" ? `对应${targetLabels[targetKind]}的结构条目` : "已核对条目"}</span>
                            <Select
                                aria-label="已核对参考条目"
                                value={entryId}
                                disabled={disabled || book.isPending || book.isError}
                                loading={book.isFetching}
                                showSearch
                                optionFilterProp="label"
                                placeholder={eligible.length ? "选择参考条目" : "请先在拆书参考中生成并核对对应条目"}
                                options={eligible.map((entry) => ({
                                    value: entry.id,
                                    label: `${entry.title} · ${entry.chapterNumber ? `第 ${entry.chapterNumber} 章` : `覆盖 ${entry.chapterIds.length} 章`} · v${entry.revision}`,
                                    disabled: value.some((ref) => ref.entryId === entry.id && ref.mode === mode),
                                }))}
                                onChange={setEntryId}
                            />
                        </label>
                        {browsing.isError ? (
                            <Callout tone="error" role="alert" action={<Button onClick={() => void browsing.refetch()}>重新读取</Button>}>
                                {browsing.error.message}
                            </Callout>
                        ) : chosen && !usable(chosen, mode) ? (
                            <Callout tone="warning">该条目缺少本用途所需字段，或尚未完成核对。请在拆书参考中补齐并核对后使用。</Callout>
                        ) : null}
                        {mode === "structure" && value.some((ref) => ref.mode === "structure") ? <p className="novel-assistant-note">已选择主要结构来源，替换前请先移除原选择。</p> : null}
                        <div className="novel-toolbar-actions">
                            <Button
                                icon={<Plus className="size-4" />}
                                loading={Boolean(entryId && browsing.isPending)}
                                disabled={disabled || !canAdd}
                                onClick={() => {
                                    if (chosen && canAdd) {
                                        onChange?.([...value, { entryId: chosen.id, revision: chosen.revision, mode }]);
                                        setEntryId(undefined);
                                    }
                                }}
                            >
                                添加参考
                            </Button>
                            <span className="novel-assistant-note">已选 {value.length} / 20 项</span>
                        </div>
                    </>
                ) : (
                    <p className="novel-assistant-note">尚未导入参考作品。导入并核对分析条目后，可在这里选择使用。</p>
                ))}
            {[...groups].map(([id, refs]) => (
                <section key={id} className="flex min-w-0 flex-col gap-4">
                    <h4>{catalog.data?.books.find((item) => item.id === id)?.title ?? "参考作品"}</h4>
                    {refs.map((ref) => {
                        const query = selected[selectedIds.indexOf(ref.entryId)];
                        const entry = query.data?.entry;
                        const snapshot = entry?.revision === ref.revision ? entry : query.data?.versions.find((version) => version.revision === ref.revision);
                        const current = Boolean(entry && entry.revision === ref.revision && usable(entry, ref.mode));
                        const title = snapshot?.title ?? entry?.title ?? "参考条目";
                        const required = purposeRequired(ref.mode);
                        return (
                            <div key={refKey(ref)} className="flex min-w-0 flex-col gap-2">
                                <div className="novel-toolbar-actions">
                                    <span className="min-w-0 flex-1 break-words">
                                        {modeLabels[ref.mode]} · {title} · v{ref.revision}
                                    </span>
                                    {!readOnly ? (
                                        <Button type="text" aria-label={`取消引用 ${title} · ${modeLabels[ref.mode]}`} icon={<X className="size-4" />} disabled={disabled} onClick={() => onChange?.(value.filter((item) => refKey(item) !== refKey(ref)))} />
                                    ) : null}
                                </div>
                                {readOnly ? (
                                    ref.purpose ? (
                                        <p className="whitespace-pre-wrap break-words">用于本作：{ref.purpose}</p>
                                    ) : null
                                ) : (
                                    <label className="novel-field">
                                        <span>用于本作{required ? "（必填）" : "（选填）"}</span>
                                        <Input.TextArea
                                            aria-label={`${title} · ${modeLabels[ref.mode]}用于本作`}
                                            aria-required={required}
                                            aria-invalid={required && !ref.purpose?.trim()}
                                            value={ref.purpose ?? ""}
                                            disabled={disabled}
                                            maxLength={1000}
                                            autoSize={{ minRows: 2, maxRows: 5 }}
                                            placeholder="例如：用于第二卷的悬念推进，保留本作的人物与事件"
                                            onChange={(event) => changeRef(ref, { purpose: event.target.value })}
                                        />
                                    </label>
                                )}
                                {query.isPending ? (
                                    <p role="status">正在读取所选版本</p>
                                ) : query.isError ? (
                                    <Callout
                                        tone="error"
                                        role="alert"
                                        action={
                                            <Button disabled={disabled} onClick={() => void query.refetch()}>
                                                重新加载
                                            </Button>
                                        }
                                    >
                                        引用无法读取：{query.error.message}
                                    </Callout>
                                ) : !current ? (
                                    <Callout tone="warning">
                                        <p>所选内容或它使用的参考内容已修改，或缺少本用途所需字段。生成前需要核对并更新选择。</p>
                                        {!readOnly && entry && usable(entry, ref.mode) && entry.revision !== ref.revision ? (
                                            <Button disabled={disabled} onClick={() => changeRef(ref, { revision: entry.revision })}>
                                                更新为已核对的 v{entry.revision}
                                            </Button>
                                        ) : null}
                                    </Callout>
                                ) : null}
                                {entry && snapshot ? (
                                    <details>
                                        <summary className="cursor-pointer">
                                            查看引用字段 · {snapshot.chapterIds.length ? `覆盖 ${snapshot.chapterIds.length} 章` : `第 ${entry.chapterNumber} 章`} · v{ref.revision}
                                        </summary>
                                        <dl className="mt-3 flex flex-col gap-3">
                                            {fieldsFor(entry.kind, ref.mode).map((field) =>
                                                snapshot.fields[field.key] ? (
                                                    <div key={field.key}>
                                                        <dt className="font-medium">{field.label}</dt>
                                                        <dd className="whitespace-pre-wrap break-words">{snapshot.fields[field.key]}</dd>
                                                    </div>
                                                ) : null,
                                            )}
                                        </dl>
                                    </details>
                                ) : null}
                                {entry && !readOnly ? (
                                    <Link
                                        to={`/novels/${encodeURIComponent(projectId)}?view=references&source=${encodeURIComponent(entry.bookId)}&referenceView=${["unit", "volume", "book", "characters"].includes(entry.kind) ? "structure" : "chapter"}&referenceEntry=${encodeURIComponent(entry.id)}${entry.chapterId ? `&referenceChapter=${encodeURIComponent(entry.chapterId)}` : ""}`}
                                    >
                                        查看分析与依据
                                    </Link>
                                ) : null}
                            </div>
                        );
                    })}
                </section>
            ))}
            {!readOnly ? <Link to={`/novels/${encodeURIComponent(projectId)}?view=references${bookId ? `&source=${encodeURIComponent(bookId)}` : ""}`}>管理拆书参考资料</Link> : null}
        </section>
    );
}

export function NovelReferenceSources({ sources }: { sources?: NovelReferenceSource[] }) {
    if (!sources?.length) return null;
    return (
        <details className="novel-assistant-form">
            <summary className="cursor-pointer">本次参考来源 · {sources.length} 项</summary>
            <ul className="flex flex-col gap-3">
                {sources.map((source) => (
                    <li key={refKey(source)} className="break-words">
                        <p>
                            {modeLabels[source.mode]} · {source.bookTitle} · {source.title} v{source.revision}（{source.chapterNumber ? `第 ${source.chapterNumber} 章` : `覆盖 ${source.chapterIds?.length ?? 0} 章`}）
                        </p>
                        {source.targetKind && targetLabels[source.targetKind] ? <p>用于当前{targetLabels[source.targetKind]}</p> : null}
                        {source.purpose ? <p className="whitespace-pre-wrap">用途：{source.purpose}</p> : null}
                    </li>
                ))}
            </ul>
        </details>
    );
}
