import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Checkbox, Collapse, Input, InputNumber, Select } from "antd";
import { ArrowLeft, BookOpenText, Eye, Pause, Play, Plus, RefreshCw, Square } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import {
    controlNovelWorkflow,
    createNovelWorkflow,
    getNovelPlanning,
    getNovelWorkflows,
    previewNovelWorkflow,
    previewNovelWorkflowControl,
    type ControlNovelWorkflowInput,
    type CreateNovelWorkflowInput,
    type NovelAuditCheck,
    type NovelChapter,
    type NovelProject,
    type NovelReviewTarget,
    type NovelWorkflow,
    type NovelWorkflowAction,
    type NovelWorkflowPhase,
    type NovelWorkflowPreview,
    type NovelWorkflowStop,
    type NovelWorkflowView,
    type NovelWritingContext,
} from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { defaultWritingOperation, NovelWritingContextFields } from "./novel-writing-assistant";

const phaseLabels: Record<NovelWorkflowPhase, string> = { generate: "生成候选", audit: "审校候选", adopt: "等待采用候选", extract_story: "提取故事记录", review_story: "等待核对故事记录", next_chapter: "准备下一章" };
const statusLabels: Record<NovelWorkflow["status"], string> = { running: "执行中", paused: "已暂停", waiting_author: "等待作者", blocked: "需要处理", completed: "已完成", cancelled: "已停止" };
const stopLabels: Record<NovelWorkflowStop, string> = { candidate: "生成候选后暂停", audit: "审校候选后暂停", chapter: "每章完成后暂停", range: "完成所选章节" };
const checkLabels: Record<NovelAuditCheck, string> = { outline: "大纲一致性", character: "人物一致性", knowledge: "人物知情", timeline: "时间线", foreshadow: "伏笔", repetition: "重复内容", style: "语言风格" };
const stepLabels: Record<string, string> = { pending: "待执行", running: "执行中", queued: "排队中", completed: "已完成", succeeded: "已完成", failed: "失败", cancelled: "已取消", blocked: "待处理", ready: "已就绪", invalid: "结果待处理" };
const activeWorkflow = (workflow: NovelWorkflow) => (workflow.status !== "completed" && workflow.status !== "cancelled") || Boolean(workflow.currentTaskId);
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : "操作失败，请重试。");
export const novelWorkflowStatusLabel = (workflow: NovelWorkflow) =>
    workflow.status === "cancelled" && workflow.currentTaskId ? "后续步骤已停止 · 当前任务待停止" : workflow.pauseRequested && workflow.status === "running" ? "暂停中，等待当前步骤完成" : statusLabels[workflow.status];
export const novelWorkflowPhaseLabel = (workflow: NovelWorkflow) => (workflow.phase === "audit" && workflow.useCurrent ? "审校正式正文" : phaseLabels[workflow.phase]);

export function useNovelWorkflows(projectId: string) {
    const userId = useUserStore((state) => state.user?.id);
    return useQuery({
        queryKey: ["novel-workflows", userId, projectId],
        queryFn: ({ signal }) => getNovelWorkflows(projectId, signal),
        enabled: Boolean(userId && projectId),
        retry: false,
        refetchInterval: (query) => (query.state.data?.some((view) => activeWorkflow(view.workflow) || view.providerCancelStatus === "requested") ? 3000 : false),
    });
}

type Prepared = { input: CreateNovelWorkflowInput; config: AiConfig; result: NovelWorkflowPreview; fingerprint: string };
type Props = {
    project: NovelProject;
    chapters: NovelChapter[];
    selectedChapterId?: string;
    open: boolean;
    disabledReason?: string;
    onOpenTarget: (target: NovelReviewTarget) => void;
};

