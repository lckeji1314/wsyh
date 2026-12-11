import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, App, Button, Collapse, Form, Input, Progress } from "antd";
import { Box } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { ModelPicker } from "@/components/model-picker";
import { ModelSettingsPanel, useModelGenerationSettings } from "@/components/model-settings-panel";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { canCancelGenerationTask, generationTaskStatusLabel } from "@/lib/generation-task-display";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { modelCompatibilityError, type ModelRequirements } from "@/lib/model-selection";
import { selectableModelsByCapability, useEffectiveConfig } from "@/stores/use-config-store";
import { useAssetStore, type ModelAsset } from "@/stores/use-asset-store";
import { useUserStore } from "@/stores/use-user-store";
import { submitBackendGenerationTask, type ModelGenerationOperation } from "@/services/api/generation-task";
import { cancelGenerationTask, listGenerationTasks, recoverGenerationTaskMedia, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { uploadImage } from "@/services/image-storage";
import { materializeGenerationTaskAssets } from "@/services/project-asset-sync";
import { runGenerationConsumer } from "@/services/generation-consumer-lifecycle";
import { localSavedRemotePendingMessage, saveRemoteUserDataNow } from "@/services/user-data-sync";
import type { ReferenceImage } from "@/types/image";

const VIEWS = [
    { key: "front", label: "正面" },
    { key: "left", label: "左面" },
    { key: "back", label: "背面" },
    { key: "right", label: "右面" },
] as const;
type View = (typeof VIEWS)[number]["key"];

export function ModelGenerationModal({ open, onClose, onSaved, onUse }: { open: boolean; onClose: () => void; onSaved?: () => void | Promise<void>; onUse?: (asset: ModelAsset) => void }) {
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const userId = useUserStore((state) => state.user?.id || "");
    const [model, setModel] = useState("");
    const [operation, setOperation] = useState<ModelGenerationOperation>("text_to_model");
    const [prompt, setPrompt] = useState("");
    const [references, setReferences] = useState<Partial<Record<View, ReferenceImage>>>({});
    const [options, setOptions] = useState<Record<string, unknown>>({});
    const [uploading, setUploading] = useState<View | null>(null);
    const [working, setWorking] = useState(false);
    const [task, setTask] = useState<GenerationTask | null>(null);
    const [error, setError] = useState("");
    const [saved, setSaved] = useState<ModelAsset | null>(null);
    const controller = useRef<AbortController | null>(null);
    const busy = useRef(false);
    useEffect(() => () => controller.current?.abort(), []);
    useEffect(() => {
        controller.current?.abort();
        setTask(null);
        setSaved(null);
        setReferences({});
        setError("");
    }, [userId]);

    const models = useMemo(() => selectableModelsByCapability(config, "model"), [config]);
    const selectedModel = models.includes(model) ? model : models[0] || "";
    const currentConfig = useMemo(() => ({ ...config, model: selectedModel, modelOperation: operation, modelParameters: JSON.stringify(options), taskWorkflowProvider: "model" as const, count: "1" }), [config, selectedModel, operation, options]);
    const { operations, fields, parameters: providerOptions, error: parameterError } = useModelGenerationSettings(currentConfig, open);
    const selectedOperation = operations.some((item) => item.value === operation) ? operation : operations[0]?.value;
    const referenceImages = selectedOperation === "text_to_model" ? [] : (selectedOperation === "image_to_model" ? [references.front] : VIEWS.map((view) => references[view.key])).filter((item): item is ReferenceImage => Boolean(item));
    const requirements: ModelRequirements = { capability: "model", operation: selectedOperation, input: { textCount: prompt.trim() ? 1 : 0, imageCount: referenceImages.length, videoCount: 0, audioCount: 0, characterCount: 0 } };
    const compatibilityError = selectedModel ? modelCompatibilityError(currentConfig, selectedModel, requirements) : "";
    const tasks = useQuery({ queryKey: ["model-generation-tasks", userId], queryFn: ({ signal }) => listGenerationTasks(100, undefined, undefined, signal), enabled: open && Boolean(userId), refetchInterval: open ? 5000 : false });
    const recentTasks = tasks.data?.filter((item) => item.type === "canvas_model").slice(0, 8) || [];

    async function consume(current: GenerationTask, signal: AbortSignal) {
        const session = captureUserSession();
        setTask(current);
        const completed = await waitForGenerationTask(current.id, { initialTask: current, signal, onTaskUpdate: setTask });
        const result = await runGenerationConsumer(signal, (managedSignal) => materializeGenerationTaskAssets(completed, managedSignal));
        assertCurrentUserSession(session);
        const ids = result.outputs?.map((output) => output.materializedAssetId).filter((id): id is string => Boolean(id)) || [];
        const asset = useAssetStore.getState().assets.find((item): item is ModelAsset => item.kind === "model" && ids.includes(item.id));
        if (!asset) throw new Error("任务未返回可用的 3D 模型，请在任务列表恢复结果");
        setSaved(asset);
        try {
            await saveRemoteUserDataNow(ids);
            assertCurrentUserSession(session);
            message.success("3D 模型已保存到素材库");
        } catch (syncError) {
            assertCurrentUserSession(session);
            message.warning(localSavedRemotePendingMessage("3D 模型已缓存到本机", syncError));
        }
        await onSaved?.();
    }

    async function generate(resume?: GenerationTask) {
        if (busy.current) return;
        if (!resume) {
            const issue = !userId
                ? "请先登录"
                : !selectedModel
                  ? "请先配置支持 3D 生成的模型"
                  : !selectedOperation
                    ? "当前模型没有可用的生成方式"
                    : selectedOperation === "text_to_model" && !prompt.trim()
                      ? "请填写模型描述"
                      : selectedOperation !== "text_to_model" && !references.front
                        ? "请上传正面参考图"
                        : selectedOperation === "multiview_to_model" && referenceImages.length < 2
                          ? "多视图生成至少需要正面和另一个视角"
                          : parameterError || compatibilityError;
            if (issue) {
                setError(issue);
                return;
            }
            const missing = fields.find((field) => field.required && (providerOptions[field.name] === undefined || providerOptions[field.name] === ""));
            if (missing) {
                setError(`请填写${missing.description || missing.name}`);
                return;
            }
        }
        busy.current = true;
        setWorking(true);
        setError("");
        setSaved(null);
        controller.current?.abort();
        const active = new AbortController();
        controller.current = active;
        const session = captureUserSession();
        try {
            const current = resume
                ? resume.canRecoverMedia
                    ? await recoverGenerationTaskMedia(resume.id)
                    : resume
                : await submitBackendGenerationTask({
                      mode: "model",
                      operation: selectedOperation,
                      prompt: selectedOperation === "text_to_model" ? prompt.trim() : "",
                      config: { ...currentConfig, modelOperation: selectedOperation },
                      referenceImages,
                      signal: active.signal,
                      metadata: { source: "model-library" },
                  });
            assertCurrentUserSession(session);
            await consume(current, active.signal);
        } catch (cause) {
            if (!active.signal.aborted && !session.signal.aborted) setError(cause instanceof Error ? cause.message : "模型生成失败，请重试");
        } finally {
            busy.current = false;
            setWorking(false);
            void tasks.refetch();
        }
    }

    async function upload(view: View, file?: File) {
        if (!file) return;
        setUploading(view);
        setError("");
        const session = captureUserSession();
        try {
            const image = await uploadImage(file);
            assertCurrentUserSession(session);
            setReferences((current) => ({
                ...current,
                [view]: { id: image.storageKey, name: file.name, type: image.mimeType, dataUrl: image.url, url: image.url, storageKey: image.storageKey, bytes: image.bytes, width: image.width, height: image.height, role: view },
            }));
        } catch (cause) {
            if (!session.signal.aborted) setError(cause instanceof Error ? cause.message : "参考图上传失败");
        } finally {
            setUploading(null);
        }
    }

    return (
        <AppModal title="生成 3D 模型" open={open} onCancel={onClose} footer={null} width={680} destroyOnHidden={false}>
            <div className="space-y-5" data-canvas-no-zoom data-canvas-wheel-scroll>
                <Form layout="vertical" disabled={working || Boolean(uploading)}>
                    <Form.Item label="生成模型" required>
                        <ModelPicker
                            config={currentConfig}
                            capability="model"
                            value={selectedModel}
                            requirements={requirements}
                            fullWidth
                            disabled={working || Boolean(uploading)}
                            onChange={(value) => {
                                setModel(value);
                                setOptions({});
                            }}
                        />
                    </Form.Item>
                    <ModelSettingsPanel
                        config={{ ...currentConfig, modelOperation: selectedOperation }}
                        disabled={working || Boolean(uploading)}
                        onChange={(patch) => {
                            if (patch.modelOperation) setOperation(patch.modelOperation);
                            if (patch.modelParameters !== undefined) setOptions(JSON.parse(patch.modelParameters));
                        }}
                    />
                    {selectedOperation === "text_to_model" ? (
                        <Form.Item label="模型描述" required>
                            <Input.TextArea aria-label="模型描述" value={prompt} onChange={(event) => setPrompt(event.target.value)} autoSize={{ minRows: 3, maxRows: 6 }} maxLength={1024} showCount placeholder="描述主体、形状、材质与风格" />
                        </Form.Item>
                    ) : null}
                    {selectedOperation && selectedOperation !== "text_to_model" ? (
                        <Form.Item label={selectedOperation === "image_to_model" ? "参考图片" : "参考视图"} required extra={selectedOperation === "multiview_to_model" ? "上传同一主体的 2–4 个视角，正面必填。保持各视图主体一致。" : undefined}>
                            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                                {(selectedOperation === "image_to_model" ? VIEWS.slice(0, 1) : VIEWS).map((view) => (
                                    <div key={view.key} className="min-w-0 space-y-2">
                                        {references[view.key] ? (
                                            <CachedResourceImage storageKey={references[view.key]?.storageKey} src={references[view.key]?.dataUrl} alt={`${view.label}参考图`} className="aspect-square w-full rounded-md object-contain bg-muted" />
                                        ) : null}
                                        <label className="block">
                                            <span className="mb-1 block text-sm">
                                                {view.label}
                                                {view.key === "front" ? "（必填）" : "（选填）"}
                                            </span>
                                            <input
                                                type="file"
                                                accept="image/png,image/jpeg,image/webp"
                                                disabled={working || Boolean(uploading)}
                                                className="block w-full text-xs file:mr-1 file:rounded-md file:border file:border-border file:bg-muted file:px-2 file:py-2 file:text-foreground focus-visible:outline"
                                                aria-label={`上传${view.label}参考图`}
                                                onChange={(event) => {
                                                    void upload(view.key, event.target.files?.[0]);
                                                    event.target.value = "";
                                                }}
                                            />
                                        </label>
                                        {references[view.key] ? (
                                            <Button type="text" size="small" onClick={() => setReferences((current) => ({ ...current, [view.key]: undefined }))}>
                                                移除{view.label}
                                            </Button>
                                        ) : null}
                                        {uploading === view.key ? (
                                            <span role="status" className="text-sm text-muted-foreground">
                                                正在上传…
                                            </span>
                                        ) : null}
                                    </div>
                                ))}
                            </div>
                        </Form.Item>
                    ) : null}
                    {!models.length ? <Alert type="info" className="mb-4" title="暂无可用的 3D 生成模型" description="请在模型设置中添加支持 3D 生成的协议，或联系管理员开通平台模型。" /> : null}
                    {error ? <Alert role="alert" className="mb-4" type="error" title={error} /> : null}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className="text-sm text-muted-foreground">结果保存到素材库，可在世界引擎中使用。</span>
                        <Button type="primary" icon={<Box className="size-4" />} loading={working} disabled={!selectedModel || !selectedOperation || Boolean(uploading)} onClick={() => void generate()}>
                            生成 3D 模型
                        </Button>
                    </div>
                </Form>
                {task ? (
                    <div className="space-y-2" role="status" aria-live="polite">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                                {generationTaskStatusLabel(task)}
                                {task.stage ? ` · ${task.stage}` : ""}
                            </span>
                            {canCancelGenerationTask(task) ? (
                                <Button
                                    size="small"
                                    onClick={() =>
                                        void cancelGenerationTask(task.id)
                                            .then(setTask)
                                            .catch((cause) => setError(cause instanceof Error ? cause.message : "取消失败"))
                                    }
                                >
                                    取消任务
                                </Button>
                            ) : null}
                        </div>
                        {working ? (
                            <>
                                <Progress percent={Math.max(0, Math.min(99, task.progress || 0))} />
                                <p className="text-sm text-muted-foreground">可以关闭窗口。任务会继续运行，重新打开后可恢复结果。</p>
                            </>
                        ) : null}
                        {saved ? (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="min-w-0 break-words">{saved.title}</span>
                                {onUse ? (
                                    <Button
                                        onClick={() => {
                                            onUse(saved);
                                            onClose();
                                        }}
                                    >
                                        加入当前场景
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}
                    </div>
                ) : null}
                <Collapse
                    items={[
                        {
                            key: "history",
                            label: "最近的模型任务",
                            children: (
                                <div className="space-y-3">
                                    {tasks.isError ? (
                                        <Alert
                                            type="error"
                                            title="任务列表加载失败"
                                            action={
                                                <Button size="small" onClick={() => void tasks.refetch()}>
                                                    重试
                                                </Button>
                                            }
                                        />
                                    ) : recentTasks.length ? (
                                        recentTasks.map((item) => (
                                            <div key={item.id} className="flex items-start justify-between gap-3">
                                                <div className="min-w-0">
                                                    <p className="truncate text-sm" title={item.prompt}>
                                                        {item.prompt || "图片生成模型"}
                                                    </p>
                                                    <p className="text-xs text-muted-foreground">
                                                        {generationTaskStatusLabel(item)} · {new Date(item.createdAt).toLocaleString()}
                                                    </p>
                                                    {item.error ? <p className="break-words text-xs text-destructive">{item.error}</p> : null}
                                                </div>
                                                {item.canRecoverMedia || ["queued", "running", "succeeded"].includes(item.status) ? (
                                                    <Button size="small" disabled={working} onClick={() => void generate(item)}>
                                                        {item.canRecoverMedia || item.status === "succeeded" ? "恢复结果" : "查看进度"}
                                                    </Button>
                                                ) : null}
                                            </div>
                                        ))
                                    ) : (
                                        <p className="text-sm text-muted-foreground">{tasks.isLoading ? "正在加载任务…" : "生成后的任务会显示在这里。"}</p>
                                    )}
                                </div>
                            ),
                        },
                    ]}
                />
            </div>
        </AppModal>
    );
}
