import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Dropdown, Input, Select, Switch } from "antd";
import {
    ArrowDown,
    ArrowLeft,
    ArrowUp,
    BookOpenText,
    ChartNoAxesCombined,
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ClipboardCheck,
    Columns2,
    FileText,
    Focus,
    History,
    List,
    PanelLeftClose,
    PanelLeftOpen,
    Palette,
    MessageSquare,
    Plus,
    ReceiptText,
    RotateCcw,
    Save,
    Search,
    Settings2,
    Sparkles,
    Square,
    Trash2,
    X,
} from "lucide-react";
import { Link, useBlocker, useLocation, useNavigate, useParams, useSearchParams } from "react-router";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { ModelPicker } from "@/components/model-picker";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import {
    adoptNovelCandidate,
    createNovelChapter,
    discardNovelCandidate,
    generateNovelCandidate,
    generateNovelChapterBatch,
    getNovelChapterWorkspace,
    getNovelPlanning,
    getNovelProject,
    getNovelStory,
    previewNovelWriting,
    previewNovelChapterBatch,
    prepareNovelChapterBatchInput,
    restoreNovelChapterVersion,
    saveNovelCandidate,
    saveNovelChapter,
    type GenerateNovelCandidateInput,
    type GenerateNovelChapterBatchInput,
    type NovelAuditEvidence,
    type NovelAuditIssue,
    type NovelAuditReport,
    type NovelChapter,
    type NovelChapterCandidate,
    type NovelChapterBatch,
    type NovelChapterBatchPreview,
    type NovelChapterVersion,
    type NovelChapterWorkspace,
    type NovelModelChoice,
    type NovelProject,
    type NovelReviewTarget,
    type NovelWritingOperation,
    type NovelWritingContext,
    type NovelWritingPreview,
} from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { cancelGenerationTask, queryGenerationTask, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { useGlobalAgentStore, type AgentNovelContext, type AgentNovelChapterState, type AgentNovelPlanState } from "@/stores/use-global-agent-store";
import { activeNovelAgentSource, isNovelAgentSource, novelAgentSourceParams, type NovelAgentSource } from "@/lib/novel-agent-source";
import { useNovelChapterDraft } from "./use-novel-chapter-draft";
import { NovelProseEditor, type NovelEditorSnapshot, type NovelProseEditorHandle } from "./novel-prose-editor";
import { defaultWritingOperation, NovelWritingAssistant, writingModeLabels, writingOperationLabels } from "./novel-writing-assistant";
import { NovelTransfer } from "./novel-transfer";
import { NovelWritingLibrary, type NovelWritingPreset } from "./novel-writing-library";
import { NovelWritingProgress } from "./novel-writing-progress";
import { NovelTaskHistory } from "./novel-task-history";
import { NovelWritingRun, novelWorkflowPhaseLabel, novelWorkflowStatusLabel, useNovelWorkflows } from "./novel-writing-run";
import { NovelSettingLookup } from "./novel-setting-lookup";
import { NovelPlanningWorkspace } from "./novel-planning-workspace";
import { NovelReferenceWorkspace } from "./novel-reference-workspace";
import { NovelReferenceSources } from "./novel-reference-picker";
import { NovelStoryWorkspace } from "./novel-story-workspace";
import { NovelStorySources } from "./novel-story-picker";
import { NovelAuditPanel } from "./novel-audit-panel";
import { NovelReviewWorkspace } from "./novel-review-workspace";
import { NovelCandidateComparison, type NovelComparisonEntry } from "./novel-candidate-comparison";
import { emptyAgentWritingContext, NovelAgentContextDrawer } from "./novel-agent-context";
import { taskBillingLabel } from "@/lib/generation-task-billing";
import { formatCredits } from "@/constant/credits";
import "./novel-workbench.css";

const readingSurfaceLabels = { default: "默认", paper: "暖纸", green: "浅绿" } as const;
type ReadingSurface = keyof typeof readingSurfaceLabels;
const READING_SURFACE_KEY = "yingce:novel-reading-surface";
function isReadingSurface(value: unknown): value is ReadingSurface {
    return value === "default" || value === "paper" || value === "green";
}
function initialReadingSurface(): ReadingSurface {
    try {
        const stored = window.localStorage.getItem(READING_SURFACE_KEY);
        return isReadingSurface(stored) ? stored : "default";
    } catch {
        return "default";
    }
}

const candidateLabels: Record<NovelChapterCandidate["status"], string> = {
    generating: "生成中",
    ready: "待采用",
    adopted: "已采用",
    discarded: "已舍弃",
    failed: "生成失败",
    cancelled: "已取消",
};
type ChapterSubmission = { viewEpoch: number; sourceSnapshot?: { characters: number; chapter: NovelChapter } } & (
    { kind: "single"; input: GenerateNovelCandidateInput; executionConfig: AiConfig } | { kind: "batch"; input: GenerateNovelChapterBatchInput }
);
const batchStatusLabels: Record<NovelChapterBatch["status"], string> = { running: "生成中", completed: "已完成", partial: "部分完成", failed: "生成失败", cancelled: "已取消" };
const batchOperationAllowed = (operation: NovelWritingOperation) => operation.kind === "generate" && operation.applicationMode === "replace_chapter" && !operation.selection && !operation.auditRef;
function completeChapterBatchMembers(batch: NovelChapterBatch, candidates: NovelChapterCandidate[], input: GenerateNovelChapterBatchInput) {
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
    return members.every((item, index) => item.batchIndex === index && item.projectId === batch.projectId && item.chapterId === batch.chapterId && item.baseRevision === batch.baseRevision && item.taskId) ? members : null;
}

function candidateStatusLabel(candidate: NovelChapterCandidate) {
    if (candidate.providerCancelStatus === "requested") return "正在确认停止";
    if (candidate.status === "cancelled" && candidate.providerCancelStatus === "uncertain") return "本地已停止 · 上游待确认";
    return candidateLabels[candidate.status];
}

function errorText(error: unknown) {
    return error instanceof Error ? error.message : "操作失败，请重试";
}

function dateLabel(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function candidateComparisonField(candidate: NovelChapterCandidate, content: string) {
    const mode = candidate.operation?.applicationMode ?? "replace_chapter";
    const selection = candidate.operation?.selection;
    if (mode === "summary") return { key: "summary", label: "章节摘要", content };
    if (mode === "replace_selection") return { key: `selection:${candidate.baseRevision}:${selection?.from}:${selection?.to}`, label: "选区内容", content };
    if (mode === "insert" || mode === "append") return { key: `${mode}:${candidate.baseRevision}:${selection?.from ?? "end"}`, label: candidate.operation?.kind === "complete" ? "行内补全片段" : mode === "insert" ? "插入片段" : "续写片段", content };
    return { key: "body", label: "正文", content };
}

export default function NovelDetailPage() {
    const { projectId = "" } = useParams();
    const userId = useUserStore((state) => state.user?.id);
    const [params, setParams] = useSearchParams();
    const location = useLocation();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const { message } = App.useApp();
    const [directoryOpen, setDirectoryOpen] = useState(false);
    const [directoryCollapsed, setDirectoryCollapsed] = useState(false);
    const [creating, setCreating] = useState(false);
    const [focusMode, setFocusMode] = useState(false);
    const [progressScopeOpen, setProgressScopeOpen] = useState<string | null>(null);
    const [taskScopeOpen, setTaskScopeOpen] = useState<string | null>(null);
    const [taskTab, setTaskTab] = useState<"workflow" | "history">("workflow");
    const workspaceScope = JSON.stringify([userId, projectId, location.key]);
    const progressOpen = Boolean(userId && progressScopeOpen === workspaceScope);
    const tasksOpen = Boolean(userId && taskScopeOpen === workspaceScope);
    const queryKey = ["novel-workbench", userId, projectId];
    const projectQuery = useQuery({ queryKey, queryFn: ({ signal }) => getNovelProject(projectId, signal), enabled: Boolean(userId && projectId), retry: false });
    const workflows = useNovelWorkflows(projectId);
    const activeWorkflow = workflows.data?.find((item) => (item.workflow.status !== "completed" && item.workflow.status !== "cancelled") || Boolean(item.workflow.currentTaskId))?.workflow;
    const workflowSignature = JSON.stringify(workflows.data?.map((item) => [item.workflow.id, item.workflow.revision, item.workflow.phase, item.workflow.status, item.steps.map((step) => [step.id, step.status])]));
    const lastWorkflowSignature = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (lastWorkflowSignature.current === workflowSignature) return;
        const changed = lastWorkflowSignature.current !== undefined;
        lastWorkflowSignature.current = workflowSignature;
        if (!changed || !userId || !workflows.data?.length) return;
        for (const key of ["novel-chapter", "novel-audits", "novel-audit-report", "novel-story", "novel-story-analysis", "novel-review", "novel-workbench"]) void queryClient.invalidateQueries({ queryKey: [key, userId, projectId] });
    }, [workflowSignature, userId, projectId, queryClient, workflows.data]);
    const chapters = projectQuery.data?.chapters ?? [];
    const selectedId = params.get("chapter");
    const planningOpen = params.get("view") === "planning";
    const referencesOpen = params.get("view") === "references";
    const storyOpen = params.get("view") === "story";
    const reviewOpen = params.get("view") === "review";
    const bodyOpen = !planningOpen && !referencesOpen && !storyOpen && !reviewOpen;
    const initialImport = params.get("import") === "1";
    const chapter = chapters.find((item) => item.id === selectedId);
    const agentSource = activeNovelAgentSource(params, projectId);
    const openAgent = useGlobalAgentStore((state) => state.openAgent);
    const [chapterState, setChapterState] = useState<AgentNovelChapterState>();
    const [storyState, setStoryState] = useState<AgentNovelChapterState>();
    const [planState, setPlanState] = useState<AgentNovelPlanState>();
    const agentChapter = storyOpen ? chapters.find((item) => item.id === (params.get("storyChapter") ?? chapters[0]?.id)) : bodyOpen ? chapter : undefined;
    const agentNodeId = planningOpen ? (params.get("node") ?? undefined) : undefined;
    const agentContextScope = JSON.stringify([userId, projectId, agentChapter?.id, agentNodeId]);
    const [contextSelection, setContextSelection] = useState<{ scope: string; value: NovelWritingContext }>();
    const [contextDrawerScope, setContextDrawerScope] = useState<string>();
    const writingContext = contextSelection?.scope === agentContextScope ? contextSelection.value : emptyAgentWritingContext;
    const sourceNavigation = useRef<(source: NovelAgentSource) => void>(() => undefined);
    useLayoutEffect(() => {
        sourceNavigation.current = (source) => {
            if (useUserStore.getState().user?.id !== userId || !isNovelAgentSource(source) || source.projectId !== projectId) return;
            setParams((current) => novelAgentSourceParams(current, source));
        };
        return () => {
            sourceNavigation.current = () => undefined;
        };
    }, [userId, projectId, setParams]);
    const novelTitle = projectQuery.data?.project.name;
    const novelReady = Boolean(userId && projectQuery.data?.project.id === projectId);
    useLayoutEffect(() => {
        if (!novelReady) return;
        const context: AgentNovelContext = {
            projectId,
            title: novelTitle || "未命名小说",
            view: bodyOpen ? "body" : planningOpen ? "planning" : storyOpen ? "story" : referencesOpen ? "references" : "review",
            chapterId: agentChapter?.id,
            chapterState: bodyOpen && chapterState?.chapterId === agentChapter?.id ? chapterState : storyOpen && storyState?.chapterId === agentChapter?.id ? storyState : undefined,
            planState: planningOpen && planState?.nodeId === agentNodeId ? planState : undefined,
            writingContext,
            onOpenContext: () => setContextDrawerScope(agentContextScope),
            onOpenSource: (source) => sourceNavigation.current(source),
        };
        useGlobalAgentStore.getState().setNovel(context);
        return () => {
            if (useGlobalAgentStore.getState().novel === context) useGlobalAgentStore.getState().setNovel(null);
        };
    }, [novelReady, userId, projectId, novelTitle, agentChapter?.id, agentNodeId, bodyOpen, planningOpen, storyOpen, referencesOpen, chapterState, storyState, planState, writingContext, agentContextScope]);

    useEffect(() => {
        if (progressScopeOpen !== null && progressScopeOpen !== workspaceScope) setProgressScopeOpen(null);
        if (taskScopeOpen !== null && taskScopeOpen !== workspaceScope) setTaskScopeOpen(null);
    }, [workspaceScope, progressScopeOpen, taskScopeOpen]);

    useEffect(() => {
        if (bodyOpen && !selectedId && chapters[0]) {
            setParams(
                (current) => {
                    const next = new URLSearchParams(current);
                    next.set("chapter", chapters[0].id);
                    return next;
                },
                { replace: true },
            );
        }
    }, [bodyOpen, selectedId, chapters, setParams]);

    const openChapter = (id: string) => {
        setDirectoryOpen(false);
        setParams((current) => {
            const next = new URLSearchParams(current);
            next.set("chapter", id);
            for (const key of [
                "view",
                "node",
                "kind",
                "start",
                "import",
                "source",
                "referenceView",
                "referenceChapter",
                "referenceEntry",
                "storyChapter",
                "storyRecord",
                "storyView",
                "storyPage",
                "storyItem",
                "storyEvidence",
                "candidate",
                "auditReport",
                "auditIssue",
            ])
                next.delete(key);
            return next;
        });
    };
    const consumeImport = () =>
        setParams(
            (current) => {
                const next = new URLSearchParams(current);
                next.delete("import");
                return next;
            },
            { replace: true },
        );
    const switchView = (view: "body" | "planning" | "references" | "story" | "review") =>
        setParams((current) => {
            const next = new URLSearchParams(current);
            if (view !== "body") next.set("view", view);
            else {
                for (const key of ["view", "node", "kind", "start"]) next.delete(key);
            }
            if (view !== "references") for (const key of ["source", "referenceView", "referenceChapter", "referenceEntry"]) next.delete(key);
            if (view !== "story") for (const key of ["storyChapter", "storyRecord", "storyView", "storyPage", "storyItem", "storyEvidence"]) next.delete(key);
            for (const key of ["candidate", "auditReport", "auditIssue"]) next.delete(key);
            if (view === "review") next.delete("from");
            return next;
        });
    const openReviewTarget = (target: NovelReviewTarget, origin: "review" | "workflow" = "review") => {
        setParams((current) => {
            const next = new URLSearchParams(current);
            for (const key of [
                "chapter",
                "node",
                "kind",
                "start",
                "import",
                "source",
                "referenceView",
                "referenceChapter",
                "referenceEntry",
                "storyChapter",
                "storyRecord",
                "storyView",
                "storyPage",
                "storyItem",
                "storyEvidence",
                "candidate",
                "auditReport",
                "auditIssue",
            ])
                next.delete(key);
            next.set("view", target.view);
            if (origin === "review") next.set("from", "review");
            else {
                next.delete("from");
                next.delete("reviewItem");
                next.delete("agentSource");
            }
            if (target.reviewItem) next.set("reviewItem", target.reviewItem);
            if (target.chapterId) next.set(target.view === "story" ? "storyChapter" : "chapter", target.chapterId);
            if (target.nodeId) next.set("node", target.nodeId);
            if (target.candidateId) next.set("candidate", target.candidateId);
            if (target.analysisId) next.set("storyRecord", target.analysisId);
            if (target.reportId) next.set("auditReport", target.reportId);
            if (target.issueId) next.set("auditIssue", target.issueId);
            return next;
        });
    };
    const addChapter = async () => {
        if (creating) return;
        setCreating(true);
        try {
            const created = await createNovelChapter(projectId);
            queryClient.setQueryData<Awaited<ReturnType<typeof getNovelProject>>>(queryKey, (data) => (data ? { ...data, chapters: [...data.chapters, created] } : data));
            void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, projectId] });
            openChapter(created.id);
            void queryClient.invalidateQueries({ queryKey: ["novels"] });
        } catch (error) {
            message.error(errorText(error));
        } finally {
            setCreating(false);
        }
    };
    const updateChapter = (updated: NovelChapter) => {
        queryClient.setQueryData<Awaited<ReturnType<typeof getNovelProject>>>(queryKey, (data) => (data ? { ...data, chapters: data.chapters.map((item) => (item.id === updated.id ? updated : item)) } : data));
        void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, projectId] });
    };
    const imported = (_items: NovelChapter[]) => {
        void queryClient.invalidateQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, projectId] });
    };
    if (!projectQuery.data) {
        return (
            <WorkspacePage>{projectQuery.isError ? <WorkspaceErrorState title="无法打开小说" description={projectQuery.error.message} onRetry={() => void projectQuery.refetch()} /> : <WorkspaceLoadingState label="正在打开小说工作台" />}</WorkspacePage>
        );
    }
    const project = projectQuery.data.project;
    const directory = (
        <nav className="novel-directory" aria-label="小说章节">
            <div className="novel-directory-heading">
                <h2>章节目录</h2>
                <span>{chapters.length} 章</span>
            </div>
            <Button block icon={<Plus className="size-4" />} onClick={() => void addChapter()} loading={creating}>
                新建章节
            </Button>
            <div className="novel-chapter-list">
                {chapters.map((item) => (
                    <button type="button" key={item.id} className="novel-chapter-item" aria-current={item.id === selectedId ? "page" : undefined} onClick={() => openChapter(item.id)}>
                        <span className="novel-chapter-number">第 {item.number} 章</span>
                        <span className="novel-chapter-title">{item.title || "未命名章节"}</span>
                        <span className="novel-chapter-count">{item.wordCount.toLocaleString()} 字</span>
                    </button>
                ))}
            </div>
        </nav>
    );
    return (
        <WorkspacePage fluid scroll={false} className="novel-workbench">
            <div className="novel-workbench-shell" data-focus={bodyOpen && focusMode} data-directory-collapsed={directoryCollapsed}>
                <header className="novel-workbench-header">
                    <div className="novel-workbench-heading">
                        <Button icon={<ArrowLeft className="size-4" />} onClick={() => navigate("/novels")}>
                            返回
                        </Button>
                        {bodyOpen ? (
                            <Button
                                className="novel-directory-toggle"
                                aria-label={directoryCollapsed ? "展开章节目录" : "收起章节目录"}
                                aria-expanded={!directoryCollapsed}
                                icon={directoryCollapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
                                onClick={() => setDirectoryCollapsed((value) => !value)}
                            />
                        ) : null}
                        {bodyOpen ? (
                            <Button className="novel-mobile-directory" icon={<List className="size-4" />} onClick={() => setDirectoryOpen(true)}>
                                目录
                            </Button>
                        ) : null}
                        <h1 title={project.name}>{project.name}</h1>
                        {params.get("from") === "review" && !reviewOpen ? <Button onClick={() => switchView("review")}>返回核对</Button> : null}
                    </div>
                    <div className="novel-toolbar-actions">
                        <Button icon={<MessageSquare className="size-4" aria-hidden />} onClick={openAgent}>
                            共创助手
                        </Button>
                        <Dropdown
                            trigger={["click"]}
                            menu={{
                                items: [
                                    { key: "progress", label: "写作进度", icon: <ChartNoAxesCombined className="size-4" /> },
                                    { key: "tasks", label: "写作任务", icon: <ReceiptText className="size-4" /> },
                                ],
                                onClick: ({ key }) => {
                                    if (key === "progress") {
                                        setTaskScopeOpen(null);
                                        setProgressScopeOpen(workspaceScope);
                                        void projectQuery.refetch();
                                    } else {
                                        setProgressScopeOpen(null);
                                        setTaskScopeOpen(workspaceScope);
                                    }
                                },
                            }}
                        >
                            <Button icon={<ChevronDown className="size-4" />}>写作记录</Button>
                        </Dropdown>
                        {!chapter && bodyOpen && chapters.length === 0 ? <NovelTransfer projectId={project.id} projectName={project.name} chapters={chapters} onImported={imported} initialImport={initialImport} onImportOpened={consumeImport} /> : null}
                        {bodyOpen ? (
                            <Button aria-pressed={focusMode} icon={<Focus className="size-4" />} onClick={() => setFocusMode((value) => !value)}>
                                {focusMode ? "退出专注" : "专注"}
                            </Button>
                        ) : null}
                        <Link to={`/novels/new?settings=${encodeURIComponent(projectId)}`}>
                            <Button icon={<Settings2 className="size-4" />}>作品设置</Button>
                        </Link>
                    </div>
                    <nav className="novel-workbench-navigation" aria-label="小说工作区导航">
                        <SegmentedControl
                            ariaLabel="小说工作区"
                            className="max-w-full overflow-x-auto"
                            value={planningOpen ? "planning" : referencesOpen ? "references" : storyOpen ? "story" : reviewOpen ? "review" : "body"}
                            onChange={switchView}
                            options={[
                                { value: "body", label: "正文" },
                                { value: "planning", label: "大纲与设定" },
                                { value: "references", label: "拆书参考" },
                                { value: "story", label: "故事账本" },
                                { value: "review", label: "核对" },
                            ]}
                        />
                    </nav>
                </header>
                {activeWorkflow ? (
                    <div className="novel-run-banner" role="status">
                        <span>
                            {novelWorkflowStatusLabel(activeWorkflow)} · {novelWorkflowPhaseLabel(activeWorkflow)} · 第 {Math.min(activeWorkflow.currentIndex + 1, activeWorkflow.chapterIds.length)} / {activeWorkflow.chapterIds.length} 章
                        </span>
                        <Button
                            onClick={() => {
                                setTaskTab("workflow");
                                setProgressScopeOpen(null);
                                setTaskScopeOpen(workspaceScope);
                            }}
                        >
                            查看任务
                        </Button>
                    </div>
                ) : null}
                {agentSource ? (
                    <Callout role="status" className="shrink-0">
                        {agentSource.kind === "chapter_candidate" || agentSource.kind === "plan_candidate"
                            ? "助手生成的候选版本 "
                            : agentSource.kind === "audit"
                              ? "助手生成的审校报告版本 "
                              : agentSource.kind === "story"
                                ? "助手提取的故事记录版本 "
                                : "助手引用版本 "}
                        {agentSource.revision}
                        {agentSource.target.planSource === "confirmed" ? "（确认稿）" : agentSource.target.planSource === "draft" ? "（草稿）" : ""}。这里显示当前保存的内容，请核对版本后使用。
                    </Callout>
                ) : null}
                {reviewOpen ? (
                    <NovelReviewWorkspace projectId={project.id} chapters={chapters} onOpen={openReviewTarget} />
                ) : planningOpen ? (
                    <NovelPlanningWorkspace key={`${userId}:${project.id}`} project={project} chapters={chapters} onChapterSaved={updateChapter} onOpenChapter={openChapter} onEditorStateChange={setPlanState} />
                ) : referencesOpen ? (
                    <NovelReferenceWorkspace key={`${userId}:${project.id}`} project={project} />
                ) : storyOpen ? (
                    <NovelStoryWorkspace key={`${userId}:${project.id}`} project={project} chapters={chapters} onOpenChapter={openChapter} onEditorStateChange={setStoryState} />
                ) : (
                    <div className="novel-workbench-body">
                        <aside className="novel-desktop-directory">{directory}</aside>
                        <section className="novel-workbench-main" aria-label="章节工作台">
                            {!selectedId && chapters.length > 0 ? (
                                <WorkspaceLoadingState label="正在打开章节" />
                            ) : chapter ? (
                                <ChapterWorkspace
                                    key={`${userId}:${projectId}:${chapter.id}`}
                                    project={project}
                                    chapter={chapter}
                                    chapters={chapters}
                                    onOpenChapter={openChapter}
                                    onImported={imported}
                                    onChapterSaved={updateChapter}
                                    focusMode={focusMode}
                                    initialImport={initialImport}
                                    onImportOpened={consumeImport}
                                    onEditorStateChange={setChapterState}
                                />
                            ) : chapters.length > 0 ? (
                                <WorkspaceErrorState title="章节不存在" description="请选择目录中的章节继续创作。" onRetry={() => openChapter(chapters[0].id)} />
                            ) : (
                                <EmptyState
                                    icon={BookOpenText}
                                    title="从第一章开始"
                                    action={
                                        <Button type="primary" icon={<Plus className="size-4" />} loading={creating} onClick={() => void addChapter()}>
                                            新建章节
                                        </Button>
                                    }
                                />
                            )}
                        </section>
                    </div>
                )}
            </div>
            {contextDrawerScope === agentContextScope ? (
                <NovelAgentContextDrawer
                    key={agentContextScope}
                    project={project}
                    chapters={chapters}
                    chapter={agentChapter}
                    nodeId={agentNodeId}
                    value={writingContext}
                    onChange={(value) => setContextSelection({ scope: agentContextScope, value })}
                    onClose={() => setContextDrawerScope(undefined)}
                />
            ) : null}
            <AppDrawer title="章节目录" placement="left" open={directoryOpen} onClose={() => setDirectoryOpen(false)} size={300} flush>
                {directory}
            </AppDrawer>
            <AppDrawer title="写作进度" open={progressOpen} onClose={() => setProgressScopeOpen(null)} size="large">
                {progressOpen ? (
                    <NovelWritingProgress
                        key={`${userId}:${project.id}`}
                        project={project}
                        chapters={chapters}
                        onOpenChapter={openChapter}
                        onRefresh={() => projectQuery.refetch({ throwOnError: true })}
                        refreshing={projectQuery.isFetching}
                        refreshError={projectQuery.isError ? projectQuery.error.message : undefined}
                    />
                ) : null}
            </AppDrawer>
            <AppDrawer title="写作任务" open={tasksOpen} onClose={() => setTaskScopeOpen(null)} size="large" rootClassName="novel-task-history-drawer" destroyOnHidden={false} forceRender>
                <div className="novel-writing-run-tabs">
                    <SegmentedControl
                        ariaLabel="写作任务类型"
                        block
                        value={taskTab}
                        onChange={setTaskTab}
                        options={[
                            { value: "workflow", label: "连续写作" },
                            { value: "history", label: "生成记录" },
                        ]}
                    />
                </div>
                <div hidden={taskTab !== "workflow"}>
                    <NovelWritingRun
                        key={`${userId}:${project.id}`}
                        project={project}
                        chapters={chapters}
                        selectedChapterId={selectedId ?? undefined}
                        open={tasksOpen && taskTab === "workflow"}
                        disabledReason={
                            (bodyOpen ? chapterState?.dirty || chapterState?.saving : planningOpen ? planState?.dirty || planState?.saving : storyOpen ? storyState?.dirty || storyState?.saving : false)
                                ? "当前编辑内容尚未保存或操作尚未完成，请先处理后再预览和继续任务。"
                                : undefined
                        }
                        onOpenTarget={(target) => openReviewTarget(target, "workflow")}
                    />
                </div>
                {tasksOpen && taskTab === "history" ? <NovelTaskHistory key={`${userId}:${project.id}`} projectId={project.id} /> : null}
            </AppDrawer>
        </WorkspacePage>
    );
}

