import { useEffect, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Checkbox, Collapse, Input, InputNumber, Select } from "antd";
import { Eye, FileCheck2, LocateFixed, Pencil, RefreshCw, Save, Sparkles, Square } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import { taskBillingLabel } from "@/lib/generation-task-billing";
import {
    generateNovelAudit,
    getNovelAuditReport,
    getNovelAudits,
    getNovelPlanning,
    getNovelStoryAnalysis,
    previewNovelAudit,
    reprocessNovelAuditReport,
    saveNovelAuditIssue,
    type GenerateNovelAuditInput,
    type NovelAuditCheck,
    type NovelAuditCoverage,
    type NovelAuditEvidence,
    type NovelAuditIssue,
    type NovelAuditPlanSource,
    type NovelAuditPreview,
    type NovelAuditReport,
    type NovelAuditWorkspace,
    type NovelChapter,
    type NovelProject,
    type NovelPlanSchema,
    type NovelStoryRef,
} from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { cancelGenerationTask, queryGenerationTask, waitForGenerationTask } from "@/services/api/task-center";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { NovelStoryPicker, NovelStorySources } from "./novel-story-picker";
import "./novel-audit.css";

type Props = {
    project: NovelProject;
    chapter: NovelChapter;
    open: boolean;
    onClose: () => void;
    onAfterClose?: () => void;
    onLocate: (report: NovelAuditReport, evidence: NovelAuditEvidence, sourceContent: string) => void;
    onRevise: (report: NovelAuditReport, issue: NovelAuditIssue, sourceContent: string) => void;
    onPendingChange?: (pending: boolean) => void;
    initialReportId?: string;
    initialIssueId?: string;
    onReportChange?: (reportId: string) => void;
    disabled?: boolean;
};
const checkLabels: Record<NovelAuditCheck, string> = { outline: "大纲一致性", character: "人物一致性", knowledge: "人物知情", timeline: "时间线", foreshadow: "伏笔", repetition: "重复内容", style: "语言风格" };
const checkLabel = (check: string) => checkLabels[check as NovelAuditCheck] ?? check;
const reportLabels = { generating: "审校中", ready: "已完成", invalid: "结果待处理", failed: "审校失败", cancelled: "已取消" };
const issueLabels = { open: "待处理", addressed: "已处理", dismissed: "已忽略" };
const severityLabels = { high: "高", medium: "中", low: "低" };
const taskLabels = { queued: "排队中", running: "审校中", succeeded: "任务已完成", failed: "任务失败", cancelled: "已取消" };
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : "操作失败，请重试。");

function Coverage({ entries }: { entries: NovelAuditCoverage[] }) {
    return (
        <ul className="novel-audit-coverage">
            {entries.map((entry) => (
                <li key={entry.check}>
                    <strong>{checkLabel(entry.check)}</strong>
                    <span>{{ checked: "已检查", limited: "依据有限", not_checked: "未检查" }[entry.status]}</span>
                    {entry.reason ? <p className="novel-audit-note">{entry.reason}</p> : null}
                </li>
            ))}
        </ul>
    );
}

function PlanSources({ sources, schemas }: { sources: NovelAuditPlanSource[]; schemas: NovelPlanSchema[] }) {
    if (!sources.length) return null;
    return (
        <details className="novel-audit-section">
            <summary>本次规划依据 · {sources.length} 项</summary>
            <ul className="novel-audit-section">
                {sources.map((source) => (
                    <li key={source.nodeId}>
                        <details>
                            <summary>
                                {source.title} · 已确认 v{source.revision}
                            </summary>
                            <dl className="novel-audit-fields">
                                {Object.entries(source.draft.fields).map(([key, value]) => (
                                    <div key={key}>
                                        <dt>{schemas.find((schema) => schema.kind === source.kind)?.fields.find((field) => field.key === key)?.label ?? "规划内容"}</dt>
                                        <dd>{value}</dd>
                                    </div>
                                ))}
                            </dl>
                            {source.draft.instruction ? <p className="novel-audit-prose">{source.draft.instruction}</p> : null}
                        </details>
                    </li>
                ))}
            </ul>
        </details>
    );
}

