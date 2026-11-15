import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "react-router";
import { App, Button, Input, Select } from "antd";
import { Check, History, Plus, Save, Trash2 } from "lucide-react";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import {
    getNovelReferenceEntry,
    reviewNovelReferenceEntry,
    saveNovelReferenceEntry,
    type NovelReferenceChapterSummary,
    type NovelReferenceEntry,
    type NovelReferenceEntrySummary,
    type NovelReferenceEntryWorkspace,
    type NovelReferenceSchema,
    type SaveNovelReferenceEntryInput,
} from "@/services/api/novel";
import { useUserStore } from "@/stores/use-user-store";

type Props = { projectId: string; entryId: string; schema: NovelReferenceSchema; chapters: NovelReferenceChapterSummary[]; entries: NovelReferenceEntrySummary[]; onOpenSource: (chapterId?: string) => void };
type Draft = Omit<SaveNovelReferenceEntryInput, "revision">;
const draftFor = (entry: Draft): Draft => ({ title: entry.title, fields: entry.fields, evidence: entry.evidence.map(({ chapterId, quote, note }) => ({ chapterId, quote, note })) });
const keyFor = (entry: Draft) => JSON.stringify([entry.title, Object.entries(entry.fields).sort(([a], [b]) => a.localeCompare(b)), entry.evidence.map(({ chapterId, quote, note }) => [chapterId, quote, note])]);
const matchLabels = { exact: "原文已匹配", missing: "原文未找到", inference: "分析推断" };

export function NovelReferenceEntryEditor(props: Props) {
    const userId = useUserStore((state) => state.user?.id);
    const query = useQuery({
        queryKey: ["novel-reference-entry", userId, props.projectId, props.entryId],
        queryFn: ({ signal }) => getNovelReferenceEntry(props.projectId, props.entryId, signal),
        enabled: Boolean(userId),
        retry: false,
        refetchInterval: (state) => (state.state.data?.entry.status === "generating" ? 3000 : false),
    });
    if (!query.data) return query.isError ? <WorkspaceErrorState compact title="无法读取分析条目" description={query.error.message} onRetry={() => void query.refetch()} /> : <WorkspaceLoadingState label="正在读取分析条目" />;
    return <EntryEditor key={`${userId}:${props.entryId}`} {...props} workspace={query.data} />;
}