type ChapterWorkspaceProps = {
    project: NovelProject;
    chapter: NovelChapter;
    chapters: NovelChapter[];
    onChapterSaved: (chapter: NovelChapter) => void;
    onOpenChapter: (id: string) => void;
    onImported: (chapters: NovelChapter[]) => void;
    focusMode: boolean;
    initialImport: boolean;
    onImportOpened: () => void;
    onEditorStateChange: (state: AgentNovelChapterState | undefined) => void;
};

function ChapterWorkspace({ project, chapter, ...props }: ChapterWorkspaceProps) {
    const userId = useUserStore((state) => state.user?.id);
    const queryKey = ["novel-chapter", userId, project.id, chapter.id];
    const query = useQuery({
        queryKey,
        queryFn: ({ signal }) => getNovelChapterWorkspace(project.id, chapter.id, signal),
        retry: false,
        refetchInterval: (state) => (state.state.data?.candidates.some((candidate) => candidate.status === "generating" || candidate.providerCancelStatus === "requested") ? 3000 : false),
    });
    if (!query.data) return query.isError ? <WorkspaceErrorState title="无法加载章节" description={query.error.message} onRetry={() => void query.refetch()} /> : <WorkspaceLoadingState label="正在加载章节" />;
    return <ChapterEditor project={project} workspace={query.data} queryKey={queryKey} {...props} />;
}