export function NovelWritingRun({ project, chapters, selectedChapterId, open, disabledReason, onOpenTarget }: Props) {
    const { modal } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const client = useQueryClient();
    const config = useEffectiveConfig();
    const query = useNovelWorkflows(project.id);
    const [selectedId, setSelectedId] = useState<string>();
    const [creating, setCreating] = useState(false);
    const [chapterIds, setChapterIds] = useState<string[]>([]);
    const [chosenModel, setChosenModel] = useState<string>();
    const [budget, setBudget] = useState<number>();
    const [updatedBudget, setUpdatedBudget] = useState<{ id: string; value: number }>();
    const [limit, setLimit] = useState<number>();
    const [checks, setChecks] = useState<NovelAuditCheck[]>(["repetition", "style"]);
    const [stopAfter, setStopAfter] = useState<NovelWorkflowStop>("chapter");
    const [instruction, setInstruction] = useState("");
    const [context, setContext] = useState<NovelWritingContext>(() => defaultWritingOperation().context);
    const [prepared, setPrepared] = useState<Prepared | null>(null);
    const [submission, setSubmission] = useState<Prepared | null>(null);
    const [controlPreview, setControlPreview] = useState<{ id: string; input: ControlNovelWorkflowInput; result: NovelWorkflowPreview } | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const pending = useRef(false);
    const mounted = useRef(true);
    const active = () => mounted.current && useUserStore.getState().user?.id === userId;
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const planning = useQuery({ queryKey: ["novel-planning", userId, project.id], queryFn: ({ signal }) => getNovelPlanning(project.id, signal), enabled: Boolean(userId && open && creating), retry: false });
    const options = selectableModelsByCapability(config, "text");
    const savedModel = project.settings.model;
    const restored = options.find((value) =>
        savedModel?.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === savedModel.logicalModelId : savedModel?.channelId === resolveModelChannel(config, value).id && savedModel?.modelKey === modelOptionName(value),
    );
    const model = chosenModel === undefined ? (restored ?? (options.includes(config.textModel) ? config.textModel : options[0]) ?? "") : options.includes(chosenModel) ? chosenModel : "";
    const logicalModelId = model ? logicalModelIDForConfig({ ...config, model }) : undefined;
    const platformModel = Boolean(model && (logicalModelId || resolveModelChannel(config, model).scope === "system"));
    const platformBilling = platformModel && creditsEnabled;
    const maxOutputTokens = Math.max(64, modelCapabilityConfigFor(config, model).text?.maxOutputTokens ?? 16384);
    const outputLimit = Math.min(limit ?? maxOutputTokens, maxOutputTokens);
    const orderedChapters = chapters.filter((chapter) => chapterIds.includes(chapter.id)).sort((a, b) => a.number - b.number);
    const first = orderedChapters[0];
    const current = query.data?.find((view) => view.workflow.id === selectedId);
    const currentPlatformModel = Boolean(current && (current.model.logicalModelId || current.workflow.budgetMicrocredits > 0 || config.channels.some((channel) => channel.scope === "system" && channel.id === current.model.channelId)));
    const resumable = current && (current.workflow.status === "paused" || (current.workflow.status === "blocked" && ["source_changed", "model_changed", "budget_exceeded", "billing_pending", "audit_review"].includes(current.workflow.reason)));
    const recoverable = current && !current.workflow.currentTaskId && ["paused", "blocked", "waiting_author"].includes(current.workflow.status);
    const ongoing = query.data?.find((view) => activeWorkflow(view.workflow));
    const fingerprint = JSON.stringify([project.id, project.settings, chapters, chapterIds, model, config, creditsEnabled, budget, limit, outputLimit, checks, stopAfter, instruction, context, planning.data]);
    const latestFingerprint = useRef(fingerprint);
    latestFingerprint.current = fingerprint;
    const validPreview = prepared?.fingerprint === fingerprint && Date.parse(prepared.result.expiresAt) > Date.now() ? prepared : null;
    const locked = Boolean(busy || submission);
    const invalid = Boolean(disabledReason || !model || !first || orderedChapters.length !== chapterIds.length || chapterIds.length > 20 || !checks.length || (platformBilling && (!budget || budget <= 0)));
    const controlBudget = current && updatedBudget?.id === current.workflow.id ? updatedBudget.value : undefined;
    const preparedControl =
        current && controlPreview?.id === current.workflow.id && controlPreview.input.revision === current.workflow.revision && controlPreview.input.budgetMicrocredits === controlBudget && Date.parse(controlPreview.result.expiresAt) > Date.now()
            ? controlPreview
            : null;

    const remember = (view: NovelWorkflowView) => {
        client.setQueryData<NovelWorkflowView[]>(["novel-workflows", userId, project.id], (data) => [view, ...(data ?? []).filter((item) => item.workflow.id !== view.workflow.id)]);
        void client.invalidateQueries({ queryKey: ["novel-task-history", userId, project.id] });
    };
    useEffect(() => {
        if (!submission) return;
        const found = query.data?.find((view) => view.workflow.requestId === submission.input.requestId);
        if (found) {
            setSubmission(null);
            setPrepared(null);
            setCreating(false);
            setSelectedId(found.workflow.id);
            setError(null);
        }
    }, [query.data, submission]);
    const run = async (name: string, action: () => Promise<void>) => {
        if (pending.current || !active()) return;
        pending.current = true;
        setBusy(name);
        setError(null);
        try {
            await action();
        } catch (cause) {
            if (active()) {
                setError(errorText(cause));
                void query.refetch();
            }
        } finally {
            pending.current = false;
            if (active()) setBusy(null);
        }
    };
    const prepare = () =>
        run("preview", async () => {
            if (invalid) return;
            const before = fingerprint;
            const input: CreateNovelWorkflowInput = {
                requestId: crypto.randomUUID(),
                chapterIds: orderedChapters.map((chapter) => chapter.id),
                model: { ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, model).id, modelKey: modelOptionName(model) }), label: modelSelectionLabel(config, model) },
                budgetMicrocredits: platformBilling ? budget! : 0,
                maxOutputTokens: limit === undefined ? 0 : outputLimit,
                checks: [...checks],
                writingContext: structuredClone(context),
                instruction: instruction.trim(),
                stopAfter,
            };
            const executionConfig = structuredClone({ ...config, model, textModel: model });
            const result = await previewNovelWorkflow(project.id, input, executionConfig);
            if (active() && before === latestFingerprint.current) setPrepared({ input: { ...input, previewToken: result.previewToken }, config: executionConfig, result, fingerprint: before });
        });
    const start = () =>
        run("start", async () => {
            const request = submission ?? validPreview;
            if (!request || (!submission && invalid)) return;
            setSubmission(request);
            try {
                const view = await createNovelWorkflow(project.id, request.input, request.config);
                if (!active()) return;
                remember(view);
                setSelectedId(view.workflow.id);
                setSubmission(null);
                setPrepared(null);
                setCreating(false);
            } catch (cause) {
                if (active() && cause instanceof ApiError && [400, 401, 403, 404, 409, 422].includes(cause.status ?? cause.code ?? 0)) {
                    setSubmission(null);
                    setPrepared(null);
                }
                throw cause;
            }
        });
    const control = (action: NovelWorkflowAction, confirm = false) =>
        run(`control-${action}`, async () => {
            if (!current) return;
            const workflow = current.workflow;
            if (action === "stop") {
                const accepted = await modal.confirm({
                    title: "停止连续写作？",
                    content: "停止后续步骤并中断当前文本请求。已生成的候选与报告会保留；供应商可能已产生费用，最终金额以任务账单为准。",
                    okText: "停止任务",
                    okButtonProps: { danger: true },
                    cancelText: "继续写作",
                });
                if (!accepted || !active()) return;
            }
            const input: ControlNovelWorkflowInput = { revision: workflow.revision, action, ...(action !== "pause" && action !== "stop" && controlBudget !== undefined ? { budgetMicrocredits: controlBudget } : {}) };
            if (action !== "pause" && action !== "stop" && !confirm) {
                const result = await previewNovelWorkflowControl(project.id, workflow.id, input);
                if (active()) setControlPreview({ id: workflow.id, input, result });
                return;
            }
            if (confirm) {
                if (!preparedControl || preparedControl.input.action !== action || (preparedControl.result.highIssueCount ?? 0) > 0) return;
                input.previewToken = preparedControl.result.previewToken;
            }
            try {
                const view = await controlNovelWorkflow(project.id, workflow.id, input);
                if (active()) remember(view);
            } finally {
                if (active()) {
                    setControlPreview(null);
                    void query.refetch();
                }
            }
        });
    const begin = () => {
        setCreating(true);
        setChapterIds(selectedChapterId && chapters.some((chapter) => chapter.id === selectedChapterId) ? [selectedChapterId] : chapters[0] ? [chapters[0].id] : []);
        setPrepared(null);
        setError(null);
    };
    const openSource = (chapterId: string, source: { candidateId?: string; reportId?: string; analysisId?: string }) => {
        if (source.analysisId) onOpenTarget({ view: "story", chapterId, analysisId: source.analysisId });
        else onOpenTarget({ view: "body", chapterId, candidateId: source.candidateId, reportId: source.reportId });
    };
    return (
        <div className="novel-writing-run" aria-label="连续写作任务" aria-busy={Boolean(busy)}>
            <div className="novel-run-actions">
                {creating || current ? (
                    <Button
                        icon={<ArrowLeft className="size-4" />}
                        disabled={locked}
                        onClick={() => {
                            setCreating(false);
                            setSelectedId(undefined);
                            setControlPreview(null);
                            setError(null);
                        }}
                    >
                        任务列表
                    </Button>
                ) : (
                    <h2>连续写作</h2>
                )}
                <Button icon={<RefreshCw className="size-4" />} loading={query.isFetching} disabled={Boolean(busy)} onClick={() => void query.refetch()}>
                    刷新状态
                </Button>
            </div>
            {error || query.error ? (
                <Callout tone="error" role="alert">
                    {error ?? query.error?.message}
                </Callout>
            ) : null}
            {creating ? (
                <div className="novel-assistant-form">
                    <h2>新建连续写作任务</h2>
                    <p>按章节顺序生成和审校候选。每章由你采用正文、核对故事记录后，再继续下一章。</p>
                    {disabledReason ? <Callout tone="warning">{disabledReason}</Callout> : null}
                    {submission ? <Callout tone="warning">提交结果尚未确认。重试会沿用同一请求，刷新状态也会核对已创建的任务。</Callout> : null}
                    <label className="novel-field">
                        <span>章节范围</span>
                        <Select
                            aria-label="连续写作章节范围"
                            mode="multiple"
                            value={chapterIds}
                            maxCount={20}
                            disabled={locked}
                            onChange={setChapterIds}
                            options={chapters.map((chapter) => ({ value: chapter.id, label: `第 ${chapter.number} 章 · ${chapter.title || "未命名"}` }))}
                            optionFilterProp="label"
                            placeholder="选择已有章节，最多 20 章"
                        />
                    </label>
                    <p className="novel-run-note">{orderedChapters.length ? `执行顺序：${orderedChapters.map((chapter) => `第 ${chapter.number} 章`).join(" → ")}` : "先在章节目录中创建章节，再选择写作范围。"}</p>
                    <label className="novel-field">
                        <span>文本模型</span>
                        <div inert={locked} aria-disabled={locked}>
                            <ModelPicker
                                config={config}
                                value={model}
                                capability="text"
                                fullWidth
                                onChange={(value) => {
                                    if (!locked) {
                                        setChosenModel(value);
                                        setBudget(undefined);
                                    }
                                }}
                            />
                        </div>
                    </label>
                    {!model ? <Callout tone="warning">请选择可用的全局文本模型。</Callout> : null}
                    <div className="novel-assistant-fields">
                        <label className="novel-field">
                            <span>停止点</span>
                            <Select aria-label="连续写作停止点" value={stopAfter} disabled={locked} onChange={setStopAfter} options={Object.entries(stopLabels).map(([value, label]) => ({ value, label }))} />
                        </label>
                        {platformBilling ? (
                            <label className="novel-field">
                                <span>本次总预算（积分）</span>
                                <InputNumber
                                    aria-label="连续写作总预算"
                                    value={budget === undefined ? null : budget / 1000000}
                                    min={0.000001}
                                    precision={6}
                                    disabled={locked}
                                    onChange={(value) => setBudget(value === null ? undefined : Math.round(value * 1000000))}
                                />
                            </label>
                        ) : null}
                    </div>
                    {!platformModel && model ? <Callout>个人渠道按供应商实际用量结算，平台预算不能限制该渠道的费用。</Callout> : null}
                    {platformModel && !creditsEnabled ? <Callout>平台未启用积分，本次不设置平台积分预算。</Callout> : null}
                    <fieldset className="novel-run-checks" disabled={locked}>
                        <legend>审校项目</legend>
                        <Checkbox.Group value={checks} disabled={locked} onChange={(values) => setChecks(values as NovelAuditCheck[])} options={Object.entries(checkLabels).map(([value, label]) => ({ value, label }))} />
                    </fieldset>
                    <p className="novel-run-note">一致性检查需要对应规划或已核对故事记录。所选项目缺少依据时会暂停，等待补充后重新审校。</p>
                    <label className="novel-field">
                        <span>本次写作要求</span>
                        <Input.TextArea aria-label="连续写作要求" value={instruction} disabled={locked} maxLength={8000} autoSize={{ minRows: 3, maxRows: 8 }} onChange={(event) => setInstruction(event.target.value)} />
                    </label>
                    <Collapse
                        items={[
                            {
                                key: "references",
                                label: "引用资料与输出上限",
                                children: (
                                    <div className="novel-assistant-form">
                                        <label className="novel-field">
                                            <span>每步输出上限（Token）</span>
                                            <InputNumber aria-label="连续写作输出上限" value={outputLimit} min={64} max={maxOutputTokens} precision={0} disabled={locked} onChange={(value) => setLimit(value ?? undefined)} />
                                        </label>
                                        {first ? (
                                            <NovelWritingContextFields
                                                project={project}
                                                chapter={first}
                                                chapters={chapters}
                                                content={first.content}
                                                context={context}
                                                onChange={setContext}
                                                disabled={locked}
                                                planning={planning.data}
                                                planningError={planning.error?.message}
                                                onReloadPlanning={() => void planning.refetch()}
                                                preview={validPreview?.result.preview}
                                            />
                                        ) : null}
                                    </div>
                                ),
                            },
                        ]}
                    />
                    {validPreview ? <RunPreview value={validPreview.result} platformModel={platformModel} /> : null}
                    <div className="novel-run-actions">
                        <Button icon={<Eye className="size-4" />} loading={busy === "preview"} disabled={locked || invalid} onClick={() => void prepare()}>
                            预览范围与费用
                        </Button>
                        <Button type="primary" icon={<Play className="size-4" />} loading={busy === "start"} disabled={Boolean(busy) || (!submission && (invalid || !validPreview))} onClick={() => void start()}>
                            {submission ? "重试本次提交" : "开始连续写作"}
                        </Button>
                    </div>
                </div>
            ) : current ? (
                <>
                    <div className="novel-run-heading">
                        <h2>{novelWorkflowStatusLabel(current.workflow)}</h2>
                        <p>
                            {novelWorkflowPhaseLabel(current.workflow)} · 第 {Math.min(current.workflow.currentIndex + 1, current.workflow.chapterIds.length)} / {current.workflow.chapterIds.length} 章
                        </p>
                    </div>
                    {current.providerCancelStatus === "requested" || current.providerCancelStatus === "uncertain" ? (
                        <Callout tone="warning">后续步骤已停止。{current.workflow.currentTaskId ? "当前任务的停止结果待确认。" : "本地生成已停止，供应商是否停止仍待确认。"} 最终费用以任务账单为准。</Callout>
                    ) : null}
                    {current.workflow.message ? <Callout tone={current.workflow.status === "blocked" ? "warning" : "info"}>{current.workflow.message}</Callout> : null}
                    <dl className="novel-run-summary">
                        <div>
                            <dt>模型</dt>
                            <dd>{current.model.label || current.model.modelKey || "平台文本模型"}</dd>
                        </div>
                        <div>
                            <dt>停止点</dt>
                            <dd>{stopLabels[current.workflow.stopAfter]}</dd>
                        </div>
                        <div>
                            <dt>平台已结算</dt>
                            <dd>{formatCredits(current.spentMicrocredits, 6)} 积分</dd>
                        </div>
                        <div>
                            <dt>账单冻结</dt>
                            <dd>{formatCredits(current.frozenMicrocredits, 6)} 积分</dd>
                        </div>
                        <div>
                            <dt>未结算授权占额</dt>
                            <dd>{formatCredits(current.heldMicrocredits, 6)} 积分</dd>
                        </div>
                        <div>
                            <dt>剩余可授权预算</dt>
                            <dd>{current.workflow.budgetMicrocredits > 0 ? `${formatCredits(current.remainingMicrocredits, 6)} 积分` : currentPlatformModel && !creditsEnabled ? "平台未启用积分" : "本任务不使用平台积分预算"}</dd>
                        </div>
                    </dl>
                    <div className="novel-run-actions">
                        {current.workflow.candidateId ? (
                            <Button type={current.workflow.phase === "adopt" ? "primary" : "default"} disabled={Boolean(busy)} onClick={() => openSource(current.workflow.chapterId, { candidateId: current.workflow.candidateId })}>
                                查看与采用候选
                            </Button>
                        ) : null}
                        {current.workflow.reportId ? (
                            <Button disabled={Boolean(busy)} onClick={() => openSource(current.workflow.chapterId, { candidateId: current.workflow.candidateId, reportId: current.workflow.reportId })}>
                                查看审校报告
                            </Button>
                        ) : null}
                        {current.workflow.analysisId ? (
                            <Button type={current.workflow.phase === "review_story" ? "primary" : "default"} disabled={Boolean(busy)} onClick={() => openSource(current.workflow.chapterId, { analysisId: current.workflow.analysisId })}>
                                核对故事记录
                            </Button>
                        ) : null}
                    </div>
                    {current.workflow.budgetMicrocredits > 0 && !current.workflow.currentTaskId && (current.workflow.status === "paused" || current.workflow.status === "blocked") ? (
                        <label className="novel-field">
                            <span>调整任务总预算（积分）</span>
                            <InputNumber
                                aria-label="调整连续写作总预算"
                                value={(controlBudget ?? current.workflow.budgetMicrocredits) / 1000000}
                                min={0.000001}
                                precision={6}
                                disabled={Boolean(busy)}
                                onChange={(value) => {
                                    setUpdatedBudget(value === null ? undefined : { id: current.workflow.id, value: Math.round(value * 1000000) });
                                    setControlPreview(null);
                                }}
                            />
                        </label>
                    ) : null}
                    <div className="novel-run-actions">
                        {current.workflow.status === "running" || current.workflow.status === "waiting_author" ? (
                            <Button icon={<Pause className="size-4" />} disabled={Boolean(busy) || current.workflow.pauseRequested} onClick={() => void control("pause")}>
                                暂停后续
                            </Button>
                        ) : null}
                        {resumable ? (
                            <Button icon={<Play className="size-4" />} disabled={Boolean(busy) || Boolean(disabledReason)} onClick={() => void control("resume")}>
                                预览并继续
                            </Button>
                        ) : null}
                        {recoverable ? (
                            <>
                                <Button disabled={Boolean(busy) || Boolean(disabledReason) || !chapters.find((chapter) => chapter.id === current.workflow.chapterId)?.content.trim()} onClick={() => void control("use_current")}>
                                    改用当前正式正文
                                </Button>
                                <Button disabled={Boolean(busy) || Boolean(disabledReason) || current.workflow.phase === "next_chapter"} onClick={() => void control("retry")}>
                                    {current.workflow.phase === "adopt" || current.workflow.phase === "audit" ? "预览重新审校" : current.workflow.phase === "review_story" || current.workflow.phase === "extract_story" ? "预览重新提取" : "预览重新生成"}
                                </Button>
                            </>
                        ) : null}
                        {current.workflow.status !== "completed" && (current.workflow.status !== "cancelled" || current.workflow.currentTaskId) ? (
                            <Button danger icon={<Square className="size-4" />} disabled={Boolean(busy)} onClick={() => void control("stop")}>
                                {current.workflow.status === "cancelled" ? "重试停止当前任务" : "停止任务"}
                            </Button>
                        ) : null}
                    </div>
                    {disabledReason && (current.workflow.status === "paused" || current.workflow.status === "blocked") ? <Callout tone="warning">{disabledReason}</Callout> : null}
                    {preparedControl ? (
                        <div className="novel-run-control-preview">
                            <RunPreview value={preparedControl.result} platformModel={currentPlatformModel} />
                            <p>
                                {preparedControl.input.action === "retry"
                                    ? "确认后将创建新的模型任务并产生费用。已有结果仍会保留。"
                                    : preparedControl.input.action === "use_current"
                                      ? "确认后以当前已保存的正式正文继续，重新审校并提取状态；本流程不再等待采用当前候选，已有候选和报告仍会保留。"
                                      : "确认后按当前来源和剩余预算继续，原候选与报告仍会保留。"}
                            </p>
                            <div className="novel-run-actions">
                                <Button type="primary" disabled={Boolean(busy) || Boolean(disabledReason) || (preparedControl.result.highIssueCount ?? 0) > 0} onClick={() => void control(preparedControl.input.action, true)}>
                                    确认{preparedControl.input.action === "retry" ? "重试" : "继续"}
                                </Button>
                                <Button disabled={Boolean(busy)} onClick={() => setControlPreview(null)}>
                                    取消
                                </Button>
                            </div>
                        </div>
                    ) : null}
                    <h3>步骤记录</h3>
                    <ol className="novel-run-steps">
                        {current.steps.map((step) => (
                            <li key={step.id}>
                                <div>
                                    <strong>
                                        {chapters.find((chapter) => chapter.id === step.chapterId)?.title || "章节"} · {phaseLabels[step.phase]}
                                    </strong>
                                    <span>
                                        {stepLabels[step.status] || "处理中"} · 第 {step.attempt} 次
                                    </span>
                                </div>
                                <p className="novel-run-note">
                                    来源正文 v{step.sourceRevision}
                                    {step.estimatedMicrocredits > 0 ? ` · 预估 ${formatCredits(step.estimatedMicrocredits, 6)} 积分` : ""}
                                </p>
                                {step.error ? <p>{step.error}</p> : null}
                                <div className="novel-run-actions">
                                    {step.candidateId ? <Button onClick={() => openSource(step.chapterId, { candidateId: step.candidateId })}>查看候选</Button> : null}
                                    {step.reportId ? <Button onClick={() => openSource(step.chapterId, { candidateId: step.candidateId, reportId: step.reportId })}>查看审校</Button> : null}
                                    {step.analysisId ? <Button onClick={() => openSource(step.chapterId, { analysisId: step.analysisId })}>查看故事记录</Button> : null}
                                </div>
                            </li>
                        ))}
                    </ol>
                </>
            ) : !query.data ? (
                !query.isError ? (
                    <WorkspaceLoadingState label="正在读取写作任务" />
                ) : null
            ) : (
                <>
                    <p>选择已有章节，按规划创作、审校和整理故事记录。候选采用与故事核对始终由作者完成。</p>
                    {ongoing ? (
                        <Callout action={<Button onClick={() => setSelectedId(ongoing.workflow.id)}>查看进行中的任务</Button>}>
                            {ongoing.workflow.status === "cancelled" && ongoing.workflow.currentTaskId ? "后续步骤已停止，当前任务尚待停止。确认停止后可新建任务。" : "当前作品有尚未结束的连续写作任务。"}
                        </Callout>
                    ) : (
                        <Button type="primary" icon={<Plus className="size-4" />} disabled={!chapters.length || query.isError} onClick={begin}>
                            新建连续写作
                        </Button>
                    )}
                    {query.data.length ? (
                        <ul className="novel-run-list">
                            {query.data.map((view) => (
                                <li key={view.workflow.id}>
                                    <div>
                                        <strong>
                                            {view.workflow.chapterIds.length} 章 · {novelWorkflowStatusLabel(view.workflow)}
                                        </strong>
                                        <p>
                                            {novelWorkflowPhaseLabel(view.workflow)} · {view.model.label || view.model.modelKey || "文本模型"}
                                        </p>
                                        <time dateTime={view.workflow.createdAt}>{new Date(view.workflow.createdAt).toLocaleString()}</time>
                                    </div>
                                    <Button
                                        onClick={() => {
                                            setSelectedId(view.workflow.id);
                                            setError(null);
                                        }}
                                    >
                                        查看任务
                                    </Button>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <EmptyState icon={BookOpenText} title="还没有连续写作任务" description={chapters.length ? "从当前章节开始，先预览范围与费用。" : "先在章节目录中添加章节。"} />
                    )}
                </>
            )}
        </div>
    );
}

function RunPreview({ value, platformModel }: { value: NovelWorkflowPreview; platformModel: boolean }) {
    return (
        <section className="novel-run-preview" aria-label="连续写作预览">
            <h3>本次执行范围</h3>
            <p>
                {value.chapterCount} 章 · 计划 {value.taskCount} 个模型步骤 · 每章采用和故事核对后继续
            </p>
            <p>
                {!value.preview.prompt
                    ? "此停止点等待作者操作，恢复本身不会创建新的模型任务。"
                    : value.preview.budgetSupported
                      ? `下一步预估 ${formatCredits(value.preview.estimatedMicrocredits ?? 0, 6)} 积分；总预算 ${formatCredits(value.budgetMicrocredits, 6)} 积分。`
                      : platformModel
                        ? "平台未启用积分，本次不设置平台积分预算。"
                        : "个人渠道费用由供应商结算。"}
            </p>
            <p>后续章节会在执行前读取最新规划与已核对故事记录；来源变化时暂停，等待重新核对。</p>
            {value.contextPolicy ? <p>{value.contextPolicy}</p> : null}
            {(value.highIssueCount ?? 0) > 0 ? <Callout tone="warning">尚有 {value.highIssueCount} 项高严重程度问题，请先到审校报告中核对和处理，再重新预览。</Callout> : null}
            {value.auditCoverage?.length ? (
                <div>
                    <h3>本次审校覆盖</h3>
                    <ul>
                        {value.auditCoverage.map((entry) => (
                            <li key={entry.check}>
                                {checkLabels[entry.check as NovelAuditCheck] ?? entry.check} · {{ checked: "已检查", limited: "依据有限", not_checked: "未检查" }[entry.status]}
                                {entry.reason ? `：${entry.reason}` : ""}
                            </li>
                        ))}
                    </ul>
                    {value.auditCoverage.some((entry) => entry.status !== "checked") ? <Callout tone="warning">确认继续表示接受上方审校范围。依据有限或未检查的项目不代表通过。</Callout> : null}
                </div>
            ) : null}
            <details>
                <summary>首步引用与提示词</summary>
                <ul>
                    {value.preview.references.map((reference, index) => (
                        <li key={`${reference.kind}:${reference.id}:${index}`}>
                            {reference.title}
                            {reference.revision ? ` · v${reference.revision}` : ""} · {reference.characters} 字
                        </li>
                    ))}
                </ul>
                <Input.TextArea aria-label="连续写作首步提示词" readOnly value={value.preview.prompt} autoSize={{ minRows: 6, maxRows: 16 }} />
            </details>
        </section>
    );
}
