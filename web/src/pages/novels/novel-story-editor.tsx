import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "react-router";
import { App, Button, Collapse, Input, InputNumber, Select } from "antd";
import { BookOpenText, Check, Eye, History, Plus, RefreshCw, Save, Sparkles, Square, Trash2 } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import { taskBillingLabel } from "@/lib/generation-task-billing";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import {
    generateNovelStory,
    getNovelStoryAnalysis,
    previewNovelStory,
    reprocessNovelStoryAnalysis,
    reviewNovelStoryAnalysis,
    saveNovelStoryAnalysis,
    type GenerateNovelStoryInput,
    type NovelChapter,
    type NovelProject,
    type NovelStory,
    type NovelStoryAnalysis,
    type NovelStoryAnalysisSummary,
    type NovelStoryCategory,
    type NovelStoryEvidence,
    type NovelStoryItem,
    type NovelStoryWorkspace,
    type NovelWritingPreview,
    type SaveNovelStoryItem,
} from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { cancelGenerationTask, queryGenerationTask, waitForGenerationTask } from "@/services/api/task-center";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { AgentNovelChapterState } from "@/stores/use-global-agent-store";

type Props = {
    project: NovelProject;
    chapter: NovelChapter;
    analyses: NovelStoryAnalysisSummary[];
    categories: NovelStory["categories"];
    analysisId?: string;
    itemId?: string;
    sourceRequested?: boolean;
    onSelectAnalysis: (id: string) => void;
    onOpenChapter: () => void;
    onEditorStateChange?: (state: AgentNovelChapterState | undefined) => void;
};
const draftFor = (items: NovelStoryItem[]): SaveNovelStoryItem[] => items.map(({ id, category, title, content, basis, evidence }) => ({ id, category, title, content, basis, evidence: evidence.map(({ quote }) => ({ quote })) }));
const draftKey = (items: SaveNovelStoryItem[]) => JSON.stringify(items.map((item) => [item.id, item.category, item.title, item.content, item.basis, item.evidence.map((evidence) => evidence.quote)]));
const storyItemIssues = (item: SaveNovelStoryItem, categories: NovelStory["categories"]) => {
    const issues: Partial<Record<"category" | "basis" | "title" | "content" | "evidence", string>> = {};
    if (!categories.some((category) => category.id === item.category)) issues.category = `分类“${item.category || "空值"}”无效，请重新选择；事实或推断应填写在“性质”中。`;
    if (item.basis !== "fact" && item.basis !== "inference") issues.basis = `性质“${item.basis || "空值"}”无效，请选择正文事实或分析推断。`;
    if (!item.title.trim() || Array.from(item.title).length > 200) issues.title = "记录名称须为 1 至 200 字。";
    if (!item.content.trim() || Array.from(item.content).length > 4000) issues.content = "记录内容须为 1 至 4000 字。";
    if (item.evidence.length > 4) issues.evidence = "原文依据最多 4 条。";
    else if (item.evidence.some(({ quote }) => !quote.trim() || Array.from(quote).length > 2000)) issues.evidence = "每条引文须为 1 至 2000 字；没有依据的推断可移除空白引文。";
    return issues;
};
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : "操作失败，请重试。");
const taskLabels = { queued: "排队中", running: "提取中", succeeded: "任务已完成", failed: "任务失败", cancelled: "已取消" };
export const novelStoryStatus = (analysis: NovelStoryAnalysisSummary) =>
    analysis.status === "generating"
        ? "提取中"
        : analysis.stale
          ? "正文已变化"
          : analysis.status === "ready" && analysis.reviewedRevision === analysis.revision
            ? "已核对"
            : { ready: "待核对", invalid: "待补全", failed: "提取失败", cancelled: "已取消" }[analysis.status];

