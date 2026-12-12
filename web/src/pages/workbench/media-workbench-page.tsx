import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Select, Skeleton } from "antd";
import { Box, RefreshCw, RotateCcw } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router";
import { WorkspacePage } from "@/components/layout/workspace-page";
import { ModelPicker } from "@/components/model-picker";
import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { ModelSettingsPanel, useModelGenerationSettings } from "@/components/model-settings-panel";
import { GenerationResultContent } from "@/components/generation-result-content";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { audioCapabilityForConfig, audioConfigWithSourceParameters, normalizeAudioVoiceForConfig, normalizeAudioFormatForConfig, normalizeAudioSpeedValue } from "@/lib/audio-generation";
import { audioParameterIssue } from "@/lib/audio-parameters";
import { canvasThemes } from "@/lib/canvas-theme";
import { creationCanvasHandoffPath } from "@/lib/canvas/canvas-asset-handoff";
import { createClientUUID } from "@/lib/client-id";
import { canCancelGenerationTask, generationTaskStatusLabel } from "@/lib/generation-task-display";
import { modelGenerationReferences } from "@/lib/model-generation";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { audioReferenceCapacity, isDoubaoAudioModel, modelCompatibilityError, type ModelRequirements } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { compileWorkbenchTemplate, mergeWorkbenchTemplateValues } from "@/lib/workbench-template";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel } from "@/services/api/logical-models";
import { fetchPluginProviderCatalog, USER_CUSTOM_CHANNEL_SCOPE } from "@/services/api/plugin-catalog";
import { resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { cancelGenerationTask, createGenerationTask, queryGenerationTask, recoverGenerationTaskMedia, retryGenerationTask, type GenerationTask } from "@/services/api/task-center";
import {
    createWorkbenchTask,
    listWorkbenchTasks,
    listWorkbenchTools,
    resolveWorkbenchResourceURL,
    type WorkbenchPromptPreset,
    type WorkbenchReferenceSlot,
    type WorkbenchTemplateMode,
    type WorkbenchTemplateValues,
    type WorkbenchTool,
} from "@/services/api/workbench";
import { materializeGenerationTaskAssets } from "@/services/project-asset-sync";
import { logicalModelIDForConfig, modelOptionName, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { WorkbenchAssetPicker, type PickedWorkbenchAsset } from "./workbench-asset-picker";
import { workbenchTaskSnapshot } from "./workbench-batches";
import { ComposerSection, ReferenceSection, SceneSection, type WorkbenchReference } from "./workbench-composer";
import { matchingWorkbenchSlot, readWorkbenchHandoff, workbenchHandoffPath, workbenchMediaConfig, workbenchMediaParameters, workbenchToolModelIssue } from "./workbench-media-contract";
import { WorkbenchMediaTabs } from "./workbench-media-tabs";
import { workbenchQuickTools } from "./workbench-presets";
import { SceneLibraryModal } from "./workbench-scene-library";
import { WorkbenchTemplateForm } from "./workbench-template-form";
import "./workbench.css";

const ModelPreview = lazy(() => import("./workbench-model-preview").then((module) => ({ default: module.WorkbenchModelPreview })));
type MediaKind = "audio" | "model";
type ModelFile = { storageKey: string; url?: string; fileName?: string };
const VIEWS = [
    { key: "front", name: "正面" },
    { key: "left", name: "左侧" },
    { key: "back", name: "背面" },
    { key: "right", name: "右侧" },
] as const;
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : "操作失败，请重试");

export function MediaWorkbenchPage({ kind }: { kind: MediaKind }) {
    const userId = useUserStore((state) => state.user?.id || "");
    return <MediaWorkbench key={`${userId}:${kind}`} kind={kind} userId={userId} />;
}

function MediaWorkbench({ kind, userId }: { kind: MediaKind; userId: string }) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [searchParams, setSearchParams] = useSearchParams();
    const config = useEffectiveConfig();
    const theme = useThemeStore((state) => state.theme);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const [model, setModel] = useState("");
    const [patch, setPatch] = useState<Partial<AiConfig>>({});
    const [tool, setTool] = useState<WorkbenchTool | null>(null);
    const [preset, setPreset] = useState<WorkbenchPromptPreset | null>(null);
    const [templateMode, setTemplateMode] = useState<WorkbenchTemplateMode>("free");
    const [templateValues, setTemplateValues] = useState<WorkbenchTemplateValues>({});
    const [templateStale, setTemplateStale] = useState(false);
    const [prompt, setPrompt] = useState("");
    const [references, setReferences] = useState<WorkbenchReference[]>([]);
    const referencesRef = useRef(references);
    referencesRef.current = references;
    const [libraryOpen, setLibraryOpen] = useState(false);
    const [assetPicker, setAssetPicker] = useState<{ slotKey?: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [error, setError] = useState("");
    const [mobileTab, setMobileTab] = useState<"compose" | "gallery">("compose");
    const [visibleCount, setVisibleCount] = useState(12);
    const [preview, setPreview] = useState<ModelFile | null>(null);
    const fileRef = useRef<HTMLInputElement>(null);
    const uploadSlot = useRef<string | undefined>(undefined);
    const lock = useRef(false);
    const epoch = useRef(0);
    const controller = useRef(new AbortController());
    useEffect(() => {
        const current = new AbortController();
        controller.current = current;
        return () => {
            current.abort();
            epoch.current += 1;
        };
    }, []);

    const directory = useQuery({ queryKey: ["workbench-tools", userId, kind], queryFn: ({ signal }) => listWorkbenchTools(kind, signal), enabled: Boolean(userId) });
    const protocols = useQuery({ queryKey: ["model-generation-protocols", userId], queryFn: () => fetchPluginProviderCatalog(USER_CUSTOM_CHANNEL_SCOPE, "model"), enabled: kind === "model" && Boolean(userId), staleTime: 300_000 });
    const tools = directory.data?.tools || [];
    const models = useMemo(() => selectableModelsByCapability(config, kind).filter((item) => !workbenchToolModelIssue(config, item, tool, protocols.data)), [config, kind, tool, protocols.data]);
    const preferred = model || (kind === "audio" ? config.audioModel : config.model);
    const selectedModel = models.includes(preferred) ? preferred : models[0] || "";
    const currentConfig = useMemo<AiConfig>(() => {
        let next: AiConfig = { ...config, ...patch, model: selectedModel, ...(kind === "audio" ? { audioModel: selectedModel } : {}), taskWorkflowProvider: "model", count: "1" };
        if (kind === "audio") next = { ...next, audioVoice: normalizeAudioVoiceForConfig(next, next.audioVoice), audioFormat: normalizeAudioFormatForConfig(next, next.audioFormat), audioSpeed: normalizeAudioSpeedValue(next.audioSpeed) };
        try {
            return kind === "audio"
                ? audioConfigWithSourceParameters(
                      next,
                      references.filter((ref) => ref.kind === "audio").map((ref) => ({ id: ref.id, name: ref.name, type: "audio/*", url: "", storageKey: resourceStorageKey(ref.resourceId!), metadata: ref.metadata })),
                  )
                : next;
        } catch {
            return next;
        }
    }, [config, patch, selectedModel, kind, references]);
    const operation = kind === "model" ? currentConfig.modelOperation || "text_to_model" : "audio";
    const modelSettings = useModelGenerationSettings(currentConfig, kind === "model");
    const audio = kind === "audio" ? audioCapabilityForConfig(currentConfig) : undefined;
    const slots = useMemo<WorkbenchReferenceSlot[]>(() => {
        if (tool?.inputContract?.slots.length) return tool.inputContract.slots;
        if (kind !== "model" || operation === "text_to_model") return [];
        return (operation === "image_to_model" ? VIEWS.slice(0, 1) : VIEWS).map((view) => ({ key: view.key, name: view.name, role: view.key, mediaTypes: ["image"], maxCount: 1, minCount: view.key === "front" ? 1 : 0, required: view.key === "front" }));
    }, [tool, kind, operation]);
    const maxAudios = kind === "audio" ? audioReferenceCapacity(currentConfig, selectedModel) : 0;
    const maxImages = kind === "model" ? (operation === "multiview_to_model" ? 4 : operation === "image_to_model" ? 1 : 0) : audio?.references.maxImages || (isDoubaoAudioModel(currentConfig, selectedModel) ? 1 : 0);
    const maxVideos = audio?.references.maxVideos || 0;
    const availableMedia = [...(maxImages ? ["image"] : []), ...(maxAudios ? ["audio"] : []), ...(maxVideos ? ["video"] : [])] as WorkbenchReference["kind"][];
    const accept = slots.find((slot) => slot.key === (assetPicker?.slotKey || uploadSlot.current))?.mediaTypes || availableMedia;
    const compiled = useMemo(
        () => (templateMode === "template" && preset ? compileWorkbenchTemplate({ template: preset.promptTemplate, fields: preset.fields || [], values: templateValues, references }) : null),
        [templateMode, preset, templateValues, references],
    );
    const submittedPrompt = compiled?.prompt ?? prompt;
    const imageReferences: ReferenceImage[] = references
        .filter((ref) => ref.kind === "image")
        .map((ref) => ({ id: ref.id, name: ref.name, type: "image/*", dataUrl: "", storageKey: resourceStorageKey(ref.resourceId!), role: ref.role, slotKey: ref.slotKey }));
    const audioReferences: ReferenceAudio[] = references
        .filter((ref) => ref.kind === "audio")
        .map((ref) => ({ id: ref.id, name: ref.name, type: "audio/*", url: "", storageKey: resourceStorageKey(ref.resourceId!), role: "reference", slotKey: ref.slotKey, metadata: ref.metadata }));
    const videoReferences: ReferenceVideo[] = references
        .filter((ref) => ref.kind === "video")
        .map((ref) => ({ id: ref.id, name: ref.name, type: "video/*", url: "", storageKey: resourceStorageKey(ref.resourceId!), role: "reference", slotKey: ref.slotKey }));
    const requirements: ModelRequirements = {
        capability: kind,
        operation,
        input: { textCount: submittedPrompt.trim() ? 1 : 0, imageCount: imageReferences.length, videoCount: videoReferences.length, audioCount: audioReferences.length, characterCount: 0 },
    };
    let parameters: Record<string, unknown> = {};
    let issue = "";
    try {
        parameters = workbenchMediaParameters(kind, currentConfig);
        if (!selectedModel) issue = tool ? "当前没有符合此工具要求的模型，请更换工具或配置兼容模型" : "请先配置可用的生成模型";
        else if (kind === "audio" && tool?.capabilityRequirements?.operation && currentConfig.audioMode !== tool.capabilityRequirements.operation) issue = "当前音频操作与工具要求不一致，请重新选择工具";
        else if (templateStale) issue = "历史模板已更新，请重新选择当前工具和模板";
        else if (compiled?.issues.length) issue = compiled.issues[0];
        else if (kind === "model") {
            modelGenerationReferences(currentConfig, imageReferences);
            if (operation === "text_to_model" && !submittedPrompt.trim()) issue = "请填写模型描述";
            if (!modelSettings.operations.some((item) => item.value === operation)) issue = "当前模型不支持此建模方式，请更换模型或工具";
            const missingField = modelSettings.fields.find((field) => field.required && (modelSettings.parameters[field.name] === undefined || modelSettings.parameters[field.name] === ""));
            if (missingField) issue = `请填写${missingField.description || missingField.name}`;
        } else {
            if ((audio?.promptRequired !== false || tool?.inputContract?.promptRequired) && !submittedPrompt.trim()) issue = "请填写配音文本或创作描述";
            if (audioReferences.length < (audio?.references.minAudios || 0)) issue = `请添加至少 ${audio!.references.minAudios} 段参考音频`;
            for (const field of audio?.parameters || []) {
                const fieldIssue = audioParameterIssue(field, (parameters.audioParameters as Record<string, unknown>)[field.name]);
                if (fieldIssue) {
                    issue = fieldIssue;
                    break;
                }
            }
        }
        const missing = slots.find((slot) => references.filter((ref) => ref.slotKey === slot.key).length < Math.max(slot.minCount, slot.required ? 1 : 0));
        if (missing) issue = `请添加${missing.name}`;
        issue ||= modelCompatibilityError(currentConfig, selectedModel, requirements);
    } catch (cause) {
        issue = errorText(cause);
    }

    const quoteRequest = selectedModel && !issue ? systemModelQuoteRequest(currentConfig, selectedModel, kind, requirements) : null;
    const quote = useQuery({ queryKey: ["workbench-quote", userId, quoteRequest], queryFn: ({ signal }) => quoteModel(quoteRequest!, signal), enabled: creditsEnabled && Boolean(quoteRequest), staleTime: 20_000 });
    const priceText = !creditsEnabled
        ? ""
        : !quoteRequest
          ? "费用以任务提交时为准"
          : quote.isFetching
            ? "正在计算费用…"
            : quote.data
              ? `${quote.data.quote.estimated ? "预计 " : ""}${quote.data.quote.amountMicrocredits / 1_000_000} 积分`
              : "报价暂时不可用";
    const historyKey = ["workbench-media-tasks", userId, kind];
    const history = useQuery({
        queryKey: historyKey,
        queryFn: ({ signal }) => listWorkbenchTasks(kind, 100, false, signal),
        enabled: Boolean(userId),
        refetchInterval: (query) => (query.state.data?.some((task) => !["succeeded", "failed", "cancelled"].includes(task.status)) ? 3000 : false),
    });

    const lastToolSelection = useRef("");
    const chooseTool = (next: WorkbenchTool | null, nextPreset = next?.presets[0]) => {
        epoch.current += 1;
        setTool(next);
        setPreset(nextPreset || null);
        setTemplateStale(false);
        setError("");
        setTemplateValues(mergeWorkbenchTemplateValues([], {}, nextPreset?.fields || []));
        setTemplateMode(nextPreset?.fields?.length ? "template" : "free");
        setPrompt(nextPreset?.promptTemplate || "");
        const nextPatch = workbenchMediaConfig(nextPreset?.defaultParameters || {});
        const requiredOperation = next?.capabilityRequirements?.operation;
        if (typeof requiredOperation === "string") {
            if (kind === "model" && ["text_to_model", "image_to_model", "multiview_to_model"].includes(requiredOperation)) nextPatch.modelOperation = requiredOperation as AiConfig["modelOperation"];
            if (kind === "audio") nextPatch.audioMode = requiredOperation as AiConfig["audioMode"];
        }
        setPatch(nextPatch);
        setReferences((current) => {
            const used: WorkbenchReference[] = [];
            for (const reference of current) {
                const slot = next?.inputContract?.slots.find(
                    (item) => item.key === reference.slotKey && item.mediaTypes.includes(reference.kind) && (!item.role || item.role === reference.role) && used.filter((ref) => ref.slotKey === item.key).length < item.maxCount,
                );
                if (slot) used.push(reference);
            }
            return used;
        });
        setLibraryOpen(false);
        const params = new URLSearchParams(searchParams);
        if (next) params.set("tool", next.id);
        else params.delete("tool");
        if (nextPreset) params.set("preset", nextPreset.id);
        else params.delete("preset");
        lastToolSelection.current = `${next?.id || ""}:${nextPreset?.id || ""}`;
        setSearchParams(params, { replace: true });
    };
    useEffect(() => {
        if (!directory.isSuccess) return;
        const id = searchParams.get("tool");
        if (!id) return;
        const selectedPreset = searchParams.get("preset") || "";
        const key = `${id}:${selectedPreset}`;
        if (lastToolSelection.current === key) return;
        lastToolSelection.current = key;
        const next = tools.find((item) => item.id === id);
        if (!next) {
            setError("此工具已下线或当前不可用，请选择其他工具");
            return;
        }
        chooseTool(next, next.presets.find((item) => item.id === selectedPreset) || next.presets[0]);
    }, [directory.isSuccess, tools, searchParams]);
    const currentConfigChange = (next: Partial<AiConfig>) => {
        if (busy || uploading) return;
        if (tool?.capabilityRequirements?.operation && next.audioMode !== undefined && next.audioMode !== tool.capabilityRequirements.operation) {
            message.info("当前工具固定了音频操作，请先切换到自由创作");
            return;
        }
        if (tool?.capabilityRequirements?.operation && next.modelOperation && next.modelOperation !== tool.capabilityRequirements.operation) {
            message.info("当前工具固定了建模方式，请先切换到自由创作");
            return;
        }
        if (next.modelOperation && next.modelOperation !== operation) {
            epoch.current += 1;
            setReferences([]);
        }
        setPatch((current) => ({ ...current, ...next }));
    };

    const addResources = async (items: PickedWorkbenchAsset[], slotKey?: string, requestedRole?: WorkbenchReference["role"]) => {
        const session = captureUserSession();
        const originalEpoch = epoch.current;
        const resolved = await Promise.all(items.map(async (item) => ({ ...item, previewUrl: await resolveWorkbenchResourceURL(item.resourceId, item.kind === "image" ? "thumbnail" : "original") })));
        assertCurrentUserSession(session);
        if (originalEpoch !== epoch.current || controller.current.signal.aborted) return;
        const next = [...referencesRef.current];
        for (const item of resolved) {
            if (!item.previewUrl) throw new Error(`“${item.name}”无法读取，请重新选择素材`);
            const slot = matchingWorkbenchSlot(slots, next, item.kind, requestedRole, slotKey);
            if (slots.length && !slot) throw new Error("素材与目标槽位的类型、视角或数量不匹配，请选择其他槽位");
            if (!slots.length) {
                const limit = item.kind === "image" ? maxImages : item.kind === "audio" ? maxAudios : maxVideos;
                if (!limit || next.filter((ref) => ref.kind === item.kind).length >= limit) throw new Error("当前生成方式不接受更多此类型的素材");
            }
            next.push({ id: createClientUUID(), ...item, previewUrl: item.previewUrl, role: slot?.role || requestedRole || "reference", slotKey: slot?.key, progress: 100, uploading: false });
        }
        referencesRef.current = next;
        setReferences(next);
    };
    const addFiles = async (files: File[], slotKey?: string) => {
        if (uploading || busy) return;
        const session = captureUserSession();
        const originalEpoch = epoch.current;
        setUploading(true);
        setError("");
        try {
            const accepted = slots.find((slot) => slot.key === slotKey)?.mediaTypes || availableMedia;
            const pending: PickedWorkbenchAsset[] = [];
            const assignments = [...referencesRef.current];
            for (const file of files) {
                const type = file.type.startsWith("image/") ? "image" : file.type.startsWith("audio/") ? "audio" : file.type.startsWith("video/") ? "video" : undefined;
                if (!type || !accepted.includes(type)) throw new Error("文件类型与当前素材槽位不匹配");
                const slot = matchingWorkbenchSlot(slots, assignments, type, undefined, slotKey);
                if (slots.length && !slot) throw new Error("上传数量超过当前素材槽位支持范围");
                const limit = type === "image" ? maxImages : type === "audio" ? maxAudios : maxVideos;
                if (!slots.length && assignments.filter((ref) => ref.kind === type).length >= limit) throw new Error("上传数量超过当前模型支持范围");
                assignments.push({ id: file.name, name: file.name, kind: type, role: slot?.role || "reference", slotKey: slot?.key, previewUrl: "", uploading: true, progress: 0 });
            }
            for (const file of files) {
                const type = file.type.startsWith("image/") ? "image" : file.type.startsWith("audio/") ? "audio" : file.type.startsWith("video/") ? "video" : undefined;
                if (!type || !accepted.includes(type)) throw new Error("文件类型与当前素材槽位不匹配");
                const resource = await uploadResourceFile(file, type, { fileName: file.name });
                assertCurrentUserSession(session);
                if (originalEpoch !== epoch.current || controller.current.signal.aborted) return;
                pending.push({ resourceId: resource.id, kind: type, name: file.name });
            }
            await addResources(pending, slotKey);
        } catch (cause) {
            if (!session.signal.aborted && !controller.current.signal.aborted) setError(errorText(cause));
        } finally {
            if (!controller.current.signal.aborted) setUploading(false);
        }
    };

    const handoff = useRef(false);
    useEffect(() => {
        const incoming = readWorkbenchHandoff(searchParams);
        if (!incoming || handoff.current || directory.isPending || !selectedModel || (searchParams.get("tool") && !tool)) return;
        handoff.current = true;
        if (kind === "model" && incoming.kind === "image" && operation === "text_to_model") {
            setPatch((current) => ({ ...current, modelOperation: "image_to_model" }));
            handoff.current = false;
            return;
        }
        const next = new URLSearchParams(searchParams);
        ["ref", "refKind", "refRole"].forEach((key) => next.delete(key));
        void addResources([{ resourceId: incoming.resourceId, kind: incoming.kind, name: "上一步的创作结果" }], undefined, kind === "model" ? "front" : incoming.role)
            .then(() => {
                setSearchParams(next, { replace: true });
                message.success("已带入参考素材");
            })
            .catch((cause) => {
                setError(errorText(cause));
                setSearchParams(next, { replace: true });
            });
    }, [searchParams, operation, directory.isPending, slots, selectedModel]);

    async function generate() {
        if (lock.current || uploading) return;
        if (issue) {
            setError(issue);
            return;
        }
        const session = captureUserSession();
        const referenceSnapshot = references.map((ref) => ({ resourceId: ref.resourceId!, kind: ref.kind, role: ref.role, ...(ref.slotKey ? { slotKey: ref.slotKey } : {}) }));
        const selection = { ...(tool ? { toolId: tool.id, toolVersion: tool.version } : {}), ...(preset ? { presetId: preset.id, presetVersion: preset.version } : {}), templateMode, templateValues };
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            const prepared = await prepareBackendGenerationTask({
                mode: kind,
                ...(kind === "model" ? { operation: currentConfig.modelOperation || "text_to_model" } : {}),
                prompt: submittedPrompt,
                config: currentConfig,
                referenceImages: imageReferences,
                referenceAudios: audioReferences,
                referenceVideos: videoReferences,
                signal: controller.current.signal,
                metadata: { source: "workbench", workbenchKind: kind, workbench: { kind, ...selection, parameters, references: referenceSnapshot }, ...(tool ? { workbenchToolId: tool.id, workbenchToolName: tool.name } : {}) },
            });
            assertCurrentUserSession(session);
            const channel = resolveModelChannel(currentConfig, selectedModel);
            const logicalModelId = logicalModelIDForConfig(currentConfig);
            const task =
                logicalModelId || channel.scope === "system"
                    ? await createWorkbenchTask({ kind, ...selection, prompt: submittedPrompt, model: modelOptionName(selectedModel), ...(logicalModelId ? { logicalModelId } : { channelId: channel.id }), parameters, references: referenceSnapshot })
                    : await createGenerationTask(prepared);
            assertCurrentUserSession(session);
            if (controller.current.signal.aborted) return;
            queryClient.setQueryData<GenerationTask[]>(historyKey, (current) => [task, ...(current || []).filter((item) => item.id !== task.id)]);
            setMobileTab("gallery");
            message.success("已提交生成任务");
        } catch (cause) {
            if (!session.signal.aborted && !controller.current.signal.aborted) setError(errorText(cause));
        } finally {
            lock.current = false;
            if (!controller.current.signal.aborted) setBusy(false);
        }
    }

    async function restore(task: GenerationTask) {
        if (busy || uploading) return;
        const session = captureUserSession();
        const originalEpoch = ++epoch.current;
        setBusy(true);
        try {
            const detail = await queryGenerationTask(task.id);
            assertCurrentUserSession(session);
            if (originalEpoch !== epoch.current || controller.current.signal.aborted) return;
            const snapshot = workbenchTaskSnapshot(detail);
            if (!snapshot || snapshot.kind !== kind) throw new Error("任务缺少可恢复的工具输入");
            const nextTool = tools.find((item) => item.id === snapshot.toolId) || null;
            const nextPreset = nextTool?.presets.find((item) => item.id === snapshot.presetId);
            const restored = await Promise.all(
                snapshot.references.map(async (ref) => {
                    const url = await resolveWorkbenchResourceURL(ref.resourceId, ref.kind === "image" ? "thumbnail" : "original");
                    if (!url) throw new Error("历史参考素材无法读取，请重新选择");
                    return { ...ref, id: createClientUUID(), name: "历史参考素材", role: ref.role || ("reference" as const), previewUrl: url, progress: 100, uploading: false };
                }),
            );
            assertCurrentUserSession(session);
            if (originalEpoch !== epoch.current || controller.current.signal.aborted) return;
            chooseTool(nextTool, nextPreset);
            setPatch(workbenchMediaConfig(snapshot.parameters));
            setTemplateValues(snapshot.templateValues || {});
            setTemplateMode(snapshot.templateMode || "free");
            setPrompt(snapshot.renderedPrompt || detail.prompt);
            setReferences(restored);
            const stale = Boolean((snapshot.toolId && (!nextTool || snapshot.toolVersion !== nextTool.version)) || (snapshot.presetId && (!nextPreset || snapshot.presetVersion !== nextPreset.version)));
            setTemplateStale(stale);
            if (stale) setTemplateMode("free");
            setMobileTab("compose");
            message.success("已恢复输入，请确认模型与参数后生成");
        } catch (cause) {
            if (!session.signal.aborted && !controller.current.signal.aborted) setError(errorText(cause));
        } finally {
            if (!controller.current.signal.aborted) setBusy(false);
        }
    }

    return (
        <WorkspacePage fluid scroll={false} className="wb-page">
            <div className="wb-shell" data-kind={kind} data-mobile-tab={mobileTab}>
                <div className="wb-mobile-tabs">
                    <SegmentedControl<"compose" | "gallery">
                        block
                        ariaLabel="切换创作面板与作品"
                        value={mobileTab}
                        onChange={setMobileTab}
                        options={[
                            { value: "compose", label: "创作" },
                            { value: "gallery", label: "作品" },
                        ]}
                    />
                </div>
                <aside className="wb-composer" aria-label={kind === "audio" ? "音频创作面板" : "3D 创作面板"}>
                    <header className="wb-composer-head">
                        <h1 className="sr-only">创作工具</h1>
                        <WorkbenchMediaTabs kind={kind} />
                    </header>
                    <div className="wb-composer-scroll">
                        <fieldset className="wb-media-fieldset" disabled={busy || uploading}>
                            <SceneSection
                                kind={kind}
                                tool={tool}
                                quickTools={workbenchQuickTools(tools)}
                                loading={directory.isPending}
                                error={directory.error ? errorText(directory.error) : ""}
                                onRetry={() => void directory.refetch()}
                                onOpenLibrary={() => setLibraryOpen(true)}
                                onChoose={chooseTool}
                            />
                            <ComposerSection title="生成模型">
                                <ModelPicker
                                    config={currentConfig}
                                    capability={kind}
                                    value={selectedModel}
                                    requirements={requirements}
                                    modelDisabledReason={(value) => workbenchToolModelIssue(currentConfig, value, tool, protocols.data)}
                                    fullWidth
                                    disabled={busy || uploading}
                                    onChange={(value) => {
                                        setModel(value);
                                        setPatch((current) => ({ ...current, audioParameters: "{}", modelParameters: "{}" }));
                                    }}
                                />
                            </ComposerSection>
                            {!models.length ? (
                                <p className="wb-inline-error" role="status">
                                    {tool ? "没有符合此工具要求的模型，可切换到自由创作或配置兼容模型。" : "当前没有可用模型，请在设置中配置。"}
                                </p>
                            ) : null}
                            {kind === "model" && selectedModel ? (
                                <ComposerSection title="建模设置">
                                    <ModelSettingsPanel config={currentConfig} disabled={busy || uploading} onChange={currentConfigChange} />
                                </ComposerSection>
                            ) : null}
                            <ReferenceSection
                                kind={kind}
                                tool={tool}
                                slots={slots}
                                references={references}
                                unslottedLimit={maxImages + maxAudios + maxVideos}
                                onPick={(slotKey) => {
                                    uploadSlot.current = slotKey;
                                    fileRef.current?.click();
                                }}
                                onDropFiles={(files, slotKey) => void addFiles(files, slotKey)}
                                onOpenLibrary={(slotKey) => setAssetPicker({ slotKey })}
                                onRemove={(ref) => setReferences((current) => current.filter((item) => item.id !== ref.id))}
                                onRoleChange={(ref, role) => setReferences((current) => current.map((item) => (item.id === ref.id ? { ...item, role } : item)))}
                                onClear={() => setReferences([])}
                            />
                            <ComposerSection title={kind === "audio" ? "创作内容" : "模型描述"}>
                                {tool?.presets.length ? (
                                    <Select
                                        className="w-full"
                                        aria-label="工具模板"
                                        value={preset?.id}
                                        options={tool.presets.map((item) => ({ value: item.id, label: item.name }))}
                                        onChange={(id) =>
                                            chooseTool(
                                                tool,
                                                tool.presets.find((item) => item.id === id),
                                            )
                                        }
                                    />
                                ) : null}
                                {templateStale ? (
                                    <p role="alert" className="wb-template-version-note">
                                        历史模板已更新。下方保留原内容，请重新选择当前模板后生成。
                                    </p>
                                ) : null}
                                {templateMode === "template" && preset?.fields?.length ? (
                                    <WorkbenchTemplateForm
                                        fields={preset.fields}
                                        values={templateValues}
                                        slots={slots}
                                        fieldIssues={compiled?.fieldIssues || {}}
                                        prompt={submittedPrompt}
                                        maxChars={32000}
                                        onChange={(key, value) =>
                                            setTemplateValues((current) => {
                                                const next = { ...current };
                                                if (value === undefined) delete next[key];
                                                else next[key] = value;
                                                return next;
                                            })
                                        }
                                        onFreeEdit={() => {
                                            setPrompt(submittedPrompt);
                                            setTemplateMode("free");
                                        }}
                                    />
                                ) : (
                                    <Input.TextArea
                                        aria-label={kind === "audio" ? "配音文本或创作描述" : "模型描述"}
                                        value={prompt}
                                        onChange={(event) => setPrompt(event.target.value)}
                                        autoSize={{ minRows: 4, maxRows: 12 }}
                                        maxLength={32000}
                                        showCount
                                        placeholder={kind === "audio" ? "填写需要朗读的文本；其他音频操作按模型要求填写" : operation === "text_to_model" ? "描述主体、形状、材质与风格" : "参考图决定模型外形，无需重复描述"}
                                    />
                                )}
                            </ComposerSection>
                            {kind === "audio" && selectedModel ? (
                                <ComposerSection title="音频设置">
                                    <AudioSettingsPanel
                                        config={currentConfig}
                                        referenceAudioLabels={audioReferences.map((ref) => ref.name)}
                                        onConfigChange={(key, value) => currentConfigChange({ [key]: value })}
                                        theme={canvasThemes[theme]}
                                        showTitle={false}
                                        className="space-y-4"
                                    />
                                </ComposerSection>
                            ) : null}
                        </fieldset>
                    </div>
                    <footer className="wb-media-footer">
                        {error ? (
                            <p role="alert" className="wb-inline-error">
                                {error}
                            </p>
                        ) : issue ? (
                            <p className="wb-muted-note">{issue}</p>
                        ) : null}
                        {priceText ? (
                            <p className="wb-muted-note" aria-live="polite">
                                {priceText}
                            </p>
                        ) : null}
                        <Button type="primary" block loading={busy || uploading} disabled={Boolean(issue) || uploading || busy} onClick={() => void generate()}>
                            {uploading ? "上传素材中" : `生成${kind === "audio" ? "音频" : "3D 模型"}`}
                        </Button>
                    </footer>
                </aside>
                <section className="wb-media-history" aria-label="创作结果">
                    <header className="wb-media-history-head">
                        <h2>我的{kind === "audio" ? "音频" : "3D 作品"}</h2>
                        <Button icon={<RefreshCw className="size-4" />} loading={history.isFetching} onClick={() => void history.refetch()}>
                            刷新
                        </Button>
                    </header>
                    {history.isPending ? (
                        <Skeleton active />
                    ) : history.error ? (
                        <p className="wb-inline-error" role="alert">
                            {errorText(history.error)}
                        </p>
                    ) : !history.data?.length ? (
                        <div className="wb-media-empty">
                            <strong>从一个工具开始创作</strong>
                            <p>在左侧选择工具、添加素材并生成。结果会保存在这里，可试听、预览、下载或继续创作。</p>
                        </div>
                    ) : (
                        <div className="wb-media-results">
                            {history.data.slice(0, visibleCount).map((task) => (
                                <MediaTaskCard key={task.id} userId={userId} task={task} kind={kind} onRestore={() => void restore(task)} onPreview={setPreview} onChanged={() => void history.refetch()} />
                            ))}
                        </div>
                    )}
                    {(history.data?.length || 0) > visibleCount ? <Button onClick={() => setVisibleCount((value) => value + 12)}>加载更多作品</Button> : null}
                </section>
            </div>
            <input
                ref={fileRef}
                hidden
                type="file"
                multiple
                accept={accept.map((type) => `${type}/*`).join(",")}
                onChange={(event) => {
                    const files = Array.from(event.target.files || []);
                    event.target.value = "";
                    void addFiles(files, uploadSlot.current);
                }}
            />
            <SceneLibraryModal
                open={libraryOpen}
                kind={kind}
                tools={tools}
                loading={directory.isPending}
                error={directory.error ? errorText(directory.error) : ""}
                selectedId={tool?.id}
                onRetry={() => void directory.refetch()}
                onClose={() => setLibraryOpen(false)}
                onChoose={chooseTool}
            />
            {assetPicker ? (
                <WorkbenchAssetPicker
                    open
                    accept={accept}
                    maxCount={Math.max(
                        0,
                        assetPicker.slotKey ? (slots.find((slot) => slot.key === assetPicker.slotKey)?.maxCount || 0) - references.filter((ref) => ref.slotKey === assetPicker.slotKey).length : maxImages + maxAudios + maxVideos - references.length,
                    )}
                    slotName={slots.find((slot) => slot.key === assetPicker.slotKey)?.name}
                    onClose={() => setAssetPicker(null)}
                    onPick={(items) => {
                        void addResources(items, assetPicker.slotKey).catch((cause) => setError(errorText(cause)));
                    }}
                />
            ) : null}
            {preview ? (
                <Suspense fallback={null}>
                    <ModelPreview open file={preview} onClose={() => setPreview(null)} />
                </Suspense>
            ) : null}
        </WorkspacePage>
    );
}

