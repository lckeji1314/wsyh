import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useLocation, useSearchParams } from "react-router";
import { App, Button, Checkbox, Collapse, Dropdown, Input, InputNumber, Select } from "antd";
import { BookOpenText, Check, Columns2, Eye, History, Network, Plus, RotateCcw, Save, Sparkles, Square, Workflow } from "lucide-react";

import { ModelPicker } from "@/components/model-picker";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import { SUPPORTED_LOCALES } from "@/i18n/locales";
import { taskBillingLabel } from "@/lib/generation-task-billing";
import { activeNovelAgentSource } from "@/lib/novel-agent-source";
import {
    adoptNovelPlanCandidate,
    applyNovelPlanToChapter,
    confirmNovelPlanNode,
    createNovelPlanNode,
    discardNovelPlanCandidate,
    generateNovelPlan,
    generateNovelPlanBatch,
    getNovelPlanning,
    getNovelPlanWorkspace,
    previewNovelPlan,
    previewNovelPlanBatch,
    prepareNovelPlanBatchInput,
    restoreNovelPlanVersion,
    saveNovelPlanCandidate,
    saveNovelPlanNode,
    type GenerateNovelPlanInput,
    type GenerateNovelPlanBatchInput,
    type NovelChapter,
    type NovelModelChoice,
    type NovelPlanCandidate,
    type NovelPlanBatch,
    type NovelPlanBatchPreview,
    type NovelPlanDraft,
    type NovelPlanDraftRef,
    type NovelPlanKind,
    type NovelPlanRefinement,
    type NovelPlanning,
    type NovelPlanNode,
    type NovelPlanSchema,
    type NovelPlanWorkspace,
    type NovelProject,
    type NovelWritingPreview,
} from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { cancelGenerationTask, queryGenerationTask, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { AgentNovelPlanState } from "@/stores/use-global-agent-store";
import "./novel-planning.css";
import { NovelCandidateComparison, type NovelComparisonEntry } from "./novel-candidate-comparison";
import { NovelReferencePicker, NovelReferenceSources } from "./novel-reference-picker";
import { NovelRelationshipOverview } from "./novel-relationship-overview";

type Props = { project: NovelProject; chapters: NovelChapter[]; onChapterSaved: (chapter: NovelChapter) => void; onOpenChapter: (id: string) => void; onEditorStateChange?: (state: AgentNovelPlanState | undefined) => void };
const candidateLabels: Record<NovelPlanCandidate["status"], string> = { generating: "生成中", ready: "待采用", invalid: "内容需要修正", adopted: "已采用", discarded: "已舍弃", failed: "生成失败", cancelled: "已取消" };
const issueLabels = { unconfirmed: "尚未确认", changed: "已有新版本", stale: "引用已过期" };
const snapshotKey = (draft: NovelPlanDraft) =>
    JSON.stringify([draft.title.trim(), Object.entries(draft.fields).sort(([a], [b]) => a.localeCompare(b)), draft.parentId, draft.referenceIds, draft.referenceRefs ?? [], draft.chapterId, draft.strategy, draft.instruction]);
const candidateKey = (value: Pick<NovelPlanCandidate, "title" | "fields">) => JSON.stringify([value.title, Object.entries(value.fields).sort(([a], [b]) => a.localeCompare(b))]);
const errorText = (error: unknown) => (error instanceof Error ? error.message : "操作失败，请重试。");
const nodeStatus = (node: NovelPlanNode) => (node.issues.length ? "待核对引用" : !node.confirmedRevision ? "未确认" : node.confirmedRevision !== node.revision ? "有未确认修改" : "已确认");
type PlanSubmission = { kind: "single"; input: GenerateNovelPlanInput; config: AiConfig; viewEpoch: number } | { kind: "batch"; input: GenerateNovelPlanBatchInput; viewEpoch: number };
type PlanPreviewState = { fingerprint: string; nodeRevision: number; sourceRevision?: number } & ({ kind: "single"; value: NovelWritingPreview } | { kind: "batch"; value: NovelPlanBatchPreview });
const batchStatusLabels: Record<NovelPlanBatch["status"], string> = { running: "生成中", completed: "已完成", partial: "部分完成", failed: "生成失败", cancelled: "已取消" };
function completeBatchMembers(batch: NovelPlanBatch, candidates: NovelPlanCandidate[], input: GenerateNovelPlanBatchInput) {
    const members = candidates.filter((item) => item.batchId === batch.id).sort((left, right) => (left.batchIndex ?? -1) - (right.batchIndex ?? -1));
    if (
        batch.requestId !== input.requestId ||
        batch.baseRevision !== input.revision ||
        batch.candidateCount !== input.models.length ||
        members.length !== batch.candidateCount ||
        new Set(members.map((item) => item.id)).size !== members.length ||
        new Set(members.map((item) => item.taskId)).size !== members.length
    )
        return null;
    return members.every((item, index) => item.batchIndex === index && item.projectId === batch.projectId && item.nodeId === batch.nodeId && item.baseRevision === batch.baseRevision && item.taskId) ? members : null;
}

export function NovelPlanningWorkspace(props: Props) {
    const userId = useUserStore((state) => state.user?.id);
    const location = useLocation();
    const [relationshipScope, setRelationshipScope] = useState<string | null>(null);
    const workspaceScope = JSON.stringify([userId, props.project.id, location.key]);
    const relationshipsOpen = Boolean(userId && relationshipScope === workspaceScope);
    useEffect(() => {
        if (relationshipScope !== null && relationshipScope !== workspaceScope) setRelationshipScope(null);
    }, [relationshipScope, workspaceScope]);
    const [params, setParams] = useSearchParams();
    const queryClient = useQueryClient();
    const queryKey = ["novel-planning", userId, props.project.id];
    const query = useQuery({ queryKey, queryFn: ({ signal }) => getNovelPlanning(props.project.id, signal), retry: false });
    const selectedId = params.get("node") || "";
    const inspiration = params.get("start") === "inspiration";
    const creating = selectedId === "new" || (!selectedId && inspiration);
    const kind = params.get("kind") || "direction";
    const navigateNode = (id: string, nextKind?: string) =>
        setParams((current) => {
            const next = new URLSearchParams(current);
            next.set("view", "planning");
            next.set("node", id);
            next.delete("start");
            next.delete("import");
            next.delete("candidate");
            if (nextKind) next.set("kind", nextKind);
            else next.delete("kind");
            return next;
        });
    const updateNode = (node: NovelPlanNode) => {
        queryClient.setQueryData<NovelPlanning>(queryKey, (data) => (data ? { ...data, nodes: data.nodes.some((item) => item.id === node.id) ? data.nodes.map((item) => (item.id === node.id ? node : item)) : [...data.nodes, node] } : data));
        void queryClient.invalidateQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, props.project.id] });
    };
    if (!query.data) return query.isError ? <WorkspaceErrorState title="无法打开大纲与设定" description={query.error.message} onRetry={() => void query.refetch()} /> : <WorkspaceLoadingState label="正在读取大纲与设定" />;
    const planning = query.data;
    const selected = planning.nodes.find((node) => node.id === selectedId);
    const schema = planning.schemas.find((item) => item.kind === (creating ? kind : selected?.kind));
    const newButton = (
        <Dropdown trigger={["click"]} menu={{ items: planning.schemas.map((item) => ({ key: item.kind, label: item.label })), onClick: ({ key }) => navigateNode("new", key) }}>
            <Button icon={<Plus className="size-4" />}>新建规划</Button>
        </Dropdown>
    );
    return (
        <div className="novel-planning">
            <aside className="novel-planning-nav" aria-label="大纲与设定目录">
                <div className="novel-plan-nav-heading">
                    <h2>大纲与设定</h2>
                    {newButton}
                </div>
                <Button className="novel-plan-relationship-entry" block icon={<Network className="size-4" />} aria-expanded={relationshipsOpen} onClick={() => setRelationshipScope(workspaceScope)}>
                    人物关系总览
                </Button>
                <div className="novel-plan-mobile-select">
                    <Select
                        aria-label="选择规划"
                        value={creating ? undefined : selectedId || undefined}
                        placeholder="选择规划"
                        onChange={(id) => navigateNode(id)}
                        options={planning.nodes.map((node) => ({ value: node.id, label: `${node.draft.title} · ${nodeStatus(node)}` }))}
                    />
                </div>
                <nav className="novel-plan-groups">
                    {planning.schemas.map((item) => {
                        const nodes = planning.nodes.filter((node) => node.kind === item.kind);
                        return (
                            <section key={item.kind} className="novel-plan-group">
                                <div className="novel-plan-group-heading">
                                    <h3>{item.label}</h3>
                                    <Button type="text" aria-label={`新建${item.label}`} icon={<Plus className="size-4" />} onClick={() => navigateNode("new", item.kind)} />
                                </div>
                                {nodes.length ? (
                                    nodes.map((node) => (
                                        <button key={node.id} type="button" className="novel-plan-nav-item" aria-current={node.id === selectedId ? "page" : undefined} onClick={() => navigateNode(node.id)}>
                                            <span>{node.draft.title}</span>
                                            <span>{nodeStatus(node)}</span>
                                        </button>
                                    ))
                                ) : (
                                    <p className="novel-plan-empty-group">尚未添加</p>
                                )}
                            </section>
                        );
                    })}
                </nav>
            </aside>
            <main className="novel-plan-main" aria-label="规划编辑">
                {schema ? (
                    creating ? (
                        <PlanEditor key={`${userId}:new:${kind}`} {...props} planning={planning} schema={schema} workspace={null} inspiration={inspiration} onNodeSaved={updateNode} onCreated={(node) => navigateNode(node.id)} />
                    ) : selected ? (
                        <ExistingPlanEditor key={`${userId}:${selected.id}`} {...props} planning={planning} schema={schema} nodeId={selected.id} onNodeSaved={updateNode} />
                    ) : null
                ) : selectedId ? (
                    <WorkspaceErrorState title="规划不存在" description="请从目录重新选择，或新建规划。" onRetry={() => void query.refetch()} />
                ) : (
                    <EmptyState
                        icon={Workflow}
                        title="先确定故事，再展开正文"
                        description="从作品方向或人物设定开始。每一项都可以手写、生成候选，再由你确认；短篇可以省略分卷和剧情单元。"
                        action={
                            <Button type="primary" icon={<Plus className="size-4" />} onClick={() => navigateNode("new", "direction")}>
                                创建作品方向
                            </Button>
                        }
                    />
                )}
            </main>
            <AppDrawer title="人物关系总览" open={relationshipsOpen} onClose={() => setRelationshipScope(null)} size={1100} rootClassName="novel-relationship-drawer">
                {relationshipsOpen ? <NovelRelationshipOverview nodes={planning.nodes} onOpenNode={(id) => navigateNode(id)} /> : null}
            </AppDrawer>
        </div>
    );
}

