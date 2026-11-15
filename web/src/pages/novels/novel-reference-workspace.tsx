import { useEffect, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { App, Button, Checkbox, Collapse, InputNumber, Select } from "antd";
import { BookOpenText, Eye, Plus, RefreshCw, Sparkles, Square } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import { taskBillingLabel } from "@/lib/generation-task-billing";
import {
    analyzeNovelReferences,
    cancelNovelReferenceRun,
    getNovelReferenceBook,
    getNovelReferenceChapter,
    getNovelReferences,
    importNovelReferenceBook,
    previewNovelReferenceAnalysis,
    reprocessNovelReferenceRun,
    type AnalyzeNovelReferenceInput,
    type NovelProject,
    type NovelReferenceBookWorkspace,
    type NovelReferenceEntrySummary,
    type NovelReferenceKind,
    type NovelReferencePreview,
    type NovelReferenceSchema,
    type NovelReferenceStructureInput,
} from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { queryGenerationTask } from "@/services/api/task-center";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { NovelReferenceImport } from "./novel-reference-import";
import { NovelReferenceEntryEditor } from "./novel-reference-entry-editor";
import { NovelReferenceStatistics, NovelReferenceStructureInputs, NovelReferenceStructureResults, referenceStructureIssue } from "./novel-reference-structure";
import "./novel-reference.css";

const entryStatus = { generating: "分析中", ready: "待核对", invalid: "待补全", failed: "失败", cancelled: "已取消" };
const runStatus = { running: "分析中", succeeded: "所选范围已完成", partial: "部分完成", failed: "未完成", cancelled: "已取消" };
const taskStatus = { queued: "排队中", running: "执行中", succeeded: "已完成", failed: "失败", cancelled: "已取消" };

export function NovelReferenceWorkspace({ project }: { project: NovelProject }) {
    const userId = useUserStore((state) => state.user?.id);
    const [params, setParams] = useSearchParams();
    const client = useQueryClient();
    const [importOpen, setImportOpen] = useState(false);
    const [sourceOpen, setSourceOpen] = useState(false);
    const [sourceChapterId, setSourceChapterId] = useState<string>();
    const view = params.get("referenceView") === "structure" ? "structure" : params.get("referenceView") === "stats" ? "stats" : "chapter";
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const catalog = useQuery({ queryKey: ["novel-references", userId, project.id], queryFn: ({ signal }) => getNovelReferences(project.id, signal), enabled: Boolean(userId), retry: false });
    const bookId = params.get("source") ?? catalog.data?.books[0]?.id;
    const key = ["novel-reference-source", userId, project.id, bookId];
    const book = useQuery({
        queryKey: key,
        queryFn: ({ signal }) => getNovelReferenceBook(project.id, bookId!, signal),
        enabled: Boolean(userId && bookId),
        retry: false,
        refetchInterval: (query) => (query.state.data?.runs.some((run) => run.status === "running") ? 3000 : false),
    });
    const chapterId = params.get("referenceChapter") ?? book.data?.chapters[0]?.id;
    const chapter = book.data?.chapters.find((item) => item.id === chapterId);
    const sourceId = sourceChapterId ?? chapterId;
    const source = useQuery({
        queryKey: ["novel-reference-chapter", userId, project.id, bookId, sourceId],
        queryFn: ({ signal }) => getNovelReferenceChapter(project.id, bookId!, sourceId!, signal),
        enabled: Boolean(sourceOpen && userId && bookId && sourceId),
        retry: false,
    });
    const entries = book.data?.entries.filter((entry) => (view === "structure" ? !entry.chapterId : entry.chapterId === chapterId)) ?? [];
    const requestedEntryId = params.get("referenceEntry");
    const selected = requestedEntryId !== null ? entries.find((entry) => entry.id === requestedEntryId) : entries[0];
    const sourceUnavailable = requestedEntryId !== null && !selected;
    const schema = catalog.data?.schemas.find((item) => item.kind === selected?.kind);
    const choose = (field: "source" | "referenceChapter" | "referenceEntry" | "referenceView", value: string) =>
        setParams((current) => {
            const next = new URLSearchParams(current);
            next.set("view", "references");
            next.set(field, value);
            if (field === "source") next.delete("referenceChapter");
            if (field === "referenceChapter") next.set("referenceView", "chapter");
            if (field !== "referenceEntry") next.delete("referenceEntry");
            return next;
        });
    const chooseEntry = (entry: NovelReferenceEntrySummary) =>
        setParams((current) => {
            const next = new URLSearchParams(current);
            next.set("view", "references");
            next.set("referenceView", entry.chapterId ? "chapter" : "structure");
            next.set("referenceEntry", entry.id);
            if (entry.chapterId) next.set("referenceChapter", entry.chapterId);
            return next;
        });
    const openSource = (id?: string) => {
        setSourceChapterId(id ?? selected?.chapterIds[0] ?? chapterId);
        setSourceOpen(true);
    };
    if (!catalog.data) return catalog.isError ? <WorkspaceErrorState title="无法读取参考库" description={catalog.error.message} onRetry={() => void catalog.refetch()} /> : <WorkspaceLoadingState label="正在读取参考库" />;
    return (
        <div className="novel-reference-workspace">
            <aside className="novel-reference-sidebar" aria-label="参考作品目录">
                <div className="novel-reference-heading">
                    <h2>拆书参考</h2>
                    <Button icon={<Plus className="size-4" />} onClick={() => setImportOpen(true)}>
                        导入作品
                    </Button>
                </div>
                {catalog.data.books.length ? (
                    <label className="novel-field">
                        <span>参考作品</span>
                        <Select aria-label="查看参考作品" value={bookId} options={catalog.data.books.map((item) => ({ value: item.id, label: item.title }))} onChange={(id) => choose("source", id)} />
                    </label>
                ) : null}
                {book.data ? (
                    <>
                        <p className="novel-reference-note">
                            已导入 {book.data.book.chapterCount} 章 · 原文 v{book.data.book.revision}
                        </p>
                        {view === "chapter" ? (
                            <>
                                <label className="novel-field novel-reference-mobile">
                                    <span>来源章节</span>
                                    <Select aria-label="来源章节" value={chapterId} onChange={(id) => choose("referenceChapter", id)} options={book.data.chapters.map((item) => ({ value: item.id, label: `${item.number}. ${item.title}` }))} />
                                </label>
                                <nav className="novel-reference-chapters" aria-label="参考章节">
                                    {book.data.chapters.map((item) => {
                                        const own = book.data.entries.filter((entry) => entry.chapterId === item.id);
                                        const reviewed = own.filter((entry) => entry.status === "ready" && entry.reviewedRevision === entry.revision && !entry.stale);
                                        return (
                                            <button type="button" className="novel-chapter-item" key={item.id} aria-current={item.id === chapterId ? "page" : undefined} onClick={() => choose("referenceChapter", item.id)}>
                                                <span className="novel-chapter-number">来源序号 {item.number}</span>
                                                <span className="novel-chapter-title">{item.title}</span>
                                                <span className="novel-chapter-count">{own.some((entry) => entry.status === "generating") ? "分析中" : reviewed.length ? `${reviewed.length} 项已核对` : own.length ? "待处理" : "未分析"}</span>
                                            </button>
                                        );
                                    })}
                                </nav>
                            </>
                        ) : null}
                    </>
                ) : null}
            </aside>
            <main className="novel-reference-main" aria-label="参考分析与编辑">
                {!bookId ? (
                    <EmptyState
                        icon={BookOpenText}
                        title="建立自己的拆书参考库"
                        description="导入作品，检查章节切分，再选择范围分析。核对写法和文风后，可在正文或规划中引用。"
                        action={
                            <Button type="primary" onClick={() => setImportOpen(true)}>
                                导入参考作品
                            </Button>
                        }
                    />
                ) : !book.data ? (
                    book.isError ? (
                        <WorkspaceErrorState title="无法读取参考作品" description={book.error.message} onRetry={() => void book.refetch()} />
                    ) : (
                        <WorkspaceLoadingState label="正在读取参考作品" />
                    )
                ) : (
                    <>
                        <SegmentedControl
                            ariaLabel="拆书参考内容"
                            value={view}
                            onChange={(value) => choose("referenceView", value)}
                            options={[
                                { value: "chapter", label: "章节分析" },
                                { value: "structure", label: "结构分析" },
                                { value: "stats", label: "统计" },
                            ]}
                        />
                        {view === "stats" ? (
                            <NovelReferenceStatistics key={bookId} projectId={project.id} workspace={book.data} onSelect={chooseEntry} />
                        ) : (
                            <>
                                <ReferenceAnalysis key={`${userId}:${bookId}:${view}`} stage={view} project={project} workspace={book.data} schemas={catalog.data.schemas} />
                                {view === "structure" ? (
                                    <NovelReferenceStructureResults workspace={book.data} schemas={catalog.data.schemas} selectedId={selected?.id} onSelect={chooseEntry} />
                                ) : (
                                    <div className="novel-reference-heading">
                                        <h2>{chapter?.title ?? "选择来源章节"}</h2>
                                        <Button icon={<Eye className="size-4" />} disabled={!chapter} onClick={() => openSource(chapterId)}>
                                            查看原文
                                        </Button>
                                    </div>
                                )}
                                {view === "chapter" && entries.length ? (
                                    <label className="novel-field">
                                        <span>分析条目</span>
                                        <Select
                                            aria-label="选择参考分析条目"
                                            value={selected?.id}
                                            onChange={(id) => choose("referenceEntry", id)}
                                            options={entries.map((entry) => ({
                                                value: entry.id,
                                                label: `${catalog.data.schemas.find((item) => item.kind === entry.kind)?.label} · ${entry.stale ? "依据已变化" : entry.status === "ready" && entry.reviewedRevision === entry.revision ? "已核对" : entryStatus[entry.status]} · ${new Date(entry.createdAt).toLocaleString()}`,
                                            }))}
                                        />
                                    </label>
                                ) : null}
                                {sourceUnavailable ? (
                                    <EmptyState icon={BookOpenText} title="引用条目已不可用" description="该条目已删除或不在当前范围内，请重新选择分析条目。" />
                                ) : selected && schema ? (
                                    <NovelReferenceEntryEditor key={selected.id} projectId={project.id} entryId={selected.id} schema={schema} chapters={book.data.chapters} entries={book.data.entries} onOpenSource={openSource} />
                                ) : view === "chapter" ? (
                                    <EmptyState icon={BookOpenText} title="这一章还没有分析条目" description="在上方选择分析范围和类型。完成后可以对照原文、修改并核对。" />
                                ) : null}
                            </>
                        )}
                    </>
                )}
            </main>
            <NovelReferenceImport
                open={importOpen}
                onClose={() => setImportOpen(false)}
                onImport={async (input) => {
                    const imported = await importNovelReferenceBook(project.id, input);
                    if (!mounted.current || userId !== useUserStore.getState().user?.id) return;
                    await client.invalidateQueries({ queryKey: ["novel-references", userId, project.id] });
                    if (mounted.current) choose("source", imported.id);
                }}
            />
            <AppDrawer title="参考原文" open={sourceOpen} onClose={() => setSourceOpen(false)} size="large">
                <div className="novel-reference-form">
                    <Select
                        aria-label="对照原文章节"
                        value={sourceId}
                        onChange={setSourceChapterId}
                        options={book.data?.chapters.filter((item) => view !== "structure" || selected?.chapterIds.includes(item.id)).map((item) => ({ value: item.id, label: `${item.number}. ${item.title}` }))}
                    />
                    {source.data ? (
                        <>
                            <p className="novel-reference-note">
                                来源序号 {source.data.number} · v{source.data.revision} · {source.data.wordCount.toLocaleString()} 字
                            </p>
                            <div className="novel-reference-prose">{source.data.content}</div>
                        </>
                    ) : source.isError ? (
                        <WorkspaceErrorState compact title="原文读取失败" description={source.error.message} onRetry={() => void source.refetch()} />
                    ) : (
                        <WorkspaceLoadingState label="正在读取原文" />
                    )}
                </div>
            </AppDrawer>
        </div>
    );
}

function ReferenceAnalysis({ project, workspace, schemas, stage }: { project: NovelProject; workspace: NovelReferenceBookWorkspace; schemas: NovelReferenceSchema[]; stage: "chapter" | "structure" }) {
    const userId = useUserStore((state) => state.user?.id);
    const config = useEffectiveConfig();
    const { message } = App.useApp();
    const client = useQueryClient();
    const [chapterIds, setChapterIds] = useState<string[]>([]);
    const [kinds, setKinds] = useState<NovelReferenceKind[]>(["chapter", "method", "style"]);
    const [structure, setStructure] = useState<NovelReferenceStructureInput>({ kind: "unit", title: "", inputRefs: [] });
    const [mode, setMode] = useState<"missing" | "regenerate">("missing");
    const [chosenModel, setChosenModel] = useState<string>();
    const [budget, setBudget] = useState<number>();
    const [limit, setLimit] = useState<number>();
    const [preview, setPreview] = useState<NovelReferencePreview | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [submission, setSubmission] = useState<{ input: AnalyzeNovelReferenceInput; config: AiConfig } | null>(null);
    const [runId, setRunId] = useState<string>();
    const [costsOpen, setCostsOpen] = useState(false);
    const pending = useRef(false);
    const mounted = useRef(true);
    const options = selectableModelsByCapability(config, "text");
    const saved = project.settings.model;
    const hasSaved = Boolean(saved?.logicalModelId || saved?.channelId || saved?.modelKey);
    const restored = options.find((value) => (saved.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === saved.logicalModelId : saved.channelId === resolveModelChannel(config, value).id && saved.modelKey === modelOptionName(value)));
    const model = chosenModel === undefined ? (hasSaved ? (restored ?? "") : options.includes(config.textModel) ? config.textModel : (options[0] ?? "")) : options.includes(chosenModel) ? chosenModel : "";
    const modelOutputLimit = modelCapabilityConfigFor(config, model).text?.maxOutputTokens ?? 16384;
    const runs = workspace.runs.filter((run) => run.stage === stage);
    const selectedRun = runs.find((run) => run.id === runId) ?? runs[0];
    const structureIssue = stage === "structure" ? referenceStructureIssue(structure, workspace) : null;
    const invalidSelection = !model || (stage === "structure" ? Boolean(structureIssue) : !chapterIds.length || !kinds.length);
    const coveredChapters = new Set(structure.inputRefs.flatMap((ref) => workspace.entries.find((entry) => entry.id === ref.entryId)?.chapterIds ?? []));
    const taskQueries = useQueries({
        queries: (costsOpen ? (selectedRun?.taskIds ?? []) : []).map((id) => ({
            queryKey: ["novel-reference-task", userId, id],
            queryFn: ({ signal }: { signal: AbortSignal }) => queryGenerationTask(id, { signal }),
            enabled: Boolean(userId),
            retry: false,
            refetchInterval: selectedRun?.status === "running" ? 3000 : (false as const),
        })),
    });
    const active = () => mounted.current && userId === useUserStore.getState().user?.id;
    const fingerprint = JSON.stringify([
        stage,
        chapterIds,
        kinds,
        structure,
        workspace.entries.map((entry) => [entry.id, entry.revision, entry.reviewedRevision, entry.stale, entry.status, entry.chapterIds, entry.inputRefs]),
        mode,
        model,
        limit,
        project.settings,
        config,
    ]);
    const fingerprintRef = useRef(fingerprint);
    fingerprintRef.current = fingerprint;
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        setPreview(null);
    }, [fingerprint]);
    useEffect(() => {
        setBudget(undefined);
    }, [model]);
    const refresh = async () => {
        await Promise.all([
            client.invalidateQueries({ queryKey: ["novel-reference-source", userId, project.id, workspace.book.id] }),
            client.invalidateQueries({ queryKey: ["novel-reference-entry", userId, project.id] }),
            client.invalidateQueries({ queryKey: ["novel-references", userId, project.id] }),
        ]);
    };
    const run = async (action: string, fn: () => Promise<void>) => {
        if (pending.current) return;
        pending.current = true;
        setBusy(action);
        setError(null);
        try {
            await fn();
        } catch (cause) {
            if (active()) setError(cause instanceof Error ? cause.message : "操作失败，请重试。");
        } finally {
            pending.current = false;
            if (active()) setBusy(null);
        }
    };
    const input = (): AnalyzeNovelReferenceInput => {
        const logicalModelId = logicalModelIDForConfig({ ...config, model });
        return {
            requestId: crypto.randomUUID(),
            chapterIds: stage === "chapter" ? chapterIds : [],
            kinds: stage === "chapter" ? kinds : [],
            mode: stage === "chapter" ? mode : "regenerate",
            ...(stage === "structure" ? { structure: { ...structure, title: structure.title.trim() } } : {}),
            model: { ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, model).id, modelKey: modelOptionName(model) }), label: modelSelectionLabel(config, model) },
            maxOutputTokens: limit ?? 0,
            ...(budget !== undefined ? { budgetMicrocredits: budget } : {}),
        };
    };
    const generate = () =>
        run("analyze", async () => {
            if (!submission && invalidSelection) throw new Error(structureIssue ?? "请选择章节、分析类型和文本模型。");
            const request = submission ?? { input: input(), config: { ...config, model, textModel: model } };
            setSubmission(request);
            try {
                const result = await analyzeNovelReferences(project.id, workspace.book.id, request.input, request.config);
                if (!active()) return;
                setSubmission(null);
                setRunId(result.run.id);
                await refresh();
                void client.invalidateQueries({ queryKey: ["novel-workbench", userId, project.id] });
                void client.invalidateQueries({ queryKey: ["novels"] });
                message.success("分析任务已提交");
            } catch (cause) {
                const failureStatus = cause instanceof ApiError ? (cause.status && cause.status >= 400 ? cause.status : cause.code) : undefined;
                if (active() && failureStatus && failureStatus >= 400 && failureStatus < 500 && failureStatus !== 408 && (!(cause instanceof ApiError) || cause.code !== 408)) setSubmission(null);
                throw cause;
            }
        });
    const locked = Boolean(busy) || Boolean(submission);
    return (
        <section className="novel-reference-analysis" aria-label="分析参考作品">
            <h2>{stage === "chapter" ? "分析范围" : "从已核对条目提炼结构"}</h2>
            {error ? (
                <Callout tone="error" role="alert">
                    {error}
                </Callout>
            ) : null}
            {stage === "structure" ? (
                <NovelReferenceStructureInputs value={structure} onChange={setStructure} workspace={workspace} schemas={schemas} disabled={locked} />
            ) : (
                <>
                    <div className="novel-reference-grid">
                        <label className="novel-field">
                            <span>来源章节（每批最多 20 章）</span>
                            <Select
                                aria-label="分析章节范围"
                                mode="multiple"
                                maxCount={20}
                                disabled={locked}
                                value={chapterIds}
                                onChange={setChapterIds}
                                optionFilterProp="label"
                                options={workspace.chapters.map((chapter) => ({ value: chapter.id, label: `${chapter.number}. ${chapter.title}` }))}
                                placeholder="选择本次要分析的章节"
                            />
                        </label>
                        <label className="novel-field">
                            <span>处理方式</span>
                            <Select
                                aria-label="参考分析方式"
                                value={mode}
                                onChange={setMode}
                                disabled={locked}
                                options={[
                                    { value: "missing", label: "补做未完成类型" },
                                    { value: "regenerate", label: "重新分析，保留旧条目" },
                                ]}
                            />
                        </label>
                    </div>
                    <Checkbox.Group
                        aria-label="参考分析类型"
                        value={kinds}
                        disabled={locked}
                        options={schemas.filter((schema) => ["chapter", "method", "style"].includes(schema.kind)).map((schema) => ({ value: schema.kind, label: schema.label }))}
                        onChange={(values) => setKinds(values as NovelReferenceKind[])}
                    />
                </>
            )}
            <div className="novel-reference-grid">
                <label className="novel-field">
                    <span>文本模型</span>
                    <div inert={locked} aria-disabled={locked}>
                        <ModelPicker
                            config={config}
                            value={model}
                            capability="text"
                            fullWidth
                            onChange={(value) => {
                                if (!locked) setChosenModel(value);
                            }}
                        />
                    </div>
                </label>
                <label className="novel-field">
                    <span>每项任务输出上限（Token）</span>
                    <InputNumber aria-label="参考分析输出上限" value={limit ?? modelOutputLimit} min={64} max={modelOutputLimit} precision={0} disabled={locked} onChange={(value) => setLimit(value ?? undefined)} />
                </label>
            </div>
            {!model ? <Callout tone="warning">请在全局配置中提供可用文本模型，或重新选择作品模型。</Callout> : null}
            {preview?.budgetSupported || budget !== undefined ? (
                <label className="novel-field">
                    <span>本批总预算（积分，留空不额外限制）</span>
                    <InputNumber aria-label="参考分析总预算" value={budget === undefined ? null : budget / 1000000} min={0.000001} precision={6} disabled={locked} onChange={(value) => setBudget(value === null ? undefined : Math.round(value * 1000000))} />
                </label>
            ) : null}
            {preview ? (
                <Callout>
                    <p>
                        本批将执行 {preview.taskCount} 项任务，覆盖 {stage === "structure" ? coveredChapters.size : preview.chapters.length} 个来源章节。{stage === "chapter" ? `跳过 ${preview.skippedChapterIds.length} 个已完成章节。` : ""}
                        {preview.estimatedMicrocredits === null ? "当前渠道由供应商结算。" : `预计预授权 ${formatCredits(preview.estimatedMicrocredits, 6)} 积分。`}
                    </p>
                    <ul>
                        {preview.chapters.map((chapter) => (
                            <li key={chapter.chapterId}>
                                {chapter.number > 0 ? `${chapter.number}. ` : ""}
                                {chapter.title} · {chapter.kinds.map((kind) => schemas.find((schema) => schema.kind === kind)?.label).join("、")} · 输入 {chapter.inputCharacters.toLocaleString()} 字
                            </li>
                        ))}
                    </ul>
                </Callout>
            ) : (
                <p className="novel-reference-note">{stage === "chapter" ? "预览会检查实际执行范围和费用。逐章保存进度；没有抽样或截断原文。" : "先核对分析依据和覆盖范围，再预览费用。结构结果保留依据版本，可继续编辑和核对。"}</p>
            )}
            {submission ? <Callout tone="warning">提交结果尚未确认。重试使用同一请求标识，避免重复任务和扣费。</Callout> : null}
            <div className="novel-reference-actions">
                <Button
                    icon={<Eye className="size-4" />}
                    loading={busy === "preview"}
                    disabled={locked || invalidSelection}
                    onClick={() =>
                        void run("preview", async () => {
                            const before = fingerprintRef.current;
                            const result = await previewNovelReferenceAnalysis(project.id, workspace.book.id, input(), { ...config, model, textModel: model });
                            if (active() && before === fingerprintRef.current) setPreview(result);
                        })
                    }
                >
                    预览范围与费用
                </Button>
                <Button type="primary" icon={<Sparkles className="size-4" />} loading={busy === "analyze"} disabled={Boolean(busy) || (!submission && invalidSelection)} onClick={() => void generate()}>
                    {submission ? "重试本次提交" : "开始分析"}
                </Button>
            </div>
            {selectedRun ? (
                <div className="novel-reference-run">
                    <label className="novel-field">
                        <span>分析批次</span>
                        <Select aria-label="查看分析批次" value={selectedRun.id} onChange={setRunId} options={runs.map((item) => ({ value: item.id, label: `${new Date(item.createdAt).toLocaleString()} · ${runStatus[item.status]}` }))} />
                    </label>
                    <p role="status">
                        {runStatus[selectedRun.status]} · 完成 {selectedRun.completed} / {selectedRun.total} 项任务 · 覆盖 {selectedRun.chapterIds.length} 章 · 失败或待补全 {selectedRun.failed} · 取消 {selectedRun.cancelled}
                    </p>
                    <div className="novel-reference-actions">
                        {selectedRun.status === "running" ? (
                            <Button
                                icon={<Square className="size-4" />}
                                disabled={Boolean(busy)}
                                onClick={() =>
                                    void run("cancel", async () => {
                                        try {
                                            await cancelNovelReferenceRun(project.id, selectedRun.id);
                                        } finally {
                                            if (active()) await refresh();
                                        }
                                    })
                                }
                            >
                                停止本批分析
                            </Button>
                        ) : (
                            <Button
                                disabled={locked}
                                onClick={() => {
                                    if (stage === "structure") {
                                        const previous = workspace.entries.find((entry) => entry.runId === selectedRun.id && !entry.chapterId);
                                        if (!previous || previous.kind === "chapter" || previous.kind === "method" || previous.kind === "style") {
                                            setError("找不到这一批的结构依据，请重新选择分析范围。");
                                            return;
                                        }
                                        setStructure({ kind: previous.kind, title: previous.title, inputRefs: previous.inputRefs });
                                        setPreview(null);
                                        return;
                                    }
                                    setChapterIds(selectedRun.chapterIds);
                                    setKinds(selectedRun.kinds);
                                    setMode("missing");
                                }}
                            >
                                {stage === "chapter" ? "选择本批未完成范围" : "沿用本批依据"}
                            </Button>
                        )}
                        {selectedRun.failed > 0 ? (
                            <Button
                                icon={<RefreshCw className="size-4" />}
                                disabled={Boolean(busy)}
                                onClick={() =>
                                    void run("reprocess", async () => {
                                        await reprocessNovelReferenceRun(project.id, selectedRun.id);
                                        if (active()) await refresh();
                                    })
                                }
                            >
                                重试解析已有结果
                            </Button>
                        ) : null}
                    </div>
                    <Collapse
                        onChange={(keys) => setCostsOpen(keys.includes("costs"))}
                        items={[
                            {
                                key: "costs",
                                label: "任务费用与状态",
                                children: (
                                    <ul className="novel-reference-task-list">
                                        {taskQueries.map((query, index) => (
                                            <li key={selectedRun.taskIds[index]}>
                                                {query.data ? (
                                                    <>
                                                        任务 {index + 1} · {taskStatus[query.data.status]} · {query.data.billing ? taskBillingLabel(query.data.billing) : "供应商结算"}
                                                        {query.data.providerCancelStatus === "requested" ? " · 正在确认取消" : ""}
                                                    </>
                                                ) : query.isError ? (
                                                    <Button onClick={() => void query.refetch()}>任务 {index + 1} 读取失败，重试</Button>
                                                ) : (
                                                    "正在读取任务"
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                ),
                            },
                        ]}
                    />
                </div>
            ) : null}
        </section>
    );
}
