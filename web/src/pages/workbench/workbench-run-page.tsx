import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useNavigate, useSearchParams } from "react-router";
import { App, Button, Checkbox, Input, InputNumber, Select, Skeleton } from "antd";
import { ArrowLeft, ArrowDown, ArrowUp, ChevronDown, FolderOpen, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import { WorkspacePage } from "@/components/layout/workspace-page";
import { useMediaQuery } from "@/hooks/use-media-query";

import { ModelPicker } from "@/components/model-picker";
import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { VideoProfileControls } from "@/components/video-settings-panel";
import { recoverGenerationTaskMedia } from "@/services/api/task-center";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { canvasThemes } from "@/lib/canvas-theme";
import { createClientUUID } from "@/lib/client-id";
import { modelCompatibilityError, type ModelRequirements } from "@/lib/model-selection";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { resolvedMediaConfig } from "@/lib/media-settings";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { captureVideoPoster } from "@/lib/video-poster";
import { getAgentRun } from "@/services/api/agent";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { ApiError } from "@/services/api/request";
import { getResource, uploadResourceFile } from "@/services/api/resources";
import { listWorkbenchTools, resolveWorkbenchResourceURL } from "@/services/api/workbench";
import {
    adoptWorkbenchRunStep,
    approveWorkbenchRunPlan,
    approveWorkbenchRunStep,
    cancelWorkbenchRun,
    createWorkbenchRun,
    getWorkbenchRun,
    importWorkbenchAgentPlan,
    listWorkbenchDefinitions,
    listWorkbenchRuns,
    prepareWorkbenchAgent,
    prepareWorkbenchRunSteps,
    resumeWorkbenchRun,
    saveWorkbenchRunPlan,
    type WorkbenchRunDetail,
    type WorkbenchRunPlan,
    type WorkbenchRunStep,
    type WorkbenchShot,
} from "@/services/api/workbench-runs";
import { shotDirectionIssue, shotNarrationHint, shotVideoIssue, workbenchRunProgress } from "./workbench-run-progress";
import { WorkbenchRunDirection } from "./workbench-run-direction";
import { RunStepRow, runCredits } from "./workbench-run-results";
import { ShotImageQuote, WorkbenchShotMedia } from "./workbench-shot-media";
import { logicalModelIDForConfig, modelOptionName, resolveModelChannel, resolveModelRequestConfig, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { WorkbenchAssetPicker, type PickedWorkbenchAsset } from "./workbench-asset-picker";
import { ComposerSection } from "./workbench-composer";
import { WorkbenchMediaTabs } from "./workbench-media-tabs";
import { workbenchToolModelIssue } from "./workbench-media-contract";
import "./workbench.css";
import "./workbench-run.css";

const ASPECTS = [
    { value: "camera", label: "镜头与运镜" },
    { value: "rhythm", label: "剪辑节奏" },
    { value: "story", label: "叙事结构" },
    { value: "style", label: "画面风格" },
];
const RUN_STATUS: Record<string, string> = {
    draft: "等待规划",
    planning: "等待确认方案",
    reviewing: "等待确认方案",
    planned: "等待确认方案",
    ready: "方案已确认",
    running: "制作中",
    waiting_approval: "等待确认",
    completed: "制作完成",
    succeeded: "制作完成",
    failed: "制作失败",
    needs_attention: "需要处理",
    cancelled: "已停止",
    paused: "已停止",
};

const reason = (cause: unknown) => (cause instanceof Error ? cause.message : "操作失败，请重试");
type Reference = PickedWorkbenchAsset & { previewUrl?: string };
const emptyPlan = (): WorkbenchRunPlan => ({ title: "", shots: [] });
const TERMINAL_RUN_STATUSES = new Set(["completed", "succeeded", "failed", "cancelled", "paused"]);
const TERMINAL_AGENT_STATUSES = new Set(["completed", "failed", "cancelled", "rejected"]);

export default function WorkbenchRunPage() {
    const userId = useUserStore((state) => state.user?.id || "");
    const [params] = useSearchParams();
    return <RunWorkspace key={`${userId}:${params.get("run") || params.get("flowTool") || "new"}:${params.get("ecommerceProjectId") || ""}:${params.get("ecommerceProjectRevision") || ""}:${params.get("ecommerceRoundId") || ""}`} userId={userId} />;
}

function RunWorkspace({ userId }: { userId: string }) {
    const { message, modal } = App.useApp();
    const audioEnabled = useUserStore((state) => state.features.audioWorkbenchEnabled);
    const imageEnabled = useUserStore((state) => state.features.imageWorkbenchEnabled);
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [params, setParams] = useSearchParams();
    const runId = params.get("run") || "";
    const requestedTool = params.get("flowTool") || "";
    const requestedProjectId = params.get("ecommerceProjectId") || "";
    const requestedProjectRevision = Number(params.get("ecommerceProjectRevision"));
    const requestedRoundId = params.get("ecommerceRoundId") || "";
    const validCreationScope = !requestedProjectId || (Number.isSafeInteger(requestedProjectRevision) && requestedProjectRevision > 0 && params.has("ecommerceRoundId"));
    const config = useEffectiveConfig();
    const theme = useThemeStore((state) => state.theme);
    const [title, setTitle] = useState("");
    const [prompt, setPrompt] = useState("");
    const [aspects, setAspects] = useState<string[]>(["camera", "rhythm"]);
    const [references, setReferences] = useState<Reference[]>([]);
    const [libraryOpen, setLibraryOpen] = useState(false);
    const [selectedModel, setSelectedModel] = useState({ text: "", video: "", audio: "" });
    const [videoPatch, setVideoPatch] = useState<Partial<AiConfig>>({});
    const [audioPatch, setAudioPatch] = useState<Partial<AiConfig>>({});
    const [agentBudget, setAgentBudget] = useState(10);
    const [agentSteps, setAgentSteps] = useState(8);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [editor, setEditor] = useState<WorkbenchRunPlan>(emptyPlan);
    const [editorVersion, setEditorVersion] = useState(0);
    const [dirty, setDirty] = useState(false);
    const [selectedShots, setSelectedShots] = useState<string[]>([]);
    const [mobileTab, setMobileTab] = useState<"compose" | "gallery">("compose");
    const [fit, setFit] = useState<"pad" | "crop" | "auto">("pad");
    const [dimensions, setDimensions] = useState("1280x720");
    const [narrationChoice, setIncludeNarration] = useState<boolean>();
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const [sourceShot, setSourceShot] = useState("");
    const [, refreshExpiry] = useState(0);
    const stageRef = useRef<HTMLElement>(null);
    const compact = useMediaQuery("(max-width: 1023px)");

    const blocker = useBlocker(dirty);
    const confirming = useRef(false);
    useEffect(() => {
        if (!dirty) return;
        const warn = (event: BeforeUnloadEvent) => event.preventDefault();
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [dirty]);
    useEffect(() => {
        if (blocker.state !== "blocked" || confirming.current) return;
        confirming.current = true;
        modal.confirm({
            title: "放弃未保存的分镜？",
            content: "离开后，尚未保存的方案修改将丢失。",
            okText: "放弃并离开",
            cancelText: "继续编辑",
            okButtonProps: { danger: true },
            onOk: () => {
                confirming.current = false;
                blocker.proceed();
            },
            onCancel: () => {
                confirming.current = false;
                blocker.reset();
            },
        });
    }, [blocker, modal]);
    const [muteOriginal, setMuteOriginal] = useState(false);
    const fileRef = useRef<HTMLInputElement>(null);
    const lock = useRef(false);
    const alive = useRef(true);
    const lifecycle = useRef(new AbortController());
    const createKey = useRef(createClientUUID());
    useEffect(() => {
        alive.current = true;
        const controller = new AbortController();
        lifecycle.current = controller;
        return () => {
            alive.current = false;
            controller.abort();
        };
    }, []);

    const definitions = useQuery({ queryKey: ["workbench-definitions", userId], queryFn: ({ signal }) => listWorkbenchDefinitions(signal), staleTime: 60_000 });
    const runKey = ["workbench-run", userId, runId];
    const detail = useQuery({
        queryKey: runKey,
        queryFn: ({ signal }) => getWorkbenchRun(runId, signal),
        enabled: Boolean(runId && userId),
        refetchInterval: (query) => (query.state.data?.steps.some((step) => step.status === "submitted") ? 2500 : false),
    });
    const run = detail.data?.run;
    const ecommerceProjectId = runId ? run?.ecommerceProjectId : requestedProjectId;
    const scopeReady = !runId || Boolean(run);
    const directory = useQuery({ queryKey: ["workbench-tools", userId, "video", ecommerceProjectId || ""], queryFn: ({ signal }) => listWorkbenchTools("video", signal, false, ecommerceProjectId), enabled: Boolean(userId && scopeReady) });
    const runs = useQuery({
        queryKey: ["workbench-runs", userId, ecommerceProjectId || ""],
        queryFn: ({ signal }) => listWorkbenchRuns(signal, ecommerceProjectId),
        enabled: Boolean(userId && scopeReady),
        refetchInterval: (query) => (query.state.data?.runs.some((item) => !TERMINAL_RUN_STATUSES.has(item.status) && ["queued", "running"].includes(item.status)) ? 10_000 : false),
    });
    const steps = detail.data?.steps || [];
    const now = Date.now();
    const nextExpiry = Math.min(...steps.filter((step) => step.status === "prepared" && step.applicable && Date.parse(step.expiresAt) > now).map((step) => Date.parse(step.expiresAt)));
    useEffect(() => {
        if (!Number.isFinite(nextExpiry)) return;
        const timer = window.setTimeout(() => refreshExpiry((value) => value + 1), Math.max(1, nextExpiry - Date.now() + 1));
        return () => window.clearTimeout(timer);
    }, [nextExpiry]);
    const tools = (directory.data?.tools || []).filter((item) => item.executionMode && item.executionMode !== "direct");
    const tool = tools.find((item) => item.id === (run?.toolId || requestedTool)) || (!requestedTool && !runId ? tools[0] : undefined);
    const definition = definitions.data?.definitions.find((item) => item.id === (run?.definitionId || tool?.executionDefinitionId));
    const agentMode = definition?.executionMode === "agent";
    const stopped = run?.status === "cancelled" || run?.status === "paused";
    const approved = Boolean(run?.planVersion && run.approvedPlanVersion === run.planVersion);
    const sourceIds = run?.input.referenceResourceIds || references.map((item) => item.resourceId);
    const sourceResources = useQuery({ queryKey: ["workbench-run-sources", userId, sourceIds], queryFn: () => Promise.all(sourceIds.map(getResource)), enabled: Boolean(runId && sourceIds.length), staleTime: 60_000 });
    const sourceVideos = sourceResources.data?.filter((item) => item.kind === "video" && item.status === "ready") || [];
    const imageSources = Array.from(
        new Set([
            ...(sourceResources.data || []).filter((item) => item.kind === "image" && item.status === "ready").map((item) => item.id),
            ...(run?.plan.shots || []).flatMap((shot) => shot.referenceResourceIds || []),
            ...editor.shots.flatMap((shot) => shot.referenceResourceIds || []),
        ]),
    );
    const acceptReferences: Array<"image" | "video"> = agentMode ? ["image"] : ["image", "video"];
    const selected = selectedShots.filter((id) => run?.plan.shots.some((shot) => shot.id === id));
    const editorStale = dirty && run?.planVersion !== editorVersion;
    const shotIssues = editor.shots.map((shot, index) => shotDirectionIssue(shot, editor.shots[index - 1]));
    const invalidIndex = shotIssues.findIndex(Boolean);
    const planSeconds = editor.shots.reduce((total, shot) => total + shot.durationSeconds, 0);
    const planBlocked = invalidIndex >= 0 || planSeconds > 180;
    const agent = useQuery({
        queryKey: ["workbench-agent-run", userId, run?.agentRunId],
        queryFn: ({ signal }) => getAgentRun(run!.agentRunId!, signal, { eventLimit: 30 }),
        enabled: Boolean(run?.agentRunId),
        refetchInterval: (query) => (run?.agentRunId && !TERMINAL_AGENT_STATUSES.has(query.state.data?.run.status || "") ? 2500 : false),
    });
    const sourceList = runId ? (sourceResources.data ?? []) : references;
    const sourcesReady = !runId || !sourceIds.length || sourceResources.isSuccess;
    const textRequirements: ModelRequirements = {
        capability: "text",
        input: { textCount: 1, imageCount: sourceList.filter((item) => item.kind === "image").length, videoCount: sourceList.filter((item) => item.kind === "video").length, audioCount: 0, characterCount: 0 },
    };
    const narrationIssue = (model: string) => (definition?.narrationRequirements ? workbenchToolModelIssue(config, model, { kind: "audio", capabilityRequirements: definition.narrationRequirements }) : "旁白能力配置尚未加载");
    const modelsFor = (kind: "text" | "video" | "audio") =>
        selectableModelsByCapability(config, kind).filter((model) =>
            kind === "audio"
                ? audioEnabled && !narrationIssue(model)
                : kind !== "text" || ((!agentMode || resolveModelChannel(config, model).scope === "system" || Boolean(logicalModelIDForConfig({ ...config, model }))) && !modelCompatibilityError(config, model, textRequirements)),
        );
    const toolPath = (id: string) =>
        `/toolbox/video?${new URLSearchParams({ flowTool: id, ...(requestedProjectId ? { ecommerceProjectId: requestedProjectId, ecommerceProjectRevision: String(requestedProjectRevision), ecommerceRoundId: requestedRoundId } : {}) })}`;
    const returnPath = ecommerceProjectId ? `/ecommerce?project=${encodeURIComponent(ecommerceProjectId)}` : "/toolbox/video";
    const choices = { text: modelsFor("text"), video: modelsFor("video"), audio: modelsFor("audio") };
    const includeNarration = narrationChoice ?? (choices.audio.length > 0 || steps.some((step) => step.kind === "audio" && step.adopted));
    const progress = workbenchRunProgress(run?.plan.shots ?? [], steps, now, includeNarration);
    const videoTargets = progress.missingVideo.filter((row) => selected.includes(row.shot.id) && row.video.canPrepare && !row.video.quoted).map((row) => row.shot);
    const audioTargets = progress.missingAudio.filter((row) => selected.includes(row.shot.id) && row.audio.canPrepare && !row.audio.quoted).map((row) => row.shot);
    const videoChecks = dirty ? editor.shots.filter((shot) => selected.includes(shot.id)) : videoTargets;
    const videoIssueFor = (model: string, size?: string) => {
        for (const shot of videoChecks) {
            const issue = shotVideoIssue(config, model, shot, size);
            if (issue) return shot.title + "：" + issue;
        }
        return "";
    };
    const modelFor = (kind: "text" | "video" | "audio") => {
        const list = choices[kind];
        if (selectedModel[kind]) return list.includes(selectedModel[kind]) ? selectedModel[kind] : "";
        const preferred = kind === "text" ? config.textModel : kind === "video" ? config.videoModel : config.audioModel;
        return list.includes(preferred) ? preferred : list[0] || "";
    };
    const canGenerate = !busy && !stopped && !dirty && !planBlocked && approved && definition?.available;
    const canPlan = definition?.available && !busy && !stopped && !dirty && sourcesReady && modelFor("text") && !progress.active.some((step) => step.kind === "analysis" || step.kind === "agent");
    const renderIssue = definition?.renderIssue || progress.blockers[0];
    const canRender = canGenerate && !renderIssue && !progress.active.some((step) => step.kind === "render");
    const shotLabel = (step: WorkbenchRunStep) => (step.shotId ? run?.plan.shots.find((shot) => shot.id === step.shotId)?.title || "历史镜头" : undefined);
    const queue = [...progress.attention, ...progress.pending, ...progress.active];
    const pendingCharges = progress.pending.filter((step) => step.kind !== "agent");
    const currentRender = steps.findLast((step) => step.kind === "render" && step.applicable && step.status === "succeeded");
    const history = steps.filter((step) => !queue.includes(step) && !step.reusable && step !== currentRender).reverse();
    const preflight = [
        !modelFor("text") && (agentMode ? "缺少支持当前素材的 Agent 规划模型" : "缺少支持参考视频的分析模型"),
        !modelFor("video") && "未配置视频生成模型",
        !modelFor("audio") && "旁白配音不可用，可保留字幕和原声",
        definition?.renderIssue,
    ].filter(Boolean);
    const configFor = (kind: "text" | "video" | "audio"): AiConfig =>
        resolvedMediaConfig(
            {
                ...config,
                ...(kind === "video" ? videoPatch : kind === "audio" ? audioPatch : {}),
                model: modelFor(kind),
                ...(kind === "audio" ? { audioModel: modelFor(kind), audioMode: "tts" } : {}),
                taskWorkflowProvider: "model",
                count: "1",
            },
            kind,
            modelFor(kind),
        );
    const videoConfig = modelFor("video") ? configFor("video") : config;
    const videoIssue = videoIssueFor(modelFor("video"), videoConfig.size);

    useEffect(() => {
        if (!run || dirty) return;
        setEditor(structuredClone(run.plan || emptyPlan()));
        setEditorVersion(run.planVersion);
        setSelectedShots((current) => (current.length ? current.filter((id) => run.plan.shots.some((shot) => shot.id === id)) : run.plan.shots.map((shot) => shot.id)));
    }, [run?.id, run?.planVersion, dirty]);

    async function action(work: () => Promise<WorkbenchRunDetail>) {
        if (lock.current) return;
        const session = captureUserSession();
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            const next = await work();
            assertCurrentUserSession(session);
            if (!alive.current) return;
            await queryClient.cancelQueries({ queryKey: ["workbench-run", userId, next.run.id] });
            assertCurrentUserSession(session);
            if (!alive.current) return;
            queryClient.setQueryData(["workbench-run", userId, next.run.id], next);
            void queryClient.invalidateQueries({ queryKey: ["workbench-runs", userId] });
            if (!runId) setParams({ run: next.run.id }, { replace: true });
            return next;
        } catch (cause) {
            if (alive.current && !session.signal.aborted) {
                setError(cause instanceof ApiError && cause.status === 409 ? `制作版本已变化，请查看最新状态后再操作。${cause.message}` : reason(cause));
                if (runId) void detail.refetch();
            }
        } finally {
            lock.current = false;
            if (alive.current) setBusy(false);
        }
    }

    async function addReferences(items: PickedWorkbenchAsset[]) {
        if (busy || runId) return;
        const session = captureUserSession();
        setBusy(true);
        try {
            const unique = items.filter((item) => !references.some((ref) => ref.resourceId === item.resourceId));
            if (references.length + unique.length > 12) throw new Error("最多添加 12 个参考素材");
            if (unique.some((item) => !acceptReferences.some((kind) => kind === item.kind))) throw new Error("此流程不接受该类型参考素材");
            const next = await Promise.all(
                unique.map(async (item) => {
                    const resource = await getResource(item.resourceId);
                    if (resource.kind !== item.kind || resource.status !== "ready") throw new Error(`“${item.name}”暂时不可用，请重新选择素材`);
                    if (item.kind === "video") {
                        if (!resource.durationMs || !Number.isFinite(resource.durationMs) || resource.durationMs <= 0) throw new Error(`“${item.name}”缺少有效时长，请重新上传视频以补齐媒体信息`);
                        if (resource.durationMs > 180_000 || resource.size > 256 * 1024 * 1024) throw new Error(`“${item.name}”超过参考视频限制，请先裁剪到 3 分钟内且不超过 256MB`);
                    }
                    return { ...item, previewUrl: await resolveWorkbenchResourceURL(item.resourceId, item.kind === "image" ? "thumbnail" : "original") };
                }),
            );
            assertCurrentUserSession(session);
            if (next.some((item) => !item.previewUrl)) throw new Error("部分素材无法读取，请重新选择");
            if (alive.current) setReferences((current) => [...current, ...next]);
        } catch (cause) {
            if (alive.current && !session.signal.aborted) setError(reason(cause));
        } finally {
            if (alive.current) setBusy(false);
        }
    }
    async function upload(files: File[]) {
        if (busy || runId) return;
        const session = captureUserSession();
        const signal = AbortSignal.any([session.signal, lifecycle.current.signal]);
        setBusy(true);
        setError("");
        try {
            if (files.length + references.length > 12) throw new Error("最多添加 12 个参考素材");
            const next: Reference[] = [];
            for (const file of files) {
                const kind = file.type.startsWith("video/") ? "video" : file.type.startsWith("image/") ? "image" : file.type.startsWith("audio/") ? "audio" : null;
                if (!kind || !acceptReferences.some((type) => type === kind)) throw new Error(agentMode ? "Agent 分镜仅使用图片参考" : "请选择图片或视频素材");
                if (kind === "video" && file.size > 256 * 1024 * 1024) throw new Error("参考视频不能超过 256MB");
                let metadata: { width?: number; height?: number; durationMs?: number } = {};
                if (kind === "video") {
                    const preview = URL.createObjectURL(file);
                    try {
                        const captured = await captureVideoPoster(preview, { signal, maxWidth: 160 });
                        if (!captured.durationMs || !Number.isFinite(captured.durationMs) || captured.durationMs <= 0) throw new Error("无法读取视频时长，请换用可播放的视频文件后重试");
                        if (captured.durationMs > 180_000) throw new Error("参考视频不能超过 3 分钟，请先裁剪后上传");
                        metadata = { width: captured.width, height: captured.height, durationMs: captured.durationMs };
                    } finally {
                        URL.revokeObjectURL(preview);
                    }
                }
                signal.throwIfAborted();
                const resource = await uploadResourceFile(file, kind, { ...metadata, fileName: file.name, signal });
                assertCurrentUserSession(session);
                next.push({ resourceId: resource.id, kind, name: file.name, previewUrl: await resolveWorkbenchResourceURL(resource.id, kind === "image" ? "thumbnail" : "original") });
            }
            if (alive.current) setReferences((current) => [...current, ...next]);
        } catch (cause) {
            if (alive.current && !session.signal.aborted) setError(reason(cause));
        } finally {
            if (alive.current) setBusy(false);
        }
    }
    async function importShotImages(items: (PickedWorkbenchAsset | File)[]) {
        if (!run || busy || stopped || lock.current || editorStale) throw new Error("方案正在更新，请稍后再试");
        if (!items.length || items.some((item) => ("resourceId" in item ? item.kind !== "image" || !item.resourceId : !item.type.startsWith("image/")))) throw new Error("请选择图片文件");
        const session = captureUserSession();
        const signal = AbortSignal.any([session.signal, lifecycle.current.signal]);
        lock.current = true;
        setBusy(true);
        try {
            const ids: string[] = [];
            for (const item of items) {
                signal.throwIfAborted();
                const resource = "resourceId" in item ? await getResource(item.resourceId) : await uploadResourceFile(item, "image", { fileName: item.name, signal });
                assertCurrentUserSession(session);
                signal.throwIfAborted();
                if (resource.kind !== "image" || resource.status !== "ready" || !resource.id) throw new Error("图片尚未就绪，请重新选择");
                ids.push(resource.id);
            }
            if (queryClient.getQueryData<WorkbenchRunDetail>(runKey)?.run.planVersion !== editorVersion) throw new Error("分镜方案已更新，请重新选图");
            return ids;
        } finally {
            lock.current = false;
            if (alive.current) setBusy(false);
        }
    }
    async function prepareQuote(work: () => Promise<WorkbenchRunDetail>) {
        if (!(await action(work))) return;
        setMobileTab("gallery");
        if (stageRef.current) stageRef.current.scrollTop = 0;
    }
    async function prepare(kind: "analysis" | "video" | "audio", shotIds?: string[]) {
        if (!run || !modelFor(kind === "analysis" ? "text" : kind)) return;
        if (kind === "analysis" ? !canPlan : !canGenerate || !shotIds?.length) return;
        return prepareQuote(async () => {
            if (kind === "video") {
                for (const shot of run.plan.shots.filter((shot) => shotIds?.includes(shot.id))) {
                    const issue = shotVideoIssue(config, modelFor("video"), shot, videoConfig.size);
                    if (issue) throw new Error(shot.title + "：" + issue);
                }
            }
            const mode = kind === "analysis" ? "text" : kind;
            const currentConfig = configFor(mode);
            if (kind === "video" && shotIds?.length) currentConfig.videoSeconds = String(run.plan.shots.find((shot) => shot.id === shotIds[0])?.durationSeconds || currentConfig.videoSeconds);
            const request = await prepareBackendGenerationTask({ mode, prompt: kind === "analysis" ? run.input.prompt : "按已确认分镜生成", config: currentConfig, metadata: { source: "workbench-run" } });
            return prepareWorkbenchRunSteps(run.id, { revision: run.revision, clientKey: createClientUUID(), kind, shotIds, request });
        });
    }
    function prepareAgent() {
        if (!run || !canPlan) return;
        return prepareQuote(async () => {
            const cfg = configFor("text");
            const logicalModelId = logicalModelIDForConfig(cfg);
            const channel = resolveModelChannel(cfg, cfg.model);
            return prepareWorkbenchAgent(run.id, {
                revision: run.revision,
                clientKey: createClientUUID(),
                request: { ...(logicalModelId ? { logicalModelId } : { channelId: channel.id, channelModelKey: modelOptionName(cfg.model) }), budget: { maxCredits: agentBudget, maxSteps: agentSteps } },
            });
        });
    }
    function prepareRender() {
        if (!run || !canRender) return;
        const [width, height] = dimensions.split("x").map(Number);
        return prepareQuote(() =>
            prepareWorkbenchRunSteps(run.id, { revision: run.revision, clientKey: createClientUUID(), kind: "render", request: { prompt: "合成当前已确认的镜头", input: { config: { width, height, fit, muteOriginal, includeNarration } } } }),
        );
    }
    const updateShot = (id: string, patch: Partial<WorkbenchShot>) => {
        setDirty(true);
        setEditor((current) => ({ ...current, shots: current.shots.map((shot) => (shot.id === id ? { ...shot, ...patch } : shot)) }));
    };
    const reorder = (index: number, direction: -1 | 1) => {
        setDirty(true);
        setEditor((current) => {
            const shots = [...current.shots];
            const target = index + direction;
            if (target < 0 || target >= shots.length) return current;
            [shots[index], shots[target]] = [shots[target], shots[index]];
            return { ...current, shots };
        });
    };
    const stepReadyToApprove = (step: WorkbenchRunStep) =>
        step.status === "prepared" &&
        step.applicable &&
        Boolean(definition?.available) &&
        !stopped &&
        !dirty &&
        (step.kind !== "image" || imageEnabled) &&
        (step.kind !== "render" || !definition?.renderIssue) &&
        (step.kind === "analysis" || step.kind === "agent" || step.planVersion === run?.approvedPlanVersion) &&
        Date.parse(step.expiresAt) > Date.now();

    return (
        <WorkspacePage fluid scroll={false} className="wb-page">
            <div className="wb-shell wb-run-shell" data-mobile-tab={mobileTab}>
                <div className="wb-mobile-tabs">
                    <SegmentedControl<"compose" | "gallery">
                        block
                        ariaLabel="切换制作设置与方案"
                        value={mobileTab}
                        onChange={setMobileTab}
                        options={[
                            { value: "compose", label: "设置" },
                            { value: "gallery", label: "方案与作品" },
                        ]}
                    />
                </div>
                <aside className="wb-composer" aria-label="多步制作设置">
                    <header className="wb-composer-head">
                        <WorkbenchMediaTabs kind="video" />
                    </header>
                    <div className="wb-composer-scroll">
                        <div className="wb-run-return">
                            <Button type="text" icon={<ArrowLeft className="size-4" />} onClick={() => navigate(returnPath)}>
                                {ecommerceProjectId ? "返回商品项目" : "返回直接生成"}
                            </Button>
                            {runId ? <span>{tool?.name || definition?.label}</span> : null}
                        </div>
                        {!runId ? (
                            <ComposerSection title="制作工具">
                                <Select
                                    className="w-full"
                                    aria-label="制作工具"
                                    value={tool?.id}
                                    disabled={busy}
                                    loading={directory.isPending}
                                    placeholder="选择制作工具"
                                    options={tools.map((item) => ({ value: item.id, label: item.name }))}
                                    onChange={(value) => navigate(toolPath(value))}
                                />
                                {definition ? <p className="wb-muted-note">{definition.description}</p> : null}
                                {compact && definition && preflight.length > 0 ? (
                                    <p className="wb-muted-note" role="status">
                                        可先建立草稿。{preflight.join("；")}。
                                    </p>
                                ) : null}
                            </ComposerSection>
                        ) : null}
                        {definitions.error || directory.error ? (
                            <div className="wb-inline-error" role="alert">
                                工具流程加载失败
                                <Button
                                    size="small"
                                    onClick={() => {
                                        void definitions.refetch();
                                        void directory.refetch();
                                    }}
                                >
                                    重试
                                </Button>
                            </div>
                        ) : definition && !definition.available ? (
                            <p className="wb-inline-error" role="status">
                                {definition.unavailableReason || "此流程暂不可用"}
                            </p>
                        ) : null}
                        {!runId ? (
                            <>
                                <ComposerSection title="制作需求">
                                    <label className="wb-run-field">
                                        <span>作品名称</span>
                                        <Input
                                            value={title}
                                            maxLength={160}
                                            onChange={(event) => {
                                                createKey.current = createClientUUID();
                                                setTitle(event.target.value);
                                            }}
                                            placeholder={tool?.name || "为这次制作命名"}
                                        />
                                    </label>
                                    <label className="wb-run-field">
                                        <span>想做什么</span>
                                        <Input.TextArea
                                            value={prompt}
                                            rows={5}
                                            maxLength={12000}
                                            onChange={(event) => {
                                                createKey.current = createClientUUID();
                                                setPrompt(event.target.value);
                                            }}
                                            placeholder="说明主题、受众、期望时长，以及希望保留或改变的内容"
                                        />
                                    </label>
                                </ComposerSection>
                                {!agentMode ? (
                                    <ComposerSection title="参考什么">
                                        <Checkbox.Group
                                            options={ASPECTS}
                                            value={aspects}
                                            onChange={(values) => {
                                                createKey.current = createClientUUID();
                                                setAspects(values);
                                            }}
                                        />
                                    </ComposerSection>
                                ) : null}
                                <ComposerSection title="参考素材" hint={agentMode ? "按需添加参考图片，最多 12 个" : "参考视频不超过 3 分钟、256MB，可补充图片"}>
                                    <div className="wb-run-references">
                                        {references.map((item) => (
                                            <div key={item.resourceId}>
                                                {item.kind === "image" && item.previewUrl ? <img src={item.previewUrl} alt={item.name} /> : <span>{item.kind === "video" ? "视频" : "音频"}</span>}
                                                <span title={item.name}>{item.name}</span>
                                                <Button
                                                    type="text"
                                                    icon={<Trash2 className="size-4" />}
                                                    aria-label={`移除${item.name}`}
                                                    disabled={busy}
                                                    onClick={() => {
                                                        createKey.current = createClientUUID();
                                                        setReferences((current) => current.filter((ref) => ref.resourceId !== item.resourceId));
                                                    }}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                    <div className="wb-run-actions">
                                        <Button icon={<Upload className="size-4" />} disabled={busy} onClick={() => fileRef.current?.click()}>
                                            上传素材
                                        </Button>
                                        <Button icon={<FolderOpen className="size-4" />} disabled={busy} onClick={() => setLibraryOpen(true)}>
                                            素材库
                                        </Button>
                                    </div>
                                </ComposerSection>
                                <Button
                                    type="primary"
                                    block
                                    loading={busy}
                                    disabled={!tool || !definition?.available || !validCreationScope || !prompt.trim() || (!agentMode && !references.some((item) => item.kind === "video"))}
                                    onClick={() =>
                                        void action(() =>
                                            createWorkbenchRun({
                                                clientKey: createKey.current,
                                                toolId: tool!.id,
                                                title: title.trim() || tool!.name,
                                                prompt: prompt.trim(),
                                                referenceResourceIds: references.map((item) => item.resourceId),
                                                referenceAspects: agentMode ? [] : aspects,
                                                ...(requestedProjectId ? { ecommerceProjectId: requestedProjectId, ecommerceProjectRevision: requestedProjectRevision, ecommerceRoundId: requestedRoundId } : {}),
                                            }),
                                        )
                                    }
                                >
                                    建立制作任务
                                </Button>
                                {!validCreationScope ? (
                                    <p role="alert" className="wb-inline-error">
                                        商品资料版本不完整，请返回商品项目后重新打开。
                                    </p>
                                ) : null}
                            </>
                        ) : (
                            <>
                                <details className="wb-run-details wb-run-planning" key={run?.planVersion ? "review" : "plan"} open={!run?.planVersion}>
                                    <summary>{run?.planVersion ? (agentMode ? "重新规划" : "重新分析视频") : agentMode ? "Agent 规划" : "分析参考视频"}</summary>
                                    <ComposerSection title={agentMode ? "Agent 规划模型" : "视频分析模型"}>
                                        {sourceResources.isError ? (
                                            <Button size="small" onClick={() => void sourceResources.refetch()}>
                                                重新读取参考素材
                                            </Button>
                                        ) : null}
                                        <ModelPicker
                                            config={configFor("text")}
                                            capability="text"
                                            requirements={textRequirements}
                                            modelFilter={(value) => !agentMode || resolveModelChannel(config, value).scope === "system" || Boolean(logicalModelIDForConfig({ ...config, model: value }))}
                                            value={modelFor("text")}
                                            fullWidth
                                            disabled={busy || Boolean(run?.agentRunId && agent.data?.run.status === "running")}
                                            onChange={(value) => setSelectedModel((current) => ({ ...current, text: value }))}
                                        />
                                        {!modelFor("text") ? <p className="wb-muted-note">请先配置可用的文本／视频理解模型。</p> : null}
                                        {agentMode ? (
                                            <>
                                                <p className="wb-muted-note">Agent 规划使用后台配置的文本模型。图片参考也需模型支持。</p>
                                                <label className="wb-run-field">
                                                    <span>本次 Agent 积分上限</span>
                                                    <InputNumber min={1} max={100000} value={agentBudget} onChange={(value) => setAgentBudget(value || 1)} />
                                                </label>
                                                <label className="wb-run-field">
                                                    <span>最大规划步数</span>
                                                    <InputNumber min={1} max={24} value={agentSteps} onChange={(value) => setAgentSteps(value || 1)} />
                                                </label>
                                                <Button disabled={!canPlan} onClick={() => void prepareAgent()}>
                                                    准备 Agent 规划
                                                </Button>
                                            </>
                                        ) : (
                                            <Button disabled={!canPlan} onClick={() => void prepare("analysis")}>
                                                准备分析与分镜方案
                                            </Button>
                                        )}
                                    </ComposerSection>
                                </details>
                                {run?.plan.shots.length ? (
                                    <>
                                        <ComposerSection title="视频模型">
                                            <ModelPicker
                                                config={videoConfig}
                                                capability="video"
                                                modelDisabledReason={videoIssueFor}
                                                value={modelFor("video")}
                                                fullWidth
                                                disabled={busy}
                                                onChange={(value) => setSelectedModel((current) => ({ ...current, video: value }))}
                                            />
                                            {videoIssue || !modelFor("video") ? (
                                                <p className="wb-inline-error" role="status">
                                                    {videoIssue || "请选择可用的视频模型"}
                                                </p>
                                            ) : null}
                                            {modelFor("video") ? (
                                                <details className="wb-run-details">
                                                    <summary>视频规格</summary>
                                                    <p className="wb-muted-note">每个镜头的时长在分镜方案中设置。</p>
                                                    <VideoProfileControls
                                                        profile={{ ...modelCapabilityConfigFor(config, modelFor("video")).video!, durationSupported: false }}
                                                        protocol={resolveModelRequestConfig(config, modelFor("video")).interfaceType}
                                                        config={videoConfig}
                                                        onConfigChange={(key, value) => setVideoPatch((current) => ({ ...current, [key]: value }))}
                                                        theme={canvasThemes[theme]}
                                                        showTitle={false}
                                                        className="space-y-3"
                                                    />
                                                </details>
                                            ) : null}
                                        </ComposerSection>
                                        {progress.narrated.length && audioEnabled && choices.audio.length ? (
                                            <ComposerSection title="旁白模型" hint="使用文字朗读，没有旁白时无需生成音频">
                                                <ModelPicker
                                                    config={configFor("audio")}
                                                    capability="audio"
                                                    value={modelFor("audio")}
                                                    modelDisabledReason={narrationIssue}
                                                    fullWidth
                                                    disabled={busy}
                                                    onChange={(value) => setSelectedModel((current) => ({ ...current, audio: value }))}
                                                />
                                                {modelFor("audio") ? (
                                                    <details className="wb-run-details">
                                                        <summary>配音参数</summary>
                                                        <AudioSettingsPanel
                                                            config={configFor("audio")}
                                                            onConfigChange={(key, value) => {
                                                                if (key === "audioMode" && value !== "tts") {
                                                                    message.info("分镜旁白使用文字朗读模式");
                                                                    return;
                                                                }
                                                                setAudioPatch((current) => ({ ...current, [key]: value }));
                                                            }}
                                                            theme={canvasThemes[theme]}
                                                            showTitle={false}
                                                            className="space-y-3"
                                                        />
                                                    </details>
                                                ) : null}
                                            </ComposerSection>
                                        ) : null}
                                        <ComposerSection title="合成设置">
                                            <label className="wb-run-field">
                                                <span>成片画幅</span>
                                                <Select
                                                    value={dimensions}
                                                    options={[
                                                        { value: "1280x720", label: "横屏 16:9 · 720p" },
                                                        { value: "720x1280", label: "竖屏 9:16 · 720p" },
                                                        { value: "1080x1080", label: "方形 1:1" },
                                                    ]}
                                                    onChange={setDimensions}
                                                />
                                            </label>
                                            <label className="wb-run-field">
                                                <span>画面适配</span>
                                                <Select
                                                    value={fit}
                                                    options={[
                                                        { value: "pad", label: "完整保留画面，留边填充" },
                                                        { value: "crop", label: "裁切铺满" },
                                                        { value: "auto", label: "自动" },
                                                    ]}
                                                    onChange={setFit}
                                                />
                                            </label>
                                            {progress.narrated.length ? (
                                                <>
                                                    <Checkbox checked={includeNarration} onChange={(event) => setIncludeNarration(event.target.checked)}>
                                                        合入生成旁白
                                                    </Checkbox>
                                                    {!modelFor("audio") && progress.missingAudio.length ? <p className="wb-muted-note">当前没有可用的文字朗读模型。不合入旁白时仍会生成字幕。</p> : null}
                                                </>
                                            ) : null}
                                            <Checkbox checked={muteOriginal} onChange={(event) => setMuteOriginal(event.target.checked)}>
                                                静音原视频音轨
                                            </Checkbox>
                                            {renderIssue ? (
                                                <p className="wb-muted-note" role="status">
                                                    {renderIssue}
                                                    {!definition?.renderIssue && progress.blockers.length > 1 ? "；" + progress.blockers.slice(1).join("；") : ""}
                                                </p>
                                            ) : null}
                                            <Button disabled={!canRender} onClick={() => void prepareRender()}>
                                                准备合成成片
                                            </Button>
                                        </ComposerSection>
                                    </>
                                ) : null}
                            </>
                        )}
                        {error && mobileTab === "compose" ? (
                            <p role="alert" className="wb-inline-error">
                                {error}
                            </p>
                        ) : null}
                        <ComposerSection title="制作记录">
                            <div className="wb-run-history">
                                {runs.isPending ? (
                                    <Skeleton active paragraph={{ rows: 2 }} />
                                ) : runs.error ? (
                                    <Button onClick={() => void runs.refetch()}>重新加载记录</Button>
                                ) : !runs.data?.runs.length ? (
                                    <p className="wb-muted-note">建立制作后会保存在这里。</p>
                                ) : (
                                    runs.data.runs.map((item) => (
                                        <button type="button" className={item.id === runId ? "is-active" : ""} key={item.id} onClick={() => navigate(`/toolbox/video?run=${encodeURIComponent(item.id)}`)}>
                                            <strong>{item.title}</strong>
                                            <span>{RUN_STATUS[item.status] || item.status}</span>
                                        </button>
                                    ))
                                )}
                            </div>
                        </ComposerSection>
                    </div>
                </aside>
                <section className="wb-media-history wb-run-stage" ref={stageRef} aria-label="制作方案与步骤">
                    <header className="wb-media-history-head">
                        <div>
                            <h1>{run?.title || tool?.name || "多步视频制作"}</h1>
                            <p className="wb-muted-note">
                                {run ? [RUN_STATUS[run.status] || run.status, run.planVersion ? "方案 V" + run.planVersion : "", dirty ? "有未保存的修改" : ""].filter(Boolean).join(" · ") : "填写需求并添加参考素材，每一步都会在提交前请你确认费用。"}
                            </p>
                        </div>
                        {run ? (
                            <div className="wb-run-actions">
                                <Button icon={<RefreshCw className="size-4" />} loading={detail.isFetching} onClick={() => void detail.refetch()}>
                                    刷新
                                </Button>
                                {stopped ? (
                                    <Button loading={busy} onClick={() => void action(() => resumeWorkbenchRun(run.id, run.revision))}>
                                        恢复制作
                                    </Button>
                                ) : (
                                    <Button disabled={busy} onClick={() => void action(() => cancelWorkbenchRun(run.id, run.revision))}>
                                        停止制作
                                    </Button>
                                )}
                            </div>
                        ) : null}
                    </header>
                    {error && mobileTab === "gallery" ? (
                        <p role="alert" className="wb-inline-error">
                            {error}
                        </p>
                    ) : null}
                    {runId && detail.isPending ? (
                        <Skeleton active />
                    ) : detail.error ? (
                        <p className="wb-inline-error" role="alert">
                            {reason(detail.error)}
                        </p>
                    ) : !run ? (
                        <section className="wb-run-guide">
                            <h2>制作前检查</h2>
                            <dl>
                                <div>
                                    <dt>{agentMode ? "制作需求" : "参考视频"}</dt>
                                    <dd>
                                        {agentMode ? (prompt.trim() ? "已填写需求，可按需补充图片" : "先说明主题、受众与期望时长") : references.some((item) => item.kind === "video") ? "已添加视频，可补充参考图片" : "请添加一段不超过 3 分钟的参考视频"}
                                    </dd>
                                </div>
                                <div>
                                    <dt>{agentMode ? "分镜规划" : "视频分析"}</dt>
                                    <dd>{modelFor("text") ? "可用，生成方案后可逐镜修改" : "需要配置支持当前素材的模型"}</dd>
                                </div>
                                <div>
                                    <dt>镜头生成</dt>
                                    <dd>{modelFor("video") ? "可用，确认方案后只补缺失镜头" : "需要配置视频模型"}</dd>
                                </div>
                                <div>
                                    <dt>旁白配音</dt>
                                    <dd>{modelFor("audio") ? "可选，按分镜文字朗读" : "可跳过，仍能保留字幕"}</dd>
                                </div>
                                <div>
                                    <dt>成片合成</dt>
                                    <dd>{definition?.renderIssue || (definition ? "可用，按采用的版本和镜头顺序合成" : "检查中…")}</dd>
                                </div>
                            </dl>
                        </section>
                    ) : (
                        <>
                            {progress.rows.length || steps.length ? (
                                <div className="wb-run-metrics" role="status">
                                    {progress.rows.length ? (
                                        <>
                                            <span>
                                                视频{" "}
                                                <strong>
                                                    {progress.rows.length - progress.missingVideo.length}/{progress.rows.length}
                                                </strong>
                                            </span>
                                            {progress.narrated.length ? (
                                                <span>
                                                    旁白{" "}
                                                    <strong>
                                                        {progress.narrated.length - progress.missingAudio.length}/{progress.narrated.length}
                                                    </strong>
                                                    {!includeNarration && "（不合入）"}
                                                </span>
                                            ) : null}
                                            <span>共 {run.plan.shots.reduce((n, shot) => n + shot.durationSeconds, 0)} 秒</span>
                                        </>
                                    ) : null}
                                    {progress.active.length ? <span>进行中 {progress.active.length}</span> : null}
                                    {pendingCharges.length ? (
                                        <span>
                                            待确认{pendingCharges.some((step) => step.quote.estimated) ? "预估" : ""} <strong>{runCredits(progress.pendingCost)}</strong>
                                        </span>
                                    ) : null}
                                    {steps.some((step) => step.settledMicrocredits != null) ? (
                                        <span>
                                            累计已结算 <strong>{runCredits(progress.settledCost)}</strong>
                                        </span>
                                    ) : null}
                                </div>
                            ) : null}
                            {queue.length ? (
                                <section className="wb-run-queue" aria-label="待处理与进行中">
                                    {queue.map((step) => {
                                        const row = progress.rows.find((item) => item.shot.id === step.shotId);
                                        const adopted = step.kind === "audio" ? row?.audio.adopted : step.kind === "video" ? row?.video.adopted : undefined;
                                        return (
                                            <RunStepRow key={step.id} step={step} label={shotLabel(step)}>
                                                {step.status === "failed" && adopted ? <span>仍采用原版</span> : null}
                                                {step.status === "save_failed" && step.taskId ? (
                                                    <Button
                                                        disabled={busy || stopped}
                                                        onClick={() =>
                                                            void action(async () => {
                                                                await recoverGenerationTaskMedia(step.taskId!);
                                                                return getWorkbenchRun(run.id);
                                                            })
                                                        }
                                                    >
                                                        重试保存
                                                    </Button>
                                                ) : null}
                                                {step.status === "prepared" ? (
                                                    <Button type="primary" disabled={busy || !stepReadyToApprove(step)} onClick={() => void action(() => approveWorkbenchRunStep(run.id, step.id, run.revision))}>
                                                        {dirty
                                                            ? "保存方案后再确认"
                                                            : step.kind === "image" && !imageEnabled
                                                              ? "未开启图片创作"
                                                              : stepReadyToApprove(step)
                                                                ? step.kind === "render"
                                                                    ? "确认合成"
                                                                    : step.kind === "agent"
                                                                      ? "确认启动 Agent"
                                                                      : "确认生成"
                                                                : "暂不可确认"}
                                                    </Button>
                                                ) : null}
                                            </RunStepRow>
                                        );
                                    })}
                                </section>
                            ) : null}
                            {currentRender ? <RunStepRow key={currentRender.id} step={currentRender} label="当前成片" /> : null}
                            {run.agentRunId ? (
                                <section className="wb-run-agent">
                                    <h2>Agent 规划</h2>
                                    <p role="status">{agent.data ? RUN_STATUS[agent.data.run.status] || agent.data.run.status : "正在读取 Agent 状态…"}</p>
                                    {agent.data?.run.failureMessage ? <p className="wb-inline-error">{agent.data.run.failureMessage}</p> : null}
                                    {agent.data?.run.activeMessage?.text ? <p className="wb-run-agent-message">{agent.data.run.activeMessage.text}</p> : null}
                                    <div className="wb-run-actions">
                                        <Button disabled={busy || stopped || dirty || agent.data?.run.status !== "completed"} onClick={() => void action(() => importWorkbenchAgentPlan(run.id, run.revision))}>
                                            读取 Agent 分镜方案
                                        </Button>
                                        {run.canvasId ? <Button onClick={() => navigate(`/canvas/${encodeURIComponent(run.canvasId!)}`)}>打开关联画布</Button> : null}
                                    </div>
                                </section>
                            ) : null}
                            <section className="wb-run-plan">
                                <header>
                                    <h2>分镜方案</h2>
                                    <span>{dirty ? "未保存" : approved ? "已确认" : editor.shots.length ? "待确认" : "待规划"}</span>
                                </header>
                                {editorStale ? (
                                    <p role="alert" className="wb-inline-error">
                                        服务器方案已有新版本。本地编辑尚未提交，请重新载入后再修改。
                                    </p>
                                ) : null}
                                <label className="wb-run-field">
                                    <span>方案名称</span>
                                    <Input
                                        value={editor.title}
                                        disabled={busy || stopped}
                                        onChange={(event) => {
                                            setDirty(true);
                                            setEditor((current) => ({ ...current, title: event.target.value }));
                                        }}
                                    />
                                </label>
                                {!editor.shots.length ? (
                                    <p className="wb-muted-note">在设置中准备分析或规划，确认费用后生成分镜。也可以直接添加镜头。</p>
                                ) : (
                                    <div className="wb-run-shots">
                                        {editor.shots.map((shot, index) => {
                                            const row = progress.rows.find((item) => item.shot.id === shot.id);
                                            const open = expanded[shot.id] ?? (index === 0 || !row);
                                            const narrationHint = shotNarrationHint(shot);
                                            const previous = editor.shots[index - 1];
                                            const misplaced = shot.continuityFromShotId && shot.continuityFromShotId !== previous?.id;
                                            const versions = row ? [...row.video.usable, ...row.audio.usable] : [];
                                            const issue = shotVideoIssue(config, modelFor("video"), shot, videoConfig.size);
                                            const videoIndex = sourceVideos.findIndex((item) => item.id === shot.sourceResourceId);
                                            const candidates = Array.from(
                                                new Set(
                                                    steps.flatMap((step) =>
                                                        step.kind === "image" && step.applicable && step.shotId === shot.id && step.status === "succeeded" && typeof step.result?.resourceId === "string" ? [step.result.resourceId] : [],
                                                    ),
                                                ),
                                            ).reverse();
                                            return (
                                                <article className="wb-run-shot" key={shot.id}>
                                                    <header>
                                                        <Checkbox
                                                            aria-label={"选择镜头 " + (index + 1)}
                                                            checked={selectedShots.includes(shot.id)}
                                                            disabled={dirty || stopped}
                                                            onChange={(event) => setSelectedShots((current) => (event.target.checked ? [...current, shot.id] : current.filter((id) => id !== shot.id)))}
                                                        />
                                                        <button
                                                            type="button"
                                                            className="wb-run-disclosure"
                                                            aria-expanded={open}
                                                            onClick={() => {
                                                                if (open && sourceShot === shot.id) setSourceShot("");
                                                                setExpanded((current) => ({ ...current, [shot.id]: !open }));
                                                            }}
                                                        >
                                                            <ChevronDown className="size-4" aria-hidden="true" />
                                                            <span>
                                                                <strong>
                                                                    {String(index + 1).padStart(2, "0")} · {shot.title || "未命名镜头"}
                                                                </strong>
                                                                <small>
                                                                    {shot.durationSeconds} 秒
                                                                    {!dirty && row
                                                                        ? " · 视频" +
                                                                          row.video.status +
                                                                          (shot.narration.trim() && (includeNarration || row.audio.adopted) ? " · 旁白" + row.audio.status : "") +
                                                                          (versions.length ? " · " + versions.length + " 版作品" : "") +
                                                                          (candidates.length ? " · " + candidates.length + " 张候选图" : "")
                                                                        : ""}
                                                                </small>
                                                            </span>
                                                        </button>
                                                        <div className="wb-run-actions">
                                                            <Button type="text" icon={<ArrowUp className="size-4" />} aria-label={`上移镜头${index + 1}`} disabled={index === 0 || busy || stopped} onClick={() => reorder(index, -1)} />
                                                            <Button
                                                                type="text"
                                                                icon={<ArrowDown className="size-4" />}
                                                                aria-label={`下移镜头${index + 1}`}
                                                                disabled={index === editor.shots.length - 1 || busy || stopped}
                                                                onClick={() => reorder(index, 1)}
                                                            />
                                                            <Button
                                                                type="text"
                                                                icon={<Trash2 className="size-4" />}
                                                                aria-label={`删除镜头${index + 1}`}
                                                                disabled={busy || stopped}
                                                                onClick={() => {
                                                                    setDirty(true);
                                                                    setEditor((current) => ({ ...current, shots: current.shots.filter((item) => item.id !== shot.id) }));
                                                                }}
                                                            />
                                                        </div>
                                                    </header>
                                                    {shotIssues[index] && (
                                                        <div className="wb-inline-error" role="status">
                                                            <span>
                                                                第 {index + 1} 镜：{shotIssues[index]}
                                                            </span>
                                                            {misplaced && (
                                                                <div className="wb-run-actions">
                                                                    {previous && (
                                                                        <Button size="small" disabled={busy || stopped || editorStale} onClick={() => updateShot(shot.id, { continuityFromShotId: previous.id })}>
                                                                            改接当前上一镜
                                                                        </Button>
                                                                    )}
                                                                    <Button size="small" disabled={busy || stopped || editorStale} onClick={() => updateShot(shot.id, { continuityFromShotId: undefined })}>
                                                                        取消承接
                                                                    </Button>
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}
                                                    {open ? (
                                                        <div className="wb-run-shot-body">
                                                            <div className="wb-run-spec">
                                                                <label className="wb-run-field">
                                                                    <span>镜头标题</span>
                                                                    <Input value={shot.title} maxLength={160} disabled={busy || stopped} onChange={(event) => updateShot(shot.id, { title: event.target.value })} />
                                                                </label>
                                                                <label className="wb-run-field">
                                                                    <span>时长（秒）</span>
                                                                    <InputNumber min={1} max={30} precision={0} value={shot.durationSeconds} disabled={busy || stopped} onChange={(value) => updateShot(shot.id, { durationSeconds: value || 1 })} />
                                                                </label>
                                                            </div>
                                                            <div className="wb-run-script">
                                                                <label className="wb-run-field">
                                                                    <span>画面描述{shot.imageGenerationPrompt?.trim() && "（出图另用静帧描述）"}</span>
                                                                    <Input.TextArea
                                                                        value={shot.visualPrompt}
                                                                        autoSize={{ minRows: 2, maxRows: 6 }}
                                                                        maxLength={8000}
                                                                        disabled={busy || stopped}
                                                                        onChange={(event) => updateShot(shot.id, { visualPrompt: event.target.value })}
                                                                    />
                                                                </label>
                                                                <label className="wb-run-field">
                                                                    <span>旁白文本（可留空）</span>
                                                                    <Input.TextArea
                                                                        value={shot.narration}
                                                                        autoSize={{ minRows: 2, maxRows: 6 }}
                                                                        maxLength={4000}
                                                                        disabled={busy || stopped}
                                                                        onChange={(event) => updateShot(shot.id, { narration: event.target.value })}
                                                                    />
                                                                    {narrationHint && <span className="wb-muted-note">{narrationHint}</span>}
                                                                </label>
                                                            </div>
                                                            <WorkbenchRunDirection shot={shot} previous={previous} disabled={busy || stopped || editorStale} onChange={(patch) => updateShot(shot.id, patch)} />
                                                            <WorkbenchShotMedia
                                                                key={editorVersion}
                                                                shot={shot}
                                                                sourceLabel={shot.sourceResourceId && sourceIds.includes(shot.sourceResourceId) ? (sourceVideos.length > 1 && videoIndex >= 0 ? "原片 " + (videoIndex + 1) : "原片") : ""}
                                                                showSource={sourceShot === shot.id && (!compact || mobileTab === "gallery")}
                                                                onToggleSource={() => setSourceShot((id) => (id === shot.id ? "" : shot.id))}
                                                                disabled={busy || stopped || editorStale}
                                                                available={imageSources}
                                                                candidates={candidates}
                                                                onChange={(patch) => updateShot(shot.id, patch)}
                                                                onImport={importShotImages}
                                                            >
                                                                {imageEnabled && (
                                                                    <ShotImageQuote
                                                                        independentFrame={Boolean(shot.imageGenerationPrompt?.trim())}
                                                                        config={config}
                                                                        imageCount={shot.referenceResourceIds?.length || 0}
                                                                        quoted={Boolean(row?.image.quoted)}
                                                                        blocked={
                                                                            dirty || !approved
                                                                                ? "请先保存并确认当前方案。"
                                                                                : !canGenerate
                                                                                  ? "当前暂不可生成。"
                                                                                  : !row?.image.canPrepare
                                                                                    ? "参考图" + (row?.image.status || "暂不可用") + "，请先处理已有任务。"
                                                                                    : ""
                                                                        }
                                                                        onQuote={(settings) =>
                                                                            void prepareQuote(async () => {
                                                                                const request = await prepareBackendGenerationTask({
                                                                                    mode: "image",
                                                                                    prompt: shot.imageGenerationPrompt?.trim() || shot.visualPrompt,
                                                                                    config: settings,
                                                                                    metadata: { source: "workbench-run" },
                                                                                });
                                                                                return prepareWorkbenchRunSteps(run.id, { revision: run.revision, clientKey: createClientUUID(), kind: "image", shotIds: [shot.id], request });
                                                                            })
                                                                        }
                                                                    />
                                                                )}
                                                            </WorkbenchShotMedia>

                                                            {issue && (
                                                                <p className="wb-muted-note" role="status">
                                                                    当前视频模型：{issue}
                                                                </p>
                                                            )}
                                                            {row && !dirty ? (
                                                                <>
                                                                    {versions.map((step) => (
                                                                        <RunStepRow key={step.id} step={step} label={"版本 " + (row[step.kind === "audio" ? "audio" : "video"].usable.indexOf(step) + 1)}>
                                                                            {!step.adopted && (
                                                                                <Button size="small" disabled={!canGenerate} onClick={() => void action(() => adoptWorkbenchRunStep(run.id, step.id, run.revision))}>
                                                                                    采用此版
                                                                                </Button>
                                                                            )}
                                                                        </RunStepRow>
                                                                    ))}
                                                                    {approved && (versions.length > 0 || row.video.quoted || row.audio.quoted) ? (
                                                                        <div className="wb-run-actions">
                                                                            {row.video.adopted || row.video.quoted ? (
                                                                                <Button size="small" disabled={!canGenerate || !row.video.canPrepare || Boolean(issue)} onClick={() => void prepare("video", [shot.id])}>
                                                                                    {row.video.quoted ? "按当前设置重新报价视频" : "重做视频并报价"}
                                                                                </Button>
                                                                            ) : null}
                                                                            {(row.audio.adopted || row.audio.quoted) && modelFor("audio") ? (
                                                                                <Button size="small" disabled={!canGenerate || !row.audio.canPrepare} onClick={() => void prepare("audio", [shot.id])}>
                                                                                    {row.audio.quoted ? "按当前设置重新报价旁白" : "重做旁白并报价"}
                                                                                </Button>
                                                                            ) : null}
                                                                        </div>
                                                                    ) : null}
                                                                </>
                                                            ) : null}
                                                        </div>
                                                    ) : null}
                                                </article>
                                            );
                                        })}
                                    </div>
                                )}
                                <div className="wb-run-actions">
                                    <Button
                                        icon={<Plus className="size-4" />}
                                        disabled={busy || stopped || editor.shots.length >= 12}
                                        onClick={() => {
                                            setDirty(true);
                                            setEditor((current) => ({
                                                ...current,
                                                shots: [...current.shots, { id: createClientUUID(), title: `镜头 ${current.shots.length + 1}`, visualPrompt: "", narration: "", durationSeconds: 5, referenceResourceIds: [] }],
                                            }));
                                        }}
                                    >
                                        添加镜头
                                    </Button>
                                    <Button
                                        type={dirty ? "primary" : "default"}
                                        disabled={!dirty || !editor.shots.length || busy || stopped || editorStale || planBlocked}
                                        onClick={() =>
                                            void action(() => saveWorkbenchRunPlan(run.id, run.revision, editor)).then((next) => {
                                                if (next) {
                                                    setDirty(false);
                                                    setEditorVersion(next.run.planVersion);
                                                }
                                            })
                                        }
                                    >
                                        保存方案修改
                                    </Button>
                                    {dirty ? (
                                        <Button
                                            disabled={busy}
                                            onClick={() => {
                                                setDirty(false);
                                                setEditor(structuredClone(run.plan));
                                                setEditorVersion(run.planVersion);
                                            }}
                                        >
                                            重新载入服务器方案
                                        </Button>
                                    ) : null}
                                    {!approved && !dirty && editor.shots.length ? (
                                        <Button type="primary" disabled={busy || stopped || planBlocked} onClick={() => void action(() => approveWorkbenchRunPlan(run.id, run.revision))}>
                                            确认此版方案
                                        </Button>
                                    ) : null}
                                </div>
                                {invalidIndex >= 0 ? (
                                    <Button
                                        type="link"
                                        size="small"
                                        onClick={() => {
                                            const id = editor.shots[invalidIndex].id;
                                            setExpanded((current) => ({ ...current, [id]: true }));
                                            const item = stageRef.current?.querySelectorAll<HTMLButtonElement>(".wb-run-shot > header .wb-run-disclosure")[invalidIndex];
                                            item?.focus();
                                            item?.scrollIntoView?.({ block: "center" });
                                        }}
                                    >
                                        定位第 {invalidIndex + 1} 镜的问题
                                    </Button>
                                ) : planSeconds > 180 ? (
                                    <p className="wb-inline-error" role="status">
                                        总时长为 {planSeconds} 秒，请缩短至 180 秒以内
                                    </p>
                                ) : dirty ? (
                                    <p className="wb-muted-note">保存后需重新确认方案。只改静帧或旁白可保留视频，改上镜镜尾也会影响承接它的视频。</p>
                                ) : null}
                                {editor.shots.length ? (
                                    <div className="wb-run-batch">
                                        <div className="wb-run-actions">
                                            <Checkbox
                                                disabled={dirty || stopped}
                                                checked={selected.length === editor.shots.length}
                                                indeterminate={selected.length > 0 && selected.length < editor.shots.length}
                                                onChange={(event) => setSelectedShots(event.target.checked ? editor.shots.map((shot) => shot.id) : [])}
                                            >
                                                全选
                                            </Checkbox>
                                            <span className="wb-muted-note">
                                                {dirty ? "请先保存修改" : "已选 " + selected.length + " 镜 · 待补 " + videoTargets.length + " 个视频" + (includeNarration && audioTargets.length ? "、" + audioTargets.length + " 段旁白" : "")}
                                            </span>
                                        </div>
                                        <div className="wb-run-actions">
                                            <Button
                                                disabled={!canGenerate || !videoTargets.length || Boolean(videoIssue)}
                                                onClick={() =>
                                                    void prepare(
                                                        "video",
                                                        videoTargets.map((shot) => shot.id),
                                                    )
                                                }
                                            >
                                                准备所选镜头视频
                                            </Button>
                                            {progress.narrated.length && modelFor("audio") ? (
                                                <Button
                                                    disabled={!canGenerate || !audioTargets.length}
                                                    onClick={() =>
                                                        void prepare(
                                                            "audio",
                                                            audioTargets.map((shot) => shot.id),
                                                        )
                                                    }
                                                >
                                                    准备所选旁白
                                                </Button>
                                            ) : null}
                                        </div>
                                        {videoIssue && !dirty ? (
                                            <p role="status" className="wb-inline-error">
                                                {videoIssue}
                                            </p>
                                        ) : null}
                                    </div>
                                ) : null}
                            </section>
                            {history.length > 0 && (
                                <details className="wb-run-archive">
                                    <summary>历史步骤与作品（{history.length}）</summary>
                                    {history.map((step) => (
                                        <RunStepRow key={step.id} step={step} label={shotLabel(step)} expired={step.status === "prepared"} />
                                    ))}
                                </details>
                            )}
                        </>
                    )}
                </section>
            </div>
            <input
                ref={fileRef}
                type="file"
                hidden
                multiple
                accept={acceptReferences.map((kind) => `${kind}/*`).join(",")}
                onChange={(event) => {
                    const files = Array.from(event.target.files || []);
                    event.target.value = "";
                    createKey.current = createClientUUID();
                    void upload(files);
                }}
            />
            {libraryOpen ? (
                <WorkbenchAssetPicker
                    open
                    accept={acceptReferences}
                    maxCount={12 - references.length}
                    onClose={() => setLibraryOpen(false)}
                    onPick={(items) => {
                        createKey.current = createClientUUID();
                        void addReferences(items);
                    }}
                />
            ) : null}
        </WorkspacePage>
    );
}