type EditorProps = Props & { planning: NovelPlanning; schema: NovelPlanSchema; workspace: NovelPlanWorkspace | null; inspiration?: boolean; onNodeSaved: (node: NovelPlanNode) => void; onCreated?: (node: NovelPlanNode) => void };

function ExistingPlanEditor({ nodeId, ...props }: Omit<EditorProps, "workspace"> & { nodeId: string }) {
    const userId = useUserStore((state) => state.user?.id);
    const query = useQuery({
        queryKey: ["novel-plan-node", userId, props.project.id, nodeId],
        queryFn: ({ signal }) => getNovelPlanWorkspace(props.project.id, nodeId, signal),
        retry: false,
        refetchInterval: (state) => (state.state.data?.candidates.some((item) => item.status === "generating" || item.providerCancelStatus === "requested") ? 3000 : false),
    });
    if (!query.data) return query.isError ? <WorkspaceErrorState title="无法读取这项规划" description={query.error.message} onRetry={() => void query.refetch()} /> : <WorkspaceLoadingState label="正在读取规划内容" />;
    return <PlanEditor {...props} workspace={query.data} />;
}

function PlanEditor({ project, chapters, planning, schema, workspace, inspiration, onNodeSaved, onCreated, onChapterSaved, onOpenChapter, onEditorStateChange }: EditorProps) {
    const { message, modal } = App.useApp();
    const userId = useUserStore((state) => state.user?.id);
    const config = useEffectiveConfig();
    const queryClient = useQueryClient();
    const [params, setParams] = useSearchParams();
    const [base, setBase] = useState(workspace?.node ?? null);
    const [draft, setDraft] = useState<NovelPlanDraft>(
        () =>
            workspace?.node.draft ?? { title: inspiration ? project.name : "", fields: inspiration && schema.fields[0] ? { [schema.fields[0].key]: project.synopsis } : {}, parentId: "", referenceIds: [], chapterId: "", strategy: "free", instruction: "" },
    );
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const source = activeNovelAgentSource(params, project.id);
    const sourceTab = source?.kind === "planning" && source.id === workspace?.node.id ? source.target.planSource : undefined;
    const [localTab, setLocalTab] = useState<"draft" | "confirmed" | "candidate">(sourceTab ?? "draft");
    const sourceMarker = params.get("agentSource");
    useEffect(() => {
        if (sourceTab) setLocalTab(sourceTab);
    }, [sourceTab, sourceMarker]);
    const candidateId = params.get("candidate");
    const tab = candidateId !== null ? "candidate" : localTab;
    const setTab = (nextTab: "draft" | "confirmed" | "candidate") => {
        setLocalTab(nextTab);
        if ((nextTab !== "candidate" && candidateId !== null) || sourceMarker)
            setParams(
                (current) => {
                    const next = new URLSearchParams(current);
                    if (nextTab !== "candidate") next.delete("candidate");
                    next.delete("agentSource");
                    next.delete("planSource");
                    return next;
                },
                { replace: true },
            );
    };
    const setCandidateId = (id: string) =>
        setParams(
            (current) => {
                const next = new URLSearchParams(current);
                next.set("candidate", id);
                return next;
            },
            { replace: true },
        );
    const [edits, setEdits] = useState<Record<string, { title: string; fields: Record<string, string>; revision: number }>>({});
    const [comparisonOpen, setComparisonOpen] = useState(false);
    const [comparisonSelection, setComparisonSelection] = useState<[string, string] | null>(null);
    const [comparisonFocus, setComparisonFocus] = useState<{ kind: "draft" | "candidate" | "trigger"; id?: string } | null>(null);
    const editorElement = useRef<HTMLDivElement>(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [versionId, setVersionId] = useState<string>();
    const [selectedModel, setSelectedModel] = useState<string>();
    const [generationMode, setGenerationMode] = useState<"single" | "batch">("single");
    const [batchModels, setBatchModels] = useState<string[]>([]);
    const [generationSource, setGenerationSource] = useState<"draft" | "candidate">("draft");
    const [refinementInstructions, setRefinementInstructions] = useState<Record<string, string>>({});
    const [scope, setScope] = useState<string[]>([]);
    const [maxOutputTokens, setMaxOutputTokens] = useState(0);
    const [draftRefs, setDraftRefs] = useState<NovelPlanDraftRef[]>([]);
    const [previewState, setPreviewState] = useState<PlanPreviewState | null>(null);
    const [budget, setBudget] = useState<number>();
    const [tasks, setTasks] = useState<Record<string, GenerationTask>>({});
    const [streamed, setStreamed] = useState<Record<string, string>>({});
    const [submission, setSubmission] = useState<PlanSubmission | null>(null);
    const resolvedBatchRequests = useRef(new Set<string>());
    const singleSubmission = submission?.kind === "single" ? submission : null;
    const batchSubmission = submission?.kind === "batch" ? submission : null;
    const interactionEpoch = useRef(0);
    const [pendingComparison, setPendingComparison] = useState<{ id: string; epoch: number } | null>(null);
    const markInteraction = () => {
        interactionEpoch.current++;
        setPendingComparison(null);
    };
    const pending = useRef(false);
    const saving = useRef<Promise<NovelPlanNode> | null>(null);
    const mounted = useRef(true);
    const leaveDialog = useRef<{ destroy: () => void } | null>(null);
    const bypass = useRef(false);
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const editsRef = useRef(edits);
    editsRef.current = edits;
    const baseRef = useRef(base);
    baseRef.current = base;
    const queryKey = ["novel-plan-node", userId, project.id, base?.id];
    const candidates = workspace?.candidates ?? [];
    const candidate = candidateId !== null ? candidates.find((item) => item.id === candidateId) : candidates[0];
    const refining = generationSource === "candidate";
    const batching = !refining && generationMode === "batch";
    const refinementInstruction = candidate ? (refinementInstructions[candidate.id] ?? "") : "";
    const refinementDirty = Object.values(refinementInstructions).some((value) => value.trim());
    const refinementError = !refining
        ? null
        : !candidate
          ? "请选择要细化的候选。"
          : candidate.status !== "ready"
            ? "只有待采用的候选可以继续细化。"
            : candidate.baseRevision !== (workspace?.node.revision ?? base?.revision)
              ? "规划版本已变化，请基于最新规划重新生成候选后再细化。"
              : !refinementInstruction.trim()
                ? "请填写本轮细化要求。"
                : Array.from(refinementInstruction.trim()).length > 10000
                  ? "细化要求不能超过 10,000 字。"
                  : null;
    const running = candidates.some((item) => item.status === "generating" || item.providerCancelStatus === "requested");
    const selectedRunning = candidate?.status === "generating" ? candidate : undefined;
    const task = candidate ? tasks[candidate.taskId] : undefined;
    const version = workspace?.versions.find((item) => item.id === versionId) ?? workspace?.versions[0];
    const edited = candidate ? edits[candidate.id] : undefined;
    const dirty = base
        ? snapshotKey(draft) !== snapshotKey(base.draft)
        : Boolean(draft.title.trim() || Object.values(draft.fields).some((value) => value.trim()) || draft.instruction.trim() || draft.parentId || draft.referenceIds.length || draft.referenceRefs?.length || draft.chapterId || draft.strategy !== "free");
    const candidatesDirty = candidates.some((item) => edits[item.id] && candidateKey(edits[item.id]) !== candidateKey(item));
    useLayoutEffect(() => {
        onEditorStateChange?.(
            base ? { nodeId: base.id, title: base.draft.title, revision: base.revision, dirty: dirty || candidatesDirty, saving: Boolean(busy) || Boolean(submission), fields: schema.fields, referenceRefs: base.draft.referenceRefs ?? [] } : undefined,
        );
        return () => onEditorStateChange?.(undefined);
    }, [onEditorStateChange, base?.id, base?.revision, base?.draft.title, base?.draft.referenceRefs, dirty, candidatesDirty, busy, submission, schema.fields]);
    const active = () => mounted.current && userId === useUserStore.getState().user?.id;
    const modelOptions = selectableModelsByCapability(config, "text");
    const savedModel = project.settings.model;
    const hasSavedModel = Boolean(savedModel?.logicalModelId || savedModel?.channelId || savedModel?.modelKey);
    const restoredModel = modelOptions.find((value) =>
        savedModel?.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === savedModel.logicalModelId : savedModel?.channelId === resolveModelChannel(config, value).id && savedModel.modelKey === modelOptionName(value),
    );
    const model = selectedModel === undefined ? (hasSavedModel ? restoredModel || "" : (modelOptions.includes(config.textModel) ? config.textModel : modelOptions[0]) || "") : modelOptions.includes(selectedModel) ? selectedModel : "";
    const outputModels = batching ? batchModels.filter(Boolean) : [model];
    const modelOutputLimit = Math.min(...(outputModels.length ? outputModels : [model]).map((value) => modelCapabilityConfigFor(config, value).text?.maxOutputTokens ?? 16384));
    const modelChoice = (value: string): NovelModelChoice => {
        const logicalModelId = logicalModelIDForConfig({ ...config, model: value });
        return { ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, value).id, modelKey: modelOptionName(value) }), label: modelSelectionLabel(config, value) };
    };
    const modelIdentity = (value: string) => {
        const choice = modelChoice(value);
        return choice.logicalModelId ? `logical:${choice.logicalModelId}` : JSON.stringify([choice.channelId, choice.modelKey]);
    };
    const batchError = !batching
        ? null
        : batchModels.length < 2 || batchModels.length > 3
          ? "请选择 2 至 3 个文本模型。"
          : batchModels.some((value) => !value || !modelOptions.includes(value))
            ? "请选择全部模型；已不可用的模型需要重新选择。"
            : new Set(batchModels.map(modelIdentity)).size !== batchModels.length
              ? "请为每份候选选择不同的模型。"
              : null;
    const generationError = batching ? batchError : !model ? "请选择可用的文本模型；手写与保存规划无需调用模型。" : refinementError;
    const fingerprint = JSON.stringify([
        refining ? snapshotKey(workspace?.node.draft ?? base?.draft ?? draft) : snapshotKey(draft),
        generationSource,
        generationMode,
        batching ? batchModels : null,
        refining && candidate ? [candidate.id, candidate.baseRevision, candidate.status, candidate.scope, candidateKey(edits[candidate.id] ?? candidate), candidate.upstreamRefs, candidate.referenceSources, refinementInstruction] : null,
        model,
        scope,
        maxOutputTokens,
        budget,
        draftRefs,
        project.settings,
        project.synopsis,
        planning.nodes.filter((node) => node.id !== base?.id).map((node) => [node.id, node.revision, node.confirmedRevision]),
    ]);
    const fingerprintRef = useRef(fingerprint);
    fingerprintRef.current = fingerprint;
    const currentPreview = previewState?.fingerprint === fingerprint && previewState.nodeRevision === (workspace?.node.revision ?? base?.revision) && (!refining || previewState.sourceRevision === candidate?.revision) ? previewState : null;
    const preview = currentPreview?.value;
    const batchPreview = currentPreview?.kind === "batch" ? currentPreview.value : null;
    const selectedBatch = candidate?.batchId ? workspace?.batches?.find((item) => item.id === candidate.batchId) : undefined;
    const batchMembers = selectedBatch ? candidates.filter((item) => item.batchId === selectedBatch.id).sort((left, right) => (left.batchIndex ?? 0) - (right.batchIndex ?? 0)) : [];
    const linkedChapter = chapters.find((chapter) => chapter.id === base?.confirmed?.chapterId);
    const dependents = base ? planning.nodes.filter((node) => node.id !== base.id && node.issues.some((issue) => issue.nodeId === base.id)) : [];
    const schemaFor = (kind: NovelPlanKind) => planning.schemas.find((item) => item.kind === kind)?.label ?? kind;

    useEffect(() => {
        if (!comparisonFocus || comparisonOpen || busy) return;
        if (comparisonFocus.kind === "draft" && tab !== "draft") return;
        if (comparisonFocus.kind === "candidate" && (tab !== "candidate" || candidate?.id !== comparisonFocus.id)) return;
        const selector =
            comparisonFocus.kind === "trigger" ? "[data-plan-compare-trigger]" : `[data-plan-edit="${comparisonFocus.kind}"] input:not(:disabled):not([readonly]), [data-plan-edit="${comparisonFocus.kind}"] textarea:not(:disabled):not([readonly])`;
        const element = editorElement.current?.querySelector<HTMLElement>(selector);
        if (element) {
            element.focus();
            setComparisonFocus(null);
        }
    }, [comparisonFocus, comparisonOpen, busy, tab, candidate?.id]);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            leaveDialog.current?.destroy();
        };
    }, []);
    useEffect(() => {
        setPreviewState(null);
    }, [fingerprint]);
    useEffect(() => {
        setBudget(undefined);
    }, [model]);
    useEffect(() => {
        const updated = workspace?.node;
        if (!updated) return;
        if (updated.revision === baseRef.current?.revision) {
            baseRef.current = updated;
            setBase(updated);
            return;
        }
        if (baseRef.current && snapshotKey(draftRef.current) !== snapshotKey(baseRef.current.draft)) {
            setError("这项规划已在其他位置更新，当前输入已保留。请核对服务端版本后再保存。");
            return;
        }
        setBase(updated);
        setDraft(updated.draft);
    }, [workspace?.node]);
    useEffect(() => {
        if (!submission || !active()) return;
        if (submission.kind === "batch") {
            const batch = workspace?.batches?.find((item) => item.requestId === submission.input.requestId);
            const members = batch && batch.projectId === project.id && batch.nodeId === base?.id ? completeBatchMembers(batch, candidates, submission.input) : null;
            if (members) acceptBatchSubmission(members, submission);
        } else {
            const recovered = candidates.find((item) => item.requestId === submission.input.requestId);
            if (recovered) acceptSubmission(recovered, submission);
        }
    }, [candidates, workspace?.batches, submission]);
    useEffect(() => {
        if (!pendingComparison || !active()) return;
        const result = candidates.find((item) => item.id === pendingComparison.id);
        if (pendingComparison.epoch !== interactionEpoch.current || (result && !["generating", "ready"].includes(result.status))) {
            setPendingComparison(null);
            return;
        }
        if (!result || result.status !== "ready" || !result.refinement || candidate?.id !== result.id || tab !== "candidate" || comparisonOpen) return;
        setComparisonSelection([`refinement:${result.id}`, result.id]);
        setComparisonFocus(null);
        setComparisonOpen(true);
        setPendingComparison(null);
    }, [pendingComparison, candidates, candidate?.id, tab, comparisonOpen]);
    useEffect(() => {
        if (!selectedRunning?.taskId) return;
        const controller = new AbortController();
        void waitForGenerationTask(selectedRunning.taskId, {
            signal: controller.signal,
            useTextEvents: true,
            onTextDelta: (text) => {
                if (!controller.signal.aborted && active()) setStreamed((current) => ({ ...current, [selectedRunning.id]: text }));
            },
            onTaskUpdate: (value) => {
                if (!controller.signal.aborted && active()) setTasks((current) => ({ ...current, [value.id]: value }));
            },
        })
            .then(() => {
                if (controller.signal.aborted || !active()) return;
                void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
                return queryClient.invalidateQueries({ queryKey: ["novel-plan-node", userId, project.id] });
            })
            .catch((cause) => {
                if (!controller.signal.aborted && active()) {
                    setError(errorText(cause));
                    void queryClient.invalidateQueries({ queryKey: ["novel-plan-node", userId, project.id] });
                    void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
                }
            });
        return () => controller.abort();
    }, [selectedRunning?.id, selectedRunning?.taskId, project.id, userId, queryClient]);
    useEffect(() => {
        if (!candidate?.taskId || selectedRunning) return;
        const controller = new AbortController();
        void queryGenerationTask(candidate.taskId, { signal: controller.signal })
            .then((value) => {
                if (!controller.signal.aborted && active()) setTasks((current) => ({ ...current, [value.id]: value }));
            })
            .catch(() => {
                // 候选状态仍由工作区查询提供；账单暂时不可读时不伪造费用。
            });
        return () => controller.abort();
    }, [candidate?.taskId, candidate?.status, candidate?.providerCancelStatus, selectedRunning?.id]);

    const updateNode = (node: NovelPlanNode, reset = true) => {
        if (!active()) return;
        baseRef.current = node;
        setBase(node);
        if (reset) {
            draftRef.current = node.draft;
            setDraft(node.draft);
        }
        queryClient.setQueryData<NovelPlanWorkspace>(["novel-plan-node", userId, project.id, node.id], (data) => (data ? { ...data, node } : { node, candidates: [], versions: [], batches: [] }));
        onNodeSaved(node);
        void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
    };
    const updateCandidate = (value: NovelPlanCandidate) => {
        if (!active()) return;
        queryClient.setQueryData<NovelPlanWorkspace>(queryKey, (data) =>
            data ? { ...data, candidates: data.candidates.some((item) => item.id === value.id) ? data.candidates.map((item) => (item.id === value.id ? value : item)) : [value, ...data.candidates] } : data,
        );
        void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
    };
    const report = (cause: unknown) => {
        if (active()) setError(errorText(cause));
    };
    const run = async (action: string, operation: () => Promise<void>) => {
        if (pending.current) return;
        if (action !== "generate") markInteraction();
        pending.current = true;
        setBusy(action);
        setError(null);
        try {
            await operation();
            if (active() && action !== "preview") void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
        } catch (cause) {
            report(cause);
        } finally {
            pending.current = false;
            if (active()) setBusy(null);
        }
    };
    const saveCandidate = async (item: NovelPlanCandidate) => {
        const edit = editsRef.current[item.id];
        if (!baseRef.current || !edit || candidateKey(edit) === candidateKey(item)) return queryClient.getQueryData<NovelPlanWorkspace>(queryKey)?.candidates.find((value) => value.id === item.id) ?? item;
        const saved = await saveNovelPlanCandidate(project.id, baseRef.current.id, item.id, edit);
        if (!active()) return saved;
        updateCandidate(saved);
        const next = { ...editsRef.current };
        if (next[item.id] && candidateKey(next[item.id]) === candidateKey(edit)) delete next[item.id];
        else if (next[item.id]) next[item.id] = { ...next[item.id], revision: saved.revision };
        editsRef.current = next;
        setEdits(next);
        return saved;
    };
    const saveAll = (): Promise<NovelPlanNode> => {
        if (saving.current) return saving.current;
        const operation = Promise.resolve().then(async () => {
            try {
                const current = baseRef.current;
                const submitted = draftRef.current;
                if (!submitted.title.trim()) throw new Error("请填写规划名称。");
                const saved =
                    current && snapshotKey(submitted) === snapshotKey(current.draft)
                        ? current
                        : current
                          ? await saveNovelPlanNode(project.id, current.id, { revision: current.revision, draft: submitted })
                          : await createNovelPlanNode(project.id, { kind: schema.kind, draft: submitted });
                if (!active()) return saved;
                updateNode(saved, snapshotKey(draftRef.current) === snapshotKey(submitted));
                for (const item of candidates) await saveCandidate(item);
                return saved;
            } finally {
                saving.current = null;
            }
        });
        saving.current = operation;
        return operation;
    };
    const saveAction = () =>
        run("save", async () => {
            const isNew = !baseRef.current;
            const saved = await saveAll();
            if (!active()) return;
            message.success("规划草稿已保存");
            if (isNew) {
                void queryClient.invalidateQueries({ queryKey: ["novel-workbench", userId, project.id] });
                void queryClient.invalidateQueries({ queryKey: ["novels", userId] });
                bypass.current = true;
                onCreated?.(saved);
            }
        });
    const saveActionRef = useRef(saveAction);
    saveActionRef.current = saveAction;
    const guard = dirty || candidatesDirty || refinementDirty || Boolean(busy) || Boolean(submission);
    const blocker = useBlocker(({ currentLocation, nextLocation }) => {
        if (bypass.current) {
            bypass.current = false;
            return false;
        }
        if (!guard || (currentLocation.pathname === nextLocation.pathname && currentLocation.search === nextLocation.search)) return false;
        if (currentLocation.pathname === nextLocation.pathname) {
            const before = new URLSearchParams(currentLocation.search);
            const after = new URLSearchParams(nextLocation.search);
            before.delete("candidate");
            after.delete("candidate");
            if (before.toString() === after.toString()) return false;
        }
        return true;
    });
    const prompted = useRef(false);
    useEffect(() => {
        if (blocker.state !== "blocked" || prompted.current) return;
        if (pending.current || submission) {
            blocker.reset();
            message.info(submission ? "规划请求尚未确认，请先重试本次提交。" : "正在处理规划，请完成后再切换。");
            return;
        }
        prompted.current = true;
        let leaving = false;
        const dialog = modal.confirm({
            title: refinementDirty ? "细化要求尚未提交，仍要离开？" : "保存规划修改后离开？",
            content: refinementDirty ? "未提交的细化要求只保留在当前页面。离开会放弃这些要求；保存只处理规划草稿和候选内容。" : "当前规划或候选仍有未保存内容。",
            okText: refinementDirty ? "保存其他修改并离开" : "保存并离开",
            cancelText: "继续编辑",
            footer: (_, { OkBtn, CancelBtn }) => (
                <>
                    <Button
                        danger
                        disabled={leaving}
                        onClick={() => {
                            if (leaving) return;
                            dialog.destroy();
                            prompted.current = false;
                            blocker.proceed();
                        }}
                    >
                        放弃修改并离开
                    </Button>
                    <CancelBtn />
                    <OkBtn />
                </>
            ),
            onOk: async () => {
                if (leaving) return;
                leaving = true;
                pending.current = true;
                setBusy("save");
                dialog.update({ keyboard: false, cancelButtonProps: { disabled: true } });
                try {
                    if (dirty || candidatesDirty) await saveAll();
                    if (!active()) return;
                    prompted.current = false;
                    blocker.proceed();
                } catch (cause) {
                    report(cause);
                    throw cause;
                } finally {
                    leaving = false;
                    pending.current = false;
                    if (active()) {
                        setBusy(null);
                        dialog.update({ keyboard: true, cancelButtonProps: { disabled: false } });
                    }
                }
            },
            onCancel: () => {
                if (!leaving) {
                    prompted.current = false;
                    blocker.reset();
                }
            },
        });
        leaveDialog.current = dialog;
    }, [blocker, modal, message, submission, refinementDirty]);
    useEffect(() => {
        const unload = (event: BeforeUnloadEvent) => {
            if (guard) {
                event.preventDefault();
                event.returnValue = "";
            }
        };
        const shortcut = (event: KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                void saveActionRef.current();
            }
        };
        window.addEventListener("beforeunload", unload);
        window.addEventListener("keydown", shortcut);
        return () => {
            window.removeEventListener("beforeunload", unload);
            window.removeEventListener("keydown", shortcut);
        };
    }, [guard]);

    const allowedDraftRefs = (node: NovelPlanNode) => draftRefs.filter((ref) => node.issues.some((issue) => issue.nodeId === ref.id && issue.revision === ref.revision));
    const generationInput = (node: NovelPlanNode, source?: NovelPlanCandidate): GenerateNovelPlanInput => {
        return {
            revision: node.revision,
            requestId: crypto.randomUUID(),
            model: modelChoice(model),
            maxOutputTokens,
            scope: source?.scope ?? scope,
            useDraftRefs: source ? source.upstreamRefs.filter((ref) => ref.source === "draft").map((ref) => ({ id: ref.nodeId, revision: ref.revision })) : allowedDraftRefs(node),
            ...(source ? { sourceCandidate: { id: source.id, revision: source.revision }, refinementInstruction: refinementInstruction.trim() } : {}),
            ...(budget !== undefined ? { budgetMicrocredits: budget } : {}),
        };
    };
    const prepareGeneration = async () => {
        if (!refining) {
            const saved = await saveAll();
            return { node: saved, input: generationInput(saved) };
        }
        if (refinementError || !candidate) throw new Error(refinementError ?? "请选择要细化的候选。");
        const latest = queryClient.getQueryData<NovelPlanWorkspace>(queryKey);
        if (latest && latest.candidates.find((item) => item.id === candidate.id)?.revision !== candidate.revision) throw new Error("源候选版本已变化，请核对最新内容后再细化。");
        const source = await saveCandidate(candidate);
        const node = queryClient.getQueryData<NovelPlanWorkspace>(queryKey)?.node ?? baseRef.current;
        if (!node || source.projectId !== project.id || source.nodeId !== node.id || source.status !== "ready" || source.baseRevision !== node.revision) throw new Error("源候选或规划版本已变化，请核对后再细化。");
        return { node, input: generationInput(node, source) };
    };
    const prepareBatch = async () => {
        if (batchError) throw new Error(batchError);
        const node = await saveAll();
        return {
            node,
            input: prepareNovelPlanBatchInput(
                { revision: node.revision, requestId: crypto.randomUUID(), scope, useDraftRefs: allowedDraftRefs(node), maxOutputTokens, ...(budget !== undefined ? { budgetMicrocredits: budget } : {}) },
                batchModels.map((value) => ({ model: modelChoice(value), config: { ...config, model: value, textModel: value } })),
            ),
        };
    };
    const acceptBatchSubmission = (members: NovelPlanCandidate[], request: Extract<PlanSubmission, { kind: "batch" }>) => {
        if (!active() || resolvedBatchRequests.current.has(request.input.requestId)) return;
        resolvedBatchRequests.current.add(request.input.requestId);
        if (request.viewEpoch === interactionEpoch.current && members[0]) {
            setCandidateId(members[0].id);
            setTab("candidate");
            setComparisonSelection(null);
        }
        setSubmission(null);
    };
    const acceptSubmission = (result: NovelPlanCandidate, request: Extract<PlanSubmission, { kind: "single" }>) => {
        if (request.input.sourceCandidate) {
            const sourceId = request.input.sourceCandidate.id;
            setRefinementInstructions((current) => {
                if (current[sourceId]?.trim() !== request.input.refinementInstruction) return current;
                const next = { ...current };
                delete next[sourceId];
                return next;
            });
        }
        if (!request.input.sourceCandidate || interactionEpoch.current === request.viewEpoch) {
            setCandidateId(result.id);
            setTab("candidate");
            if (request.input.sourceCandidate) setPendingComparison({ id: result.id, epoch: request.viewEpoch });
        }
        setSubmission(null);
    };
    const previewAction = () =>
        run("preview", async () => {
            const original = fingerprintRef.current;
            if (batching) {
                const { node, input } = await prepareBatch();
                if (!active()) return;
                const result = await previewNovelPlanBatch(project.id, node.id, input);
                if (active() && original === fingerprintRef.current) setPreviewState({ kind: "batch", value: result, fingerprint: original, nodeRevision: input.revision });
                return;
            }
            const { node, input } = await prepareGeneration();
            if (!active()) return;
            const result = await previewNovelPlan(project.id, node.id, input, { ...config, model, textModel: model });
            if (active() && original === fingerprintRef.current) setPreviewState({ kind: "single", value: result, fingerprint: original, nodeRevision: input.revision, sourceRevision: input.sourceCandidate?.revision });
        });
    const generateAction = () =>
        run("generate", async () => {
            if (running && !submission) return;
            let request = submission;
            if (!request) {
                if (generationError) throw new Error(generationError);
                const viewEpoch = interactionEpoch.current;
                if (batching) {
                    const { input } = await prepareBatch();
                    request = { kind: "batch", input, viewEpoch };
                } else {
                    const { input } = await prepareGeneration();
                    request = { kind: "single", input, config: { ...config, model, textModel: model }, viewEpoch };
                }
                if (!active()) return;
                setSubmission(request);
            }
            try {
                if (request.kind === "batch") {
                    const result = await generateNovelPlanBatch(project.id, baseRef.current!.id, request.input);
                    if (!active() || resolvedBatchRequests.current.has(request.input.requestId)) return;
                    const members = result.batch.projectId === project.id && result.batch.nodeId === baseRef.current!.id ? completeBatchMembers(result.batch, result.candidates, request.input) : null;
                    if (!members) throw new Error("批次结果尚不完整，请重试本次提交以核对全部候选。");
                    queryClient.setQueryData<NovelPlanWorkspace>(queryKey, (data) =>
                        data
                            ? { ...data, batches: [result.batch, ...(data.batches ?? []).filter((item) => item.id !== result.batch.id)], candidates: [...members, ...data.candidates.filter((item) => !members.some((member) => member.id === item.id))] }
                            : data,
                    );
                    setTasks((current) => ({ ...current, ...Object.fromEntries(result.tasks.map((item) => [item.id, item])) }));
                    acceptBatchSubmission(members, request);
                    return;
                }
                const result = await generateNovelPlan(project.id, baseRef.current!.id, request.input, request.config);
                if (!active()) return;
                updateCandidate(result.candidate);
                setTasks((current) => ({ ...current, [result.task.id]: result.task }));
                acceptSubmission(result.candidate, request);
            } catch (cause) {
                if (request.kind === "batch" && resolvedBatchRequests.current.has(request.input.requestId)) return;
                if (active() && cause instanceof ApiError && cause.status && cause.status < 500 && cause.status !== 408) setSubmission(null);
                throw cause;
            }
        });
    const confirmAction = () =>
        run("confirm", async () => {
            const saved = await saveAll();
            if (!active()) return;
            const updated = await confirmNovelPlanNode(project.id, saved.id, { revision: saved.revision, useDraftRefs: allowedDraftRefs(saved) });
            if (!active()) return;
            updateNode(updated);
            setDraftRefs([]);
            message.success("已确认为后续创作依据");
        });
    const adoptAction = () =>
        run("adopt", async () => {
            if (!candidate) return;
            const node = await saveAll();
            if (!active()) return;
            const savedCandidate = await saveCandidate(candidate);
            if (!active()) return;
            if (node.revision !== savedCandidate.baseRevision) throw new Error("当前规划已有修改，请基于最新版本重新生成候选。");
            const confirmed = await modal.confirm({ title: "采用这个规划候选？", content: "候选将更新当前规划草稿，之后仍需确认才能成为后续创作依据。", okText: "采用到草稿", cancelText: "继续对照" });
            if (!confirmed || !active()) return;
            const result = await adoptNovelPlanCandidate(project.id, node.id, savedCandidate.id, { revision: savedCandidate.revision, nodeRevision: node.revision });
            if (!active()) return;
            updateNode(result.node);
            updateCandidate(result.candidate);
            setTab("draft");
            message.success("已采用到规划草稿");
        });
    const applyAction = () =>
        run("apply", async () => {
            if (!base || !linkedChapter) return;
            const confirmed = await modal.confirm({
                title: `将确认稿应用到“${linkedChapter.title || `第 ${linkedChapter.number} 章`}”的章纲？`,
                content: "将更新本章要点，已有正文和摘要保留。当前章节版本会留在历史中。",
                okText: "应用到章纲",
                cancelText: "取消",
            });
            if (!confirmed || !active()) return;
            let chapter: NovelChapter;
            try {
                chapter = await applyNovelPlanToChapter(project.id, base.id, { revision: base.revision, chapterRevision: linkedChapter.revision });
            } catch (cause) {
                if (active() && cause instanceof ApiError && cause.reason === "novel_revision_conflict") await queryClient.invalidateQueries({ queryKey: ["novel-workbench", userId, project.id] });
                throw cause;
            }
            if (active()) {
                onChapterSaved(chapter);
                void queryClient.invalidateQueries({ queryKey: ["novel-chapter", userId, project.id, chapter.id] });
                message.success("已应用到章纲");
            }
        });
    const reloadAction = () =>
        run("reload", async () => {
            if (!base) return;
            const confirmed = await modal.confirm({ title: "重新读取服务端规划？", content: "将放弃当前未保存的规划和候选修改。", okText: "重新读取", cancelText: "保留修改" });
            if (!confirmed || !active()) return;
            const data = await getNovelPlanWorkspace(project.id, base.id);
            if (!active()) return;
            queryClient.setQueryData(queryKey, data);
            editsRef.current = {};
            setEdits({});
            updateNode(data.node);
            setDraftRefs([]);
        });
    const patchDraft = (patch: Partial<NovelPlanDraft>) => {
        markInteraction();
        if (patch.referenceIds !== undefined || patch.parentId !== undefined) setDraftRefs([]);
        setDraft((current) => ({ ...current, ...patch }));
    };
    const patchCandidate = (patch: Partial<Pick<NovelPlanCandidate, "title" | "fields">>) => {
        markInteraction();
        if (candidate) setEdits((current) => ({ ...current, [candidate.id]: { ...(current[candidate.id] ?? { title: candidate.title, fields: candidate.fields, revision: candidate.revision }), ...patch } }));
    };
    const referenceNodes = planning.nodes.filter((node) => node.id !== base?.id);
    const characterIds = referenceNodes.filter((node) => node.kind === "character").map((node) => node.id);
    const hasCharacterReferences = schema.kind === "chapter" || schema.kind === "relationship";
    const latestNode = workspace?.node ?? base;
    const issues = latestNode?.issues ?? [];
    const canEditCandidate = candidate?.status === "ready" || candidate?.status === "invalid";
    const comparisonCandidates = candidates.filter((item) => item.status === "ready" || item.status === "adopted" || item.status === "discarded");
    const comparisonFields = (value: Pick<NovelPlanDraft, "title" | "fields">, coverage: string[] = []) => [
        { key: "__title", label: "名称", content: value.title, covered: coverage.length === 0 },
        ...schema.fields.map((field) => ({ ...field, content: value.fields[field.key] ?? "", covered: coverage.length === 0 || coverage.includes(field.key) })),
    ];
    const draftFields = comparisonFields(draft);
    const editCompared = (id: string) => {
        if (busy) return;
        markInteraction();
        setComparisonOpen(false);
        if (id === "draft") {
            setTab("draft");
            setComparisonFocus({ kind: "draft" });
        } else {
            setCandidateId(id);
            setTab("candidate");
            setComparisonFocus({ kind: "candidate", id });
        }
    };
    const openRefinementComparison = (id: string) => {
        markInteraction();
        setCandidateId(id);
        setTab("candidate");
        setComparisonSelection([`refinement:${id}`, id]);
        setComparisonFocus(null);
        setComparisonOpen(true);
    };
    const comparisonSources = (source: Pick<NovelPlanCandidate, "upstreamRefs" | "referenceSources">) => (
        <div className="novel-plan-comparison-sources">
            {source.upstreamRefs.length ? (
                <details>
                    <summary>规划引用 · {source.upstreamRefs.length} 项</summary>
                    <ul>
                        {source.upstreamRefs.map((ref) => (
                            <li key={ref.nodeId}>
                                {ref.title || planning.nodes.find((node) => node.id === ref.nodeId)?.draft.title || "已不可用的规划"} · v{ref.revision} · {ref.source === "confirmed" ? "确认稿" : "草稿"}
                            </li>
                        ))}
                    </ul>
                </details>
            ) : null}
            <NovelReferenceSources sources={source.referenceSources} />
        </div>
    );
    const refinementDetails = (snapshot: NovelPlanRefinement, id: string) => (
        <details className="novel-plan-refinement">
            <summary>细化来源与要求</summary>
            <div className="novel-plan-status">
                <span>{snapshot.modelLabel}</span>
                <span>{new Date(snapshot.createdAt).toLocaleString()}</span>
                <span>
                    源候选版本 {snapshot.sourceRevision} · 基于规划版本 {snapshot.baseRevision}
                </span>
            </div>
            <p>{snapshot.instruction}</p>
            {comparisonSources(snapshot)}
            {!comparisonOpen && comparisonCandidates.some((item) => item.id === id) ? (
                <Button disabled={Boolean(busy)} onClick={() => openRefinementComparison(id)}>
                    对比细化前后
                </Button>
            ) : null}
        </details>
    );
    const comparisonEntries: NovelComparisonEntry[] = comparisonOpen
        ? [
              {
                  id: "draft",
                  label: "当前草稿",
                  dirty,
                  fields: draftFields,
                  metadata: (
                      <div className="novel-plan-status">
                          <span>{schema.label}</span>
                          <span>版本 {base?.revision}</span>
                          <span>{draftFields.reduce((count, field) => count + Array.from(field.content.replace(/\s/g, "")).length, 0).toLocaleString()} 字</span>
                      </div>
                  ),
                  onEdit: busy ? undefined : () => editCompared("draft"),
                  editLabel: "继续编辑草稿",
              },
              ...comparisonCandidates.flatMap((item): NovelComparisonEntry[] => {
                  const value = edits[item.id] ?? item;
                  const fields = comparisonFields(value, item.scope);
                  const stale = item.baseRevision !== base?.revision;
                  const entry: NovelComparisonEntry = {
                      id: item.id,
                      label: `候选 ${candidates.length - candidates.indexOf(item)} · ${candidateLabels[item.status]}`,
                      dirty: candidateKey(value) !== candidateKey(item),
                      fields,
                      metadata: (
                          <div className="novel-plan-status">
                              <span>{item.modelLabel || "模型未记录"}</span>
                              <span>{new Date(item.createdAt).toLocaleString()}</span>
                              <span>基于版本 {item.baseRevision}</span>
                              <span>{fields.reduce((count, field) => count + (field.covered ? Array.from(field.content.replace(/\s/g, "")).length : 0), 0).toLocaleString()} 字</span>
                          </div>
                      ),
                      sources: (
                          <>
                              {comparisonSources(item)}
                              {item.refinement ? refinementDetails(item.refinement, item.id) : null}
                          </>
                      ),
                      notice: stale ? <Callout tone="warning">规划版本已变化，此候选可对照，不能直接采用。</Callout> : undefined,
                      onEdit: !busy && item.status === "ready" ? () => editCompared(item.id) : undefined,
                      editLabel: "继续编辑候选",
                  };
                  const snapshot = item.refinement;
                  if (!snapshot) return [entry];
                  const snapshotFields = comparisonFields(snapshot, snapshot.scope);
                  return [
                      entry,
                      {
                          id: `refinement:${item.id}`,
                          label: `候选 ${candidates.length - candidates.indexOf(item)} 细化前的版本`,
                          fields: snapshotFields,
                          metadata: (
                              <div className="novel-plan-status">
                                  <span>{snapshot.modelLabel}</span>
                                  <span>{new Date(snapshot.createdAt).toLocaleString()}</span>
                                  <span>
                                      源候选版本 {snapshot.sourceRevision} · 基于规划版本 {snapshot.baseRevision}
                                  </span>
                                  <span>{snapshotFields.reduce((count, field) => count + (field.covered ? Array.from(field.content.replace(/\s/g, "")).length : 0), 0).toLocaleString()} 字</span>
                              </div>
                          ),
                          sources: comparisonSources(snapshot),
                          notice: <p className="novel-plan-refinement-instruction">本轮要求：{snapshot.instruction}</p>,
                      },
                  ];
              }),
          ]
        : [];
    const openComparison = () => {
        markInteraction();
        const peer = candidate?.batchId ? comparisonCandidates.find((item) => item.id !== candidate.id && item.batchId === candidate.batchId) : undefined;
        setComparisonSelection((current) => current ?? (peer && candidate ? [candidate.id, peer.id] : ["draft", candidateId ?? comparisonCandidates[0]?.id ?? ""]));
        setTab("candidate");
        setComparisonFocus(null);
        setComparisonOpen(true);
    };

    return (
        <div className="novel-plan-editor" ref={editorElement}>
            <header className="novel-plan-editor-heading">
                <div>
                    <h2>{base ? base.draft.title : `新建${schema.label}`}</h2>
                    <p>{schema.description}</p>
                </div>
                <div className="novel-toolbar-actions">
                    <Button icon={<Save className="size-4" />} disabled={Boolean(busy)} loading={busy === "save"} onClick={() => void saveAction()}>
                        保存草稿
                    </Button>
                    {base ? (
                        <Button type="primary" icon={<Check className="size-4" />} disabled={Boolean(busy)} loading={busy === "confirm"} onClick={() => void confirmAction()}>
                            确认规划
                        </Button>
                    ) : null}
                </div>
            </header>
            <div className="novel-plan-status" role="status">
                <span>{dirty || candidatesDirty ? "有未保存修改" : base ? "已保存" : "尚未保存"}</span>
                {refinementDirty ? <span>有未提交的细化要求</span> : null}
                {base ? (
                    <span>
                        版本 {base.revision} · {nodeStatus(latestNode ?? base)}
                    </span>
                ) : null}
                <span>生成语言：{SUPPORTED_LOCALES.find((locale) => locale.code === project.settings.language)?.label ?? project.settings.language}</span>
            </div>
            {error ? (
                <Callout
                    tone="error"
                    role="alert"
                    action={
                        base ? (
                            <Button onClick={() => void reloadAction()} disabled={Boolean(busy)}>
                                核对服务端版本
                            </Button>
                        ) : undefined
                    }
                >
                    {error}
                </Callout>
            ) : null}
            {dependents.length ? <Callout tone="warning">这项规划的变更影响：{dependents.map((node) => node.draft.title).join("、")}。请在对应规划中核对引用。</Callout> : null}
            {base ? (
                <div className="novel-plan-tabs">
                    <SegmentedControl
                        ariaLabel="规划内容"
                        value={tab}
                        onChange={(nextTab) => {
                            markInteraction();
                            setComparisonOpen(false);
                            setTab(nextTab);
                        }}
                        options={[
                            { value: "draft", label: "当前草稿" },
                            { value: "confirmed", label: "确认稿" },
                            { value: "candidate", label: `AI 候选稿${candidates.length ? ` (${candidates.length})` : ""}` },
                        ]}
                    />
                    <div className="novel-toolbar-actions">
                        {!comparisonOpen ? (
                            <Button data-plan-compare-trigger icon={<Columns2 className="size-4" />} disabled={Boolean(busy) || !comparisonCandidates.length} onClick={openComparison}>
                                {comparisonSelection ? "返回比较" : "比较候选"}
                            </Button>
                        ) : null}
                        <Button
                            icon={<History className="size-4" />}
                            onClick={() => {
                                markInteraction();
                                setHistoryOpen(true);
                            }}
                        >
                            历史版本
                        </Button>
                    </div>
                </div>
            ) : null}
            {comparisonOpen && base && comparisonSelection ? (
                <NovelCandidateComparison
                    entries={comparisonEntries}
                    selection={comparisonSelection}
                    onSelect={(side, id) => {
                        markInteraction();
                        setComparisonSelection((current) => (current ? (side === 0 ? [id, current[1]] : [current[0], id]) : null));
                    }}
                    onClose={() => {
                        markInteraction();
                        setComparisonOpen(false);
                        setComparisonFocus({ kind: "trigger" });
                    }}
                    notice={<p>采用候选只更新本项{schema.label}草稿，确认后才会作为后续创作依据。</p>}
                />
            ) : tab === "confirmed" && base ? (
                base.confirmed ? (
                    <>
                        <SnapshotView projectId={project.id} draft={base.confirmed} schema={schema} planning={planning} chapters={chapters} />
                        <div className="novel-toolbar-actions">
                            {schema.kind === "chapter" ? (
                                <>
                                    <Button type="primary" disabled={Boolean(busy) || dirty || base.confirmedRevision !== base.revision || !linkedChapter || issues.length > 0} loading={busy === "apply"} onClick={() => void applyAction()}>
                                        应用到章纲
                                    </Button>
                                    {linkedChapter ? (
                                        <Button icon={<BookOpenText className="size-4" />} onClick={() => onOpenChapter(linkedChapter.id)}>
                                            打开正文
                                        </Button>
                                    ) : (
                                        <span>在草稿中选择关联章节后确认。</span>
                                    )}
                                </>
                            ) : null}
                        </div>
                    </>
                ) : (
                    <EmptyState icon={Check} title="尚未确认这项规划" description="先完成草稿，再点击“确认规划”，后续阶段即可引用。" />
                )
            ) : tab === "candidate" && base ? (
                <section className="novel-plan-candidates" data-plan-edit="candidate">
                    {candidate ? (
                        <>
                            <Select
                                aria-label="选择规划候选"
                                disabled={Boolean(busy)}
                                value={candidate.id}
                                onChange={(id) => {
                                    markInteraction();
                                    setCandidateId(id);
                                }}
                                options={candidates.map((item) => ({
                                    value: item.id,
                                    label: `${item.modelLabel} · ${candidateLabels[item.status]}${item.batchId ? ` · 批次第 ${(item.batchIndex ?? 0) + 1} 份` : ""} · ${new Date(item.createdAt).toLocaleString()}`,
                                }))}
                            />
                            <div className="novel-plan-status">
                                <span>{candidateLabels[candidate.status]}</span>
                                <span>{candidate.modelLabel}</span>
                                <span>基于版本 {candidate.baseRevision}</span>
                                {task?.id === candidate.taskId && task.billing ? <span>{taskBillingLabel(task.billing)}</span> : null}
                            </div>
                            {selectedBatch ? (
                                <div className="novel-plan-batch-status" role="status" aria-live="polite">
                                    <p>
                                        本批 {selectedBatch.candidateCount} 份 · {batchStatusLabels[selectedBatch.status]} · 已完成 {selectedBatch.completedCount} · 进行中 {selectedBatch.activeCount} · 失败 {selectedBatch.failedCount} · 已取消{" "}
                                        {selectedBatch.cancelledCount}
                                    </p>
                                    <p>
                                        {selectedBatch.estimatedMicrocredits === null ? "本批包含供应商结算模型，无法合计全部费用。" : `本批预授权 ${formatCredits(selectedBatch.estimatedMicrocredits, 6)} 积分，实际费用以各任务账单为准。`}
                                        {selectedBatch.budgetMicrocredits > 0 ? ` 批次预算 ${formatCredits(selectedBatch.budgetMicrocredits, 6)} 积分。` : ""}
                                    </p>
                                    {batchMembers.length !== selectedBatch.candidateCount ? <p>部分候选信息尚未同步，请等待刷新。</p> : null}
                                    <p>每份结果分别编辑和采用；停止生成只作用于当前选中的候选。</p>
                                </div>
                            ) : null}
                            {candidate.error || candidate.taskError ? (
                                <Callout tone="error" role="alert">
                                    {candidate.error || candidate.taskError}
                                </Callout>
                            ) : null}
                            <NovelReferenceSources sources={candidate.referenceSources} />
                            {candidate.refinement ? refinementDetails(candidate.refinement, candidate.id) : null}
                            {candidate.baseRevision !== base.revision && canEditCandidate ? <Callout tone="warning">规划已更新，这个候选不能覆盖当前草稿。可以保留查看，或基于新版本重新生成。</Callout> : null}
                            {candidate.status === "generating" ? (
                                <>
                                    <p role="status">正在生成规划候选，完成后可编辑和采用。</p>
                                    <Input.TextArea aria-label="正在生成的规划" readOnly value={streamed[candidate.id] ?? ""} autoSize={{ minRows: 8, maxRows: 20 }} />
                                </>
                            ) : (
                                <>
                                    <label className="novel-field">
                                        <span>候选名称</span>
                                        <Input
                                            aria-label="候选名称"
                                            disabled={Boolean(busy) || !canEditCandidate || candidate.scope.length > 0}
                                            value={edited?.title ?? candidate.title}
                                            onChange={(event) => patchCandidate({ title: event.target.value })}
                                        />
                                    </label>
                                    {schema.fields
                                        .filter((field) => !candidate.scope.length || candidate.scope.includes(field.key))
                                        .map((field) => (
                                            <label key={field.key} className="novel-field">
                                                <span>{field.label}</span>
                                                <Input.TextArea
                                                    aria-label={`候选${field.label}`}
                                                    value={(edited?.fields ?? candidate.fields)[field.key] ?? ""}
                                                    readOnly={!canEditCandidate}
                                                    disabled={Boolean(busy)}
                                                    autoSize={{ minRows: 3, maxRows: 14 }}
                                                    onChange={(event) => patchCandidate({ fields: { ...(edited?.fields ?? candidate.fields), [field.key]: event.target.value } })}
                                                />
                                            </label>
                                        ))}
                                </>
                            )}
                            <div className="novel-toolbar-actions">
                                {canEditCandidate ? (
                                    <>
                                        <Button
                                            icon={<Save className="size-4" />}
                                            disabled={Boolean(busy)}
                                            onClick={() =>
                                                void run("save-candidate", async () => {
                                                    await saveCandidate(candidate);
                                                    message.success("候选已保存");
                                                })
                                            }
                                        >
                                            保存候选
                                        </Button>
                                        <Button type="primary" disabled={Boolean(busy) || candidate.baseRevision !== base.revision || candidate.status !== "ready"} onClick={() => void adoptAction()}>
                                            采用到草稿
                                        </Button>
                                        <Button
                                            disabled={Boolean(busy)}
                                            onClick={() =>
                                                void run("discard", async () => {
                                                    const saved = await saveCandidate(candidate);
                                                    updateCandidate(await discardNovelPlanCandidate(project.id, base.id, candidate.id, { revision: saved.revision }));
                                                })
                                            }
                                        >
                                            舍弃候选
                                        </Button>
                                    </>
                                ) : null}
                                {candidate.status === "generating" || candidate.providerCancelStatus === "requested" ? (
                                    <Button
                                        icon={<Square className="size-4" />}
                                        disabled={Boolean(busy) || candidate.providerCancelStatus === "requested"}
                                        onClick={() =>
                                            void run("cancel", async () => {
                                                await cancelGenerationTask(candidate.taskId);
                                                await queryClient.invalidateQueries({ queryKey });
                                            })
                                        }
                                    >
                                        {candidate.providerCancelStatus === "requested" ? "正在确认取消" : "停止生成"}
                                    </Button>
                                ) : null}
                            </div>
                        </>
                    ) : candidateId !== null ? (
                        <WorkspaceErrorState
                            title="规划候选不存在"
                            description="这个候选已删除或不属于当前规划，请重新选择。"
                            onRetry={() => {
                                if (candidates[0]) setCandidateId(candidates[0].id);
                                else
                                    setParams(
                                        (current) => {
                                            const next = new URLSearchParams(current);
                                            next.delete("candidate");
                                            return next;
                                        },
                                        { replace: true },
                                    );
                            }}
                        />
                    ) : (
                        <EmptyState icon={Sparkles} title="还没有规划候选" description="在下方选择本次要完善的内容，生成后先对照，再决定是否采用。" />
                    )}
                </section>
            ) : (
                <fieldset disabled={Boolean(busy)} className="novel-plan-fields" data-plan-edit="draft">
                    <label className="novel-field">
                        <span>名称</span>
                        <Input aria-label="规划名称" value={draft.title} onChange={(event) => patchDraft({ title: event.target.value })} maxLength={200} />
                    </label>
                    <div className="novel-plan-links">
                        {schema.parentKinds.length ? (
                            <label className="novel-field">
                                <span>所属规划</span>
                                <Select
                                    aria-label="所属规划"
                                    disabled={Boolean(busy)}
                                    allowClear
                                    value={draft.parentId || undefined}
                                    onChange={(id) => patchDraft({ parentId: id ?? "", referenceIds: draft.referenceIds.filter((value) => value !== id) })}
                                    options={referenceNodes.filter((node) => schema.parentKinds.includes(node.kind)).map((node) => ({ value: node.id, label: `${schemaFor(node.kind)} · ${node.draft.title}` }))}
                                    placeholder="可省略卷与单元，直接选择总纲"
                                    optionFilterProp="label"
                                    showSearch
                                />
                            </label>
                        ) : null}
                        <label className="novel-field">
                            <span>引用的设定与规划</span>
                            <Select
                                aria-label="引用的设定与规划"
                                disabled={Boolean(busy)}
                                mode="multiple"
                                value={draft.referenceIds.filter((id) => !hasCharacterReferences || !characterIds.includes(id))}
                                onChange={(referenceIds) => patchDraft({ referenceIds: [...draft.referenceIds.filter((id) => hasCharacterReferences && characterIds.includes(id)), ...referenceIds] })}
                                options={referenceNodes.filter((node) => node.id !== draft.parentId && (!hasCharacterReferences || node.kind !== "character")).map((node) => ({ value: node.id, label: `${schemaFor(node.kind)} · ${node.draft.title}` }))}
                                optionFilterProp="label"
                                placeholder="选择本项涉及的人物、地点或其他依据"
                            />
                        </label>
                    </div>
                    {schema.kind === "chapter" ? (
                        <label className="novel-field">
                            <span>关联正文章节</span>
                            <Select
                                aria-label="关联正文章节"
                                disabled={Boolean(busy)}
                                allowClear
                                value={draft.chapterId || undefined}
                                onChange={(id) => patchDraft({ chapterId: id ?? "" })}
                                options={chapters.map((chapter) => ({ value: chapter.id, label: `第 ${chapter.number} 章 · ${chapter.title || "未命名"}` }))}
                                placeholder="选择已有章节，确认后可应用到章纲"
                            />
                        </label>
                    ) : null}
                    {hasCharacterReferences ? (
                        <label className="novel-field">
                            <span>{schema.kind === "chapter" ? "出场人物" : "关联人物"}</span>
                            <Select
                                aria-label={schema.kind === "chapter" ? "出场人物" : "关联人物"}
                                mode="multiple"
                                disabled={Boolean(busy)}
                                value={draft.referenceIds.filter((id) => characterIds.includes(id))}
                                onChange={(ids: string[]) => patchDraft({ referenceIds: [...draft.referenceIds.filter((id) => !characterIds.includes(id)), ...ids] })}
                                options={referenceNodes.filter((node) => node.kind === "character").map((node) => ({ value: node.id, label: node.draft.title }))}
                                optionFilterProp="label"
                                placeholder="选择人物档案"
                            />
                        </label>
                    ) : null}
                    {schema.fields.map((field) => (
                        <label key={field.key} className="novel-field">
                            <span>{field.label}</span>
                            <Input.TextArea aria-label={field.label} value={draft.fields[field.key] ?? ""} onChange={(event) => patchDraft({ fields: { ...draft.fields, [field.key]: event.target.value } })} autoSize={{ minRows: 8, maxRows: 16 }} />
                        </label>
                    ))}
                    <div className="novel-plan-links">
                        <label className="novel-field">
                            <span>规划方法</span>
                            <Select aria-label="规划方法" disabled={Boolean(busy)} value={draft.strategy} onChange={(strategy) => patchDraft({ strategy })} options={planning.strategies.map((item) => ({ value: item.id, label: item.label }))} />
                        </label>
                        <p className="novel-plan-method">{planning.strategies.find((item) => item.id === draft.strategy)?.description}</p>
                    </div>
                    <label className="novel-field">
                        <span>写作指导</span>
                        <Input.TextArea aria-label="规划写作指导" value={draft.instruction} onChange={(event) => patchDraft({ instruction: event.target.value })} placeholder="写下希望保留、调整或避免的内容" autoSize={{ minRows: 4, maxRows: 10 }} />
                    </label>
                    <NovelReferencePicker projectId={project.id} value={draft.referenceRefs ?? []} onChange={(referenceRefs) => patchDraft({ referenceRefs })} targetKind={schema.kind} disabled={Boolean(busy) || Boolean(submission)} />
                </fieldset>
            )}
            {base && !comparisonOpen ? (
                <section className="novel-plan-generation" aria-label="生成规划候选">
                    <h3>完善这项规划</h3>
                    {issues.length && !refining ? (
                        <Callout tone="warning">
                            <div className="novel-plan-issues">
                                <p>以下引用需要核对。先确认对应规划，或逐项选择本次使用当前草稿。</p>
                                {issues.map((issue) => (
                                    <Checkbox
                                        key={`${issue.nodeId}:${issue.reason}`}
                                        disabled={Boolean(busy) || Boolean(submission)}
                                        checked={draftRefs.some((ref) => ref.id === issue.nodeId && ref.revision === issue.revision)}
                                        onChange={(event) => {
                                            markInteraction();
                                            setDraftRefs((current) => (event.target.checked ? [...current.filter((ref) => ref.id !== issue.nodeId), { id: issue.nodeId, revision: issue.revision }] : current.filter((ref) => ref.id !== issue.nodeId)));
                                        }}
                                    >
                                        {issue.title} · {issueLabels[issue.reason]} · 使用草稿 v{issue.revision}
                                    </Checkbox>
                                ))}
                            </div>
                        </Callout>
                    ) : null}
                    <fieldset disabled={Boolean(busy) || Boolean(submission)} className="novel-plan-generation-fields">
                        <label className="novel-field">
                            <span>生成依据</span>
                            <Select
                                aria-label="规划生成依据"
                                disabled={Boolean(busy) || Boolean(submission)}
                                value={generationSource}
                                onChange={(value) => {
                                    markInteraction();
                                    setGenerationSource(value);
                                }}
                                options={[
                                    { value: "draft", label: "当前草稿" },
                                    { value: "candidate", label: singleSubmission?.input.sourceCandidate ? "上次提交的候选" : "当前候选", disabled: !candidate && !singleSubmission?.input.sourceCandidate },
                                ]}
                            />
                        </label>
                        {!refining ? (
                            <label className="novel-field">
                                <span>生成方式</span>
                                <Select
                                    aria-label="规划生成方式"
                                    value={generationMode}
                                    disabled={Boolean(busy) || Boolean(submission)}
                                    options={[
                                        { value: "single", label: "单模型" },
                                        { value: "batch", label: "多模型对比" },
                                    ]}
                                    onChange={(value) => {
                                        markInteraction();
                                        setGenerationMode(value);
                                        setBudget(undefined);
                                        if (value === "batch" && batchModels.length === 0) setBatchModels([model, ""]);
                                    }}
                                />
                            </label>
                        ) : null}
                        {refining ? (
                            <>
                                <p className="novel-plan-note">
                                    {singleSubmission?.input.sourceCandidate
                                        ? `待确认请求沿用此前选定的候选版本 ${singleSubmission.input.sourceCandidate.revision} 与细化要求。`
                                        : candidate
                                          ? `来源：${candidate.title} · 候选版本 ${candidate.revision}。修改范围、规划引用及草稿引用许可继承此候选。`
                                          : "请先选择要细化的候选。"}
                                </p>
                                {!submission && candidate ? comparisonSources(candidate) : null}
                                <label className="novel-field">
                                    <span>细化要求</span>
                                    <Input.TextArea
                                        aria-label="细化要求"
                                        value={singleSubmission?.input.sourceCandidate ? singleSubmission.input.refinementInstruction : refinementInstruction}
                                        disabled={Boolean(busy) || Boolean(submission) || !candidate}
                                        onChange={(event) => {
                                            markInteraction();
                                            if (candidate) setRefinementInstructions((current) => ({ ...current, [candidate.id]: event.target.value }));
                                        }}
                                        autoSize={{ minRows: 3, maxRows: 8 }}
                                        placeholder="说明希望保留、加强或调整的内容"
                                    />
                                </label>
                                {refinementError && (refinementInstruction.trim() || candidate?.status !== "ready" || candidate.baseRevision !== latestNode?.revision) && !submission ? <Callout tone="warning">{refinementError}</Callout> : null}
                                {dirty && !submission ? <p className="novel-plan-note">本次使用已保存的规划和源候选；当前草稿中的未保存修改会保留。</p> : null}
                            </>
                        ) : null}
                        {batching ? (
                            <>
                                <p className="novel-plan-note">选择 2 至 3 个不同的文本模型，每个模型生成一份候选，共用当前草稿、修改范围和引用资料。</p>
                                <div className="novel-plan-batch-models" data-count={batchSubmission?.input.models.length ?? batchModels.length}>
                                    {batchSubmission
                                        ? batchSubmission.input.models.map((item, index) => (
                                              <div className="novel-field" key={index}>
                                                  <span>文本模型 {index + 1}</span>
                                                  <p>{item.model.label || item.model.modelKey || item.model.logicalModelId}</p>
                                              </div>
                                          ))
                                        : batchModels.map((value, index) => (
                                              <label className="novel-field" key={index}>
                                                  <span>文本模型 {index + 1}</span>
                                                  <ModelPicker
                                                      config={config}
                                                      value={value}
                                                      capability="text"
                                                      fullWidth
                                                      placeholder={`选择文本模型 ${index + 1}`}
                                                      modelDisabledReason={(option) => (batchModels.some((other, position) => position !== index && other && modelIdentity(other) === modelIdentity(option)) ? "本批已选择此模型" : "")}
                                                      onChange={(nextModel) => {
                                                          if (pending.current || submission) return;
                                                          markInteraction();
                                                          setBatchModels((current) => current.map((item, position) => (position === index ? nextModel : item)));
                                                      }}
                                                  />
                                              </label>
                                          ))}
                                </div>
                            </>
                        ) : null}
                        <div className="novel-plan-links">
                            {batching ? (
                                <label className="novel-field">
                                    <span>候选数量</span>
                                    <Select
                                        aria-label="规划候选数量"
                                        value={batchSubmission?.input.models.length ?? batchModels.length}
                                        disabled={Boolean(busy) || Boolean(submission)}
                                        options={[
                                            { value: 2, label: "2 份" },
                                            { value: 3, label: "3 份" },
                                        ]}
                                        onChange={(count) => {
                                            markInteraction();
                                            setBatchModels((current) => Array.from({ length: count }, (_, index) => current[index] ?? ""));
                                        }}
                                    />
                                </label>
                            ) : (
                                <label className="novel-field">
                                    <span>文本模型</span>
                                    <ModelPicker
                                        config={config}
                                        value={model}
                                        onChange={(value) => {
                                            if (!pending.current && !submission) {
                                                markInteraction();
                                                setSelectedModel(value);
                                            }
                                        }}
                                        capability="text"
                                        fullWidth
                                    />
                                </label>
                            )}
                            <label className="novel-field">
                                <span>本次修改范围</span>
                                <Select
                                    aria-label="规划修改范围"
                                    disabled={Boolean(busy) || Boolean(submission) || refining}
                                    mode="multiple"
                                    value={submission?.input.scope ?? (refining ? (candidate?.scope ?? []) : scope)}
                                    onChange={(value) => {
                                        markInteraction();
                                        setScope(value);
                                    }}
                                    options={schema.fields.map((field) => ({ value: field.key, label: field.label }))}
                                    placeholder={refining ? "继承源候选：整项规划" : "留空表示整项规划"}
                                />
                            </label>
                        </div>
                        {generationError && !submission ? <Callout tone="warning">{generationError}</Callout> : null}
                        {batching || preview?.budgetSupported || budget !== undefined ? (
                            <label className="novel-field">
                                <span>{batching ? "整批预算（积分，留空不额外限制）" : "本次预算（积分，留空不额外限制）"}</span>
                                <InputNumber
                                    aria-label="规划生成预算"
                                    disabled={Boolean(busy) || Boolean(submission)}
                                    value={(submission ? submission.input.budgetMicrocredits : budget) === undefined ? null : (submission ? submission.input.budgetMicrocredits! : budget!) / 1000000}
                                    min={0.000001}
                                    precision={6}
                                    onChange={(value) => {
                                        markInteraction();
                                        setBudget(value === null ? undefined : Math.round(value * 1000000));
                                    }}
                                />
                            </label>
                        ) : null}
                    </fieldset>
                    <div className="novel-toolbar-actions">
                        <Button icon={<Eye className="size-4" />} disabled={Boolean(busy) || Boolean(submission) || Boolean(generationError)} loading={busy === "preview"} onClick={() => void previewAction()}>
                            {batching ? "保存并预览批次" : refining ? "保存候选并预览" : "保存并预览"}
                        </Button>
                        <Button type="primary" icon={<Sparkles className="size-4" />} disabled={Boolean(busy) || (!submission && (running || Boolean(generationError)))} loading={busy === "generate"} onClick={() => void generateAction()}>
                            {submission ? "重试本次提交" : batching ? `生成 ${batchModels.length} 份规划候选` : refining ? "生成细化候选" : "生成规划候选"}
                        </Button>
                    </div>
                    {submission ? <Callout tone="warning">上次提交结果尚未确认。重试会沿用同一请求，避免重复创建任务。</Callout> : null}
                    <Collapse
                        items={[
                            {
                                key: "preview",
                                label: "生成参数与提示词",
                                children: (
                                    <div className="novel-plan-fields">
                                        <label className="novel-field">
                                            <span>输出上限（Token）</span>
                                            <InputNumber
                                                aria-label="规划输出上限"
                                                value={maxOutputTokens || (batching ? null : modelOutputLimit)}
                                                placeholder="各模型最大输出"
                                                min={64}
                                                max={modelOutputLimit}
                                                precision={0}
                                                disabled={Boolean(busy) || Boolean(submission)}
                                                onChange={(value) => {
                                                    markInteraction();
                                                    setMaxOutputTokens(value ?? 0);
                                                }}
                                            />
                                        </label>
                                        {preview ? (
                                            <>
                                                <p>
                                                    实际引用 {preview.references.length} 项 · 输入 {preview.inputCharacters.toLocaleString()} 字。
                                                    {preview.estimatedMicrocredits === null
                                                        ? batchPreview
                                                            ? "本批包含供应商结算模型，无法合计全部费用，也不能使用整批积分预算。"
                                                            : "该渠道由供应商结算。"
                                                        : `${batchPreview ? "整批" : "本次"}预授权 ${formatCredits(preview.estimatedMicrocredits, 6)} 积分，实际费用以任务账单为准。`}
                                                </p>
                                                {batchPreview ? (
                                                    <ul className="novel-reference-list" aria-label="批次模型费用">
                                                        {batchPreview.models.map((item) => (
                                                            <li key={item.index}>
                                                                <span>
                                                                    {item.index + 1}. {item.modelLabel}
                                                                </span>
                                                                <span>{item.estimatedMicrocredits === null ? "供应商结算，费用未知" : `预授权 ${formatCredits(item.estimatedMicrocredits, 6)} 积分`}</span>
                                                            </li>
                                                        ))}
                                                    </ul>
                                                ) : null}
                                                <ul className="novel-reference-list">
                                                    {preview.references.map((ref, index) => (
                                                        <li key={`${ref.id}:${index}`}>
                                                            <span>
                                                                {ref.title}
                                                                {ref.revision ? ` · v${ref.revision}` : ""}
                                                            </span>
                                                            <span>{ref.characters} 字</span>
                                                        </li>
                                                    ))}
                                                </ul>
                                                <Input.TextArea aria-label="规划提示词预览" readOnly value={preview.prompt} autoSize={{ minRows: 8, maxRows: 18 }} />
                                            </>
                                        ) : (
                                            <p>保存并预览后可核对实际引用、提示词和费用。</p>
                                        )}
                                    </div>
                                ),
                            },
                        ]}
                    />
                </section>
            ) : !base ? (
                <p className="novel-plan-note">保存草稿后可生成候选，也可以继续手写并确认。</p>
            ) : null}
            <AppDrawer title="规划历史版本" open={historyOpen} onClose={() => setHistoryOpen(false)} size="large">
                <div className="novel-plan-fields">
                    {version ? (
                        <>
                            <Select
                                aria-label="选择规划历史版本"
                                disabled={Boolean(busy)}
                                value={version.id}
                                onChange={setVersionId}
                                options={workspace?.versions.map((item) => ({ value: item.id, label: `版本 ${item.revision} · ${new Date(item.createdAt).toLocaleString()}` }))}
                            />
                            <SnapshotView projectId={project.id} draft={version.draft} schema={schema} planning={planning} chapters={chapters} />
                            <Button
                                icon={<RotateCcw className="size-4" />}
                                disabled={Boolean(busy)}
                                onClick={() =>
                                    void run("restore", async () => {
                                        const confirmed = await modal.confirm({ title: `恢复规划版本 ${version.revision}？`, content: "当前修改会先保存，再恢复为新草稿版本。恢复后需重新确认。", okText: "保存并恢复", cancelText: "取消" });
                                        if (!confirmed || !active()) return;
                                        const saved = await saveAll();
                                        if (!active()) return;
                                        const restored = await restoreNovelPlanVersion(project.id, saved.id, version.id, { revision: saved.revision });
                                        if (!active()) return;
                                        updateNode(restored);
                                        setTab("draft");
                                        setHistoryOpen(false);
                                    })
                                }
                            >
                                恢复为草稿
                            </Button>
                        </>
                    ) : (
                        <EmptyState icon={History} title="暂无历史版本" description="规划保存后会保留版本，便于对照与恢复。" />
                    )}
                </div>
            </AppDrawer>
        </div>
    );
}