export function NovelStoryEditor({ project, chapter, analyses, categories, analysisId, itemId, sourceRequested, onSelectAnalysis, onOpenChapter, onEditorStateChange }: Props) {
    const { modal, message } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const client = useQueryClient();
    const config = useEffectiveConfig();
    const queryKey = ["novel-story-analysis", userId, project.id, analysisId];
    const query = useQuery({
        queryKey,
        queryFn: ({ signal }) => getNovelStoryAnalysis(project.id, analysisId!, signal),
        enabled: Boolean(userId && analysisId),
        retry: false,
        refetchInterval: (state) => (state.state.data?.analysis.status === "generating" || state.state.data?.analysis.providerCancelStatus === "requested" ? 3000 : false),
    });
    const [base, setBase] = useState<NovelStoryAnalysis | null>(null);
    const [draft, setDraft] = useState<SaveNovelStoryItem[]>([]);
    const [category, setCategory] = useState<NovelStoryCategory | "all" | "invalid">("all");
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [chosenModel, setChosenModel] = useState<string>();
    const [limit, setLimit] = useState<number>();
    const [budget, setBudget] = useState<number>();
    const [preview, setPreview] = useState<NovelWritingPreview | null>(null);
    const [submission, setSubmission] = useState<{ input: GenerateNovelStoryInput; config: AiConfig } | null>(null);
    const [sourceOpen, setSourceOpen] = useState(false);
    const [sourceEvidence, setSourceEvidence] = useState<NovelStoryEvidence>();
    const [historyOpen, setHistoryOpen] = useState(false);
    const [versionId, setVersionId] = useState<string>();
    const [locationWarning, setLocationWarning] = useState<string | null>(null);
    const targetRecord = useRef<HTMLElement | null>(null);
    const located = useRef<string | null>(null);
    const marked = useRef<HTMLElement | null>(null);
    const mounted = useRef(true);
    const pending = useRef(false);
    const pendingSave = useRef<Promise<NovelStoryAnalysis | null> | null>(null);
    const baseRef = useRef(base);
    baseRef.current = base;
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const bypass = useRef(false);
    const leaveDialog = useRef<{ destroy: () => void } | null>(null);
    const dirty = Boolean(base && draftKey(draft) !== draftKey(draftFor(base.items)));
    const current = base?.id === analysisId && base?.chapterId === chapter.id ? base : null;
    const sourceAvailable = query.data?.sourceAvailable !== false;
    const stale = Boolean(!sourceAvailable || current?.stale || analyses.find((item) => item.id === analysisId)?.stale || (query.data && query.data.sourceContent !== chapter.content));
    const editable = sourceAvailable && (current?.status === "ready" || current?.status === "invalid");
    const locked = Boolean(busy) || Boolean(submission);
    useLayoutEffect(() => {
        onEditorStateChange?.({ chapterId: chapter.id, revision: chapter.revision, dirty, saving: locked });
        return () => onEditorStateChange?.(undefined);
    }, [onEditorStateChange, chapter.id, chapter.revision, dirty, locked]);
    const active = () => mounted.current && useUserStore.getState().user?.id === userId;
    const options = selectableModelsByCapability(config, "text");
    const savedModel = project.settings.model;
    const hasSavedModel = Boolean(savedModel?.logicalModelId || savedModel?.channelId || savedModel?.modelKey);
    const restored = options.find((value) =>
        savedModel?.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === savedModel.logicalModelId : savedModel?.channelId === resolveModelChannel(config, value).id && savedModel?.modelKey === modelOptionName(value),
    );
    const model = chosenModel === undefined ? (hasSavedModel ? (restored ?? "") : options.includes(config.textModel) ? config.textModel : (options[0] ?? "")) : options.includes(chosenModel) ? chosenModel : "";
    const maxOutputTokens = Math.max(64, Math.min(1000000, modelCapabilityConfigFor(config, model).text?.maxOutputTokens ?? 16384));
    const outputLimit = limit === undefined ? maxOutputTokens : Math.max(64, Math.min(limit, maxOutputTokens));
    const bodyLength = Array.from(chapter.content).length;
    const bodyIssue = !chapter.content.trim() ? "本章还没有已保存正文，请先完成正文。" : bodyLength > 60000 ? "本章超过 60,000 字，请先拆分章节后提取。提取不会截断正文。" : null;
    const fingerprint = JSON.stringify([chapter.id, chapter.revision, chapter.content, model, limit, outputLimit, project.settings, config]);
    const fingerprintRef = useRef(fingerprint);
    fingerprintRef.current = fingerprint;
    const version = query.data?.versions.find((item) => item.id === versionId) ?? query.data?.versions[0];
    const task = useQuery({
        queryKey: ["novel-story-task", userId, current?.taskId],
        queryFn: ({ signal }) => queryGenerationTask(current!.taskId, { signal }),
        enabled: Boolean(userId && current?.taskId),
        retry: false,
        refetchInterval: (state) => (state.state.data?.status === "queued" || state.state.data?.status === "running" || state.state.data?.providerCancelStatus === "requested" ? 3000 : false),
    });

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            leaveDialog.current?.destroy();
        };
    }, []);
    useEffect(() => {
        setPreview(null);
    }, [fingerprint]);
    useEffect(() => {
        setBudget(undefined);
        setLimit(undefined);
    }, [model]);
    useEffect(() => {
        setLimit((value) => (value === undefined ? undefined : Math.max(64, Math.min(value, maxOutputTokens))));
    }, [maxOutputTokens]);
    useEffect(() => {
        const latest = query.data?.analysis;
        if (!latest || latest.id !== analysisId || latest.chapterId !== chapter.id) return;
        const previous = baseRef.current;
        if (!previous || previous.id !== latest.id || draftKey(draftRef.current) === draftKey(draftFor(previous.items))) {
            baseRef.current = latest;
            draftRef.current = draftFor(latest.items);
            setBase(latest);
            setDraft(draftRef.current);
            setError(null);
        } else if (latest.revision === previous.revision) {
            baseRef.current = latest;
            setBase(latest);
        } else setError("这份记录已在其他位置更新，当前输入已保留。请对照服务端版本后再保存。");
    }, [query.data, analysisId, chapter.id]);
    useEffect(() => {
        setHistoryOpen(false);
        setSourceOpen(false);
    }, [analysisId]);
    useEffect(() => {
        located.current = null;
        setLocationWarning(null);
    }, [project.id, chapter.id, analysisId, itemId, sourceRequested]);
    useEffect(() => {
        const workspace = query.data;
        if (!itemId || !current || !workspace || query.isFetching || query.isError) return;
        if (workspace.analysis.id !== analysisId || workspace.analysis.projectId !== project.id || workspace.analysis.chapterId !== chapter.id || workspace.analysis.revision !== current.revision) return;
        const locationKey = JSON.stringify([project.id, chapter.id, analysisId, itemId, sourceRequested]);
        if (located.current === locationKey) return;
        const item = draft.find((record) => record.id === itemId);
        const saved = workspace.analysis.items.find((record) => record.id === itemId);
        if (!item || !saved) {
            located.current = locationKey;
            setLocationWarning("目标故事记录已不存在，请返回情节总览刷新后重新选择。");
            return;
        }
        if (category !== "all" && category !== item.category) {
            setCategory(categories.find((entry) => entry.id === item.category)?.id ?? "all");
            return;
        }
        if (!targetRecord.current) return;
        located.current = locationKey;
        targetRecord.current.focus({ preventScroll: true });
        targetRecord.current.scrollIntoView?.({ block: "center" });
        if (sourceRequested) {
            if (workspace.sourceAvailable === false) {
                setLocationWarning("来源历史正文未包含，无法定位原文。");
                return;
            }
            const evidence = saved.evidence.find(
                (entry) =>
                    entry.match === "exact" &&
                    entry.quote.length > 0 &&
                    Number.isInteger(entry.from) &&
                    Number.isInteger(entry.to) &&
                    entry.from >= 0 &&
                    entry.to > entry.from &&
                    entry.to <= workspace.sourceContent.length &&
                    workspace.sourceContent.slice(entry.from, entry.to) === entry.quote,
            );
            if (evidence) {
                setSourceEvidence(evidence);
                setSourceOpen(true);
            } else setLocationWarning("这条记录没有可精确定位的原文依据，请在记录中核对引文。");
        }
    }, [project.id, chapter.id, analysisId, itemId, sourceRequested, current, draft, category, categories, query.data, query.isFetching, query.isError]);
    useEffect(() => {
        if (!submission) return;
        const recovered = analyses.find((item) => item.requestId === submission.input.requestId);
        if (recovered) setSubmission(null);
    }, [analyses, submission]);
    useEffect(() => {
        if (!current?.taskId || current.status !== "generating") return;
        const controller = new AbortController();
        void waitForGenerationTask(current.taskId, {
            signal: controller.signal,
            useTextEvents: true,
            onTaskUpdate: (value) => {
                if (!controller.signal.aborted) client.setQueryData(["novel-story-task", userId, current.taskId], value);
            },
        })
            .then(() => {
                if (!controller.signal.aborted) {
                    void client.invalidateQueries({ queryKey: ["novel-story-analysis", userId, project.id, current.id] });
                    void client.invalidateQueries({ queryKey: ["novel-story", userId, project.id] });
                }
            })
            .catch((cause) => {
                if (!controller.signal.aborted && active()) setError(errorText(cause));
            });
        return () => controller.abort();
    }, [current?.id, current?.taskId, current?.status, userId, project.id, client]);
    useEffect(() => {
        if (sourceOpen && sourceEvidence) marked.current?.scrollIntoView?.({ block: "center" });
    }, [sourceOpen, sourceEvidence]);

    const update = (analysis: NovelStoryAnalysis, reset = true) => {
        if (!active()) return;
        baseRef.current = analysis;
        setBase(analysis);
        if (reset) {
            draftRef.current = draftFor(analysis.items);
            setDraft(draftRef.current);
        }
        client.setQueryData<NovelStoryWorkspace>(["novel-story-analysis", userId, project.id, analysis.id], (value) => (value ? { ...value, analysis } : value));
        void client.invalidateQueries({ queryKey: ["novel-story", userId, project.id] });
        void client.invalidateQueries({ queryKey: ["novel-story-analysis", userId, project.id, analysis.id], refetchType: "none" });
    };
    const save = (): Promise<NovelStoryAnalysis | null> => {
        if (pendingSave.current) return pendingSave.current;
        const operation = Promise.resolve().then(async () => {
            try {
                const previous = baseRef.current;
                const submitted = draftRef.current;
                if (!previous || draftKey(submitted) === draftKey(draftFor(previous.items))) return previous;
                if (!sourceAvailable) throw new Error("来源历史正文未包含，记录仅供查看，请重新分析当前正文。");
                if (!submitted.length) throw new Error("请至少保留一条故事记录。");
                const invalidItem = submitted.findIndex((item) => Object.keys(storyItemIssues(item, categories)).length > 0);
                if (invalidItem >= 0) throw new Error(`请先修正第 ${invalidItem + 1} 条记录：${Object.values(storyItemIssues(submitted[invalidItem], categories)).join(" ")}`);
                const saved = await saveNovelStoryAnalysis(project.id, previous.id, { revision: previous.revision, items: submitted });
                update(saved, draftKey(draftRef.current) === draftKey(submitted));
                return saved;
            } catch (cause) {
                if (cause instanceof ApiError && cause.status === 409 && active()) void query.refetch();
                throw cause;
            } finally {
                pendingSave.current = null;
            }
        });
        pendingSave.current = operation;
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
            if (active()) setError(errorText(cause));
            if (cause instanceof ApiError && cause.status === 409 && active()) {
                void client.invalidateQueries({ queryKey: ["novel-workbench", userId, project.id] });
                void client.invalidateQueries({ queryKey: ["novel-story", userId, project.id] });
            }
        } finally {
            pending.current = false;
            if (active()) setBusy(null);
        }
    };
    const saveAction = () =>
        run("save", async () => {
            await save();
            if (active()) message.success("故事记录已保存，修改后需重新核对");
        });
    const saveActionRef = useRef(saveAction);
    saveActionRef.current = saveAction;
    const blocker = useBlocker(({ currentLocation, nextLocation }) => {
        if (bypass.current) {
            bypass.current = false;
            return false;
        }
        return (dirty || Boolean(busy) || Boolean(submission)) && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search);
    });
    const prompted = useRef(false);
    useEffect(() => {
        if (blocker.state !== "blocked" || prompted.current) return;
        if (pending.current || submission) {
            blocker.reset();
            message.info(submission ? "提取请求尚未确认，请先重试本次提交。" : "正在保存或提交，请完成后再切换。");
            return;
        }
        prompted.current = true;
        let saving = false;
        const dialog = modal.confirm({
            title: "保存故事记录后离开？",
            content: "当前记录有未保存的修改。",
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
                    if (active()) setError(errorText(cause));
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
    }, [blocker, message, modal, submission]);
    useEffect(() => {
        const unload = (event: BeforeUnloadEvent) => {
            if (dirty || busy || submission) {
                event.preventDefault();
                event.returnValue = "";
            }
        };
        const shortcut = (event: KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                if (editable && !submission) void saveActionRef.current();
            }
        };
        window.addEventListener("beforeunload", unload);
        window.addEventListener("keydown", shortcut);
        return () => {
            window.removeEventListener("beforeunload", unload);
            window.removeEventListener("keydown", shortcut);
        };
    }, [dirty, busy, submission, editable]);
    const input = (): GenerateNovelStoryInput => {
        const logicalModelId = logicalModelIDForConfig({ ...config, model });
        return {
            revision: chapter.revision,
            requestId: crypto.randomUUID(),
            model: { ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, model).id, modelKey: modelOptionName(model) }), label: modelSelectionLabel(config, model) },
            maxOutputTokens: limit === undefined ? 0 : outputLimit,
            ...(budget === undefined ? {} : { budgetMicrocredits: budget }),
        };
    };
    const generate = () =>
        run("generate", async () => {
            if (!submission) {
                if (!model || bodyIssue) throw new Error(bodyIssue ?? "请选择文本模型。");
                await save();
            }
            if (!active()) return;
            const request = submission ?? { input: input(), config: { ...config, model, textModel: model } };
            setSubmission(request);
            try {
                const result = await generateNovelStory(project.id, chapter.id, request.input, request.config);
                if (!active()) return;
                setSubmission(null);
                client.setQueryData(["novel-story-task", userId, result.task.id], result.task);
                await client.invalidateQueries({ queryKey: ["novel-story", userId, project.id] });
                if (!active()) return;
                bypass.current = true;
                onSelectAnalysis(result.analysis.id);
                message.success("故事记录提取已提交");
            } catch (cause) {
                const status = cause instanceof ApiError ? (cause.status && cause.status >= 400 ? cause.status : cause.code) : undefined;
                if (active() && status && status >= 400 && status < 500 && status !== 408 && (!(cause instanceof ApiError) || cause.code !== 408)) setSubmission(null);
                throw cause;
            }
        });
    const changeItem = (id: string, patch: Partial<SaveNovelStoryItem>) => setDraft((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    const openSource = (evidence?: NovelStoryEvidence) => {
        if (!sourceAvailable) return;
        setSourceEvidence(evidence);
        setSourceOpen(true);
    };
    const sourceContent = sourceAvailable ? (query.data?.sourceContent ?? chapter.content) : "";
    const highlight = sourceEvidence?.match === "exact" && sourceContent.slice(sourceEvidence.from, sourceEvidence.to) === sourceEvidence.quote ? sourceEvidence : null;
    const invalidItems = draft.filter((item) => Object.keys(storyItemIssues(item, categories)).length > 0);
    const draftCharacters = draft.reduce((total, item) => total + Array.from(item.title + item.content + item.evidence.map(({ quote }) => quote).join("")).length, 0);
    const draftIssue = draft.length > 80 ? "故事记录最多 80 条，请合并或移除重复条目。" : draftCharacters > 100000 ? "故事内容与引文合计超过 10 万字，请精简后保存。" : null;
    const reviewIssue = !draft.length || Boolean(draftIssue) || invalidItems.length > 0 || draft.some((item) => item.basis === "fact" && !item.evidence.some((evidence) => evidence.quote.trim()));

    return (
        <>
            <div className="novel-story-heading">
                <div>
                    <h2>
                        第 {chapter.number} 章 · {chapter.title || "未命名章节"}
                    </h2>
                    <p className="novel-story-note">
                        已保存正文 v{chapter.revision} · {chapter.wordCount.toLocaleString()} 字
                    </p>
                </div>
                <Button onClick={onOpenChapter}>编辑正文</Button>
            </div>
            {error ? (
                <Callout tone="error" role="alert">
                    {error}
                </Callout>
            ) : null}
            {locationWarning ? (
                <Callout tone="warning" role="status">
                    {locationWarning}
                </Callout>
            ) : null}
            {current && query.isError ? (
                <Callout
                    tone="error"
                    role="alert"
                    action={
                        <Button loading={query.isFetching} onClick={() => void query.refetch()}>
                            重新读取故事记录
                        </Button>
                    }
                >
                    故事记录更新失败，当前显示上次读取的内容。请重新读取后再定位记录或原文。
                </Callout>
            ) : null}
            <section className="novel-story-form novel-story-generation" aria-label="提取故事记录">
                <h3>提取本章记录</h3>
                <p className="novel-story-note">完整读取本章已保存正文，提取结果需人工核对。再次提取会新建记录，保留已有修改。</p>
                <div className="novel-story-grid">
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
                        <span>输出上限（Token，默认使用模型上限）</span>
                        <InputNumber aria-label="故事提取输出上限" value={outputLimit} min={64} max={maxOutputTokens} precision={0} disabled={locked} onChange={(value) => setLimit(value ?? undefined)} />
                    </label>
                </div>
                {bodyIssue ? <Callout tone="warning">{bodyIssue}</Callout> : null}
                {!model ? <Callout tone="warning">请选择可用的全局文本模型。手工修改已有记录无需调用模型。</Callout> : null}
                {preview?.budgetSupported || budget !== undefined ? (
                    <label className="novel-field">
                        <span>本次预算（积分，留空不额外限制）</span>
                        <InputNumber
                            aria-label="故事提取预算"
                            value={budget === undefined ? null : budget / 1000000}
                            min={0.000001}
                            precision={6}
                            disabled={locked}
                            onChange={(value) => setBudget(value === null ? undefined : Math.round(value * 1000000))}
                        />
                    </label>
                ) : null}
                {submission ? <Callout tone="warning">提交结果尚未确认，重试沿用原请求与正文版本，避免重复任务和扣费。</Callout> : null}
                <div className="novel-story-actions">
                    <Button
                        icon={<Eye className="size-4" />}
                        loading={busy === "preview"}
                        disabled={locked || !model || Boolean(bodyIssue)}
                        onClick={() =>
                            void run("preview", async () => {
                                const before = fingerprintRef.current;
                                const result = await previewNovelStory(project.id, chapter.id, input(), { ...config, model, textModel: model });
                                if (active() && before === fingerprintRef.current) setPreview(result);
                            })
                        }
                    >
                        预览范围与费用
                    </Button>
                    <Button
                        type="primary"
                        icon={<Sparkles className="size-4" />}
                        loading={busy === "generate"}
                        disabled={Boolean(busy) || (!submission && (!model || Boolean(bodyIssue) || analyses.some((item) => item.status === "generating")))}
                        onClick={() => void generate()}
                    >
                        {submission ? "重试本次提交" : "提取故事记录"}
                    </Button>
                </div>
                {preview ? (
                    <Collapse
                        items={[
                            {
                                key: "preview",
                                label: "本次提取范围与提示词",
                                children: (
                                    <div className="novel-story-form">
                                        <p>
                                            输入 {preview.inputCharacters.toLocaleString()} 字。{preview.estimatedMicrocredits === null ? "当前渠道由供应商结算。" : `预计预授权 ${formatCredits(preview.estimatedMicrocredits, 6)} 积分。`}
                                        </p>
                                        <Input.TextArea aria-label="故事提取提示词" readOnly value={preview.prompt} autoSize={{ minRows: 6, maxRows: 16 }} />
                                    </div>
                                ),
                            },
                        ]}
                    />
                ) : null}
            </section>
            {analyses.length ? (
                <label className="novel-field">
                    <span>提取记录</span>
                    <Select
                        aria-label="选择故事提取记录"
                        value={analysisId}
                        onChange={onSelectAnalysis}
                        options={analyses.map((item) => ({ value: item.id, label: `${new Date(item.createdAt).toLocaleString()} · 正文 v${item.sourceRevision} · ${novelStoryStatus(item)}` }))}
                    />
                </label>
            ) : null}
            {!analysisId ? (
                <EmptyState icon={BookOpenText} title="本章还没有故事记录" description="提取后可逐条修改、核对原文，并选择用于后续章节的已确认记录。" />
            ) : !current ? (
                query.data && query.data.analysis.chapterId !== chapter.id ? (
                    <WorkspaceErrorState
                        compact
                        title="这份记录不属于当前章节"
                        description="请重新选择本章的提取记录。"
                        actionLabel={analyses.length ? "查看本章记录" : "返回正文"}
                        onRetry={() => (analyses.length ? onSelectAnalysis(analyses[0].id) : onOpenChapter())}
                    />
                ) : query.isError ? (
                    <WorkspaceErrorState compact title="无法读取故事记录" description={query.error.message} onRetry={() => void query.refetch()} />
                ) : (
                    <WorkspaceLoadingState label="正在读取故事记录" />
                )
            ) : (
                <section className="novel-story-form" aria-label="故事记录编辑">
                    <div className="novel-story-heading">
                        <div>
                            <h3>本章记录</h3>
                            <p className="novel-story-note">
                                来源正文 v{current.sourceRevision} · 记录 v{current.revision} · {dirty ? "有未保存修改" : novelStoryStatus(current)}
                                {current.modelLabel ? ` · ${current.modelLabel}` : ""}
                            </p>
                        </div>
                        <div className="novel-story-actions">
                            <Button disabled={!sourceAvailable} onClick={() => openSource()}>
                                对照来源正文
                            </Button>
                            <Button
                                icon={<History className="size-4" />}
                                disabled={locked}
                                loading={busy === "history"}
                                onClick={() =>
                                    void run("history", async () => {
                                        const result = await query.refetch();
                                        if (result.isError) throw result.error;
                                        if (active()) setHistoryOpen(true);
                                    })
                                }
                            >
                                修改历史
                            </Button>
                        </div>
                    </div>
                    {!sourceAvailable ? (
                        <Callout>来源历史正文未包含，记录仅供查看，可重新分析当前正文。</Callout>
                    ) : stale ? (
                        <Callout tone="warning">正文已变化，这份记录不能再次核对或用于新生成。人工修改与历史仍会保留，请根据最新正文重新提取。</Callout>
                    ) : null}
                    {current.error && (current.status !== "invalid" || !current.items.length) ? <Callout tone={current.status === "invalid" ? "warning" : "error"}>{current.error}</Callout> : null}
                    {query.data && query.data.analysis.revision !== current.revision ? (
                        <Callout
                            tone="warning"
                            action={
                                <Button
                                    disabled={locked}
                                    onClick={() =>
                                        void run("reload", async () => {
                                            const confirmed = await modal.confirm({ title: "读取服务端记录？", content: "当前未保存修改将被放弃。", okText: "读取记录", cancelText: "继续编辑" });
                                            if (!confirmed || !active()) return;
                                            const latest = await getNovelStoryAnalysis(project.id, current.id);
                                            if (active()) {
                                                client.setQueryData(queryKey, latest);
                                                update(latest.analysis);
                                            }
                                        })
                                    }
                                >
                                    读取服务端版本
                                </Button>
                            }
                        >
                            服务端记录已有更新，保存时会校验版本。
                        </Callout>
                    ) : null}
                    {current.taskId ? (
                        <div className="novel-story-form">
                            <div className="novel-story-actions">
                                <p role="status">
                                    {task.data
                                        ? `${taskLabels[task.data.status]} · ${task.data.billing ? taskBillingLabel(task.data.billing) : "供应商结算"}${task.data.providerCancelStatus === "requested" ? " · 正在确认取消" : ""}`
                                        : task.isError
                                          ? "任务状态读取失败"
                                          : "正在读取任务状态"}
                                </p>
                                {task.isError ? <Button onClick={() => void task.refetch()}>重新读取任务</Button> : null}
                                {current.status === "generating" ? (
                                    <Button
                                        icon={<Square className="size-4" />}
                                        disabled={Boolean(busy)}
                                        onClick={() =>
                                            void run("cancel", async () => {
                                                try {
                                                    await cancelGenerationTask(current.taskId);
                                                } finally {
                                                    if (active()) {
                                                        await task.refetch();
                                                        await query.refetch();
                                                        await client.invalidateQueries({ queryKey: ["novel-story", userId, project.id] });
                                                    }
                                                }
                                            })
                                        }
                                    >
                                        停止本次提取
                                    </Button>
                                ) : null}
                                {current.status === "invalid" ? (
                                    <Button
                                        icon={<RefreshCw className="size-4" />}
                                        disabled={locked || dirty || !sourceAvailable}
                                        onClick={() =>
                                            void run("reprocess", async () => {
                                                const result = await reprocessNovelStoryAnalysis(project.id, current.id);
                                                update(result);
                                            })
                                        }
                                    >
                                        重试解析已有结果
                                    </Button>
                                ) : null}
                            </div>
                            {task.data?.error ? <Callout tone="error">{task.data.error}</Callout> : null}
                        </div>
                    ) : null}
                    <div className="novel-story-heading">
                        <label className="novel-field">
                            <span>记录分类</span>
                            <Select
                                aria-label="筛选故事记录分类"
                                value={category}
                                onChange={setCategory}
                                options={[
                                    { value: "all", label: `全部（${draft.length}）` },
                                    { value: "invalid", label: `待修正（${invalidItems.length}）` },
                                    ...categories.map((item) => ({ value: item.id, label: `${item.label}（${draft.filter((record) => record.category === item.id).length}）` })),
                                ]}
                            />
                        </label>
                        <Button
                            icon={<Plus className="size-4" />}
                            disabled={!editable || locked || draft.length >= 80}
                            onClick={() => setDraft([...draft, { id: crypto.randomUUID(), category: category === "all" || category === "invalid" ? "state" : category, title: "", content: "", basis: "inference", evidence: [] }])}
                        >
                            添加记录
                        </Button>
                    </div>
                    <p className="novel-story-note">事实需有原文依据；推断会单独标明。人物知情请写清“谁在此时知道什么”。保存不会改动正文或章节摘要。</p>
                    {invalidItems.length ? (
                        <Callout tone="warning" role="status">
                            已保留全部 {draft.length} 条记录，其中 {invalidItems.length} 条待修正。请按下方提示修改后保存，未修正记录不会用于后续创作。
                        </Callout>
                    ) : null}
                    {draftIssue ? (
                        <Callout tone="warning" role="status">
                            {draftIssue}
                        </Callout>
                    ) : null}
                    <div className="novel-story-records">
                        {draft
                            .filter((item) => category === "all" || (category === "invalid" ? Object.keys(storyItemIssues(item, categories)).length > 0 : item.category === category))
                            .map((item) => {
                                const saved = current.items.find((value) => value.id === item.id);
                                const issues = storyItemIssues(item, categories);
                                const issuesId = `story-issues-${item.id}`;
                                return (
                                    <section className="novel-story-record" key={item.id} aria-label={item.title || "新故事记录"} ref={item.id === itemId ? targetRecord : undefined} tabIndex={-1}>
                                        <div className="novel-story-heading">
                                            <span className="novel-story-note">{saved?.origin === "ai" && draftKey([item]) === draftKey(draftFor([saved])) ? "AI 提取" : "人工编辑"}</span>
                                            <Button
                                                type="text"
                                                icon={<Trash2 className="size-4" />}
                                                aria-label={`移除记录 ${item.title || "未命名"}`}
                                                disabled={!editable || locked}
                                                onClick={() => setDraft(draft.filter((value) => value.id !== item.id))}
                                            />
                                        </div>
                                        {Object.keys(issues).length ? (
                                            <Callout id={issuesId} tone="warning">
                                                {Object.values(issues).join(" ")}
                                            </Callout>
                                        ) : null}
                                        <div className="novel-story-grid">
                                            <label className="novel-field">
                                                <span>分类</span>
                                                <Select
                                                    aria-label={`记录分类 ${item.id}`}
                                                    value={item.category}
                                                    status={issues.category ? "error" : undefined}
                                                    aria-invalid={Boolean(issues.category)}
                                                    aria-describedby={issues.category ? issuesId : undefined}
                                                    options={[...(issues.category ? [{ value: item.category, label: `待修正：${item.category || "空值"}`, disabled: true }] : []), ...categories.map((value) => ({ value: value.id, label: value.label }))]}
                                                    disabled={!editable || locked}
                                                    onChange={(category) => changeItem(item.id, { category })}
                                                />
                                            </label>
                                            <label className="novel-field">
                                                <span>性质</span>
                                                <Select
                                                    aria-label={`记录性质 ${item.id}`}
                                                    value={item.basis}
                                                    status={issues.basis ? "error" : undefined}
                                                    aria-invalid={Boolean(issues.basis)}
                                                    aria-describedby={issues.basis ? issuesId : undefined}
                                                    options={[...(issues.basis ? [{ value: item.basis, label: `待修正：${item.basis || "空值"}`, disabled: true }] : []), { value: "fact", label: "正文事实" }, { value: "inference", label: "分析推断" }]}
                                                    disabled={!editable || locked}
                                                    onChange={(basis) => changeItem(item.id, { basis })}
                                                />
                                            </label>
                                        </div>
                                        <label className="novel-field">
                                            <span>记录名称</span>
                                            <Input
                                                aria-label={`记录名称 ${item.id}`}
                                                aria-invalid={Boolean(issues.title)}
                                                aria-describedby={issues.title ? issuesId : undefined}
                                                status={issues.title ? "error" : undefined}
                                                value={item.title}
                                                maxLength={200}
                                                disabled={!editable || locked}
                                                onChange={(event) => changeItem(item.id, { title: event.target.value })}
                                            />
                                        </label>
                                        <label className="novel-field">
                                            <span>记录内容</span>
                                            <Input.TextArea
                                                aria-label={`记录内容 ${item.id}`}
                                                aria-invalid={Boolean(issues.content)}
                                                aria-describedby={issues.content ? issuesId : undefined}
                                                status={issues.content ? "error" : undefined}
                                                value={item.content}
                                                maxLength={4000}
                                                autoSize={{ minRows: 3, maxRows: 10 }}
                                                disabled={!editable || locked}
                                                onChange={(event) => changeItem(item.id, { content: event.target.value })}
                                            />
                                        </label>
                                        <div className="novel-story-heading">
                                            <h4>原文依据</h4>
                                            <Button disabled={!editable || locked || item.evidence.length >= 4} onClick={() => changeItem(item.id, { evidence: [...item.evidence, { quote: "" }] })}>
                                                添加引文
                                            </Button>
                                        </div>
                                        {item.evidence.map((evidence, index) => {
                                            const checked = saved?.evidence.find((value) => value.quote === evidence.quote);
                                            return (
                                                <div className="novel-story-section" key={index}>
                                                    <div className="novel-story-actions">
                                                        <span className="novel-story-note">{!sourceAvailable ? "来源历史正文未包含" : checked ? (checked.match === "exact" ? "原文已匹配" : "原文未找到") : "保存后校验原文"}</span>
                                                        <Button disabled={!sourceAvailable || !checked || checked.match !== "exact"} onClick={() => openSource(checked)}>
                                                            定位原文
                                                        </Button>
                                                        <Button
                                                            type="text"
                                                            icon={<Trash2 className="size-4" />}
                                                            aria-label={`移除引文 ${item.id} ${index + 1}`}
                                                            disabled={!editable || locked}
                                                            onClick={() => changeItem(item.id, { evidence: item.evidence.filter((_, position) => position !== index) })}
                                                        />
                                                    </div>
                                                    <Input.TextArea
                                                        aria-label={`记录引文 ${item.id} ${index + 1}`}
                                                        aria-invalid={Boolean(issues.evidence)}
                                                        aria-describedby={issues.evidence ? issuesId : undefined}
                                                        status={issues.evidence ? "error" : undefined}
                                                        value={evidence.quote}
                                                        maxLength={2000}
                                                        autoSize={{ minRows: 2, maxRows: 6 }}
                                                        disabled={!editable || locked}
                                                        onChange={(event) => changeItem(item.id, { evidence: item.evidence.map((value, position) => (position === index ? { quote: event.target.value } : value)) })}
                                                    />
                                                </div>
                                            );
                                        })}
                                        {item.basis === "fact" && !item.evidence.some((evidence) => evidence.quote.trim()) ? <Callout tone="warning">正文事实需要至少一处可匹配的原文依据。</Callout> : null}
                                    </section>
                                );
                            })}
                    </div>
                    {!draft.length ? <p className="novel-story-note">{current.status === "generating" ? "提取完成后会显示记录。" : sourceAvailable ? "这份分析尚无记录，可以手工补充后核对。" : "这份分析没有故事记录。"}</p> : null}
                    <div className="novel-story-actions">
                        <Button icon={<Save className="size-4" />} disabled={!editable || locked || !dirty} loading={busy === "save"} onClick={() => void saveAction()}>
                            保存修改
                        </Button>
                        <Button
                            type="primary"
                            icon={<Check className="size-4" />}
                            disabled={!editable || locked || stale || reviewIssue || (!dirty && current.reviewedRevision === current.revision)}
                            loading={busy === "review"}
                            onClick={() =>
                                void run("review", async () => {
                                    if (!sourceAvailable) return;
                                    const saved = await save();
                                    if (!saved || !active()) return;
                                    const reviewed = await reviewNovelStoryAnalysis(project.id, saved.id, { revision: saved.revision });
                                    update(reviewed);
                                    if (active()) void client.invalidateQueries({ queryKey: ["novel-workflows", userId, project.id] });
                                    if (active()) message.success("故事记录已核对，可供后续章节选择引用");
                                })
                            }
                        >
                            保存并核对
                        </Button>
                    </div>
                </section>
            )}
            <AppDrawer title="来源正文" open={sourceOpen && sourceAvailable} onClose={() => setSourceOpen(false)} size="large">
                <div className="novel-story-form">
                    <p className="novel-story-note">
                        第 {chapter.number} 章 · 正文 v{current?.sourceRevision ?? chapter.revision}。{stale ? "这是提取时保存的正文，当前正文已有修改。" : ""}
                    </p>
                    <div className="novel-story-prose">
                        {highlight ? (
                            <>
                                {sourceContent.slice(0, highlight.from)}
                                <mark ref={marked}>{sourceContent.slice(highlight.from, highlight.to)}</mark>
                                {sourceContent.slice(highlight.to)}
                            </>
                        ) : (
                            sourceContent
                        )}
                    </div>
                </div>
            </AppDrawer>
            <AppDrawer title="故事记录修改历史" open={historyOpen} onClose={() => setHistoryOpen(false)} size="large">
                <div className="novel-story-form">
                    {version ? (
                        <>
                            <Select
                                aria-label="选择故事记录历史版本"
                                value={version.id}
                                onChange={setVersionId}
                                options={query.data?.versions.map((item) => ({ value: item.id, label: `记录 v${item.revision} · ${new Date(item.createdAt).toLocaleString()}` }))}
                            />
                            <p className="novel-story-note">
                                {version.reviewedRevision === version.revision ? "此版本已核对" : "此版本未核对"} · 来源正文 v{current?.sourceRevision}
                            </p>
                            {version.items.map((item) => (
                                <section key={item.id} className="novel-story-record">
                                    <h3>{item.title}</h3>
                                    <p className="novel-story-note">
                                        {categories.find((category) => category.id === item.category)?.label ?? `待修正分类：${item.category || "空值"}`} ·{" "}
                                        {item.basis === "fact" ? "正文事实" : item.basis === "inference" ? "分析推断" : `待修正性质：${item.basis || "空值"}`} · {item.origin === "ai" ? "AI 提取" : "人工编辑"}
                                    </p>
                                    <p className="novel-story-prose">{item.content}</p>
                                    {item.evidence.map((evidence, index) => (
                                        <div key={index}>
                                            <blockquote className="novel-story-prose">{evidence.quote}</blockquote>
                                            <Button disabled={evidence.match !== "exact"} onClick={() => openSource(evidence)}>
                                                定位历史依据
                                            </Button>
                                        </div>
                                    ))}
                                </section>
                            ))}
                        </>
                    ) : (
                        <p className="novel-story-note">保存修改后可在这里查看先前版本。</p>
                    )}
                </div>
            </AppDrawer>
        </>
    );
}