function MediaTaskCard({ userId, task, kind, onRestore, onPreview, onChanged }: { userId: string; task: GenerationTask; kind: MediaKind; onRestore: () => void; onPreview: (file: ModelFile) => void; onChanged: () => void }) {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const videoEnabled = useUserStore((state) => state.features.videoWorkbenchEnabled);
    const [busy, setBusy] = useState(false);
    const detail = useQuery({ queryKey: ["workbench-media-detail", userId, task.id, task.updatedAt], queryFn: ({ signal }) => queryGenerationTask(task.id, { signal }), enabled: task.status === "succeeded", staleTime: Infinity });
    const current = detail.data || task;
    const result = useMemo(() => (current.resultJson ? parseBackendGenerationResult(current) : null), [current.resultJson]);
    const audioFiles = result?.audios?.length ? result.audios : result?.audio ? [result.audio] : [];
    const resultData = result?.data === undefined || result.data === null ? "" : typeof result.data === "string" ? result.data : JSON.stringify(result.data, null, 2);
    const resultText = [...new Set([result?.text || "", resultData].filter((part) => part !== ""))].join("\n\n");
    const canContinueInCanvas = Boolean(audioFiles.length || result?.models?.length);
    const run = async (action: () => Promise<unknown>) => {
        if (busy) return;
        const session = captureUserSession();
        setBusy(true);
        try {
            await action();
            assertCurrentUserSession(session);
            onChanged();
        } catch (cause) {
            if (!session.signal.aborted) message.error(errorText(cause));
        } finally {
            setBusy(false);
        }
    };
    const sendToCanvas = async () => {
        const session = captureUserSession();
        const complete = detail.data || (await queryGenerationTask(task.id));
        const materialized = await materializeGenerationTaskAssets(complete);
        assertCurrentUserSession(session);
        const ids = materialized.outputs?.flatMap((output) => (output.materializedAssetId ? [output.materializedAssetId] : [])) || [];
        const target = creationCanvasHandoffPath(ids);
        if (!target) throw new Error("作品尚未保存为素材，请稍后重试");
        navigate(target);
    };
    return (
        <article className="wb-media-result">
            <header>
                <strong>{workbenchTaskSnapshot(current)?.toolName || (kind === "audio" ? "音频创作" : "3D 建模")}</strong>
                <span role="status">{generationTaskStatusLabel(current)}</span>
            </header>
            {current.prompt ? <p className="wb-media-result-prompt">{current.prompt}</p> : null}
            {current.status === "succeeded" && detail.isPending ? <Skeleton active paragraph={{ rows: 2 }} /> : null}
            {detail.error ? (
                <div role="alert" className="wb-inline-error">
                    结果加载失败
                    <Button size="small" onClick={() => void detail.refetch()}>
                        重试
                    </Button>
                </div>
            ) : null}
            {result ? (
                <>
                    {result.models?.map((file, index) => (
                        <div className="wb-model-result-preview" key={file.storageKey || index}>
                            {file.previewUrl ? <img src={file.previewUrl} alt="生成模型缩略图" loading="lazy" /> : <Box aria-hidden="true" />}
                            <span>{file.fileName?.split(".").pop()?.toUpperCase() || "3D 模型"}</span>
                            <Button onClick={() => onPreview(file)}>预览模型</Button>
                        </div>
                    ))}
                    <GenerationResultContent result={result} />
                    {audioFiles.map((file, index) => {
                        const id = resourceIdFromStorageKey(file.storageKey);
                        return videoEnabled && id ? (
                            <Button key={id} onClick={() => navigate(workbenchHandoffPath("video", id, "audio"))}>
                                {audioFiles.length > 1 ? `音轨 ${index + 1} 用于视频` : "用于视频创作"}
                            </Button>
                        ) : null;
                    })}
                    {resultText ? <Button onClick={() => void run(() => navigator.clipboard.writeText(resultText))}>复制结果文本</Button> : null}
                </>
            ) : null}
            {current.error ? (
                <p className="wb-inline-error" role="alert">
                    {current.error}
                </p>
            ) : null}
            <footer>
                <Button icon={<RotateCcw className="size-3.5" />} disabled={busy} onClick={onRestore}>
                    复用输入
                </Button>
                {canCancelGenerationTask(current) ? (
                    <Button loading={busy} onClick={() => void run(() => cancelGenerationTask(current.id))}>
                        取消任务
                    </Button>
                ) : null}
                {current.canRecoverMedia ? (
                    <Button loading={busy} onClick={() => void run(() => recoverGenerationTaskMedia(current.id))}>
                        重新保存结果
                    </Button>
                ) : current.status === "failed" || current.status === "cancelled" ? (
                    <Button loading={busy} onClick={() => void run(() => retryGenerationTask(current.id))}>
                        重新生成
                    </Button>
                ) : null}
                {current.status === "succeeded" && canContinueInCanvas ? (
                    <Button loading={busy} onClick={() => void run(sendToCanvas)}>
                        在画布中继续
                    </Button>
                ) : null}
            </footer>
        </article>
    );
}