function ChapterEditor({
    project,
    workspace,
    queryKey,
    chapters,
    onChapterSaved,
    onOpenChapter,
    onImported,
    focusMode,
    initialImport,
    onImportOpened,
    onEditorStateChange,
}: Omit<ChapterWorkspaceProps, "chapter"> & { workspace: NovelChapterWorkspace; queryKey: (string | undefined)[] }) {
    const { modal, message } = App.useApp();
    const theme = useActiveTheme();
    const [readingSurface, setReadingSurface] = useState<ReadingSurface>(initialReadingSurface);
    const changeReadingSurface = (value: string) => {
        if (!isReadingSurface(value)) return;
        setReadingSurface(value);
        try {
            window.localStorage.setItem(READING_SURFACE_KEY, value);
        } catch {
            message.warning("底色已切换，但浏览器未能保存偏好，刷新后可能恢复默认。");
        }
    };
    const queryClient = useQueryClient();
    const config = useEffectiveConfig();
    const chapterId = workspace.chapter.id;
    const [params, setParams] = useSearchParams();
    const userId = useUserStore((state) => state.user?.id);
    const planningQuery = useQuery({ queryKey: ["novel-planning", userId, project.id], queryFn: ({ signal }) => getNovelPlanning(project.id, signal), enabled: Boolean(userId), retry: false });
    const chapterCount = chapters.length;
    const editor = useNovelChapterDraft(workspace.chapter, (chapter) => {
        onChapterSaved(chapter);
        queryClient.setQueryData<NovelChapterWorkspace>(queryKey, (data) => (data ? { ...data, chapter } : data));
        void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
    });
    const [panel, setPanel] = useState<"body" | "candidate">(params.has("candidate") ? "candidate" : "body");
    const [sideBySide, setSideBySide] = useState(false);
    const [comparisonOpen, setComparisonOpen] = useState(false);
    const [comparisonSelection, setComparisonSelection] = useState<[string, string] | null>(null);
    const comparisonButtonRef = useRef<React.ComponentRef<typeof Button>>(null);
    const candidateInputRef = useRef<React.ComponentRef<typeof Input.TextArea>>(null);
    const summaryInputRef = useRef<React.ComponentRef<typeof Input.TextArea>>(null);
    const comparisonFocus = useRef<"body" | "candidate" | "summary" | "button" | null>(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [versionId, setVersionId] = useState<string>();
    const candidateId = params.get("candidate");
    const setCandidateId = (id: string) =>
        setParams(
            (current) => {
                const next = new URLSearchParams(current);
                next.set("candidate", id);
                return next;
            },
            { replace: true },
        );
    const [candidateEdits, setCandidateEdits] = useState<Record<string, { content: string; revision: number }>>({});
    const editsRef = useRef(candidateEdits);
    editsRef.current = candidateEdits;
    const pendingCandidateSaves = useRef(new Map<string, Promise<NovelChapterCandidate>>());
    const pendingSaveAll = useRef<Promise<NovelChapter> | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [operationError, setOperationError] = useState<string | null>(null);
    const [candidateConflict, setCandidateConflict] = useState<string | null>(null);
    const [streamed, setStreamed] = useState<Record<string, string>>({});
    const [tasks, setTasks] = useState<Record<string, GenerationTask>>({});
    const [streamAttempt, setStreamAttempt] = useState(0);
    const [selectedModel, setSelectedModel] = useState<string>();
    const [submission, setSubmission] = useState<ChapterSubmission | null>(null);
    const singleSubmission = submission?.kind === "single" ? submission : null;
    const batchSubmission = submission?.kind === "batch" ? submission : null;
    const resolvedBatchRequests = useRef(new Set<string>());
    const [generationMode, setGenerationMode] = useState<"single" | "batch">("single");
    const [batchModels, setBatchModels] = useState<string[]>([]);
    const proseRef = useRef<NovelProseEditorHandle>(null);
    const [selection, setSelection] = useState<NovelEditorSnapshot | null>(null);
    const [settingLookup, setSettingLookup] = useState<{ session: number; search: string; open: boolean } | null>(null);
    const pendingSettingLocation = useRef<{ range: { from: number; to: number; text: string }; baseline: string } | null>(null);
    const [assistantOpen, setAssistantOpen] = useState(false);
    const [manualAuditOpen, setAuditOpen] = useState(false);
    const auditReportId = params.get("auditReport") ?? undefined;
    const auditIssueId = params.get("auditIssue") ?? undefined;
    const auditOpen = manualAuditOpen || params.has("auditReport");
    const [auditPending, setAuditPending] = useState(false);
    const [libraryPending, setLibraryPending] = useState(false);
    const auditNavigation = useRef(false);
    const pendingAuditFocus = useRef(false);
    const pendingCandidateAuditFocus = useRef<{ id: string; evidence: NovelAuditEvidence; content: string } | null>(null);
    const [summaryOpen, setSummaryOpen] = useState(false);
    const [writingOperation, setWritingOperation] = useState<NovelWritingOperation>(() => defaultWritingOperation());
    const [refinementSourceId, setRefinementSourceId] = useState<string | null>(null);
    const activeRefinementSource = useRef(refinementSourceId);
    activeRefinementSource.current = refinementSourceId;
    const [refinementOperations, setRefinementOperations] = useState<Record<string, NovelWritingOperation>>({});
    const interactionEpoch = useRef(0);
    const markInteraction = (event: React.SyntheticEvent) => {
        if (event.target instanceof Element && event.target.closest("[data-novel-retry]")) return;
        interactionEpoch.current++;
    };
    const pendingRefinementComparison = useRef<{ candidateId: string; viewEpoch: number } | null>(null);
    const mounted = useRef(true);
    const isActive = () => mounted.current && useUserStore.getState().user?.id === userId;
    const storyQuery = useQuery({ queryKey: ["novel-story", userId, project.id], queryFn: ({ signal }) => getNovelStory(project.id, signal), enabled: Boolean(userId && writingOperation.context.storyRefs?.length), retry: false });
    const [writingPreview, setWritingPreview] = useState<NovelWritingPreview | null>(null);
    const [batchPreview, setBatchPreview] = useState<NovelChapterBatchPreview | null>(null);
    const [previewBasis, setPreviewBasis] = useState<{ sourceRevision: number; chapterRevision: number } | null>(null);
    const [budgetMicrocredits, setBudgetMicrocredits] = useState<number>();
    const [completionEnabled, setCompletionEnabled] = useState(true);
    const [completionText, setCompletionText] = useState<string | null>(null);
    const completionRequest = useRef<{ requestId: string; baseline: NovelEditorSnapshot } | null>(null);
    const operationBaseline = useRef<string | null>(null);
    const generatingRef = useRef(false);
    const previewEpoch = useRef(0);
    const candidates = [...workspace.candidates].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const candidate = candidateId !== null ? candidates.find((item) => item.id === candidateId) : candidates[0];
    const refinementSource = refinementSourceId ? candidates.find((item) => item.id === refinementSourceId) : undefined;
    const eligibleRefinement = (item: NovelChapterCandidate) => item.status === "ready" && item.baseRevision === workspace.chapter.revision && (!item.operation || item.operation.applicationMode === "replace_chapter") && !item.operation?.auditRef;
    const refinementContent = refinementSource ? (candidateEdits[refinementSource.id]?.content ?? refinementSource.content) : "";
    const hasRefinementOpinions = Object.values(refinementOperations).some((operation) => operation.instruction.trim());
    const anyRunning = candidates.some((item) => item.status === "generating" || item.providerCancelStatus === "requested");
    const selectedRunning = candidate && (candidate.status === "generating" || candidate.providerCancelStatus === "requested") ? candidate : undefined;
    const task = candidate ? tasks[candidate.taskId] : undefined;
    const selectedBatch = candidate?.batchId ? workspace.batches.find((item) => item.id === candidate.batchId) : undefined;
    const version = workspace.versions.find((item) => item.id === versionId) ?? workspace.versions[0];
    const candidateEdit = candidate ? candidateEdits[candidate.id] : undefined;
    const candidateDirty = Boolean(candidate && candidateEdit && candidateEdit.content !== candidate.content);
    const anyCandidateDirty = candidates.some((item) => candidateEdits[item.id] && candidateEdits[item.id].content !== item.content);
    const locked = busy === "adopt" || busy === "restore" || busy === "reload" || busy === "reorder";
    const candidateLocked = locked || busy === "reload-candidate";
    const textModels = selectableModelsByCapability(config, "text");
    const savedModel = project.settings.model;
    const hasSavedModel = Boolean(savedModel?.logicalModelId || savedModel?.channelId || savedModel?.modelKey);
    const restoredModel = textModels.find((value) =>
        savedModel?.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === savedModel.logicalModelId : savedModel?.channelId === resolveModelChannel(config, value).id && savedModel?.modelKey === modelOptionName(value),
    );
    const model = selectedModel === undefined ? (hasSavedModel ? restoredModel || "" : (textModels.includes(config.textModel) ? config.textModel : textModels[0]) || "") : textModels.includes(selectedModel) ? selectedModel : "";
    const modelUnavailable = !model && (hasSavedModel || selectedModel !== undefined);
    const batchAvailable = !refinementSourceId && batchOperationAllowed(writingOperation);
    const batching = batchAvailable && generationMode === "batch";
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
          : batchModels.some((value) => !value || !textModels.includes(value))
            ? "请选择全部模型；已不可用的模型需要重新选择。"
            : new Set(batchModels.map(modelIdentity)).size !== batchModels.length
              ? "请为每份候选选择不同的模型。"
              : null;
    const activeTaskId = selectedRunning?.status === "generating" ? selectedRunning.taskId : undefined;
    const activeCandidateId = activeTaskId ? selectedRunning?.id : undefined;
    const guardActive = editor.dirty || editor.saving || anyCandidateDirty || hasRefinementOpinions || Boolean(busy) || Boolean(submission) || auditPending || libraryPending;
    useLayoutEffect(() => {
        const selected = selection && !selection.composing && selection.text === editor.base.content && selection.from < selection.to ? { from: selection.from, to: selection.to, text: selection.text.slice(selection.from, selection.to) } : undefined;
        onEditorStateChange({ chapterId, revision: editor.base.revision, dirty: editor.dirty || anyCandidateDirty, saving: editor.saving || Boolean(busy) || Boolean(submission) || auditPending, selection: selected });
        return () => onEditorStateChange(undefined);
    }, [onEditorStateChange, chapterId, editor.base.revision, editor.base.content, editor.dirty, editor.saving, anyCandidateDirty, busy, submission, auditPending, selection]);
    const currentEditor = useRef(editor);
    currentEditor.current = editor;
    const previewFingerprint = JSON.stringify({
        model,
        generationMode,
        batchModels: batching ? batchModels : null,
        budgetMicrocredits,
        refinement: refinementSourceId ? { id: refinementSourceId, content: refinementContent, status: refinementSource?.status, baseRevision: refinementSource?.baseRevision, operation: refinementSource?.operation } : null,
        operation: writingOperation,
        title: (refinementSourceId ? workspace.chapter.title : editor.draft.title).trim(),
        outline: refinementSourceId ? workspace.chapter.outline : editor.draft.outline,
        content: refinementSourceId ? workspace.chapter.content : editor.draft.content,
        summary: refinementSourceId ? workspace.chapter.summary : editor.draft.summary,
        chapterNumber: editor.base.number,
        project: { name: project.name, genre: project.genre, synopsis: project.synopsis },
        settings: project.settings,
        planning: planningQuery.data?.nodes.map((node) => [node.id, node.revision, node.confirmedRevision]),
        story: storyQuery.data?.analyses.filter((item) => writingOperation.context.storyRefs?.some((ref) => ref.analysisId === item.id)).map((item) => [item.id, item.revision, item.reviewedRevision, item.stale, item.chapterNumber]),
        references: chapters
            .filter((item) => writingOperation.context.previousChapterIds.includes(item.id) || writingOperation.context.summaryChapterIds.includes(item.id))
            .map((item) => ({ id: item.id, revision: item.revision, summaryRevision: item.summaryRevision })),
    });
    const previewFingerprintRef = useRef(previewFingerprint);
    previewFingerprintRef.current = previewFingerprint;
    const chapterIndex = chapters.findIndex((item) => item.id === chapterId);
    const summaryStale = Boolean(editor.base.summary && (editor.base.summaryRevision !== editor.base.revision || editor.draft.content !== editor.base.content));

    useEffect(() => {
        if (candidateId !== null) setPanel("candidate");
    }, [candidateId]);

    useEffect(() => {
        if (comparisonOpen || !comparisonFocus.current || comparisonFocus.current === "summary") return;
        if (comparisonFocus.current === "body") proseRef.current?.focus();
        else if (comparisonFocus.current === "candidate") candidateInputRef.current?.focus();
        else comparisonButtonRef.current?.focus();
        comparisonFocus.current = null;
    }, [comparisonOpen, candidateId, panel]);

    const changeWritingOperation = (operation: NovelWritingOperation) => {
        interactionEpoch.current++;
        previewEpoch.current++;
        setWritingOperation(operation);
        if (!batchOperationAllowed(operation)) setGenerationMode("single");
        const sourceId = activeRefinementSource.current;
        if (sourceId) setRefinementOperations((current) => ({ ...current, [sourceId]: operation }));
        setWritingPreview(null);
        setBatchPreview(null);
    };
    const openRefinement = (item: NovelChapterCandidate) => {
        if (!eligibleRefinement(item) || busy || anyRunning || submission || editor.saving || pendingSaveAll.current || auditPending) return;
        interactionEpoch.current++;
        const operation = refinementOperations[item.id] ?? { ...defaultWritingOperation("rewrite"), context: { ...defaultWritingOperation("rewrite").context, currentChapter: false } };
        setRefinementSourceId(item.id);
        setGenerationMode("single");
        activeRefinementSource.current = item.id;
        setWritingOperation(operation);
        setWritingPreview(null);
        setOperationError(null);
        completionRequest.current = null;
        proseRef.current?.discardCompletion();
        setAssistantOpen(true);
    };
    const openAssistant = (kind?: NovelWritingOperation["kind"]) => {
        if (!isActive() || submission || busy || auditPending || editor.saving || pendingSaveAll.current) return null;
        const snapshot = proseRef.current?.getSnapshot();
        if (snapshot?.composing) return null;
        const previous = refinementSourceId ? defaultWritingOperation() : writingOperation;
        setRefinementSourceId(null);
        activeRefinementSource.current = null;
        const selected = snapshot && snapshot.to > snapshot.from ? { from: snapshot.from, to: snapshot.to, text: snapshot.text.slice(snapshot.from, snapshot.to) } : undefined;
        operationBaseline.current = snapshot?.text ?? editor.draft.content;
        let operation: NovelWritingOperation;
        if (kind) {
            const next = defaultWritingOperation(kind, selected);
            operation = { ...next, context: kind === "summarize" ? { ...previous.context, referenceRefs: [], storyRefs: [] } : previous.context };
        } else {
            const sameSelection = selected && previous.selection && selected.from === previous.selection.from && selected.to === previous.selection.to && selected.text === previous.selection.text;
            operation = {
                ...previous,
                auditRef: sameSelection ? previous.auditRef : undefined,
                selection: previous.kind === "summarize" ? undefined : selected,
                applicationMode: previous.kind === "summarize" ? "summary" : selected ? "replace_selection" : "replace_chapter",
            };
        }
        interactionEpoch.current++;
        previewEpoch.current++;
        setWritingOperation(operation);
        if (!batchOperationAllowed(operation)) setGenerationMode("single");
        setWritingPreview(null);
        setAssistantOpen(true);
        return operation;
    };

    const applyWritingPreset = (preset: NovelWritingPreset) => {
        if (!isActive()) return false;
        if (submission || busy || anyRunning || auditPending || editor.saving || pendingSaveAll.current) {
            message.info("请先完成当前任务或保存操作，再填入写作预设。");
            return false;
        }
        const snapshot = proseRef.current?.getSnapshot();
        if (!snapshot || snapshot.version < 0 || snapshot.composing || snapshot.text !== editor.draft.content) {
            message.warning("请先结束正文输入，再填入写作预设。");
            return false;
        }
        const method = preset.method;
        let next: NovelWritingOperation;
        if (refinementSourceId) {
            if (!refinementSource || !eligibleRefinement(refinementSource)) {
                message.warning("来源候选已变化，请重新选择可细化的候选。");
                return false;
            }
            if (method && (method.kind !== "rewrite" || method.applicationMode !== "replace_chapter")) {
                message.warning("候选细化只能使用“改写 · 替换整章”或仅含写作要求的预设。");
                return false;
            }
            next = { ...writingOperation, instruction: preset.instruction, maxOutputTokens: method?.maxOutputTokens ?? writingOperation.maxOutputTokens };
        } else if (writingOperation.auditRef) {
            if (method && (method.kind !== "rewrite" || method.applicationMode !== "replace_selection")) {
                message.warning("审校修订只能使用“改写 · 替换选区”或仅含写作要求的预设。");
                return false;
            }
            const anchor = writingOperation.selection;
            if (!anchor || anchor.to <= anchor.from || snapshot.text !== operationBaseline.current || snapshot.text !== editor.base.content || snapshot.text.slice(anchor.from, anchor.to) !== anchor.text) {
                message.warning("审校对应的正文已变化，请重新审校后再使用预设。");
                return false;
            }
            next = { ...writingOperation, instruction: preset.instruction, maxOutputTokens: method?.maxOutputTokens ?? writingOperation.maxOutputTokens };
        } else {
            const kind = method?.kind ?? writingOperation.kind;
            const applicationMode = method?.applicationMode ?? writingOperation.applicationMode;
            const needsSelection = applicationMode === "replace_selection" || (!method && Boolean(writingOperation.selection) && kind !== "summarize");
            const selected = snapshot.to > snapshot.from ? { from: snapshot.from, to: snapshot.to, text: snapshot.text.slice(snapshot.from, snapshot.to) } : undefined;
            if (needsSelection && !selected?.text.trim()) {
                message.warning("这个预设需要选区，请先在正文中选中文字。");
                return false;
            }
            next = {
                ...defaultWritingOperation(kind),
                applicationMode,
                instruction: preset.instruction,
                maxOutputTokens: method?.maxOutputTokens ?? writingOperation.maxOutputTokens,
                selection: needsSelection ? selected : undefined,
                context: kind === "summarize" ? { ...writingOperation.context, currentChapter: true, referenceRefs: [], storyRefs: [] } : writingOperation.context,
            };
        }
        operationBaseline.current = snapshot.text;
        completionRequest.current = null;
        proseRef.current?.discardCompletion();
        changeWritingOperation(next);
        setOperationError(null);
        setAssistantOpen(true);
        return true;
    };

    useEffect(() => {
        const pending = completionRequest.current;
        if (!pending || !completionEnabled) return;
        const completed = workspace.candidates.find((item) => item.requestId === pending.requestId && item.status === "ready");
        if (!completed) return;
        completionRequest.current = null;
        if (proseRef.current?.showCompletion(completed.content, pending.baseline)) setPanel("body");
    }, [workspace.candidates, completionEnabled]);

    useEffect(() => {
        setWritingPreview(null);
        setBatchPreview(null);
    }, [previewFingerprint]);
    useEffect(() => {
        setWritingOperation((current) => (current.context.useDraftRefs?.length ? { ...current, context: { ...current.context, useDraftRefs: [] } } : current));
        setRefinementOperations((current) => Object.fromEntries(Object.entries(current).map(([id, operation]) => [id, operation.context.useDraftRefs?.length ? { ...operation, context: { ...operation.context, useDraftRefs: [] } } : operation])));
    }, [planningQuery.data]);
    useEffect(() => {
        interactionEpoch.current++;
        if (focusMode) setPanel("body");
    }, [focusMode]);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            previewEpoch.current++;
        };
    }, []);

    useEffect(() => {
        if (!submission || !isActive()) return;
        if (submission.kind === "batch") {
            const batch = workspace.batches.find((item) => item.requestId === submission.input.requestId);
            const members = batch && batch.projectId === project.id && batch.chapterId === chapterId ? completeChapterBatchMembers(batch, workspace.candidates, submission.input) : null;
            if (members) acceptBatchSubmission(submission, members);
        } else {
            const recovered = workspace.candidates.find((item) => item.requestId === submission.input.requestId);
            if (recovered) acceptSubmission(submission, recovered);
        }
    }, [workspace.candidates, workspace.batches, submission]);
    useEffect(() => {
        const pending = pendingRefinementComparison.current;
        if (!pending || !isActive()) return;
        if (pending.viewEpoch !== interactionEpoch.current) {
            pendingRefinementComparison.current = null;
            return;
        }
        if (candidateId !== pending.candidateId || panel !== "candidate") return;
        const result = workspace.candidates.find((item) => item.id === pending.candidateId);
        if (result?.status === "ready" && result.refinement) {
            pendingRefinementComparison.current = null;
            setComparisonSelection([`refinement:${result.id}`, `candidate:${result.id}`]);
            setComparisonOpen(true);
        } else if (result && result.status !== "generating") pendingRefinementComparison.current = null;
    }, [workspace.candidates, candidateId, panel]);

    const updateCandidate = (updated: NovelChapterCandidate) => {
        queryClient.setQueryData<NovelChapterWorkspace>(queryKey, (data) =>
            data ? { ...data, candidates: data.candidates.some((item) => item.id === updated.id) ? data.candidates.map((item) => (item.id === updated.id ? updated : item)) : [updated, ...data.candidates] } : data,
        );
        void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
        void queryClient.invalidateQueries({ queryKey: ["novel-workflows", userId, project.id] });
        void queryClient.invalidateQueries({ queryKey: ["novel-audits", userId, project.id, chapterId] });
        void queryClient.invalidateQueries({ queryKey: ["novel-audit-report", userId, project.id] });
    };
    const refresh = () => {
        void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
        return queryClient.invalidateQueries({ queryKey });
    };
    const report = (error: unknown) => {
        if (error instanceof ApiError && error.reason === "novel_audit_conflict") {
            void queryClient.invalidateQueries({ queryKey: ["novel-audits", userId, project.id, chapterId] });
            void queryClient.invalidateQueries({ queryKey: ["novel-audit-report", userId, project.id] });
        }
        if (error instanceof ApiError && error.reason === "novel_plan_conflict") {
            void planningQuery.refetch();
            setAssistantOpen(true);
        }
        setOperationError(error instanceof ApiError && error.reason === "novel_revision_conflict" ? "内容已在其他位置更新。当前编辑已保留，请刷新查看最新版本后再操作。" : errorText(error));
    };

    useEffect(() => {
        if (!activeTaskId || !activeCandidateId) return;
        const controller = new AbortController();
        setOperationError(null);
        void waitForGenerationTask(activeTaskId, {
            signal: controller.signal,
            useTextEvents: true,
            onTextDelta: (content) => {
                if (!controller.signal.aborted && isActive()) setStreamed((current) => ({ ...current, [activeCandidateId]: content }));
            },
            onTaskUpdate: (updated) => {
                if (!controller.signal.aborted && isActive()) setTasks((current) => ({ ...current, [updated.id]: updated }));
            },
        })
            .then(() => {
                if (controller.signal.aborted || !isActive()) return;
                void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
                return queryClient.invalidateQueries({ queryKey });
            })
            .catch((error) => {
                if (!controller.signal.aborted && isActive()) {
                    setOperationError(errorText(error));
                    void queryClient.invalidateQueries({ queryKey });
                    void queryClient.invalidateQueries({ queryKey: ["novel-review", userId, project.id] });
                }
            });
        return () => controller.abort();
    }, [activeTaskId, activeCandidateId, queryClient, streamAttempt, userId, project.id, chapterId]);
    useEffect(() => {
        if (!candidate?.taskId || candidate.status === "generating") return;
        const controller = new AbortController();
        void queryGenerationTask(candidate.taskId, { signal: controller.signal })
            .then((value) => {
                if (!controller.signal.aborted && isActive()) setTasks((current) => ({ ...current, [value.id]: value }));
            })
            .catch(() => {
                // 工作区继续提供候选状态，账单暂时不可读时不推算费用。
            });
        return () => controller.abort();
    }, [candidate?.taskId, candidate?.status, candidate?.providerCancelStatus, userId, chapterId]);

    const saveCandidate = (item: NovelChapterCandidate): Promise<NovelChapterCandidate> => {
        const pending = pendingCandidateSaves.current.get(item.id);
        if (pending) return pending;
        const edit = editsRef.current[item.id];
        if (!edit || edit.content === item.content) return Promise.resolve(item);
        const operation = (async () => {
            try {
                const updated = await saveNovelCandidate(project.id, chapterId, item.id, edit);
                if (!isActive()) return updated;
                updateCandidate(updated);
                const next = { ...editsRef.current };
                if (next[item.id]?.content === edit.content) delete next[item.id];
                else if (next[item.id]) next[item.id] = { ...next[item.id], revision: updated.revision };
                editsRef.current = next;
                setCandidateEdits(next);
                setCandidateConflict(null);
                return updated;
            } catch (error) {
                if (error instanceof ApiError && error.reason === "novel_revision_conflict") setCandidateConflict(item.id);
                throw error;
            } finally {
                pendingCandidateSaves.current.delete(item.id);
            }
        })();
        pendingCandidateSaves.current.set(item.id, operation);
        return operation;
    };
    const saveAll = (): Promise<NovelChapter> => {
        if (pendingSaveAll.current) return pendingSaveAll.current;
        const operation = (async () => {
            try {
                const saved = await editor.save();
                for (const item of candidates) await saveCandidate(item);
                return saved;
            } finally {
                pendingSaveAll.current = null;
            }
        })();
        pendingSaveAll.current = operation;
        return operation;
    };
    const saveAction = async () => {
        if (busy || pendingSaveAll.current) return;
        setBusy("save");
        setOperationError(null);
        try {
            await saveAll();
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const saveActionRef = useRef(saveAction);
    saveActionRef.current = saveAction;
    const openAudit = async (reportId?: string) => {
        if (busy || auditPending || submission) return;
        setBusy("audit-open");
        setOperationError(null);
        try {
            await saveAll();
            if (useUserStore.getState().user?.id !== userId) return;
            setParams(
                (current) => {
                    const next = new URLSearchParams(current);
                    if (reportId) next.set("auditReport", reportId);
                    else next.delete("auditReport");
                    next.delete("auditIssue");
                    return next;
                },
                { replace: true },
            );
            setAuditOpen(true);
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const openSettingLookup = () => {
        const snapshot = proseRef.current?.getSnapshot();
        if (!isActive() || !snapshot || snapshot.composing) return;
        pendingSettingLocation.current = null;
        setSettingLookup((current) => ({ session: (current?.session ?? 0) + 1, search: snapshot.text.slice(snapshot.from, snapshot.to).trim(), open: true }));
    };
    const locateSetting = (range: { from: number; to: number; text: string }, baseline: string) => {
        const snapshot = proseRef.current?.getSnapshot();
        if (!isActive() || busy || editor.saving || submission || !snapshot || snapshot.composing || snapshot.text !== baseline || snapshot.text.slice(range.from, range.to) !== range.text) {
            message.warning("正文已变化或正在更新，请稍后重新定位。");
            return;
        }
        pendingSettingLocation.current = { range, baseline };
        setPanel("body");
        setSettingLookup((current) => (current ? { ...current, open: false } : current));
    };
    const openSettingArchive = (nodeId: string) => {
        const node = planningQuery.data?.nodes.find((item) => item.id === nodeId);
        if (!isActive() || !node) return;
        setParams((current) => {
            const next = new URLSearchParams(current);
            next.set("view", "planning");
            next.set("node", node.id);
            next.set("kind", node.kind);
            for (const key of ["start", "import", "candidate", "auditReport", "auditIssue"]) next.delete(key);
            return next;
        });
    };
    const closeAudit = () => {
        setAuditOpen(false);
        setParams(
            (current) => {
                const next = new URLSearchParams(current);
                next.delete("auditReport");
                next.delete("auditIssue");
                return next;
            },
            { replace: true },
        );
    };
    const locateAudit = (audit: NovelAuditReport, evidence: NovelAuditEvidence, sourceContent: string) => {
        if (audit.sourceCandidateId) {
            const sourceCandidate = workspace.candidates.find((item) => item.id === audit.sourceCandidateId);
            const savedRevisionMatches =
                sourceCandidate &&
                (sourceCandidate.revision === audit.sourceCandidateRevision || (sourceCandidate.status === "adopted" && sourceCandidate.revision === (audit.sourceCandidateRevision ?? 0) + 1 && sourceCandidate.adoptedRevision === editor.base.revision));
            if (
                audit.stale ||
                audit.chapterId !== chapterId ||
                evidence.source !== "candidate" ||
                evidence.sourceId !== audit.sourceCandidateId ||
                evidence.match !== "exact" ||
                !sourceCandidate ||
                !savedRevisionMatches ||
                sourceCandidate.content !== sourceContent ||
                (editsRef.current[sourceCandidate.id]?.content ?? sourceCandidate.content) !== sourceContent ||
                sourceContent.slice(evidence.from, evidence.to) !== evidence.quote ||
                busy ||
                editor.saving
            ) {
                message.warning("候选已变化或依据不属于此候选，请重新审校。历史原文仍可在报告中查看。");
                return;
            }
            pendingCandidateAuditFocus.current = { id: sourceCandidate.id, evidence, content: sourceContent };
            setPanel("candidate");
            setAuditOpen(false);
            auditNavigation.current = true;
            setParams(
                (current) => {
                    const next = new URLSearchParams(current);
                    next.set("candidate", sourceCandidate.id);
                    next.delete("auditReport");
                    next.delete("auditIssue");
                    return next;
                },
                { replace: true },
            );
            return;
        }
        if (editor.dirty || editor.saving || busy || evidence.source !== "current" || evidence.sourceId !== chapterId || evidence.match !== "exact" || editor.base.content !== sourceContent) {
            message.warning("正文已变化或依据不属于当前正文，请重新审校，旧原文可在报告中查看。");
            return;
        }
        if (!proseRef.current?.selectText({ from: evidence.from, to: evidence.to, text: evidence.quote }, sourceContent)) {
            message.warning("无法定位这段正文，请确认正文未改变且已结束输入。");
            return;
        }
        pendingAuditFocus.current = true;
        setPanel("body");
        closeAudit();
    };
    const reviseAudit = (audit: NovelAuditReport, issue: NovelAuditIssue, sourceContent: string) => {
        const anchor = issue.evidence.find((item) => item.source === "current" && item.sourceId === chapterId && item.match === "exact");
        if (
            busy ||
            anyRunning ||
            submission ||
            editor.dirty ||
            editor.saving ||
            audit.status !== "ready" ||
            Boolean(audit.sourceCandidateId) ||
            audit.stale ||
            audit.chapterId !== chapterId ||
            issue.status !== "open" ||
            issue.evidence.some((item) => item.match !== "exact") ||
            !anchor ||
            sourceContent !== editor.base.content ||
            sourceContent !== editor.draft.content
        ) {
            message.warning("请先保存正文并使用仍有效、依据完整且待处理的审校问题。");
            return;
        }
        const range = { from: anchor.from, to: anchor.to, text: anchor.quote };
        if (!proseRef.current?.selectText(range, sourceContent)) {
            message.warning("问题对应的正文已变化，请重新审校。");
            return;
        }
        operationBaseline.current = sourceContent;
        const operation = defaultWritingOperation("rewrite", range);
        setRefinementSourceId(null);
        setWritingPreview(null);
        setWritingOperation({
            ...operation,
            instruction: `请核对并处理这个审校疑点：${issue.title}\n${issue.description}\n修改建议：${issue.suggestion}\n只修改所选正文，保留其他内容及事实与推断的区别。`,
            auditRef: { reportId: audit.id, issueId: issue.id },
            context: { ...operation.context, planNodeIds: audit.planNodeIds, storyRefs: audit.storySources.map((source) => ({ analysisId: source.analysisId, revision: source.revision })) },
        });
        setOperationError(null);
        setPanel("body");
        closeAudit();
        setAssistantOpen(true);
    };
    const blocker = useBlocker(({ currentLocation, nextLocation }) => {
        const internalAuditNavigation = auditNavigation.current;
        auditNavigation.current = false;
        if (!guardActive || (currentLocation.pathname === nextLocation.pathname && currentLocation.search === nextLocation.search)) return false;
        if (!libraryPending && (!auditPending || internalAuditNavigation) && currentLocation.pathname === nextLocation.pathname) {
            const before = new URLSearchParams(currentLocation.search);
            const after = new URLSearchParams(nextLocation.search);
            for (const key of ["candidate", "auditReport", "auditIssue"]) {
                before.delete(key);
                after.delete(key);
            }
            if (before.toString() === after.toString()) return false;
        }
        return true;
    });
    const blockerPrompt = useRef(false);
    useEffect(() => {
        if (blocker.state !== "blocked" || blockerPrompt.current) return;
        if (libraryPending) {
            blocker.reset();
            message.info("片段或预设尚未保存，请先在片段与预设中保存或取消编辑。");
            return;
        }
        if (busy || editor.saving || pendingSaveAll.current || auditPending || submission) {
            blocker.reset();
            message.info(auditPending ? "审校操作或备注尚未完成，请先在审校面板处理后再切换。" : submission ? "候选请求尚未确认，请先重试本次提交。" : "正在保存或更新章节，请完成后再切换。");
            return;
        }
        blockerPrompt.current = true;
        let leaving = false;
        const renderFooter =
            (saving: boolean) =>
            (_: React.ReactNode, { OkBtn, CancelBtn }: { OkBtn: React.FC; CancelBtn: React.FC }) => (
                <>
                    <Button
                        danger
                        disabled={saving}
                        onClick={() => {
                            if (leaving) return;
                            dialog.destroy();
                            blockerPrompt.current = false;
                            blocker.proceed();
                        }}
                    >
                        放弃修改并离开
                    </Button>
                    <CancelBtn />
                    <OkBtn />
                </>
            );
        const dialog = modal.confirm({
            title: "保存修改后离开？",
            content: hasRefinementOpinions ? "正文或候选中的修改可以保存。尚未提交的细化要求仅保留在当前页面，离开后会丢失。" : "正文或候选中仍有未保存的修改。",
            okText: hasRefinementOpinions ? "保存其他修改并离开" : "保存并离开",
            cancelText: "继续编辑",
            footer: renderFooter(false),
            onOk: async () => {
                if (leaving) return pendingSaveAll.current;
                leaving = true;
                setBusy("save");
                dialog.update({ footer: renderFooter(true), cancelButtonProps: { disabled: true }, keyboard: false });
                try {
                    await saveAll();
                    blockerPrompt.current = false;
                    blocker.proceed();
                } catch (error) {
                    report(error);
                    throw error;
                } finally {
                    leaving = false;
                    setBusy(null);
                    dialog.update({ footer: renderFooter(false), cancelButtonProps: { disabled: false }, keyboard: true });
                }
            },
            onCancel: () => {
                if (leaving) return;
                blockerPrompt.current = false;
                blocker.reset();
            },
        });
    }, [blocker, modal, message, busy, editor.saving, auditPending, libraryPending, submission, hasRefinementOpinions]);
    useEffect(() => {
        const beforeUnload = (event: BeforeUnloadEvent) => {
            if (guardActive) {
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
        window.addEventListener("beforeunload", beforeUnload);
        window.addEventListener("keydown", shortcut);
        return () => {
            window.removeEventListener("beforeunload", beforeUnload);
            window.removeEventListener("keydown", shortcut);
        };
    }, [guardActive]);

    const generationInput = (revision: number, operation: NovelWritingOperation): GenerateNovelCandidateInput => {
        return {
            revision,
            requestId: crypto.randomUUID(),
            model: modelChoice(model),
            operation,
            ...(budgetMicrocredits !== undefined ? { budgetMicrocredits } : {}),
        };
    };
    const validateOperationSource = (operation: NovelWritingOperation, saved: NovelChapter, baseline: string | null) => {
        if (operation.selection && (saved.content !== baseline || currentEditor.current.draft.content !== saved.content || saved.content.slice(operation.selection.from, operation.selection.to) !== operation.selection.text)) {
            throw new Error("正文或选区已经变化，请重新选中文字后再生成。");
        }
    };
    const prepareRefinement = async (operation: NovelWritingOperation) => {
        if (currentEditor.current.saving || pendingSaveAll.current) throw new Error("正文正在保存，请完成后重新核对候选版本。");
        if (!refinementSource || !eligibleRefinement(refinementSource)) throw new Error("此候选已失效，请选择基于当前正文的待采用整章候选。");
        const instruction = operation.instruction.trim();
        if (!instruction || Array.from(instruction).length > 10000) throw new Error("请填写 1 至 10000 字的细化要求。");
        if (!refinementContent.trim()) throw new Error("候选正文为空，请填写后再细化。");
        const latest = queryClient.getQueryData<NovelChapterWorkspace>(queryKey);
        const source = latest?.candidates.find((item) => item.id === refinementSource.id);
        if (!source || source.revision !== refinementSource.revision || source.status !== "ready" || latest?.chapter.revision !== source.baseRevision) throw new Error("来源候选或正文版本已变化，请重新载入并核对。");
        const saved = await saveCandidate(refinementSource);
        if (!isActive()) throw new Error("当前章节已关闭。");
        const current = queryClient.getQueryData<NovelChapterWorkspace>(queryKey);
        const latestSource = current?.candidates.find((item) => item.id === saved.id);
        if (currentEditor.current.saving || pendingSaveAll.current || current?.chapter.revision !== saved.baseRevision || latestSource?.revision !== saved.revision || latestSource?.status !== "ready") {
            throw new Error("来源候选或正文版本已变化，请重新核对后细化。");
        }
        if (editsRef.current[saved.id] && editsRef.current[saved.id].content !== saved.content) throw new Error("候选在保存期间又被修改，请重新预览或提交。");
        return {
            input: { ...generationInput(saved.baseRevision, { ...operation, kind: "rewrite", applicationMode: "replace_chapter", selection: undefined, auditRef: undefined, instruction }), sourceCandidate: { id: saved.id, revision: saved.revision } },
            sourceSnapshot: { characters: Array.from(saved.content).length, chapter: current.chapter },
        };
    };
    const prepareBatch = async (operation: NovelWritingOperation) => {
        if (!batchOperationAllowed(operation) || refinementSourceId) throw new Error("多模型对比只支持创作整章正文。请核对写作方法、处理范围和采用方式。");
        if (batchError) throw new Error(batchError);
        const saved = await editor.save();
        return {
            input: prepareNovelChapterBatchInput(
                { revision: saved.revision, requestId: crypto.randomUUID(), operation, ...(budgetMicrocredits !== undefined ? { budgetMicrocredits } : {}) },
                batchModels.map((value) => ({ model: modelChoice(value), config: { ...config, model: value, textModel: value } })),
            ),
            sourceSnapshot: { characters: Array.from(saved.content).length, chapter: structuredClone(saved) },
        };
    };
    const acceptBatchSubmission = (request: Extract<ChapterSubmission, { kind: "batch" }>, members: NovelChapterCandidate[]) => {
        if (!isActive() || resolvedBatchRequests.current.has(request.input.requestId)) return;
        resolvedBatchRequests.current.add(request.input.requestId);
        if (request.viewEpoch === interactionEpoch.current && members[0]) {
            setCandidateId(members[0].id);
            setPanel("candidate");
            setAssistantOpen(false);
            setComparisonSelection(null);
        }
        setSubmission(null);
    };
    const acceptSubmission = (request: Extract<ChapterSubmission, { kind: "single" }>, result: NovelChapterCandidate) => {
        if (!isActive()) return;
        const source = request.input.sourceCandidate;
        if (source) {
            setRefinementOperations((current) => {
                if (current[source.id]?.instruction.trim() !== request.input.operation?.instruction) return current;
                return { ...current, [source.id]: { ...current[source.id], instruction: "" } };
            });
            if (refinementSourceId === source.id) setWritingOperation((current) => (current.instruction.trim() === request.input.operation?.instruction ? { ...current, instruction: "" } : current));
        }
        if (!source || request.viewEpoch === interactionEpoch.current) {
            setCandidateId(result.id);
            if (request.input.operation?.kind !== "complete") setPanel("candidate");
            setAssistantOpen(false);
            if (source) {
                setRefinementSourceId(null);
                setWritingOperation(defaultWritingOperation());
                pendingRefinementComparison.current = { candidateId: result.id, viewEpoch: request.viewEpoch };
            }
        }
        setSubmission(null);
    };
    const previewWriting = async () => {
        if (busy || generatingRef.current || submission || (batching ? batchError : !model)) return;
        generatingRef.current = true;
        setBusy("preview");
        setOperationError(null);
        const epoch = ++previewEpoch.current;
        const fingerprint = previewFingerprintRef.current;
        try {
            if (batching) {
                const { input } = await prepareBatch(writingOperation);
                if (!isActive()) return;
                const preview = await previewNovelChapterBatch(project.id, chapterId, input);
                if (isActive() && epoch === previewEpoch.current && fingerprint === previewFingerprintRef.current) {
                    setPreviewBasis(null);
                    setWritingPreview(preview);
                    setBatchPreview(preview);
                }
                return;
            }
            let input: GenerateNovelCandidateInput;
            if (refinementSourceId) input = (await prepareRefinement(writingOperation)).input;
            else {
                const saved = await saveAll();
                validateOperationSource(writingOperation, saved, operationBaseline.current);
                input = generationInput(saved.revision, writingOperation);
            }
            if (!isActive()) return;
            const preview = await previewNovelWriting(project.id, chapterId, input, { ...config, model, textModel: model });
            if (isActive() && epoch === previewEpoch.current && fingerprint === previewFingerprintRef.current) {
                setPreviewBasis(input.sourceCandidate ? { sourceRevision: input.sourceCandidate.revision, chapterRevision: input.revision } : null);
                setWritingPreview(preview);
            }
        } catch (error) {
            if (isActive()) report(error);
        } finally {
            generatingRef.current = false;
            if (isActive()) setBusy(null);
        }
    };
    const generate = async (requestedOperation?: NovelWritingOperation, completion?: NovelEditorSnapshot) => {
        if (busy || (anyRunning && !submission) || generatingRef.current) return;
        if (completion && (completion.composing || !completionEnabled || completion.from !== completion.to)) return;
        const operation = requestedOperation ?? writingOperation;
        const useBatch = !completion && batching && batchOperationAllowed(operation);
        if (!submission && (useBatch ? batchError : !model)) {
            message.warning(useBatch ? batchError : "请选择文本生成模型");
            return;
        }
        generatingRef.current = true;
        setBusy("generate");
        proseRef.current?.discardCompletion();
        if (!completion) completionRequest.current = null;
        setOperationError(null);
        let request = submission;
        const viewEpoch = interactionEpoch.current;
        try {
            if (!request) {
                if (useBatch) {
                    const prepared = await prepareBatch(operation);
                    request = { kind: "batch", ...prepared, viewEpoch };
                } else {
                    let input: GenerateNovelCandidateInput;
                    let sourceSnapshot: NonNullable<typeof submission>["sourceSnapshot"];
                    if (refinementSourceId && !completion) ({ input, sourceSnapshot } = await prepareRefinement(operation));
                    else {
                        const saved = await saveAll();
                        validateOperationSource(operation, saved, completion?.text ?? operationBaseline.current);
                        input = generationInput(saved.revision, operation);
                    }
                    if (!isActive()) return;
                    if (completion) {
                        const latest = proseRef.current?.getSnapshot();
                        if (!latest || latest.composing || latest.version !== completion.version) throw new Error("光标或正文已经变化，请重新触发续写。");
                    }
                    request = {
                        kind: "single",
                        input,
                        executionConfig: { ...config, model, textModel: model },
                        viewEpoch,
                        sourceSnapshot,
                    };
                }
                if (!isActive()) return;
                if (completion) completionRequest.current = { requestId: request.input.requestId, baseline: completion };
                setSubmission(request);
            }
            if (request.kind === "batch") {
                const result = await generateNovelChapterBatch(project.id, chapterId, request.input);
                if (!isActive() || resolvedBatchRequests.current.has(request.input.requestId)) return;
                const members = result.batch.projectId === project.id && result.batch.chapterId === chapterId ? completeChapterBatchMembers(result.batch, result.candidates, request.input) : null;
                if (!members) throw new Error("批次结果尚不完整，请重试本次提交以核对全部候选。");
                queryClient.setQueryData<NovelChapterWorkspace>(queryKey, (data) =>
                    data ? { ...data, batches: [result.batch, ...data.batches.filter((item) => item.id !== result.batch.id)], candidates: [...members, ...data.candidates.filter((item) => !members.some((member) => member.id === item.id))] } : data,
                );
                setTasks((current) => ({ ...current, ...Object.fromEntries(result.tasks.map((item) => [item.id, item])) }));
                acceptBatchSubmission(request, members);
                return;
            }
            const result = await generateNovelCandidate(project.id, chapterId, request.input, request.executionConfig);
            if (!isActive()) return;
            updateCandidate(result.candidate);
            setTasks((current) => ({ ...current, [result.task.id]: result.task }));
            acceptSubmission(request, result.candidate);
        } catch (error) {
            if (!isActive()) return;
            if (request?.kind === "batch" && resolvedBatchRequests.current.has(request.input.requestId)) return;
            if (error instanceof ApiError && error.status && error.status < 500 && error.status !== 408) setSubmission(null);
            report(error);
        } finally {
            generatingRef.current = false;
            if (isActive()) setBusy(null);
        }
    };

    const requestCompletion = (snapshot?: NovelEditorSnapshot) => {
        const current = snapshot ?? proseRef.current?.getSnapshot();
        if (!current || current.composing || current.from !== current.to || !completionEnabled) return;
        proseRef.current?.discardCompletion();
        const operation = defaultWritingOperation("complete", { from: current.from, to: current.to, text: "" });
        operation.context = writingOperation.context;
        void generate(operation, current);
    };

    const showCandidateCompletion = () => {
        const current = proseRef.current?.getSnapshot();
        const anchor = candidate?.operation?.selection;
        if (
            !candidate ||
            !current ||
            !anchor ||
            current.text !== editor.base.content ||
            editor.base.revision !== candidate.baseRevision ||
            current.from !== anchor.from ||
            current.to !== anchor.to ||
            !proseRef.current?.showCompletion(candidateEdit?.content ?? candidate.content, current)
        ) {
            message.warning("请保持原正文，并把光标放回生成时的位置；正文改变后需要重新续写。");
            return;
        }
        setPanel("body");
    };

    const adopt = async () => {
        if (!candidate || busy) return;
        setBusy("adopt");
        setOperationError(null);
        try {
            const current = await editor.save();
            const savedCandidate = await saveCandidate(candidate);
            const stale = current.revision !== savedCandidate.baseRevision;
            const mode = savedCandidate.operation?.applicationMode ?? "replace_chapter";
            if (stale && mode !== "replace_chapter") throw new Error("正文版本已变化，这个局部候选不能直接采用。请基于最新正文重新生成。");
            const confirmed = await modal.confirm({
                title: stale ? "正文已修改，仍采用这个候选？" : `采用候选并${writingModeLabels[mode]}？`,
                content: stale ? "这个候选基于较早的正文生成。采用后将替换当前整章正文，当前版本会保留在历史中。" : mode === "summary" ? "将保存为本章摘要，并记录对应正文版本。" : `候选将${writingModeLabels[mode]}，当前版本会保留在历史中。`,
                okText: "采用并保存",
                cancelText: "继续对照",
            });
            if (!confirmed) return;
            const result = await adoptNovelCandidate(project.id, chapterId, savedCandidate.id, { revision: savedCandidate.revision, chapterRevision: current.revision, acceptStale: stale });
            editor.replace(result.chapter);
            updateCandidate(result.candidate);
            setPanel("body");
            if (mode === "summary") setSummaryOpen(true);
            await refresh();
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const discard = async () => {
        if (!candidate || busy) return;
        const confirmed = await modal.confirm({ title: "舍弃这个候选？", content: "正文不会改变，候选中的未保存修改将被放弃。", okText: "舍弃候选", okButtonProps: { danger: true }, cancelText: "保留" });
        if (!confirmed) return;
        setBusy("discard");
        try {
            updateCandidate(await discardNovelCandidate(project.id, chapterId, candidate.id, { revision: candidate.revision }));
            setCandidateEdits((current) => {
                const next = { ...current };
                delete next[candidate.id];
                return next;
            });
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const cancel = async () => {
        if (!selectedRunning?.taskId || busy) return;
        setBusy("cancel");
        try {
            await cancelGenerationTask(selectedRunning.taskId);
            if (!isActive()) return;
            await refresh();
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const restore = async (selected: NovelChapterVersion) => {
        if (busy) return;
        setBusy("restore");
        try {
            const current = await saveAll();
            const confirmed = await modal.confirm({ title: `恢复到版本 ${selected.revision}？`, content: "当前章节会先保存在历史中，恢复操作将产生一个新版本。", okText: "恢复此版本", cancelText: "取消" });
            if (!confirmed) return;
            editor.replace(await restoreNovelChapterVersion(project.id, chapterId, selected.id, { revision: current.revision }));
            await refresh();
            setHistoryOpen(false);
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const reload = async () => {
        const confirmed = await modal.confirm({ title: "载入服务端最新正文？", content: "这会放弃编辑器中未保存的正文修改。可以先复制需要保留的内容。", okText: "载入最新正文", cancelText: "继续编辑" });
        if (!confirmed) return;
        setBusy("reload");
        try {
            const latest = await getNovelChapterWorkspace(project.id, chapterId);
            editor.replace(latest.chapter);
            queryClient.setQueryData(queryKey, latest);
            setOperationError(null);
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const reloadCandidate = async () => {
        if (!candidateConflict || busy) return;
        const id = candidateConflict;
        const confirmed = await modal.confirm({ title: "载入最新候选？", content: "这会放弃该候选中未保存的修改。可以先复制需要保留的内容。", okText: "载入最新候选", cancelText: "继续编辑" });
        if (!confirmed) return;
        setBusy("reload-candidate");
        try {
            const latest = await getNovelChapterWorkspace(project.id, chapterId);
            queryClient.setQueryData(queryKey, latest);
            setCandidateEdits((current) => {
                const next = { ...current };
                delete next[id];
                return next;
            });
            setCandidateId(id);
            setCandidateConflict(null);
            setOperationError(null);
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const reorder = async (direction: number) => {
        if (busy) return;
        setBusy("reorder");
        try {
            const current = await saveAll();
            editor.replace(await saveNovelChapter(project.id, chapterId, { title: current.title, outline: current.outline, content: current.content, revision: current.revision, number: current.number + direction }));
            await queryClient.invalidateQueries({ queryKey: ["novel-workbench"] });
            await refresh();
        } catch (error) {
            report(error);
        } finally {
            setBusy(null);
        }
    };
    const candidateText = candidateEdit?.content ?? (candidate?.status === "generating" ? (streamed[candidate.id] ?? candidate.content) : (candidate?.content ?? ""));
    const closeComparison = (focus: "body" | "candidate" | "summary" | "button" = "button") => {
        comparisonFocus.current = focus;
        setComparisonOpen(false);
        if (focus === "body" || focus === "candidate") setPanel(focus);
        if (focus === "summary") setSummaryOpen(true);
    };
    const openComparison = () => {
        if (!candidate || candidate.status === "generating" || busy || editor.saving || auditPending || submission) return;
        completionRequest.current = null;
        proseRef.current?.discardCompletion();
        const selected = `candidate:${candidate.id}`;
        if (!comparisonSelection) {
            const field = candidateComparisonField(candidate, "");
            const peers = candidates.filter((item) => item.id !== candidate.id && item.status !== "generating" && candidateComparisonField(item, "").key === field.key);
            const other = (candidate.batchId ? peers.find((item) => item.batchId === candidate.batchId) : undefined) ?? peers[0];
            const baseline = candidate.operation?.applicationMode === "summary" ? "current:summary" : candidate.operation?.applicationMode === "replace_selection" && candidate.operation.selection?.text ? `selection:${candidate.id}` : "current:body";
            setComparisonSelection([selected, other ? `candidate:${other.id}` : baseline]);
        }
        setComparisonOpen(true);
    };
    const compareRefinement = (item: NovelChapterCandidate) => {
        if (!item.refinement || busy || auditPending || submission) return;
        interactionEpoch.current++;
        completionRequest.current = null;
        proseRef.current?.discardCompletion();
        setComparisonSelection([`refinement:${item.id}`, `candidate:${item.id}`]);
        setComparisonOpen(true);
    };
    const comparisonEntries: NovelComparisonEntry[] = comparisonOpen
        ? [
              {
                  id: "current:body",
                  label: "当前正文",
                  metadata: `正文版本 ${editor.base.revision} · ${Array.from(editor.draft.content.replace(/\s/g, "")).length.toLocaleString()} 字`,
                  dirty: editor.draft.content !== editor.base.content,
                  fields: [{ key: "body", label: "正文", content: editor.draft.content }],
                  onEdit: () => closeComparison("body"),
                  editLabel: "继续编辑正文",
              },
              {
                  id: "current:summary",
                  label: "当前摘要",
                  metadata: `对应正文版本 ${editor.base.summaryRevision} · ${Array.from(editor.draft.summary.replace(/\s/g, "")).length.toLocaleString()} 字`,
                  dirty: editor.draft.summary !== editor.base.summary,
                  notice: summaryStale ? "正文已修改，这份摘要需要更新。" : undefined,
                  fields: [{ key: "summary", label: "章节摘要", content: editor.draft.summary }],
                  onEdit: () => closeComparison("summary"),
                  editLabel: "继续编辑摘要",
              },
              ...candidates.flatMap((item, index): NovelComparisonEntry[] => {
                  const edit = candidateEdits[item.id];
                  const text = edit?.content ?? (item.status === "generating" ? (streamed[item.id] ?? item.content) : item.content);
                  const field = candidateComparisonField(item, text);
                  const mode = item.operation?.applicationMode ?? "replace_chapter";
                  const label = `候选 ${candidates.length - index} · ${item.modelLabel} · ${candidateStatusLabel(item)}${item.batchId ? ` · 批次第 ${(item.batchIndex ?? 0) + 1} 份` : ""} · ${dateLabel(item.createdAt)}`;
                  const entry: NovelComparisonEntry = {
                      id: `candidate:${item.id}`,
                      label,
                      dirty: Boolean(edit && edit.content !== item.content),
                      metadata: (
                          <div className="novel-candidate-meta">
                              <span>{item.modelLabel}</span>
                              <span>{dateLabel(item.createdAt)}</span>
                              <span>{Array.from(text.replace(/\s/g, "")).length.toLocaleString()} 字</span>
                              <span>基于正文版本 {item.baseRevision}</span>
                              <span>
                                  {writingOperationLabels[item.operation?.kind ?? "generate"]} · {writingModeLabels[mode]}
                              </span>
                          </div>
                      ),
                      sources: (
                          <>
                              <NovelReferenceSources sources={item.referenceSources} />
                              <NovelStorySources sources={item.storySources} />
                              {item.operation?.instruction ? (
                                  <details className="novel-candidate-source">
                                      <summary>生成要求</summary>
                                      <p>{item.operation.instruction}</p>
                                  </details>
                              ) : null}
                              {item.operation?.auditRef ? (
                                  <Button
                                      type="link"
                                      disabled={Boolean(busy) || auditPending || Boolean(submission)}
                                      onClick={() => {
                                          setComparisonOpen(false);
                                          void openAudit(item.operation?.auditRef?.reportId);
                                      }}
                                  >
                                      查看修订依据
                                  </Button>
                              ) : null}
                          </>
                      ),
                      notice: (
                          <>
                              {item.baseRevision !== editor.base.revision ? <p>正文版本已变化，采用时仍需检查版本。</p> : null}
                              {mode === "insert" || mode === "append" ? <p>此候选只包含{field.label}，尚未合入正文。</p> : null}
                              {mode === "replace_selection" && item.operation?.selection ? (
                                  <p>
                                      原选区：第 {item.operation.selection.from + 1}–{item.operation.selection.to} 个字符。
                                  </p>
                              ) : null}
                              {item.status === "generating" ? <p>正在生成，内容仍会更新。</p> : item.status === "failed" || item.status === "cancelled" ? <p>{candidateStatusLabel(item)}，显示已保留的内容。</p> : null}
                              {item.taskError ? <p>{item.taskError}</p> : null}
                          </>
                      ),
                      fields: [field],
                      onEdit:
                          busy || auditPending || submission
                              ? undefined
                              : () => {
                                    setCandidateId(item.id);
                                    closeComparison("candidate");
                                },
                      editLabel: item.status === "ready" ? "继续编辑候选" : "查看候选",
                  };
                  const source = item.refinement;
                  const sourceEntries: NovelComparisonEntry[] = source
                      ? [
                            {
                                id: `refinement:${item.id}`,
                                label: `候选 ${candidates.length - index} 细化前的版本`,
                                metadata: `${source.modelLabel} · ${dateLabel(source.createdAt)} · 来源候选版本 ${source.sourceRevision} · 正文版本 ${source.baseRevision} · ${writingOperationLabels[source.operation?.kind ?? "generate"]} · ${Array.from(source.content.replace(/\s/g, "")).length.toLocaleString()} 字`,
                                fields: [{ key: "body", label: "正文", content: source.content }],
                                notice: "生成细化候选时保存的来源，不随后续编辑变化。",
                                sources: (
                                    <>
                                        <NovelReferenceSources sources={source.referenceSources} />
                                        <NovelStorySources sources={source.storySources} />
                                        <details className="novel-candidate-source">
                                            <summary>本轮细化要求</summary>
                                            <p>{source.instruction}</p>
                                        </details>
                                    </>
                                ),
                            },
                        ]
                      : [];
                  const selection = item.operation?.selection;
                  if (mode !== "replace_selection" || !selection?.text) return [entry, ...sourceEntries];
                  return [
                      entry,
                      {
                          id: `selection:${item.id}`,
                          label: `候选 ${candidates.length - index} 的原选区`,
                          metadata: `生成时正文版本 ${item.baseRevision} · 第 ${selection.from + 1}–${selection.to} 个字符 · ${Array.from(selection.text.replace(/\s/g, "")).length.toLocaleString()} 字`,
                          fields: [{ ...field, content: selection.text }],
                      },
                  ];
              }),
          ]
        : [];
    const saveStatus = editor.saving || busy === "save" ? "正在保存…" : editor.error ? "保存失败" : editor.dirty || anyCandidateDirty ? "未保存" : "已保存";
    return (
        <div
            className="novel-chapter-workspace novel-reading-surface"
            data-reading-surface={readingSurface}
            data-reading-theme={theme}
            data-comparing={comparisonOpen}
            onPointerDownCapture={markInteraction}
            onClickCapture={markInteraction}
            onKeyDownCapture={markInteraction}
            onChangeCapture={markInteraction}
        >
            <div className="novel-editor-toolbar">
                <div className="novel-editor-status">
                    <span>第 {editor.base.number} 章</span>
                    <span role="status" aria-live="polite">
                        {saveStatus}
                    </span>
                </div>
                <div className="novel-panel-switch" inert={comparisonOpen} aria-hidden={comparisonOpen}>
                    <SegmentedControl
                        value={panel}
                        onChange={setPanel}
                        ariaLabel="编辑内容"
                        options={[
                            { value: "body", label: "正文" },
                            { value: "candidate", label: "AI 候选稿" },
                        ]}
                    />
                    {!focusMode && candidates.length > 0 ? (
                        <Button className="novel-split-toggle" icon={<Columns2 className="size-4" />} aria-pressed={sideBySide} onClick={() => setSideBySide((value) => !value)}>
                            {sideBySide ? "单栏编辑" : "并排编辑"}
                        </Button>
                    ) : null}
                </div>
                <div className="novel-toolbar-actions">
                    <Dropdown
                        trigger={["click"]}
                        menu={{
                            selectable: true,
                            selectedKeys: [readingSurface],
                            items: Object.entries(readingSurfaceLabels).map(([key, label]) => ({ key, label })),
                            onClick: ({ key }) => changeReadingSurface(key),
                        }}
                    >
                        <Button icon={<Palette className="size-4" />} aria-label={`阅读底色：${readingSurfaceLabels[readingSurface]}`}>
                            底色：{readingSurfaceLabels[readingSurface]}
                        </Button>
                    </Dropdown>
                    {!comparisonOpen && candidates.length > 0 ? (
                        <Button ref={comparisonButtonRef} icon={<Columns2 className="size-4" />} disabled={!candidate || candidate.status === "generating" || Boolean(busy) || editor.saving || auditPending || Boolean(submission)} onClick={openComparison}>
                            候选对比
                        </Button>
                    ) : null}
                    <Button aria-label="上一章" title="上一章" icon={<ChevronLeft className="size-4" />} disabled={chapterIndex <= 0 || Boolean(busy)} onClick={() => onOpenChapter(chapters[chapterIndex - 1].id)} />
                    <Button aria-label="下一章" title="下一章" icon={<ChevronRight className="size-4" />} disabled={chapterIndex < 0 || chapterIndex >= chapters.length - 1 || Boolean(busy)} onClick={() => onOpenChapter(chapters[chapterIndex + 1].id)} />
                    <NovelTransfer
                        projectId={project.id}
                        projectName={project.name}
                        chapters={chapters}
                        currentChapterId={chapterId}
                        beforeExport={async () => {
                            await saveAll();
                        }}
                        onImported={onImported}
                        initialImport={initialImport}
                        onImportOpened={onImportOpened}
                        disabled={Boolean(busy)}
                    />
                    <Dropdown
                        trigger={["click"]}
                        menu={{
                            items: [
                                { key: "up", label: "章节上移", icon: <ArrowUp className="size-4" />, disabled: editor.base.number <= 1 },
                                { key: "down", label: "章节下移", icon: <ArrowDown className="size-4" />, disabled: editor.base.number >= chapterCount },
                                { type: "divider" },
                                { key: "clean-blank-lines", label: "清理段落空行", disabled: comparisonOpen || panel !== "body" || locked || editor.saving || Boolean(submission) || auditPending || Boolean(selection?.composing) },
                                { key: "history", label: "版本历史", icon: <History className="size-4" /> },
                            ],
                            onClick: ({ key }) => {
                                if (key === "history") {
                                    setHistoryOpen(true);
                                    void refresh();
                                } else if (key === "clean-blank-lines") {
                                    if (!isActive() || comparisonOpen || panel !== "body" || locked || busy || editor.saving || pendingSaveAll.current || submission || auditPending || selection?.composing) return;
                                    const removed = proseRef.current?.removeBlankLines();
                                    if (removed == null) return;
                                    if (removed > 0) message.success(`已清理 ${removed} 行空白，可撤销，保存后生效。`);
                                    else message.info("没有需要清理的段落空行。");
                                } else if (key === "up" || key === "down") void reorder(key === "up" ? -1 : 1);
                            },
                        }}
                        disabled={Boolean(busy)}
                    >
                        <Button icon={<ChevronDown className="size-4" />}>章节操作</Button>
                    </Dropdown>
                    <Button icon={<Save className="size-4" />} loading={editor.saving || busy === "save"} disabled={Boolean(busy) || (!editor.dirty && !anyCandidateDirty && !editor.error)} onClick={() => void saveAction()}>
                        保存
                    </Button>
                </div>
            </div>
            {editor.error ? (
                <Callout
                    role="alert"
                    tone="error"
                    action={
                        editor.conflict ? (
                            <Button onClick={() => void reload()} disabled={Boolean(busy)}>
                                载入最新正文
                            </Button>
                        ) : (
                            <Button onClick={() => void saveAction()} disabled={Boolean(busy)}>
                                重试保存
                            </Button>
                        )
                    }
                >
                    {editor.error}
                </Callout>
            ) : null}
            {operationError ? (
                <Callout
                    role="alert"
                    tone="error"
                    onClose={() => setOperationError(null)}
                    action={
                        candidateConflict ? (
                            <Button onClick={() => void reloadCandidate()} disabled={Boolean(busy)}>
                                载入最新候选
                            </Button>
                        ) : submission ? (
                            <Button data-novel-retry onClick={() => void generate()} loading={busy === "generate"}>
                                重试提交
                            </Button>
                        ) : selectedRunning ? (
                            <Button
                                onClick={() => {
                                    setStreamAttempt((value) => value + 1);
                                    void refresh();
                                }}
                            >
                                重新连接
                            </Button>
                        ) : (
                            <Button onClick={() => void refresh()}>刷新状态</Button>
                        )
                    }
                >
                    {operationError}
                </Callout>
            ) : null}
            <div className="novel-generation-toolbar" inert={comparisonOpen} aria-hidden={comparisonOpen}>
                <div className="novel-model-picker">
                    {batching ? (
                        <Button block disabled={Boolean(busy)} onClick={() => setAssistantOpen(true)}>
                            {batchSubmission?.input.models.length ?? batchModels.length} 个文本模型
                        </Button>
                    ) : (
                        <ModelPicker
                            config={config}
                            value={model}
                            onChange={(value) => {
                                if (busy || submission) return;
                                previewEpoch.current++;
                                setWritingPreview(null);
                                setBudgetMicrocredits(undefined);
                                setSelectedModel(value);
                            }}
                            capability="text"
                            fullWidth
                            showSelectedPrice={false}
                            showOptionPrices
                            placeholder="选择文本生成模型"
                        />
                    )}
                </div>
                <Button icon={<Settings2 className="size-4" />} disabled={Boolean(busy) || Boolean(submission)} onClick={() => (batching ? setAssistantOpen(true) : openAssistant())}>
                    写作助手
                </Button>
                <Button icon={<ClipboardCheck className="size-4" />} disabled={Boolean(busy) || auditPending || Boolean(submission)} loading={busy === "audit-open"} onClick={() => void openAudit()}>
                    审校
                </Button>
                {selectedRunning && !submission ? (
                    <Button icon={<Square className="size-4" />} loading={busy === "cancel"} disabled={selectedRunning.providerCancelStatus === "requested" || (Boolean(busy) && busy !== "cancel")} onClick={() => void cancel()}>
                        {selectedRunning.providerCancelStatus === "requested" ? "正在确认停止" : "停止生成"}
                    </Button>
                ) : (
                    <Button
                        data-novel-retry={submission ? true : undefined}
                        type="primary"
                        icon={<Sparkles className="size-4" />}
                        loading={busy === "generate"}
                        disabled={Boolean(busy) || (!submission && (anyRunning || (batching ? Boolean(batchError) : !model)))}
                        onClick={() => (refinementSourceId && !submission ? setAssistantOpen(true) : void generate())}
                    >
                        {submission ? "重试提交" : batching ? `生成 ${batchModels.length} 份正文候选` : refinementSourceId ? "继续细化候选" : writingOperation.kind === "generate" ? "生成正文候选" : `${writingOperationLabels[writingOperation.kind]}候选`}
                    </Button>
                )}
            </div>
            {modelUnavailable && !batching && !submission ? (
                <Callout tone="warning">{selectedModel === undefined && savedModel?.label ? `作品使用的模型“${savedModel.label}”当前不可用。` : "所选文本模型当前不可用。"}请选择模型后再生成，正文仍可继续编辑。</Callout>
            ) : null}
            {comparisonOpen && comparisonSelection ? (
                <NovelCandidateComparison
                    entries={comparisonEntries}
                    selection={comparisonSelection}
                    onSelect={(side, id) => setComparisonSelection((current) => (current ? (side === 0 ? [id, current[1]] : [current[0], id]) : current))}
                    onClose={() => closeComparison()}
                    notice="对比当前保存内容及未保存修改。不同用途或不同原选区会分开展示；修改和采用请回到候选编辑。"
                />
            ) : null}
            <div className="novel-editor-columns" data-panel={panel} data-candidate-open={!focusMode && sideBySide && candidates.length > 0} inert={comparisonOpen} aria-hidden={comparisonOpen}>
                <section className="novel-body-panel" aria-label="正文编辑">
                    <details className="novel-chapter-metadata">
                        <summary>
                            <h2 title={editor.draft.title}>{editor.draft.title || "未命名章节"}</h2>
                            <span>{Array.from(editor.draft.content.replace(/\s/g, "")).length.toLocaleString()} 字</span>
                            <span className="novel-metadata-action">
                                章节信息 <ChevronDown className="size-4" aria-hidden />
                            </span>
                        </summary>
                        <div className="novel-chapter-fields">
                            <label className="novel-field">
                                <span>章节标题</span>
                                <Input aria-label="章节标题" value={editor.draft.title} onChange={(event) => editor.change({ title: event.target.value })} disabled={locked} maxLength={200} placeholder="输入章节标题" />
                            </label>
                            <label className="novel-field">
                                <span>本章要点</span>
                                <Input.TextArea
                                    aria-label="本章要点"
                                    value={editor.draft.outline}
                                    onChange={(event) => editor.change({ outline: event.target.value })}
                                    disabled={locked}
                                    autoSize={{ minRows: 3, maxRows: 8 }}
                                    placeholder="本章要发生什么、人物目标与冲突"
                                />
                            </label>
                        </div>
                    </details>
                    <div className="novel-prose-tools">
                        <Button className="novel-setting-lookup-trigger" icon={<Search className="size-4" />} disabled={Boolean(selection?.composing)} onClick={openSettingLookup}>
                            设定速查
                        </Button>
                        <Dropdown
                            trigger={["click"]}
                            disabled={Boolean(busy) || !selection || selection.from === selection.to}
                            menu={{
                                items: (["expand", "shorten", "rewrite", "perspective", "dialogue", "pacing"] as const).map((kind) => ({ key: kind, label: writingOperationLabels[kind] })),
                                onClick: ({ key }) => openAssistant(key as NovelWritingOperation["kind"]),
                            }}
                        >
                            <Button icon={<ChevronDown className="size-4" />}>修改选区</Button>
                        </Dropdown>
                        <NovelWritingLibrary
                            selectionText={selection && selection.text === editor.draft.content ? selection.text.slice(selection.from, selection.to) : ""}
                            instructionText={writingOperation.instruction}
                            currentMethod={
                                writingOperation.kind !== "complete" && writingOperation.applicationMode !== "insert"
                                    ? { kind: writingOperation.kind, applicationMode: writingOperation.applicationMode, maxOutputTokens: writingOperation.maxOutputTokens ?? 0 }
                                    : undefined
                            }
                            onPendingChange={setLibraryPending}
                            disabled={Boolean(busy) || anyRunning || Boolean(submission) || auditPending || editor.saving}
                            onInsert={(text) => {
                                if (!isActive() || busy || anyRunning || submission || auditPending || editor.saving || pendingSaveAll.current) return false;
                                const inserted = proseRef.current?.insertText(text) ?? false;
                                if (!inserted) message.warning("请先在正文中选择插入位置。");
                                return inserted;
                            }}
                            onReference={(snippet) => {
                                if (anyRunning) return false;
                                const next = openAssistant();
                                if (!next) return false;
                                changeWritingOperation({ ...next, context: { ...next.context, snippets: [...next.context.snippets.filter((item) => item.id !== snippet.id), snippet] } });
                                return true;
                            }}
                            onPreset={applyWritingPreset}
                        />
                        <Button icon={<FileText className="size-4" />} onClick={() => setSummaryOpen(true)}>
                            摘要{summaryStale ? " · 待更新" : ""}
                        </Button>
                        <span className="novel-completion-toggle">
                            <Switch
                                size="small"
                                aria-label="启用光标续写"
                                checked={completionEnabled}
                                onChange={(enabled) => {
                                    setCompletionEnabled(enabled);
                                    completionRequest.current = null;
                                    if (!enabled) proseRef.current?.discardCompletion();
                                }}
                            />
                            行内建议
                        </span>
                        <Button
                            disabled={!completionEnabled || Boolean(busy) || anyRunning || Boolean(submission) || !model || selection?.composing || Boolean(selection && selection.from !== selection.to)}
                            icon={<Sparkles className="size-4" />}
                            onClick={() => requestCompletion()}
                        >
                            光标续写
                        </Button>
                    </div>
                    {completionText ? (
                        <div className="novel-completion-actions" role="group" aria-label="行内续写建议">
                            <Button onClick={() => proseRef.current?.acceptCompletion("sentence")}>接受一句</Button>
                            <Button onClick={() => proseRef.current?.acceptCompletion("all")}>接受全部</Button>
                            <Button icon={<X className="size-4" />} onClick={() => proseRef.current?.discardCompletion()}>
                                舍弃建议
                            </Button>
                        </div>
                    ) : null}
                    <NovelProseEditor
                        ref={proseRef}
                        value={editor.draft.content}
                        onChange={(content) => {
                            interactionEpoch.current++;
                            editor.change({ content });
                        }}
                        readOnly={locked}
                        completionEnabled={completionEnabled}
                        onSelectionChange={(snapshot) => {
                            setSelection(snapshot);
                            if (completionRequest.current && completionRequest.current.baseline.version !== snapshot.version) completionRequest.current = null;
                        }}
                        onRequestCompletion={requestCompletion}
                        onCompletionChange={setCompletionText}
                    />
                </section>
                <section className="novel-candidate-panel" aria-label="AI 候选稿编辑">
                    <div className="novel-panel-heading">
                        <h2>AI 候选稿</h2>
                        {candidate ? (
                            <span role="status">
                                {candidateStatusLabel(candidate)}
                                {candidate.status === "generating" && task?.id === candidate.taskId && task.progress ? ` · ${task.progress}%` : ""}
                            </span>
                        ) : null}
                    </div>
                    {candidates.length > 0 ? (
                        <Select
                            aria-label="选择候选"
                            value={candidate?.id}
                            onChange={(id) => {
                                completionRequest.current = null;
                                proseRef.current?.discardCompletion();
                                setCandidateId(id);
                            }}
                            options={candidates.map((item, index) => ({
                                value: item.id,
                                label: `候选 ${candidates.length - index} · ${item.modelLabel} · ${candidateStatusLabel(item)}${item.batchId ? ` · 批次第 ${(item.batchIndex ?? 0) + 1} 份` : ""} · ${dateLabel(item.createdAt)}`,
                            }))}
                        />
                    ) : null}
                    {candidate ? (
                        <>
                            <div className="novel-candidate-meta">
                                <span>{candidate.modelLabel}</span>
                                <span>{Array.from(candidateText.replace(/\s/g, "")).length.toLocaleString()} 字</span>
                            </div>
                            {selectedBatch ? (
                                <div className="novel-chapter-batch-status" role="status" aria-live="polite" aria-atomic="true">
                                    <p>
                                        本批 {selectedBatch.candidateCount} 份 · {batchStatusLabels[selectedBatch.status]} · 已完成 {selectedBatch.completedCount} · 进行中 {selectedBatch.activeCount} · 失败 {selectedBatch.failedCount} · 已取消{" "}
                                        {selectedBatch.cancelledCount}
                                    </p>
                                    <p>
                                        {selectedBatch.estimatedMicrocredits === null ? "本批包含供应商结算模型，无法合计全部费用。" : `本批预授权 ${formatCredits(selectedBatch.estimatedMicrocredits, 6)} 积分，实际费用以各任务账单为准。`}
                                        {selectedBatch.budgetMicrocredits > 0 ? ` 批次预算 ${formatCredits(selectedBatch.budgetMicrocredits, 6)} 积分。` : ""}
                                    </p>
                                    {candidates.filter((item) => item.batchId === selectedBatch.id).length !== selectedBatch.candidateCount ? <p>部分候选信息尚未同步，请等待刷新。</p> : null}
                                    <p>每份结果分别编辑和采用；停止生成只作用于当前选中的候选。</p>
                                </div>
                            ) : null}
                            <NovelReferenceSources sources={candidate.referenceSources} />
                            <NovelStorySources sources={candidate.storySources} />
                            {candidate.refinement ? (
                                <details className="novel-candidate-source">
                                    <summary>细化来源</summary>
                                    <p>
                                        {candidate.refinement.modelLabel} · {dateLabel(candidate.refinement.createdAt)} · 来源候选版本 {candidate.refinement.sourceRevision} · 正文版本 {candidate.refinement.baseRevision}
                                    </p>
                                    <p>{candidate.refinement.instruction}</p>
                                    <NovelReferenceSources sources={candidate.refinement.referenceSources} />
                                    <NovelStorySources sources={candidate.refinement.storySources} />
                                    <Button icon={<Columns2 className="size-4" />} disabled={Boolean(busy) || auditPending || Boolean(submission)} onClick={() => compareRefinement(candidate)}>
                                        对比细化前后
                                    </Button>
                                </details>
                            ) : null}
                            {candidate.operation?.auditRef ? (
                                <Button type="link" disabled={Boolean(busy) || auditPending || Boolean(submission)} onClick={() => void openAudit(candidate.operation?.auditRef?.reportId)}>
                                    查看修订依据
                                </Button>
                            ) : null}
                            {candidate.operation ? (
                                <div className="novel-candidate-meta">
                                    <span>{writingOperationLabels[candidate.operation.kind]}</span>
                                    <span>{writingModeLabels[candidate.operation.applicationMode]}</span>
                                </div>
                            ) : null}
                            {task?.id === candidate.taskId && task.billing ? <p className="novel-assistant-note">{taskBillingLabel(task.billing)}</p> : null}
                            {candidate.status === "cancelled" && candidate.providerCancelStatus === "uncertain" ? <p className="novel-assistant-note">本地生成已停止，供应商是否停止及最终费用仍待账单确认。</p> : null}
                            {candidate.operation?.selection?.text ? (
                                <details className="novel-candidate-source">
                                    <summary>查看原文选区</summary>
                                    <p>{candidate.operation.selection.text}</p>
                                </details>
                            ) : null}
                            {candidate.taskError ? (
                                <Callout tone="error" role="alert">
                                    {candidate.taskError}
                                </Callout>
                            ) : null}
                            <Input.TextArea
                                ref={candidateInputRef}
                                className="novel-prose-editor"
                                aria-label="候选正文"
                                value={candidateText}
                                onChange={(event) => setCandidateEdits((current) => ({ ...current, [candidate.id]: { revision: current[candidate.id]?.revision ?? candidate.revision, content: event.target.value } }))}
                                readOnly={candidate.status !== "ready" || candidateLocked}
                                placeholder={candidate.status === "generating" ? "正在生成候选…" : "这个候选没有正文"}
                                spellCheck={false}
                            />
                            {candidate.status === "ready" ? (
                                <div className="novel-candidate-actions">
                                    {eligibleRefinement(candidate) ? (
                                        <Button icon={<Sparkles className="size-4" />} disabled={Boolean(busy) || anyRunning || Boolean(submission) || editor.saving || auditPending || !candidateText.trim()} onClick={() => openRefinement(candidate)}>
                                            继续细化
                                        </Button>
                                    ) : null}
                                    <Button danger icon={<Trash2 className="size-4" />} disabled={Boolean(busy)} onClick={() => void discard()}>
                                        舍弃
                                    </Button>
                                    <Button icon={<Save className="size-4" />} disabled={!candidateDirty || Boolean(busy)} onClick={() => void saveAction()}>
                                        保存候选
                                    </Button>
                                    <Button
                                        type="primary"
                                        icon={<Check className="size-4" />}
                                        disabled={Boolean(busy) || !candidateText.trim() || (candidate.operation?.kind === "complete" && !completionEnabled)}
                                        loading={busy === "adopt"}
                                        onClick={() => (candidate.operation?.kind === "complete" ? showCandidateCompletion() : void adopt())}
                                    >
                                        {candidate.operation?.kind === "complete" ? "显示行内建议" : candidate.operation?.applicationMode === "summary" ? "采用摘要" : "采用候选"}
                                    </Button>
                                </div>
                            ) : null}
                        </>
                    ) : candidateId !== null ? (
                        <WorkspaceErrorState
                            title="候选不存在"
                            description="这个候选已删除或不属于当前章节，请重新选择。"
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
                        <EmptyState icon={Sparkles} title="还没有候选" description="填写本章要点，选择模型后生成。候选可修改、对照，再决定是否采用。" />
                    )}
                </section>
            </div>
            <NovelAuditPanel
                project={project}
                chapter={editor.base}
                open={auditOpen}
                initialReportId={auditReportId}
                initialIssueId={auditIssueId}
                onReportChange={(id) => {
                    auditNavigation.current = true;
                    setParams(
                        (current) => {
                            const next = new URLSearchParams(current);
                            next.set("auditReport", id);
                            next.delete("auditIssue");
                            return next;
                        },
                        { replace: true },
                    );
                }}
                onClose={closeAudit}
                onLocate={locateAudit}
                onRevise={reviseAudit}
                onPendingChange={setAuditPending}
                onAfterClose={() => {
                    const candidateTarget = pendingCandidateAuditFocus.current;
                    pendingCandidateAuditFocus.current = null;
                    if (candidateTarget) {
                        const input = candidateInputRef.current?.resizableTextArea?.textArea;
                        if (candidate?.id === candidateTarget.id && input?.value === candidateTarget.content) {
                            input.focus();
                            input.setSelectionRange(candidateTarget.evidence.from, candidateTarget.evidence.to);
                        }
                    }
                    if (pendingAuditFocus.current) {
                        pendingAuditFocus.current = false;
                        proseRef.current?.focus();
                    }
                }}
                disabled={editor.dirty || editor.saving || Boolean(busy) || Boolean(submission) || anyRunning}
            />
            {settingLookup ? (
                <NovelSettingLookup
                    key={settingLookup.session}
                    open={settingLookup.open}
                    initialSearch={settingLookup.search}
                    planning={planningQuery.data}
                    loading={planningQuery.isFetching}
                    error={planningQuery.error ? errorText(planningQuery.error) : null}
                    onRetry={() => void planningQuery.refetch()}
                    content={editor.draft.content}
                    locatingDisabled={Boolean(busy) || editor.saving || Boolean(submission) || Boolean(selection?.composing)}
                    onLocate={locateSetting}
                    onOpenArchive={openSettingArchive}
                    onClose={() => {
                        pendingSettingLocation.current = null;
                        setSettingLookup((current) => (current ? { ...current, open: false } : current));
                    }}
                    afterOpenChange={(open) => {
                        if (open) return;
                        const pending = pendingSettingLocation.current;
                        pendingSettingLocation.current = null;
                        if (!pending) return;
                        // Drawer restores its trigger after this callback; focus prose once that restoration finishes.
                        queueMicrotask(() => {
                            if (!isActive()) return;
                            if (busy || editor.saving || submission || !proseRef.current?.selectText(pending.range, pending.baseline)) {
                                message.warning("正文已变化，未移动选区，请重新查找。");
                            }
                        });
                    }}
                />
            ) : null}
            <NovelWritingAssistant
                open={assistantOpen}
                onClose={() => setAssistantOpen(false)}
                project={project}
                model={singleSubmission?.executionConfig.model ?? model}
                chapter={submission?.sourceSnapshot?.chapter ?? (refinementSourceId ? workspace.chapter : editor.base)}
                chapters={chapters}
                content={submission?.sourceSnapshot?.chapter.content ?? (refinementSourceId ? workspace.chapter.content : editor.draft.content)}
                selection={selection && selection.text === editor.draft.content ? { from: selection.from, to: selection.to, text: selection.text.slice(selection.from, selection.to) } : undefined}
                operation={submission?.input.operation ?? writingOperation}
                onChange={changeWritingOperation}
                preview={refinementSourceId && (previewBasis?.sourceRevision !== refinementSource?.revision || previewBasis?.chapterRevision !== workspace.chapter.revision) ? null : writingPreview}
                budgetMicrocredits={submission ? submission.input.budgetMicrocredits : budgetMicrocredits}
                onBudgetChange={setBudgetMicrocredits}
                onPreview={() => void previewWriting()}
                onGenerate={() => void generate(writingOperation)}
                busy={busy}
                error={operationError}
                disabled={!submission && (anyRunning || (batching ? Boolean(batchError) : !model) || (Boolean(refinementSourceId) && (!refinementSource || !eligibleRefinement(refinementSource) || editor.saving)))}
                retrying={Boolean(submission)}
                batch={{
                    available: batchAvailable,
                    enabled: batching,
                    models: batchModels,
                    frozenModels: batchSubmission?.input.models.map((item) => item.model),
                    config,
                    onModeChange: (mode) => {
                        if (busy || submission) return;
                        interactionEpoch.current++;
                        setGenerationMode(mode);
                        setBudgetMicrocredits(undefined);
                        if (mode === "batch" && batchModels.length === 0) setBatchModels([model, ""]);
                    },
                    onModelsChange: (models) => {
                        if (busy || submission) return;
                        interactionEpoch.current++;
                        setBatchModels(models);
                    },
                    modelDisabledReason: (value, index) => (batchModels.some((other, position) => position !== index && other && modelIdentity(other) === modelIdentity(value)) ? "本批已选择此模型" : ""),
                    preview: batchPreview,
                    error: batchError,
                }}
                refinement={
                    refinementSourceId
                        ? {
                              label: submission ? "上次提交的候选" : refinementSource ? `候选 ${candidates.length - candidates.findIndex((item) => item.id === refinementSource.id)}` : "来源候选已不可用",
                              characters: submission?.sourceSnapshot?.characters ?? Array.from(refinementContent).length,
                              sourceRevision: singleSubmission?.input.sourceCandidate?.revision ?? refinementSource?.revision ?? 0,
                              baseRevision: submission?.input.revision ?? refinementSource?.baseRevision ?? workspace.chapter.revision,
                              dirty: !submission && Boolean(refinementSource && refinementContent !== refinementSource.content),
                          }
                        : undefined
                }
                planning={planningQuery.data}
                planningError={planningQuery.error ? errorText(planningQuery.error) : undefined}
                onReloadPlanning={() => void planningQuery.refetch()}
            />
            <AppDrawer
                title="章节摘要"
                open={summaryOpen}
                onClose={() => setSummaryOpen(false)}
                afterOpenChange={(open) => {
                    if (open && comparisonFocus.current === "summary") {
                        comparisonFocus.current = null;
                        summaryInputRef.current?.focus();
                    }
                }}
                size="large"
                footer={
                    <div className="novel-assistant-footer">
                        <Button
                            icon={<Sparkles className="size-4" />}
                            disabled={Boolean(busy) || anyRunning || Boolean(submission) || !model}
                            onClick={() => {
                                setSummaryOpen(false);
                                openAssistant("summarize");
                            }}
                        >
                            生成摘要候选
                        </Button>
                        <Button type="primary" icon={<Save className="size-4" />} loading={busy === "save"} disabled={Boolean(busy) || !editor.dirty} onClick={() => void saveAction()}>
                            保存摘要
                        </Button>
                    </div>
                }
            >
                <div className="novel-assistant-form">
                    {summaryStale ? <Callout tone="warning">正文已修改，这份摘要需要更新后才能引用。</Callout> : editor.base.summary ? <p className="novel-assistant-note">对应正文版本 {editor.base.summaryRevision}</p> : null}
                    <label className="novel-field">
                        <span>本章摘要</span>
                        <Input.TextArea
                            ref={summaryInputRef}
                            aria-label="章节摘要"
                            value={editor.draft.summary}
                            onChange={(event) => editor.change({ summary: event.target.value })}
                            maxLength={20000}
                            autoSize={{ minRows: 10, maxRows: 22 }}
                            disabled={locked}
                            placeholder="记录本章关键事件、人物变化和留下的悬念。"
                        />
                    </label>
                    {editor.error ? (
                        <Callout tone="error" role="alert">
                            {editor.error}
                        </Callout>
                    ) : null}
                </div>
            </AppDrawer>
            <AppDrawer title="章节历史" open={historyOpen} onClose={() => setHistoryOpen(false)} size="large" className="novel-history-drawer">
                {workspace.versions.length ? (
                    <div className="novel-history-content novel-reading-surface" data-reading-surface={readingSurface} data-reading-theme={theme}>
                        <Select aria-label="选择历史版本" value={version?.id} onChange={setVersionId} options={workspace.versions.map((item) => ({ value: item.id, label: `版本 ${item.revision} · ${dateLabel(item.createdAt)}` }))} />
                        {version ? (
                            <>
                                <div className="novel-panel-heading">
                                    <h2>{version.title || `第 ${version.number} 章`}</h2>
                                    <Button icon={<RotateCcw className="size-4" />} disabled={Boolean(busy) || version.revision === editor.base.revision} loading={busy === "restore"} onClick={() => void restore(version)}>
                                        恢复此版本
                                    </Button>
                                </div>
                                {version.outline ? <p className="novel-history-outline">{version.outline}</p> : null}
                                <Input.TextArea className="novel-prose-editor" aria-label="历史版本正文" value={version.content} readOnly />
                            </>
                        ) : null}
                    </div>
                ) : (
                    <EmptyState icon={History} title="暂无历史版本" />
                )}
            </AppDrawer>
        </div>
    );
}