function EntryEditor({ projectId, entryId, schema, chapters, entries, onOpenSource, workspace }: Props & { workspace: NovelReferenceEntryWorkspace }) {
    const { modal, message } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const client = useQueryClient();
    const [base, setBase] = useState(workspace.entry);
    const [draft, setDraft] = useState<Draft>(() => draftFor(workspace.entry));
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [history, setHistory] = useState(false);
    const [versionId, setVersionId] = useState<string>();
    const mounted = useRef(true);
    const pending = useRef(false);
    const savePromise = useRef<Promise<NovelReferenceEntry> | null>(null);
    const baseRef = useRef(base);
    baseRef.current = base;
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const leaveDialog = useRef<{ destroy: () => void } | null>(null);
    const dirty = keyFor(draft) !== keyFor(base);
    const editable = base.status === "ready" || base.status === "invalid";
    const stale = base.stale || entries.find((entry) => entry.id === entryId)?.stale;
    const sourceChapters = chapters.filter((chapter) => base.chapterIds.includes(chapter.id));
    const chapterLabel = (id?: string) => {
        const chapter = chapters.find((item) => item.id === id);
        return chapter ? `来源序号 ${chapter.number} · ${chapter.title}` : "未指定来源章节";
    };
    const active = () => mounted.current && userId === useUserStore.getState().user?.id;
    const queryKey = ["novel-reference-entry", userId, projectId, entryId];
    const version = workspace.versions.find((item) => item.id === versionId) ?? workspace.versions[0];

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            leaveDialog.current?.destroy();
        };
    }, []);
    useEffect(() => {
        if (workspace.entry.revision === baseRef.current.revision) {
            baseRef.current = workspace.entry;
            setBase(workspace.entry);
        } else if (keyFor(draftRef.current) === keyFor(baseRef.current)) {
            baseRef.current = workspace.entry;
            setBase(workspace.entry);
            draftRef.current = draftFor(workspace.entry);
            setDraft(draftRef.current);
        } else setError("条目已在其他位置更新，当前输入已保留。请核对服务端版本。");
    }, [workspace.entry]);

    const update = (entry: NovelReferenceEntry, reset = true) => {
        if (!active()) return;
        baseRef.current = entry;
        setBase(entry);
        if (reset) {
            draftRef.current = draftFor(entry);
            setDraft(draftRef.current);
        }
        client.setQueryData<NovelReferenceEntryWorkspace>(queryKey, (data) => (data ? { ...data, entry } : data));
        void client.invalidateQueries({ queryKey: ["novel-reference-source", userId, projectId, entry.bookId] });
        void client.invalidateQueries({ queryKey: ["novel-references", userId, projectId] });
        void client.invalidateQueries({ queryKey, refetchType: "none" });
    };
    const save = (): Promise<NovelReferenceEntry> => {
        if (savePromise.current) return savePromise.current;
        const operation = Promise.resolve().then(async () => {
            try {
                const current = baseRef.current;
                const input = draftRef.current;
                if (keyFor(input) === keyFor(current)) return current;
                if (!input.title.trim()) throw new Error("请填写条目名称。");
                const saved = await saveNovelReferenceEntry(projectId, entryId, { ...input, title: input.title.trim(), revision: current.revision });
                update(saved, keyFor(draftRef.current) === keyFor(input));
                return saved;
            } finally {
                savePromise.current = null;
            }
        });
        savePromise.current = operation;
        return operation;
    };
    const run = async (action: string, operation: () => Promise<void>) => {
        if (pending.current) return;
        pending.current = true;
        setBusy(action);
        setError(null);
        try {
            await operation();
        } catch (cause) {
            if (active()) setError(cause instanceof Error ? cause.message : "操作失败，请重试。");
        } finally {
            pending.current = false;
            if (active()) setBusy(null);
        }
    };
    const saveAction = () =>
        run("save", async () => {
            await save();
            if (active()) message.success("条目已保存，修改后的内容需要重新核对");
        });
    const saveActionRef = useRef(saveAction);
    saveActionRef.current = saveAction;
    const blocker = useBlocker(({ currentLocation, nextLocation }) => (dirty || Boolean(busy)) && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search));
    const prompted = useRef(false);
    useEffect(() => {
        if (blocker.state !== "blocked" || prompted.current) return;
        if (pending.current) {
            blocker.reset();
            message.info("正在保存条目，请完成后再切换。");
            return;
        }
        prompted.current = true;
        let saving = false;
        const dialog = modal.confirm({
            title: "保存条目修改后离开？",
            content: "当前分析条目有未保存的修改。",
            okText: "保存并离开",
            cancelText: "继续编辑",
            footer: (_, { OkBtn, CancelBtn }) => (
                <>
                    <Button
                        danger
                        onClick={() => {
                            if (!saving) {
                                dialog.destroy();
                                prompted.current = false;
                                blocker.proceed();
                            }
                        }}
                    >
                        放弃修改并离开
                    </Button>
                    <CancelBtn />
                    <OkBtn />
                </>
            ),
            onOk: async () => {
                saving = true;
                pending.current = true;
                setBusy("save");
                dialog.update({ keyboard: false, cancelButtonProps: { disabled: true } });
                try {
                    await save();
                    if (active()) {
                        prompted.current = false;
                        blocker.proceed();
                    }
                } catch (cause) {
                    if (active()) setError(cause instanceof Error ? cause.message : "保存失败");
                    throw cause;
                } finally {
                    saving = false;
                    pending.current = false;
                    if (active()) {
                        setBusy(null);
                        dialog.update({ keyboard: true, cancelButtonProps: { disabled: false } });
                    }
                }
            },
            onCancel: () => {
                if (!saving) {
                    prompted.current = false;
                    blocker.reset();
                }
            },
        });
        leaveDialog.current = dialog;
    }, [blocker, message, modal]);
    useEffect(() => {
        const unload = (event: BeforeUnloadEvent) => {
            if (dirty || busy) {
                event.preventDefault();
                event.returnValue = "";
            }
        };
        const shortcut = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                if (editable) void saveActionRef.current();
            }
        };
        window.addEventListener("beforeunload", unload);
        window.addEventListener("keydown", shortcut);
        return () => {
            window.removeEventListener("beforeunload", unload);
            window.removeEventListener("keydown", shortcut);
        };
    }, [dirty, busy, editable]);

    return (
        <section className="novel-reference-form" aria-label={`${schema.label}编辑`}>
            <div className="novel-reference-heading">
                <div>
                    <h3>{schema.label}</h3>
                    <p className="novel-reference-note">
                        {base.chapterId ? `来源序号 ${base.chapterNumber} · 原文 v${base.sourceRevision}` : `覆盖已导入的 ${base.chapterIds.length} 章`} · 条目 v{base.revision} ·{" "}
                        {dirty ? "有未保存修改" : stale ? "依据已变化" : base.reviewedRevision === base.revision ? "已人工核对" : "待人工核对"}
                    </p>
                </div>
                <div className="novel-reference-actions">
                    <Button onClick={() => onOpenSource(base.chapterIds[0])}>查看原文</Button>
                    <Button
                        icon={<History className="size-4" />}
                        disabled={Boolean(busy)}
                        loading={busy === "history"}
                        onClick={() =>
                            void run("history", async () => {
                                const latest = await getNovelReferenceEntry(projectId, entryId);
                                if (!active()) return;
                                client.setQueryData(queryKey, latest);
                                setHistory(true);
                            })
                        }
                    >
                        修改历史
                    </Button>
                </div>
            </div>
            <p className="novel-reference-note">
                {base.coverage.mode === "derived"
                    ? `分析依据 ${base.coverage.inputCharacters.toLocaleString()} 字，关联原文章节共 ${base.coverage.totalCharacters.toLocaleString()} 字；本次提炼使用已核对条目。`
                    : `分析覆盖 ${base.coverage.inputCharacters.toLocaleString()} / ${base.coverage.totalCharacters.toLocaleString()} 字。`}
                {base.modelLabel ? `来源模型：${base.modelLabel}。` : ""}重新分析会保留这份条目。
            </p>
            {stale ? <Callout tone="warning">参考内容已修改。这份结果和历史版本仍可查看、编辑；请使用当前已核对的参考内容重新分析，再核对新结果。</Callout> : null}
            {base.inputRefs.length ? (
                <section className="novel-reference-form" aria-label="结构依据版本">
                    <h3>分析依据</h3>
                    <ul className="novel-reference-dependencies">
                        {base.inputRefs.map((ref) => {
                            const entry = entries.find((item) => item.id === ref.entryId);
                            return (
                                <li key={ref.entryId}>
                                    {entry?.title ?? "不可用条目"} · 使用 v{ref.revision}
                                    {entry && entry.revision !== ref.revision ? ` · 当前 v${entry.revision}` : ""}
                                </li>
                            );
                        })}
                    </ul>
                    <p className="novel-reference-note">覆盖来源序号：{sourceChapters.map((chapter) => chapter.number).join("、")}。这份分析使用的是当时的参考内容。参考内容修改后，需要重新分析。</p>
                </section>
            ) : null}
            {error ? (
                <Callout
                    tone="error"
                    role="alert"
                    action={
                        <Button
                            disabled={Boolean(busy)}
                            onClick={() =>
                                void run("reload", async () => {
                                    const confirmed = await modal.confirm({ title: "读取服务端版本？", content: "当前未保存的条目修改将被放弃。", okText: "读取版本", cancelText: "继续编辑" });
                                    if (!confirmed || !active()) return;
                                    const latest = await getNovelReferenceEntry(projectId, entryId);
                                    if (!active()) return;
                                    client.setQueryData(queryKey, latest);
                                    update(latest.entry);
                                })
                            }
                        >
                            核对服务端版本
                        </Button>
                    }
                >
                    {error}
                </Callout>
            ) : null}
            {base.error ? <Callout tone={base.status === "invalid" ? "warning" : "error"}>{base.error}</Callout> : null}
            {base.status === "generating" ? <Callout>正在生成分析结果，完成后可编辑核对。</Callout> : null}
            <label className="novel-field">
                <span>条目名称</span>
                <Input aria-label="参考条目名称" value={draft.title} disabled={!editable || Boolean(busy)} onChange={(event) => setDraft({ ...draft, title: event.target.value })} maxLength={200} />
            </label>
            {schema.fields.map((field) => (
                <label className="novel-field" key={field.key}>
                    <span>{field.label}</span>
                    <Input.TextArea
                        aria-label={`参考${field.label}`}
                        value={draft.fields[field.key] ?? ""}
                        disabled={!editable || Boolean(busy)}
                        onChange={(event) => setDraft({ ...draft, fields: { ...draft.fields, [field.key]: event.target.value } })}
                        autoSize={{ minRows: 3, maxRows: 12 }}
                    />
                </label>
            ))}
            <section className="novel-reference-evidence">
                <div className="novel-reference-heading">
                    <h3>依据与推断</h3>
                    <Button
                        icon={<Plus className="size-4" />}
                        disabled={!editable || Boolean(busy) || draft.evidence.length >= 12}
                        onClick={() => setDraft({ ...draft, evidence: [...draft.evidence, { chapterId: sourceChapters.length === 1 ? sourceChapters[0].id : undefined, quote: "", note: "" }] })}
                    >
                        添加依据
                    </Button>
                </div>
                {draft.evidence.length ? (
                    draft.evidence.map((item, index) => (
                        <div className="novel-reference-evidence-item" key={index}>
                            <div className="novel-reference-heading">
                                <span>{base.evidence[index]?.quote === item.quote && base.evidence[index]?.chapterId === item.chapterId ? matchLabels[base.evidence[index].match] : "保存后校验原文"}</span>
                                <Button
                                    type="text"
                                    icon={<Trash2 className="size-4" />}
                                    aria-label={`移除依据 ${index + 1}`}
                                    disabled={!editable || Boolean(busy)}
                                    onClick={() => setDraft({ ...draft, evidence: draft.evidence.filter((_, position) => position !== index) })}
                                />
                            </div>
                            <div className="novel-reference-actions">
                                <label className="novel-field">
                                    <span>依据来源</span>
                                    <Select
                                        aria-label={`依据来源章节 ${index + 1}`}
                                        value={item.chapterId}
                                        allowClear
                                        disabled={!editable || Boolean(busy)}
                                        placeholder="有引文时请选择来源章节"
                                        options={sourceChapters.map((chapter) => ({ value: chapter.id, label: chapterLabel(chapter.id) }))}
                                        onChange={(chapterId) => setDraft({ ...draft, evidence: draft.evidence.map((value, position) => (position === index ? { ...value, chapterId } : value)) })}
                                    />
                                </label>
                                <Button disabled={!item.chapterId} onClick={() => onOpenSource(item.chapterId)}>
                                    对照依据原文
                                </Button>
                            </div>
                            <label className="novel-field">
                                <span>原文片段</span>
                                <Input.TextArea
                                    aria-label={`依据原文 ${index + 1}`}
                                    value={item.quote}
                                    placeholder="推断性分析可留空"
                                    disabled={!editable || Boolean(busy)}
                                    onChange={(event) => setDraft({ ...draft, evidence: draft.evidence.map((value, position) => (position === index ? { ...value, quote: event.target.value } : value)) })}
                                    autoSize={{ minRows: 2, maxRows: 6 }}
                                />
                            </label>
                            <label className="novel-field">
                                <span>分析说明</span>
                                <Input.TextArea
                                    aria-label={`依据说明 ${index + 1}`}
                                    value={item.note}
                                    disabled={!editable || Boolean(busy)}
                                    onChange={(event) => setDraft({ ...draft, evidence: draft.evidence.map((value, position) => (position === index ? { ...value, note: event.target.value } : value)) })}
                                    autoSize={{ minRows: 2, maxRows: 5 }}
                                />
                            </label>
                        </div>
                    ))
                ) : (
                    <p className="novel-reference-note">暂无原文依据。没有引文的分析属于推断，核对时请与原文对照。</p>
                )}
            </section>
            <div className="novel-reference-actions">
                <Button icon={<Save className="size-4" />} disabled={!editable || Boolean(busy) || !dirty} loading={busy === "save"} onClick={() => void saveAction()}>
                    保存修改
                </Button>
                <Button
                    type="primary"
                    icon={<Check className="size-4" />}
                    disabled={!editable || stale || Boolean(busy) || (!dirty && base.reviewedRevision === base.revision)}
                    loading={busy === "review"}
                    onClick={() =>
                        void run("review", async () => {
                            const saved = await save();
                            if (!active()) return;
                            const reviewed = await reviewNovelReferenceEntry(projectId, entryId, { revision: saved.revision });
                            if (!active()) return;
                            update(reviewed);
                            message.success(schema.kind === "chapter" ? "章卡已核对" : "已核对，可在正文或大纲与设定中选择引用");
                        })
                    }
                >
                    保存并核对
                </Button>
            </div>
            {schema.kind === "chapter" ? <p className="novel-reference-note">核对后的章卡可用于结构分析或章节对位。写法和文风请使用对应条目。</p> : null}
            <AppDrawer title="条目修改历史" open={history} onClose={() => setHistory(false)} size="large">
                <div className="novel-reference-form">
                    {version ? (
                        <>
                            <Select aria-label="选择条目历史版本" value={version.id} onChange={setVersionId} options={workspace.versions.map((item) => ({ value: item.id, label: `版本 ${item.revision} · ${new Date(item.createdAt).toLocaleString()}` }))} />
                            <h3>{version.title}</h3>
                            <p className="novel-reference-note">
                                覆盖来源序号：
                                {chapters
                                    .filter((chapter) => version.chapterIds.includes(chapter.id))
                                    .map((chapter) => chapter.number)
                                    .join("、")}
                            </p>
                            {version.inputRefs.length ? (
                                <ul className="novel-reference-dependencies">
                                    {version.inputRefs.map((ref) => (
                                        <li key={ref.entryId}>
                                            {entries.find((entry) => entry.id === ref.entryId)?.title ?? "不可用依据"} · v{ref.revision}
                                        </li>
                                    ))}
                                </ul>
                            ) : null}
                            {schema.fields.map((field) => (
                                <section key={field.key}>
                                    <h4>{field.label}</h4>
                                    <p className="novel-reference-prose">{version.fields[field.key] || "未填写"}</p>
                                </section>
                            ))}
                            {version.evidence.map((item, index) => (
                                <section key={index}>
                                    <h4>{matchLabels[item.match]}</h4>
                                    {item.chapterId ? (
                                        <Button type="link" onClick={() => onOpenSource(item.chapterId)}>
                                            {chapterLabel(item.chapterId)}
                                        </Button>
                                    ) : null}
                                    <blockquote className="novel-reference-prose">{item.quote}</blockquote>
                                    <p className="novel-reference-prose">{item.note}</p>
                                </section>
                            ))}
                        </>
                    ) : (
                        <p className="novel-reference-note">保存修改后可在这里对照历史版本。</p>
                    )}
                </div>
            </AppDrawer>
        </section>
    );
}