function evidenceSource(report: NovelAuditReport, content: string, evidence: NovelAuditEvidence, schemas: NovelPlanSchema[] = []) {
    if (evidence.source === "candidate") return { title: `审校时的候选 v${report.sourceCandidateRevision}`, content: evidence.sourceId === report.sourceCandidateId ? content : "" };
    if (evidence.source === "current") return { title: `审校时的正文 v${report.sourceRevision}`, content };
    if (evidence.source === "planning") {
        const source = report.planSources.find((item) => item.nodeId === evidence.sourceId);
        const value = evidence.field === "title" ? source?.draft.title : evidence.field === "instruction" ? source?.draft.instruction : source?.draft.fields[evidence.field ?? ""];
        const fieldLabel = evidence.field === "title" ? "标题" : evidence.field === "instruction" ? "创作要求" : (schemas.find((schema) => schema.kind === source?.kind)?.fields.find((field) => field.key === evidence.field)?.label ?? "规划内容");
        return { title: `规划记录 · ${source?.title ?? "来源不可用"} · ${fieldLabel}`, content: value ?? "" };
    }
    const source = report.storySources.find((item) => item.analysisId === evidence.sourceId);
    const item = source?.items.find((item) => item.id === evidence.itemId);
    return { title: `故事账本 · 第 ${source?.chapterNumber ?? "?"} 章 · ${item?.title ?? "来源不可用"}`, content: item?.content ?? "" };
}
function exactEvidence(content: string, evidence: NovelAuditEvidence) {
    return evidence.match === "exact" && Boolean(evidence.quote) && evidence.from >= 0 && evidence.to > evidence.from && content.slice(evidence.from, evidence.to) === evidence.quote;
}

