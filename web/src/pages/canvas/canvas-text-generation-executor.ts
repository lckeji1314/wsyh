import { nanoid } from "nanoid";

import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { buildGenerationNodeTitle } from "@/lib/canvas/canvas-generation-title";
import { getGenerationCount, runCanvasGenerationTaskToConsumer } from "@/lib/canvas/canvas-project-generation";
import { canvasGenerationPromptMetadata } from "@/lib/canvas/canvas-generation-submission";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

import type { CanvasGenerationExecution } from "./canvas-generation-executor-types";

const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;

export async function runCanvasTextGenerationTask(
    input: Parameters<typeof runCanvasGenerationTaskToConsumer>[0] & { mode: "text" },
    { setNodes, bindGenerationTask, applyGenerationTaskResult }: Pick<CanvasGenerationExecution, "setNodes" | "bindGenerationTask" | "applyGenerationTaskResult">,
    previousContent?: string,
) {
    const { nodeId, signal } = input;
    let taskId: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest = "";
    let preview: string | undefined;
    const flush = () => {
        timer = undefined;
        if (signal?.aborted || !taskId) return;
        const content = latest;
        preview = content;
        setNodes((nodes) =>
            nodes.map((node) =>
                node.id === nodeId && node.type === CanvasNodeType.Text && node.metadata?.taskId === taskId && node.metadata?.status === NODE_STATUS_LOADING && node.metadata.content !== content
                    ? { ...node, metadata: { ...node.metadata, content } }
                    : node,
            ),
        );
    };
    try {
        await runCanvasGenerationTaskToConsumer(
            {
                ...input,
                // 任务中心已经按事件序号去重并拼好全文，覆盖快照即可。
                onTextDelta: (text) => {
                    if (signal?.aborted) return;
                    latest = text;
                    timer ??= setTimeout(flush, 80);
                },
            },
            {
                bindTask: (task) => {
                    taskId = task.id;
                    bindGenerationTask(nodeId, task);
                },
                consumeTask: (task) => {
                    clearTimeout(timer);
                    return applyGenerationTaskResult(nodeId, task);
                },
            },
        );
    } catch (error) {
        if (preview !== undefined) {
            setNodes((nodes) =>
                nodes.map((node) =>
                    node.id === nodeId && node.metadata?.taskId === taskId && node.metadata?.content === preview && node.metadata?.status !== NODE_STATUS_SUCCESS ? { ...node, metadata: { ...node.metadata, content: previousContent } } : node,
                ),
            );
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

export async function executeTextGeneration({
    nodeId,
    sourceNode,
    prompt,
    effectivePrompt,
    generationConfig,
    generationContext,
    controller,
    editingTextNode,
    projectId,
    setNodes,
    setConnections,
    startGenerationRequest,
    finishGenerationRequest,
    bindGenerationTask,
    applyGenerationTaskResult,
    registerPendingNodeIds,
    taskContext,
    skillMetadata,
    retryContext,
}: CanvasGenerationExecution) {
    const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
    const textCount = getGenerationCount(String(sourceNode?.metadata?.textCount ?? 1));
    const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : CanvasNodeType.Text];
    const textConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
    const parentPosition = sourceNode?.position || { x: 0, y: 0 };
    const generateInPlace = !isConfigNode && !editingTextNode;
    const childIds = Array.from({ length: generateInPlace ? Math.max(0, textCount - 1) : textCount }, () => nanoid());
    registerPendingNodeIds(childIds);
    if (childIds.length) {
        const childNodes: CanvasNodeData[] = childIds.map((id, index) => ({
            id,
            type: CanvasNodeType.Text,
            title: buildGenerationNodeTitle(effectivePrompt, "Generated Text"),
            position: {
                x: parentPosition.x + parentConfig.width + 96,
                y: parentPosition.y + parentConfig.height / 2 - textConfig.height / 2 + (index - (childIds.length - 1) / 2) * (textConfig.height + 36),
            },
            width: textConfig.width,
            height: textConfig.height,
            metadata: { ...canvasGenerationPromptMetadata(prompt, effectivePrompt), model: generationConfig.model, thinkingLevel: generationConfig.thinkingLevel, status: NODE_STATUS_LOADING, fontSize: 14, ...skillMetadata },
        }));
        setNodes((current) => [
            ...current.map((node) => (node.id === nodeId && isConfigNode ? { ...node, metadata: { ...node.metadata, ...canvasGenerationPromptMetadata(prompt, effectivePrompt), status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)),
            ...childNodes,
        ]);
        setConnections((current) => [...current, ...childIds.map((childId) => ({ id: nanoid(), fromNodeId: nodeId, toNodeId: childId }))]);
    }

    const textTargetIds = generateInPlace ? [nodeId, ...childIds] : childIds;
    textTargetIds.forEach((targetNodeId) => startGenerationRequest(targetNodeId, nodeId, nodeId, controller));
    await Promise.all(
        textTargetIds.map((targetNodeId) =>
            runCanvasTextGenerationTask(
                {
                    projectId,
                    nodeId: targetNodeId,
                    ...retryContext,
                    mode: "text",
                    prompt: effectivePrompt,
                    config: generationConfig,
                    referenceImages: generationContext.referenceImages,
                    referenceVideos: generationContext.referenceVideos,
                    signal: controller.signal,
                    metadata: { sourceNodeId: nodeId, ...taskContext, resolvedCharacterVersions: generationContext.resolvedCharacterVersions, ...skillMetadata },
                },
                { setNodes, bindGenerationTask, applyGenerationTaskResult },
                targetNodeId === nodeId ? sourceNode?.metadata?.content : undefined,
            ).finally(() => finishGenerationRequest(targetNodeId, controller)),
        ),
    );
    if (controller.signal.aborted) return;
    if (isConfigNode) {
        setNodes((current) =>
            current.map((node) =>
                node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined, generationErrorCode: undefined, resourceReloadAvailable: undefined, failedPromptFingerprint: undefined } } : node,
            ),
        );
    }
}