function SnapshotView({ projectId, draft, schema, planning, chapters }: { projectId: string; draft: NovelPlanDraft; schema: NovelPlanSchema; planning: NovelPlanning; chapters: NovelChapter[] }) {
    const sourceName = (id: string) => planning.nodes.find((node) => node.id === id)?.draft.title ?? "已不可用的规划";
    return (
        <article className="novel-plan-snapshot">
            <h3>{draft.title}</h3>
            {draft.parentId ? (
                <section>
                    <h4>所属规划</h4>
                    <p>{sourceName(draft.parentId)}</p>
                </section>
            ) : null}
            {draft.referenceIds.length ? (
                <section>
                    <h4>引用的设定与规划</h4>
                    <p>{draft.referenceIds.map(sourceName).join("、")}</p>
                </section>
            ) : null}
            {draft.chapterId ? (
                <section>
                    <h4>关联正文章节</h4>
                    <p>{chapters.find((chapter) => chapter.id === draft.chapterId)?.title || "未命名章节"}</p>
                </section>
            ) : null}
            {schema.fields.map((field) => (
                <section key={field.key}>
                    <h4>{field.label}</h4>
                    <p>{draft.fields[field.key] || "未填写"}</p>
                </section>
            ))}
            <section>
                <h4>规划方法</h4>
                <p>{planning.strategies.find((strategy) => strategy.id === draft.strategy)?.label}</p>
            </section>
            {draft.instruction ? (
                <section>
                    <h4>写作指导</h4>
                    <p>{draft.instruction}</p>
                </section>
            ) : null}
            {draft.referenceRefs?.length ? <NovelReferencePicker projectId={projectId} value={draft.referenceRefs} targetKind={schema.kind} readOnly /> : null}
        </article>
    );
}