export function NovelAuditPanel({ project, chapter, open, onClose, onAfterClose, onLocate, onRevise, onPendingChange, initialReportId, initialIssueId, onReportChange, disabled }: Props) {
    const { message } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const client = useQueryClient();
    const config = useEffectiveConfig();
    const [selectedId, setSelectedId] = useState<string>();
    const [pendingReportId, setPendingReportId] = useState<string>();
    const [checks, setChecks] = useState<NovelAuditCheck[]>(["outline", "character", "knowledge", "timeline", "foreshadow", "repetition", "style"]);
    const [planNodeIds, setPlanNodeIds] = useState<string[]>([]);
    const [storyRefs, setStoryRefs] = useState<NovelStoryRef[]>([]);
    const [chosenModel, setChosenModel] = useState<string>();
    const [limit, setLimit] = useState<number>();
    const [budget, setBudget] = useState<number>();
    const [preview, setPreview] = useState<{ data: NovelAuditPreview; fingerprint: string } | null>(null);
    const [submission, setSubmission] = useState<{ projectId: string; chapterId: string; input: GenerateNovelAuditInput; config: AiConfig } | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [edit, setEdit] = useState<{ reportId: string; issueId: string; revision: number; status: NovelAuditIssue["status"]; note: string } | null>(null);
    const [source, setSource] = useState<{ title: string; content: string; evidence?: NovelAuditEvidence } | null>(null);
    const mounted = useRef(true);
    const pending = useRef(false);
    const marked = useRef<HTMLElement | null>(null);
    const sourceHeading = useRef<HTMLHeadingElement | null>(null);
    const issueHeading = useRef<HTMLHeadingElement | null>(null);
    const active = () => mounted.current && useUserStore.getState().user?.id === userId;
    const listKey = ["novel-audits", userId, project.id, chapter.id];
    const reports = useQuery({
        queryKey: listKey,
        queryFn: ({ signal }) => getNovelAudits(project.id, chapter.id, signal),
        enabled: Boolean(userId && open),
        retry: false,
        refetchInterval: (state) => (submission || state.state.data?.reports.some((item) => item.status === "generating" || item.providerCancelStatus === "requested") ? 3000 : false),
    });
    const reportId = pendingReportId ?? (onReportChange ? (initialReportId ?? reports.data?.reports[0]?.id) : (selectedId ?? initialReportId ?? reports.data?.reports[0]?.id));
    const reportKey = ["novel-audit-report", userId, project.id, reportId];
    const query = useQuery({
        queryKey: reportKey,
        queryFn: ({ signal }) => getNovelAuditReport(project.id, reportId!, signal),
        enabled: Boolean(userId && open && reportId),
        retry: false,
        refetchInterval: (state) => (state.state.data?.report.status === "generating" || state.state.data?.report.providerCancelStatus === "requested" ? 3000 : false),
    });
    const planning = useQuery({ queryKey: ["novel-planning", userId, project.id], queryFn: ({ signal }) => getNovelPlanning(project.id, signal), enabled: Boolean(userId && open), retry: false });
    const selectedStories = useQueries({
        queries: storyRefs.map((ref) => ({
            queryKey: ["novel-story-analysis", userId, project.id, ref.analysisId],
            queryFn: ({ signal }: { signal: AbortSignal }) => getNovelStoryAnalysis(project.id, ref.analysisId, signal),
            enabled: Boolean(userId && open),
            retry: false,
        })),
    });
    const current = query.data?.report.chapterId === chapter.id && query.data.report.id === reportId ? query.data.report : null;
    const sourceAvailable = query.data?.sourceAvailable !== false;
    const sourceContent = current && sourceAvailable ? query.data!.sourceContent : "";
    const stale = Boolean(
        current && (!sourceAvailable || current.stale || current.sourceChapterNumber !== chapter.number || (!current.sourceCandidateId && sourceContent !== chapter.content) || reports.data?.reports.find((item) => item.id === current.id)?.stale),
    );
    const task = useQuery({
        queryKey: ["novel-audit-task", userId, current?.taskId],
        queryFn: ({ signal }) => queryGenerationTask(current!.taskId, { signal }),
        enabled: Boolean(userId && open && current?.taskId),
        retry: false,
        refetchInterval: (state) => (state.state.data?.status === "queued" || state.state.data?.status === "running" || state.state.data?.providerCancelStatus === "requested" ? 3000 : false),
    });
    const options = selectableModelsByCapability(config, "text");
    const savedModel = project.settings.model;
    const hasSavedModel = Boolean(savedModel?.logicalModelId || savedModel?.channelId || savedModel?.modelKey);
    const restored = options.find((value) =>
        savedModel?.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === savedModel.logicalModelId : savedModel?.channelId === resolveModelChannel(config, value).id && savedModel?.modelKey === modelOptionName(value),
    );
    const model = chosenModel === undefined ? (hasSavedModel ? (restored ?? "") : options.includes(config.textModel) ? config.textModel : (options[0] ?? "")) : options.includes(chosenModel) ? chosenModel : "";
    const modelOutputLimit = modelCapabilityConfigFor(config, model).text?.maxOutputTokens ?? 16384;
    const eligiblePlans = (planning.data?.nodes ?? []).filter((node) => node.confirmed && node.confirmedRevision === node.revision && !node.issues.length);
    const invalidPlans = planNodeIds.some((id) => !eligiblePlans.some((node) => node.id === id));
    const invalidStories = selectedStories.some((query, index) => {
        const item = query.data?.analysis;
        return !item || item.revision !== storyRefs[index].revision || item.reviewedRevision !== item.revision || item.status !== "ready" || item.stale || item.chapterNumber >= chapter.number || item.chapterId === chapter.id;
    });
    const bodyIssue = !chapter.content.trim() ? "本章还没有已保存正文，请先完成正文。" : Array.from(chapter.content).length > 60000 ? "本章超过 60,000 字，请先拆分章节。审校不会截断正文。" : null;
    const fingerprint = JSON.stringify([
        project.id,
        chapter.id,
        chapter.revision,
        chapter.number,
        chapter.content,
        checks,
        planNodeIds,
        planning.data?.nodes,
        storyRefs,
        selectedStories.map((item) => item.data?.analysis),
        model,
        limit,
        project.settings,
        config,
    ]);
    const fingerprintRef = useRef(fingerprint);
    fingerprintRef.current = fingerprint;
    const validPreview = preview?.fingerprint === fingerprint ? preview.data : null;
    const locked = Boolean(busy || submission || edit);
    useEffect(() => {
        if (!sourceAvailable) setSource(null);
    }, [sourceAvailable]);
    const generationBlocked = Boolean(disabled || locked || !model || bodyIssue || !checks.length || invalidPlans || invalidStories);
    const navigationBlocked = Boolean(busy || submission || edit);
    const targetIssue = initialIssueId && current && current.id === initialReportId ? current.issues.find((issue) => issue.id === initialIssueId) : undefined;
    const pendingCallback = useRef(onPendingChange);
    pendingCallback.current = onPendingChange;

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            pendingCallback.current?.(false);
        };
    }, []);
    useEffect(() => {
        onPendingChange?.(navigationBlocked);
    }, [navigationBlocked, onPendingChange]);
    useEffect(() => {
        if (!open || navigationBlocked || !pendingReportId) return;
        if (onReportChange) onReportChange(pendingReportId);
        else setSelectedId(pendingReportId);
        setPendingReportId(undefined);
    }, [open, navigationBlocked, pendingReportId, onReportChange]);
    const focusIssue = () => {
        if (targetIssue) {
            issueHeading.current?.focus({ preventScroll: true });
            issueHeading.current?.scrollIntoView?.({ block: "center" });
        }
    };
    useEffect(() => {
        if (open) focusIssue();
    }, [open, current?.id, targetIssue?.id]);
    useEffect(() => {
        setPreview(null);
    }, [fingerprint]);
    useEffect(() => {
        setBudget(undefined);
    }, [model]);
    useEffect(() => {
        if (!open) return;
        setSelectedId(initialReportId);
        setSource(null);
    }, [initialReportId, chapter.id, open]);
    useEffect(() => {
        setPlanNodeIds([]);
        setStoryRefs([]);
        setPendingReportId(undefined);
        setSelectedId(initialReportId);
        setSource(null);
    }, [chapter.id, project.id]);
    useEffect(() => {
        if (!submission || submission.chapterId !== chapter.id || submission.projectId !== project.id) return;
        const recovered = reports.data?.reports.find((item) => item.requestId === submission.input.requestId);
        if (recovered) {
            setSubmission(null);
            setPendingReportId(recovered.id);
        }
    }, [reports.data, submission, chapter.id, project.id]);
    useEffect(() => {
        if (!open || !current?.taskId || current.status !== "generating") return;
        const controller = new AbortController();
        void waitForGenerationTask(current.taskId, {
            signal: controller.signal,
            useTextEvents: true,
            onTaskUpdate: (value) => {
                if (!controller.signal.aborted) client.setQueryData(["novel-audit-task", userId, current.taskId], value);
            },
        })
            .then(() => {
                if (!controller.signal.aborted) {
                    void client.invalidateQueries({ queryKey: ["novel-audit-report", userId, project.id, current.id] });
                    void client.invalidateQueries({ queryKey: ["novel-audits", userId, project.id, chapter.id] });
                    void client.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
                }
            })
            .catch((cause) => {
                if (!controller.signal.aborted && active()) setError(errorText(cause));
            });
        return () => controller.abort();
    }, [open, current?.id, current?.taskId, current?.status, userId, project.id, chapter.id, client]);
    useEffect(() => {
        if (source) {
            sourceHeading.current?.focus({ preventScroll: true });
            (marked.current ?? sourceHeading.current)?.scrollIntoView?.({ block: "center" });
        }
    }, [source]);

    const refresh = () => {
        void client.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
        void client.invalidateQueries({ queryKey: ["novel-audits", userId, project.id] });
        void client.invalidateQueries({ queryKey: ["novel-audit-report", userId, project.id] });
        void client.invalidateQueries({ queryKey: ["novel-workbench", userId, project.id] });
        void client.invalidateQueries({ queryKey: ["novel-planning", userId, project.id] });
        void client.invalidateQueries({ queryKey: ["novel-story", userId, project.id] });
        void client.invalidateQueries({ queryKey: ["novel-story-analysis", userId, project.id] });
    };
    const run = async (action: string, operation: () => Promise<void>) => {
        if (pending.current) return;
        pending.current = true;
        onPendingChange?.(true);
        setBusy(action);
        setError(null);
        try {
            await operation();
            if (active() && action !== "preview") void client.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
        } catch (cause) {
            if (active()) {
                setError(errorText(cause));
                if (cause instanceof ApiError && (cause.status === 409 || cause.reason === "novel_audit_conflict")) {
                    setPreview(null);
                    refresh();
                }
            }
        } finally {
            pending.current = false;
            if (active()) setBusy(null);
        }
    };
    const input = (): GenerateNovelAuditInput => {
        const logicalModelId = logicalModelIDForConfig({ ...config, model });
        return {
            revision: chapter.revision,
            requestId: crypto.randomUUID(),
            sourcesHash: validPreview?.sourcesHash ?? "",
            checks: [...checks],
            planNodeIds: [...planNodeIds],
            storyRefs: storyRefs.map((item) => ({ ...item })),
            model: { ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, model).id, modelKey: modelOptionName(model) }), label: modelSelectionLabel(config, model) },
            maxOutputTokens: limit ?? 0,
            budgetMicrocredits: budget,
        };
    };
    const generate = () =>
        run("generate", async () => {
            if (!submission && (generationBlocked || !validPreview)) return;
            const request = submission ?? { projectId: project.id, chapterId: chapter.id, input: input(), config: structuredClone({ ...config, model, textModel: model }) };
            setSubmission(request);
            try {
                const result = await generateNovelAudit(request.projectId, request.chapterId, request.input, request.config);
                if (!active()) return;
                setSubmission(null);
                setPendingReportId(result.report.id);
                setSource(null);
                client.setQueryData(["novel-audit-task", userId, result.task.id], result.task);
                await client.invalidateQueries({ queryKey: ["novel-audits", userId, request.projectId, request.chapterId] });
                if (active()) message.success("章节审校已提交");
            } catch (cause) {
                const status = cause instanceof ApiError ? (cause.status && cause.status >= 400 ? cause.status : cause.code) : undefined;
                if (active() && status && status >= 400 && status < 500 && status !== 408 && (!(cause instanceof ApiError) || cause.code !== 408)) setSubmission(null);
                throw cause;
            }
        });
    const updateReport = (report: NovelAuditReport) => {
        client.setQueryData<NovelAuditWorkspace>(["novel-audit-report", userId, project.id, report.id], (value) => (value ? { ...value, report } : value));
        void client.invalidateQueries({ queryKey: listKey });
        void client.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
    };
    const close = () => {
        if (pending.current || navigationBlocked) {
            message.info(submission ? "审校请求尚未确认，请先重试本次提交。" : edit ? "请先保存或取消当前处理标记。" : "正在提交，请稍后关闭。");
            return;
        }
        onClose();
    };
    const highlight = source?.evidence && exactEvidence(source.content, source.evidence) ? source.evidence : null;

    return (
        <AppDrawer
            title="章节审校"
            open={open}
            onClose={close}
            afterOpenChange={(visible) => {
                if (!visible) onAfterClose?.();
                else focusIssue();
            }}
            size={680}
            destroyOnHidden={false}
        >
            <div className="novel-audit-panel">
                <div>
                    <h2>
                        第 {chapter.number} 章 · {chapter.title || "未命名章节"}
                    </h2>
                    <p className="novel-audit-note">基于已保存正文 v{chapter.revision}，报告独立保存，修改正文后可重新审校。</p>
                </div>
                {error ? (
                    <Callout tone="error" role="alert">
                        {error}
                    </Callout>
                ) : null}
                {disabled ? <Callout tone="warning">正文正在编辑、保存或执行操作。完成后可审校、定位正文与局部修订。</Callout> : null}
                <Collapse
                    defaultActiveKey={["new"]}
                    items={[
                        {
                            key: "new",
                            label: "新建审校",
                            children: (
                                <div className="novel-audit-section">
                                    <fieldset className="novel-audit-section">
                                        <legend>检查项目</legend>
                                        <Checkbox.Group
                                            className="novel-audit-checks"
                                            options={Object.entries(checkLabels).map(([value, label]) => ({ value, label }))}
                                            value={checks}
                                            disabled={locked || disabled}
                                            onChange={(value) => setChecks(value as NovelAuditCheck[])}
                                        />
                                    </fieldset>
                                    <label className="novel-field">
                                        <span>已确认规划</span>
                                        <Select
                                            aria-label="审校规划依据"
                                            mode="multiple"
                                            maxCount={20}
                                            value={planNodeIds}
                                            loading={planning.isFetching}
                                            disabled={locked || disabled || planning.isPending || planning.isError}
                                            optionFilterProp="label"
                                            placeholder="选择大纲、人物或世界设定"
                                            options={(planning.data?.nodes ?? [])
                                                .filter((node) => eligiblePlans.includes(node) || planNodeIds.includes(node.id))
                                                .map((node) => ({
                                                    value: node.id,
                                                    label: `${planning.data?.schemas.find((schema) => schema.kind === node.kind)?.label ?? node.kind} · ${node.draft.title} · v${node.revision}`,
                                                    disabled: !eligiblePlans.includes(node),
                                                }))}
                                            onChange={setPlanNodeIds}
                                        />
                                    </label>
                                    {planning.isError ? (
                                        <Callout tone="error" action={<Button onClick={() => void planning.refetch()}>重新读取规划</Button>}>
                                            {planning.error.message}
                                        </Callout>
                                    ) : null}
                                    {invalidPlans ? <Callout tone="warning">所选规划已有变化，请重新确认规划或移除选择。</Callout> : null}
                                    <NovelStoryPicker projectId={project.id} chapter={chapter} value={storyRefs} onChange={setStoryRefs} disabled={locked || disabled} />
                                    <div className="novel-audit-grid">
                                        <label className="novel-field">
                                            <span>文本模型</span>
                                            <div inert={locked || disabled} aria-disabled={locked || disabled}>
                                                <ModelPicker
                                                    config={config}
                                                    value={model}
                                                    capability="text"
                                                    fullWidth
                                                    onChange={(value) => {
                                                        if (!locked && !disabled) setChosenModel(value);
                                                    }}
                                                />
                                            </div>
                                        </label>
                                        <label className="novel-field">
                                            <span>输出上限（Token）</span>
                                            <InputNumber aria-label="审校输出上限" value={limit ?? modelOutputLimit} min={64} max={modelOutputLimit} precision={0} disabled={locked || disabled} onChange={(value) => setLimit(value ?? undefined)} />
                                        </label>
                                    </div>
                                    {!model ? <Callout tone="warning">请选择可用的全局文本模型。历史报告仍可查看。</Callout> : null}
                                    {bodyIssue ? <Callout tone="warning">{bodyIssue}</Callout> : null}
                                    {validPreview?.budgetSupported || budget !== undefined ? (
                                        <label className="novel-field">
                                            <span>本次预算（积分，留空不额外限制）</span>
                                            <InputNumber
                                                aria-label="审校预算"
                                                value={budget === undefined ? null : budget / 1000000}
                                                min={0.000001}
                                                precision={6}
                                                disabled={locked || disabled}
                                                onChange={(value) => setBudget(value === null ? undefined : Math.round(value * 1000000))}
                                            />
                                        </label>
                                    ) : null}
                                    {submission ? <Callout tone="warning">提交结果尚未确认。重试沿用原请求、输入与模型，避免重复任务和扣费。</Callout> : null}
                                    <div className="novel-audit-actions">
                                        <Button
                                            icon={<Eye className="size-4" />}
                                            disabled={generationBlocked}
                                            loading={busy === "preview"}
                                            onClick={() =>
                                                void run("preview", async () => {
                                                    const before = fingerprintRef.current;
                                                    const result = await previewNovelAudit(project.id, chapter.id, input(), { ...config, model, textModel: model });
                                                    if (active() && before === fingerprintRef.current) setPreview({ data: result, fingerprint: before });
                                                })
                                            }
                                        >
                                            预览范围与费用
                                        </Button>
                                        <Button
                                            type="primary"
                                            icon={<Sparkles className="size-4" />}
                                            loading={busy === "generate"}
                                            disabled={Boolean(busy || edit) || (!submission && (generationBlocked || !validPreview || reports.data?.reports.some((item) => item.status === "generating")))}
                                            onClick={() => void generate()}
                                        >
                                            {submission ? "重试本次提交" : "开始审校"}
                                        </Button>
                                    </div>
                                    {validPreview ? (
                                        <div className="novel-audit-section">
                                            <p>
                                                输入 {validPreview.inputCharacters.toLocaleString()} 字。{validPreview.estimatedMicrocredits === null ? "当前渠道由供应商结算。" : `预计预授权 ${formatCredits(validPreview.estimatedMicrocredits, 6)} 积分。`}
                                            </p>
                                            <Coverage entries={validPreview.coverage} />
                                            <PlanSources sources={validPreview.planSources} schemas={planning.data?.schemas ?? []} />
                                            <NovelStorySources sources={validPreview.storySources} />
                                            <details>
                                                <summary>查看完整审校输入</summary>
                                                <Input.TextArea aria-label="审校提示词" readOnly value={validPreview.prompt} autoSize={{ minRows: 6, maxRows: 16 }} />
                                            </details>
                                        </div>
                                    ) : (
                                        <p className="novel-audit-note">先预览实际输入、检查覆盖范围与费用，再开始审校。</p>
                                    )}
                                </div>
                            ),
                        },
                    ]}
                />
                <section className="novel-audit-section" aria-label="审校历史">
                    <h3>审校报告</h3>
                    {reports.isError ? (
                        <Callout tone="error" action={<Button onClick={() => void reports.refetch()}>重新读取报告</Button>}>
                            {reports.error.message}
                        </Callout>
                    ) : null}
                    {reports.isPending ? <WorkspaceLoadingState label="正在读取审校报告" /> : null}
                    {reports.data?.reports.length ? (
                        <label className="novel-field">
                            <span>历史报告</span>
                            <Select
                                aria-label="选择审校报告"
                                value={reportId}
                                disabled={locked}
                                onChange={(value) => {
                                    setSelectedId(value);
                                    onReportChange?.(value);
                                    setSource(null);
                                    setError(null);
                                }}
                                options={reports.data.reports.map((item) => ({
                                    value: item.id,
                                    label: `${new Date(item.createdAt).toLocaleString()} · ${item.sourceCandidateId ? `候选 v${item.sourceCandidateRevision}` : `正文 v${item.sourceRevision}`} · ${reportLabels[item.status]}${item.stale ? " · 依据已变化" : ""} · ${item.issueCount} 项`,
                                }))}
                            />
                        </label>
                    ) : !reports.isPending && !reports.isError ? (
                        <EmptyState icon={FileCheck2} title="本章还没有审校报告" description="选择检查项目并预览输入，审校后可逐项核对依据与修订建议。" />
                    ) : null}
                    {reportId && !current ? (
                        query.isError ? (
                            <WorkspaceErrorState title="报告读取失败" description={query.error.message} onRetry={() => void query.refetch()} />
                        ) : query.data ? (
                            <Callout tone="error">这份报告不属于当前章节，请从历史报告中重新选择。</Callout>
                        ) : (
                            <WorkspaceLoadingState label="正在读取报告内容" />
                        )
                    ) : null}
                    {current ? (
                        <>
                            {initialIssueId && current.id === initialReportId && !targetIssue ? <Callout tone="warning">指定的审校问题不存在或已在重新解析时变化，请核对当前报告的问题列表。</Callout> : null}
                            <div className="novel-audit-actions">
                                <strong>
                                    {reportLabels[current.status]} · {current.issues.length} 项问题
                                </strong>
                                <span className="novel-audit-note">
                                    {current.modelLabel} · 报告 v{current.revision}
                                </span>
                                <Button
                                    icon={<Eye className="size-4" />}
                                    disabled={!sourceAvailable}
                                    onClick={() => {
                                        if (sourceAvailable) setSource({ title: current.sourceCandidateId ? `审校时的候选 v${current.sourceCandidateRevision}` : `审校时的正文 v${current.sourceRevision}`, content: sourceContent });
                                    }}
                                >
                                    {current.sourceCandidateId ? "查看来源候选" : "查看来源正文"}
                                </Button>
                            </div>
                            {current.sourceCandidateId ? <Callout>此报告审校的是候选正文。可定位到候选中手工修改，修改后需重新审校再采用。</Callout> : null}
                            {!sourceAvailable ? (
                                <Callout>来源历史正文未包含，记录仅供查看，可重新分析当前正文。</Callout>
                            ) : stale ? (
                                <Callout tone="warning">
                                    依据已变化，保留此报告供核对；定位和修订需重新审校。
                                    {current.staleReasons.length ? (
                                        <ul>
                                            {current.staleReasons.map((reason) => (
                                                <li key={reason}>{reason}</li>
                                            ))}
                                        </ul>
                                    ) : null}
                                </Callout>
                            ) : null}
                            {current.error ? <Callout tone={current.status === "invalid" ? "warning" : "error"}>{current.error}</Callout> : null}
                            {current.taskId ? (
                                <div className="novel-audit-actions">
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
                                            disabled={locked || task.data?.providerCancelStatus === "requested"}
                                            onClick={() =>
                                                void run("cancel", async () => {
                                                    try {
                                                        await cancelGenerationTask(current.taskId);
                                                    } finally {
                                                        if (active()) {
                                                            void task.refetch();
                                                            refresh();
                                                        }
                                                    }
                                                })
                                            }
                                        >
                                            停止本次审校
                                        </Button>
                                    ) : null}
                                </div>
                            ) : null}
                            {current.status === "invalid" && current.taskId ? (
                                <Button
                                    icon={<RefreshCw className="size-4" />}
                                    disabled={locked || !sourceAvailable}
                                    loading={busy === "reprocess"}
                                    onClick={() =>
                                        void run("reprocess", async () => {
                                            const report = await reprocessNovelAuditReport(project.id, current.id);
                                            if (active()) updateReport(report);
                                        })
                                    }
                                >
                                    重新解析已有结果
                                </Button>
                            ) : null}
                            <Coverage entries={current.coverage} />
                            <PlanSources sources={current.planSources} schemas={planning.data?.schemas ?? []} />
                            <NovelStorySources sources={current.storySources} />
                            {current.status === "ready" && !current.issues.length ? <Callout tone="info">本次已覆盖的检查未列出问题；依据有限或未检查的项目不代表通过。</Callout> : null}
                            {current.issues.length ? <p className="novel-audit-note">“已处理”和“已忽略”是作者标记。确认修订效果，请根据最新正文重新审校。</p> : null}
                            <ol className="novel-audit-issues">
                                {current.issues.map((issue) => {
                                    const canRevise =
                                        !current.sourceCandidateId &&
                                        sourceAvailable &&
                                        current.status === "ready" &&
                                        !stale &&
                                        issue.status === "open" &&
                                        issue.evidence.length > 0 &&
                                        issue.evidence.every((evidence) => exactEvidence(evidenceSource(current, sourceContent, evidence).content, evidence)) &&
                                        issue.evidence.some((evidence) => evidence.source === "current" && exactEvidence(sourceContent, evidence));
                                    const editing = edit?.reportId === current.id && edit.issueId === issue.id;
                                    return (
                                        <li key={issue.id} className="novel-audit-issue" aria-current={targetIssue?.id === issue.id ? "true" : undefined}>
                                            <div className="novel-audit-actions">
                                                <h4 ref={targetIssue?.id === issue.id ? issueHeading : undefined} tabIndex={targetIssue?.id === issue.id ? -1 : undefined}>
                                                    {issue.title}
                                                </h4>
                                                <span className="novel-audit-note">
                                                    {checkLabel(issue.check)} · 严重程度：{severityLabels[issue.severity]} · {issueLabels[issue.status]}
                                                </span>
                                            </div>
                                            <p className="novel-audit-prose">{issue.description}</p>
                                            {issue.suggestion ? (
                                                <p className="novel-audit-prose">
                                                    <strong>修订建议：</strong>
                                                    {issue.suggestion}
                                                </p>
                                            ) : null}
                                            <ul className="novel-audit-section">
                                                {issue.evidence.map((evidence, index) => {
                                                    const evidenceContent = evidenceSource(current, sourceContent, evidence, planning.data?.schemas);
                                                    const exact = (sourceAvailable || (evidence.source !== "current" && evidence.source !== "candidate")) && exactEvidence(evidenceContent.content, evidence);
                                                    return (
                                                        <li key={index}>
                                                            <p className="novel-audit-note">
                                                                {evidenceContent.title}
                                                                {evidence.source === "story" ? "（状态记录引文）" : ""}
                                                            </p>
                                                            <blockquote className="novel-audit-prose">{evidence.quote}</blockquote>
                                                            {!exact ? <p className="novel-audit-note">引文未在来源中精确匹配，不能用于局部修订。</p> : null}
                                                            <div className="novel-audit-actions">
                                                                <Button disabled={!exact} onClick={() => setSource({ ...evidenceContent, evidence })}>
                                                                    查看依据
                                                                </Button>
                                                                {(evidence.source === "candidate" && current.sourceCandidateId) || (evidence.source === "current" && !current.sourceCandidateId) ? (
                                                                    <Button
                                                                        icon={<LocateFixed className="size-4" />}
                                                                        disabled={!sourceAvailable || locked || disabled || stale || !exact}
                                                                        onClick={() => {
                                                                            if (sourceAvailable && !locked && !disabled && !stale && exact) onLocate(current, evidence, sourceContent);
                                                                        }}
                                                                    >
                                                                        {evidence.source === "candidate" ? "定位候选" : "定位正文"}
                                                                    </Button>
                                                                ) : null}
                                                            </div>
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                            {!issue.evidence.length ? <Callout tone="warning">本项没有可核对的引文，仅供人工判断，不能用于局部修订。</Callout> : null}
                                            {editing && edit ? (
                                                <div className="novel-audit-section">
                                                    <label className="novel-field">
                                                        <span>处理状态</span>
                                                        <Select
                                                            aria-label={`处理状态：${issue.title}`}
                                                            value={edit.status}
                                                            disabled={Boolean(busy)}
                                                            options={Object.entries(issueLabels).map(([value, label]) => ({ value, label }))}
                                                            onChange={(status) => setEdit({ ...edit, status })}
                                                        />
                                                    </label>
                                                    <label className="novel-field">
                                                        <span>处理备注</span>
                                                        <Input.TextArea
                                                            aria-label={`处理备注：${issue.title}`}
                                                            value={edit.note}
                                                            maxLength={2000}
                                                            disabled={Boolean(busy)}
                                                            autoSize={{ minRows: 2, maxRows: 6 }}
                                                            onChange={(event) => setEdit({ ...edit, note: event.target.value })}
                                                        />
                                                    </label>
                                                    {edit.revision !== current.revision ? (
                                                        <Callout
                                                            tone="warning"
                                                            action={
                                                                <Button disabled={Boolean(busy)} onClick={() => setEdit({ ...edit, revision: current.revision })}>
                                                                    对照后使用最新版本
                                                                </Button>
                                                            }
                                                        >
                                                            报告已在其他位置更新，当前输入已保留。请先对照最新标记。
                                                        </Callout>
                                                    ) : null}
                                                    <div className="novel-audit-actions">
                                                        <Button
                                                            type="primary"
                                                            icon={<Save className="size-4" />}
                                                            loading={busy === "save"}
                                                            disabled={Boolean(busy) || edit.revision !== current.revision}
                                                            onClick={() =>
                                                                void run("save", async () => {
                                                                    const report = await saveNovelAuditIssue(project.id, current.id, issue.id, { revision: edit.revision, status: edit.status, note: edit.note });
                                                                    if (active()) {
                                                                        updateReport(report);
                                                                        setEdit(null);
                                                                        message.success("处理标记已保存");
                                                                    }
                                                                })
                                                            }
                                                        >
                                                            保存标记
                                                        </Button>
                                                        <Button disabled={Boolean(busy)} onClick={() => setEdit(null)}>
                                                            取消修改
                                                        </Button>
                                                    </div>
                                                </div>
                                            ) : (
                                                <>
                                                    <div className="novel-audit-actions">
                                                        <Button
                                                            icon={<Pencil className="size-4" />}
                                                            disabled={locked || current.status !== "ready"}
                                                            onClick={() => setEdit({ reportId: current.id, issueId: issue.id, revision: current.revision, status: issue.status, note: issue.note })}
                                                        >
                                                            处理标记
                                                        </Button>
                                                        <Button
                                                            disabled={locked || disabled || !canRevise}
                                                            onClick={() => {
                                                                if (!locked && !disabled && canRevise) onRevise(current, issue, sourceContent);
                                                            }}
                                                        >
                                                            局部修订
                                                        </Button>
                                                    </div>
                                                    {issue.note ? (
                                                        <p className="novel-audit-prose">
                                                            <strong>作者备注：</strong>
                                                            {issue.note}
                                                        </p>
                                                    ) : null}
                                                </>
                                            )}
                                        </li>
                                    );
                                })}
                            </ol>
                        </>
                    ) : null}
                </section>
                {source ? (
                    <section className="novel-audit-source">
                        <div className="novel-audit-actions">
                            <h3 ref={sourceHeading} tabIndex={-1}>
                                {source.title}
                            </h3>
                            <Button onClick={() => setSource(null)}>收起依据</Button>
                        </div>
                        <p className="novel-audit-prose">
                            {highlight ? (
                                <>
                                    {source.content.slice(0, highlight.from)}
                                    <mark ref={marked}>{source.content.slice(highlight.from, highlight.to)}</mark>
                                    {source.content.slice(highlight.to)}
                                </>
                            ) : (
                                source.content
                            )}
                        </p>
                    </section>
                ) : null}
            </div>
        </AppDrawer>
    );
}
