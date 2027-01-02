import { translate } from "@/i18n";
import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { App } from "antd";
import { nanoid } from "nanoid";

import { imageMetadata, videoMetadata } from "@/lib/canvas/canvas-generation-task-sync";
import { fitImageNodeSize, fitNodeSize, preserveImageNodeSize } from "@/lib/canvas/canvas-node-size";
import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { resolvePrevisShotCameraMove } from "@/lib/canvas/previs/previs-camera-techniques";
import { findAvailableCanvasPosition, findAvailableGenerationGroupPosition } from "@/lib/canvas/canvas-generation-layout";
import type { CanvasBounds } from "@/lib/canvas/canvas-viewport";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope, isUserSessionInvalidated } from "@/lib/user-scope";
import type { PrevisTemplateId } from "@/lib/canvas/previs/previs-templates";
import type { DramaPrevisRequest } from "@/lib/canvas/drama-previs";
import { dramaCastAssetCategory, dramaSegmentPrompt } from "@/lib/canvas/drama-canvas-projection";
import { ensureDramaCanvasAssets } from "@/services/drama-canvas";
import { resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { mergePrevisOutputPreview, retainPrevisOutputNodes, upsertPrevisSceneById } from "@/lib/canvas/previs/previs-session";
import { uploadImage } from "@/services/image-storage";
import { uploadMediaFile } from "@/services/file-storage";
import { ensureCanvasNodeAsset } from "@/services/project-asset-sync";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type Position } from "@/types/canvas";
import type { PrevisCanvasExport, PrevisScene, PrevisSceneOutput } from "@/types/previs";
import type { AgentPrevisEvidence } from "@/lib/canvas/previs/previs-preview";

type UseCanvasPrevisOptions = {
    projectId: string;
    domainProjectId?: string;
    previsNodeId: string | null;
    previsScenes: PrevisScene[];
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    getCanvasCenter: () => Position;
    getCanvasPlacementBounds?: () => CanvasBounds | undefined;
    revealCanvasPlacement?: (position: Position, size: { width: number; height: number }) => void;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    setSelectedNodeIds: Dispatch<SetStateAction<Set<string>>>;
    setSelectedConnectionId: Dispatch<SetStateAction<string | null>>;
    setPrevisNodeId: Dispatch<SetStateAction<string | null>>;
    updateProject: (projectId: string, patch: { previsScenes: PrevisScene[] }) => void;
};

const NODE_STATUS_IDLE = "idle" as const;
const PREVIS_NODE_SIZE = { width: 520, height: 340 } as const;
const PREVIS_LEGACY_NODE_SIZE = { width: 760, height: 500 } as const;

function shouldUpgradePrevisNodeSize(node: CanvasNodeData) {
    // 只迁移世界引擎曾经写入的默认尺寸；用户后续手动调整过的节点保持原样。
    const isLegacyDefault = node.width === PREVIS_LEGACY_NODE_SIZE.width && node.height === PREVIS_LEGACY_NODE_SIZE.height;
    const isEarlyCompactDefault = node.width <= 720 && node.height <= 320;
    return isLegacyDefault || isEarlyCompactDefault;
}

/**
 * 项目真实内存权威在 useCanvasStore.getState().projects；
 * 闭包里的 previsScenes 只作为 store 尚未就绪时的兜底。
 */
function currentPrevisScenes(projectId: string, fallback: PrevisScene[]) {
    const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
    return project?.previsScenes ?? fallback;
}
export function useCanvasPrevis({
    projectId,
    domainProjectId,
    previsNodeId,
    previsScenes,
    nodesRef,
    connectionsRef,
    getCanvasCenter,
    getCanvasPlacementBounds,
    revealCanvasPlacement,
    setNodes,
    setConnections,
    setSelectedNodeIds,
    setSelectedConnectionId,
    setPrevisNodeId,
    updateProject,
}: UseCanvasPrevisOptions) {
    const { message } = App.useApp();
    const projectIdRef = useRef<string | null>(projectId);
    projectIdRef.current = projectId;

    useEffect(() => {
        projectIdRef.current = projectId;
        return () => {
            if (projectIdRef.current === projectId) projectIdRef.current = null;
        };
    }, [projectId]);

    const openRequest = useRef(0);
    const withPrevisTools = useCallback(
        (apply: (templates: typeof import("@/lib/canvas/previs/previs-templates"), world: typeof import("@/lib/canvas/previs/previs-world")) => void) => {
            const session = captureUserSession(true);
            const isCurrent = () => projectIdRef.current === projectId && !session.signal.aborted && !isUserSessionInvalidated();
            void Promise.all([import("@/lib/canvas/previs/previs-templates"), import("@/lib/canvas/previs/previs-world")]).then(
                ([templates, world]) => {
                    if (isCurrent()) apply(templates, world);
                },
                (error: unknown) => {
                    if (isCurrent()) message.error(error instanceof Error ? error.message : "预演资源加载失败，请重试");
                },
            );
        },
        [message, projectId],
    );

    const insertPrevisScene = useCallback(
        (build: (title: string) => PrevisScene, target: Position, placeAutomatically: boolean, openNow: boolean) => {
            const shots = nodesRef.current.filter((node) => node.metadata?.workflowKind === "shot");
            const shotIndex = Math.max(0, ...shots.map((node) => node.metadata?.shotIndex || 0)) + 1;
            const scene = build(translate("canvasPage.previs.shot", { index: shotIndex }));
            const shot = scene.shots.find((item) => item.id === scene.activeShotId) ?? scene.shots[0];
            if (!shot) return;
            const node = createCanvasNode(CanvasNodeType.Video, target, {
                workflowKind: "shot",
                workflowTitle: scene.title,
                shotIndex,
                generationMode: "video",
                videoEditOperation: "text_to_video",
                status: NODE_STATUS_IDLE,
                composerContent: "",
                previsSceneId: scene.id,
                previsShotId: shot.id,
            });
            node.title = scene.title;
            node.width = PREVIS_NODE_SIZE.width;
            node.height = PREVIS_NODE_SIZE.height;
            if (placeAutomatically) {
                const preferred = { x: target.x - node.width / 2, y: target.y - node.height / 2 };
                node.position = findAvailableCanvasPosition(nodesRef.current, preferred, node, getCanvasPlacementBounds?.());
                revealCanvasPlacement?.(node.position, node);
            }
            const nextNodes = [...nodesRef.current, node];
            nodesRef.current = nextNodes;
            setNodes(nextNodes);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
            updateProject(projectId, { previsScenes: upsertPrevisSceneById(currentPrevisScenes(projectId, previsScenes), scene) });
            if (openNow) setPrevisNodeId(node.id);
            message.success(translate("canvasPage.previs.created"));
        },
        [previsScenes, getCanvasPlacementBounds, revealCanvasPlacement, message, nodesRef, projectId, setNodes, setPrevisNodeId, setSelectedConnectionId, setSelectedNodeIds, updateProject],
    );

    const createPrevisShot = useCallback(
        (templateId: PrevisTemplateId, position?: Position) => {
            const target = position || getCanvasCenter();
            withPrevisTools(({ createPrevisSceneFromTemplate }, { PREVIS_DEFAULT_WORLD }) => {
                insertPrevisScene(
                    (title) => {
                        const scene = createPrevisSceneFromTemplate(templateId, title);
                        return { ...scene, world: { ...PREVIS_DEFAULT_WORLD }, shots: [{ ...scene.shots[0], name: title }] };
                    },
                    target,
                    !position,
                    false,
                );
            });
        },
        [withPrevisTools, getCanvasCenter, insertPrevisScene],
    );

    const createPrevisContinuation = useCallback(
        (sourceSceneId: string, scene: PrevisScene) => {
            if (projectIdRef.current !== projectId || isUserSessionInvalidated()) throw new Error(translate("canvasPage.previs.projectSwitched"));
            const source = nodesRef.current.find((item) => item.id === previsNodeId);
            if (!source || source.metadata?.previsSceneId !== sourceSceneId || scene.id === sourceSceneId) throw new Error(translate("canvasPage.previs.shotMissing"));
            ++openRequest.current;
            insertPrevisScene(() => scene, getCanvasCenter(), true, true);
        },
        [projectId, previsNodeId, nodesRef, insertPrevisScene, getCanvasCenter],
    );

    const openPrevisWorkbench = useCallback(
        (nodeId: string) => {
            const request = ++openRequest.current;
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node || node.metadata?.workflowKind !== "shot") return;
            if (shouldUpgradePrevisNodeSize(node)) {
                const upgradedNodes = nodesRef.current.map((item) => (item.id === nodeId ? { ...item, width: PREVIS_NODE_SIZE.width, height: PREVIS_NODE_SIZE.height } : item));
                nodesRef.current = upgradedNodes;
                setNodes(upgradedNodes);
            }
            const scene = currentPrevisScenes(projectId, previsScenes).find((item) => item.id === node.metadata?.previsSceneId);
            if (!scene) {
                // 只修复仍然缺失场景的原节点；下载期间可能已经切换镜头、删除节点或收到同步结果。
                withPrevisTools(({ createPrevisSceneFromTemplate }) => {
                    if (request !== openRequest.current) return;
                    const latest = nodesRef.current.find((item) => item.id === nodeId);
                    if (latest?.metadata?.workflowKind !== "shot" || latest.metadata.previsSceneId !== node.metadata?.previsSceneId) return;
                    const scenes = currentPrevisScenes(projectId, previsScenes);
                    if (!scenes.some((item) => item.id === latest.metadata?.previsSceneId)) {
                        const created = createPrevisSceneFromTemplate("empty", latest.metadata.workflowTitle || latest.title || translate("canvasPage.previs.defaultScene"));
                        const shot = created.shots[0];
                        const repaired = { ...created, shots: [{ ...shot, name: latest.metadata.workflowTitle || latest.title || shot.name, prompt: latest.metadata.workflowDescription || "" }] };
                        setNodes((current) => current.map((item) => (item.id === nodeId ? { ...item, metadata: { ...item.metadata, previsSceneId: repaired.id, previsShotId: shot.id } } : item)));
                        updateProject(projectId, { previsScenes: upsertPrevisSceneById(scenes, repaired) });
                    }
                    setPrevisNodeId(nodeId);
                });
                return;
            }
            setPrevisNodeId(nodeId);
        },
        [withPrevisTools, previsScenes, nodesRef, projectId, setPrevisNodeId, setNodes, updateProject],
    );

    /** 每次保存都基于 store 中最新 previsScenes upsert，避免旧闭包数组覆盖并发保存。 */
    const savePrevisScene = useCallback(
        (scene: PrevisScene) => {
            updateProject(projectId, { previsScenes: upsertPrevisSceneById(currentPrevisScenes(projectId, previsScenes), scene) });
        },
        [previsScenes, projectId, updateProject],
    );

    // 工作台还会在后续编辑、撤销和关闭时镜像此前的草稿，输出引用以画布为准。
    const savePrevisDraft = useCallback(
        (draft: PrevisScene) => {
            const saved = currentPrevisScenes(projectId, previsScenes).find((scene) => scene.id === draft.id);
            savePrevisScene(retainPrevisOutputNodes(draft, saved));
        },
        [previsScenes, projectId, savePrevisScene],
    );

    const applyPrevisOutput = useCallback(
        async (output: PrevisSceneOutput, beforeAgentWrite?: () => Promise<void>, candidateKey?: string): Promise<AgentPrevisEvidence | void> => {
            const session = captureUserSession();
            if (beforeAgentWrite && (!candidateKey || !/^[a-f0-9]{32}$/.test(candidateKey))) throw new Error("预演请求缺少有效的候选标识");
            if (!beforeAgentWrite && candidateKey) throw new Error("预演请求缺少回写授权");
            const agentImageId = candidateKey ? `image-previs-${candidateKey}` : undefined;
            const agentVideoId = candidateKey ? `video-previs-${candidateKey}` : undefined;
            if (beforeAgentWrite && nodesRef.current.some((item) => item.id === agentImageId || item.id === agentVideoId)) throw new Error("已存在同一请求的预演候选，未重复上传");
            const signal = output.signal ? AbortSignal.any([session.signal, output.signal]) : session.signal;
            const outputProjectId = projectId;
            if (projectIdRef.current !== outputProjectId) throw new Error(translate("canvasPage.previs.projectSwitched"));
            const sourceNodeAtStart = nodesRef.current.find((item) => item.id === previsNodeId);
            if (!sourceNodeAtStart || sourceNodeAtStart.metadata?.previsSceneId !== output.scene.id) throw new Error(translate("canvasPage.previs.shotMissing"));
            const sourceNodeId = sourceNodeAtStart.id;
            const readSource = () => {
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                const outputProject = useCanvasStore.getState().projects.find((item) => item.id === outputProjectId);
                const sourceNode = nodesRef.current.find((item) => item.id === sourceNodeId);
                const latestScene = outputProject?.previsScenes.find((item) => item.id === output.scene.id);
                const shot = latestScene?.shots.find((item) => item.id === output.shot.id);
                if (projectIdRef.current !== outputProjectId || !sourceNode || sourceNode.metadata?.previsSceneId !== output.scene.id || !latestScene || !shot) throw new Error(translate("canvasPage.previs.changedDuringOutput"));
                return { sourceNode, latestScene, shot };
            };

            readSource();
            const videoBlob = output.beautyVideo ?? output.clayVideo ?? output.depthVideo;
            if (!videoBlob?.size) throw new Error("预演视频为空，请重新录制");
            const prefix = output.beautyVideo ? "previs-beauty" : output.clayVideo ? "previs-clay" : "previs-depth";
            const [image, video, depthImage] = await Promise.all([uploadImage(output.beauty), uploadMediaFile(videoBlob, prefix, undefined, { signal }), output.depth ? uploadImage(output.depth) : null]);
            const { sourceNode: source, shot, latestScene: scene } = readSource();
            const meta = source.metadata!;
            const byId = new Map(nodesRef.current.map((node) => [node.id, node]));
            // 白膜和深度也会截取构图。沿用它们自己的预览，绝不单独改写成对的普通静帧。
            const pairedImages = new Set(scene.shots.map((item) => item.composition?.imageNodeId));
            const controlPreview = [meta.previsClayVideoNodeId, meta.previsDepthVideoNodeId].map((id) => id && byId.get(id)?.metadata?.previsPreviewNodeId).find((id) => id && !pairedImages.has(id));
            const previousPreview = shot.previewNodeId ?? (meta.previsShotId === shot.id ? meta.previsPreviewNodeId : undefined);
            const unpairedPreview = previousPreview && !pairedImages.has(previousPreview) ? previousPreview : undefined;
            const ordinaryPreview = shot.composition?.imageNodeId ?? (unpairedPreview !== controlPreview ? unpairedPreview : undefined);
            // Assistant renders are candidates. Never reuse the IDs of the
            // user's composition, its control passes, or their references.
            const previewId = agentImageId || (output.beautyVideo ? ordinaryPreview : (controlPreview ?? unpairedPreview)) || `image-previs-${nanoid()}`;
            const previousVideoId = output.beautyVideo ? shot.composition?.videoNodeId : output.clayVideo ? meta.previsClayVideoNodeId : meta.previsDepthVideoNodeId;
            const recordedId = agentVideoId || previousVideoId || `video-${prefix}-${nanoid()}`;
            const depthId = depthImage ? meta.previsDepthNodeId || `image-previs-depth-${nanoid()}` : meta.previsDepthNodeId;
            const title = output.shot.name === source.title ? source.title : `${source.title} · ${output.shot.name}`;
            const previewSize = fitImageNodeSize(image.width, image.height);
            const preview: CanvasNodeData = {
                id: previewId,
                type: CanvasNodeType.Image,
                title: translate("canvasPage.previs.compositionTitle", { title }),
                position: { x: source.position.x - previewSize.width - 36, y: source.position.y },
                ...previewSize,
                metadata: { ...imageMetadata(image), prompt: output.prompt, workflowKind: "reference_set", assetTags: ["世界引擎构图", `镜头:${title}`] },
            };
            const recording: CanvasNodeData = {
                id: recordedId,
                type: CanvasNodeType.Video,
                title: output.beautyVideo ? `${preview.title} · ${translate("canvasPage.common.video")}` : translate(output.clayVideo ? "canvasPage.previs.clayVideoTitle" : "canvasPage.previs.depthVideoTitle", { title }),
                position: { x: source.position.x + (output.depthVideo ? source.width + 48 : 0), y: source.position.y + source.height + 48 },
                ...previsVideoNodeSize(video, image),
                metadata: {
                    ...videoMetadata(video),
                    durationMs: video.durationMs ?? Math.round(output.shot.duration * 1000),
                    previsPreviewNodeId: previewId,
                    prompt: output.prompt,
                    workflowKind: "reference_video",
                    assetTags: [output.beautyVideo ? "世界引擎预演" : output.clayVideo ? "世界引擎白膜" : "世界引擎深度", `镜头:${title}`],
                },
            };
            const mediaNodes = [preview, recording];
            if (beforeAgentWrite) {
                if (depthImage || output.depthVideo) throw new Error("助手预演不支持此输出通道");
                for (const node of mediaNodes) {
                    node.metadata = { ...node.metadata, previsShotId: shot.id };
                    node.title = `${node.title} · 候选`;
                }
            }
            if (depthImage && depthId) {
                const size = fitImageNodeSize(depthImage.width, depthImage.height);
                mediaNodes.push({
                    id: depthId,
                    type: CanvasNodeType.Image,
                    title: translate("canvasPage.previs.depthMapTitle", { title }),
                    position: { x: source.position.x - size.width - 36, y: source.position.y + previewSize.height + 36 },
                    ...size,
                    metadata: { ...imageMetadata(depthImage), prompt: output.prompt, workflowKind: "reference_set", assetTags: ["世界引擎深度", `镜头:${title}`] },
                });
            }

            // 先登记全部素材，任一失败都保留画布上的原有配对。登记期间不持有待提交的整张画布。
            let syncPending = image.pendingRemoteUpload || video.pendingRemoteUpload || depthImage?.pendingRemoteUpload;
            for (const node of mediaNodes) {
                const result = await ensureCanvasNodeAsset({ canvasId: projectId, domainProjectId, node, source: "canvas-manual", signal });
                readSource();
                node.metadata = { ...node.metadata, assetId: result.assetId, producedModel: undefined, producedModelCandidate: undefined, taskId: undefined };
                syncPending ||= result.syncPending;
            }

            if (beforeAgentWrite) {
                const imageResourceId = resourceIdFromStorageKey(image.storageKey);
                const videoResourceId = resourceIdFromStorageKey(video.storageKey);
                if (syncPending || !imageResourceId || !videoResourceId) throw new Error("预演图或视频尚未同步到云端，未回写画布");
                await beforeAgentWrite();
                readSource();
                const nextNodes = [...nodesRef.current];
                for (const node of mediaNodes) {
                    if (nextNodes.some((entry) => entry.id === node.id)) throw new Error("候选节点标识冲突，未回写画布");
                    node.position = findAvailableGenerationGroupPosition(nextNodes, node.position, node);
                    nextNodes.push(node);
                }
                const nextConnections = [...connectionsRef.current, { id: nanoid(), fromNodeId: previewId, toNodeId: recordedId }];
                setNodes(nextNodes);
                setConnections(nextConnections);
                return { sourceNodeId, imageNodeId: previewId, videoNodeId: recordedId, imageResourceId, videoResourceId };
            }
            const { sourceNode, latestScene, shot: currentShot } = readSource();
            if (currentShot.composition?.imageNodeId !== shot.composition?.imageNodeId || currentShot.composition?.videoNodeId !== shot.composition?.videoNodeId) throw new Error(translate("canvasPage.previs.changedDuringOutput"));
            const mergedScene = mergePrevisOutputPreview(latestScene, { sceneId: output.scene.id, shotId: shot.id, previewNodeId: previewId, videoNodeId: output.beautyVideo ? recordedId : undefined });
            if (!mergedScene) throw new Error(translate("canvasPage.previs.shotChangedDuringOutput"));

            const nextNodes = [...nodesRef.current];
            for (const node of mediaNodes) {
                const index = nextNodes.findIndex((item) => item.id === node.id);
                const existing = nextNodes[index];
                const prior = byId.get(node.id);
                if (Boolean(existing) !== Boolean(prior) || (existing && (existing.type !== node.type || existing.metadata?.storageKey !== prior?.metadata?.storageKey || existing.id === sourceNodeId)))
                    throw new Error(translate("canvasPage.previs.changedDuringOutput"));
                if (existing) {
                    nextNodes[index] = {
                        ...existing,
                        ...node,
                        title: existing.metadata?.manualTitle ? existing.title : node.title,
                        position: existing.position,
                        ...preserveImageNodeSize(existing, node),
                        metadata: { ...existing.metadata, ...node.metadata },
                    };
                } else {
                    if (node.type === CanvasNodeType.Video && output.beautyVideo) {
                        const anchor = nextNodes.find((item) => item.id === previewId)!;
                        node.position = { x: anchor.position.x, y: anchor.position.y + anchor.height + 48 };
                    }
                    node.position = findAvailableGenerationGroupPosition(nextNodes, node.position, node);
                    nextNodes.push(node);
                }
            }

            // 只有当前构图连到镜头。普通录像与它的静帧连线，不把录像额外提交给视频生成模型。
            const previousId = sourceNode.metadata?.previsPreviewNodeId;
            const nextConnections = connectionsRef.current.filter((edge) => !(previousId && previousId !== previewId && edge.fromNodeId === previousId && edge.toNodeId === sourceNodeId));
            const connect = (fromNodeId: string, toNodeId: string) => {
                if (!nextConnections.some((edge) => edge.fromNodeId === fromNodeId && edge.toNodeId === toNodeId)) nextConnections.push({ id: nanoid(), fromNodeId, toNodeId });
            };
            connect(previewId, sourceNodeId);
            if (output.beautyVideo) connect(previewId, recordedId);
            if (output.clayVideo) connect(recordedId, sourceNodeId);
            const clayVideoId = output.clayVideo ? recordedId : sourceNode.metadata?.previsClayVideoNodeId;
            const depthVideoId = output.depthVideo ? recordedId : sourceNode.metadata?.previsDepthVideoNodeId;
            // 深度/法线节点只作为控制素材保存，不作为普通参考进入生成。
            const retiredReferenceIds = new Set([previousId, sourceNode.metadata?.previsNormalNodeId, depthId, depthVideoId]);
            const referenceAssetNodeIds = Array.from(new Set([...(sourceNode.metadata?.referenceAssetNodeIds || []).filter((id) => !retiredReferenceIds.has(id)), previewId, ...(clayVideoId ? [clayVideoId] : [])]));
            const previsMetadata: Partial<CanvasNodeMetadata> = {
                previsSceneId: output.scene.id,
                previsShotId: output.shot.id,
                previsPreviewNodeId: previewId,
                previsDepthNodeId: depthId,
                previsDepthVideoNodeId: depthVideoId,
                previsNormalNodeId: undefined,
                previsClayVideoNodeId: clayVideoId,
                composerContent: output.prompt,
                prompt: output.prompt,
                videoCameraMoveId: resolvePrevisShotCameraMove(output.scene, output.shot),
                videoCameraMovePrompt: output.prompt,
                referenceAssetNodeIds,
            };
            nextNodes[nextNodes.indexOf(sourceNode)] = { ...sourceNode, metadata: { ...sourceNode.metadata, ...previsMetadata } };
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            savePrevisScene(mergedScene);
            if (syncPending) message.warning("预演素材已保存在本机，云端同步待完成");
        },
        [connectionsRef, previsNodeId, domainProjectId, message, nodesRef, projectId, savePrevisScene, setConnections, setNodes],
    );

    const addPrevisToCanvas = useCallback(
        async (output: PrevisCanvasExport) => {
            const scope = getActiveUserScope();
            const sourceNodeId = previsNodeId;
            const validateSource = () => {
                if (projectIdRef.current !== projectId || getActiveUserScope() !== scope) throw new Error(translate("canvasPage.previs.projectSwitched"));
                const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
                const source = nodesRef.current.find((item) => item.id === sourceNodeId);
                const currentScene = project?.previsScenes.find((item) => item.id === output.sceneId);
                if (!source || source.metadata?.previsSceneId !== output.sceneId || !currentScene?.shots.some((shot) => shot.id === output.shotId)) throw new Error(translate("canvasPage.previs.shotMissing"));
                return source;
            };
            validateSource();
            const added: CanvasNodeData[] = [];
            const links: CanvasConnection[] = [];
            if (output.kind === "prompt") {
                if (!output.prompt.trim()) throw new Error("当前镜头没有可加入画布的提示词");
                const text = createCanvasNode(CanvasNodeType.Text, { x: 0, y: 0 }, { content: output.prompt, status: "success" });
                text.title = `${output.title} · 提示词`;
                added.push(text);
            } else {
                const image = await uploadImage(output.image);
                validateSource();
                const picture = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { ...imageMetadata(image), prompt: output.prompt, assetTags: ["预演台截图"] });
                picture.title = `${output.title} · ${output.timecode}`;
                Object.assign(picture, fitImageNodeSize(image.width, image.height));
                const asset = await ensureCanvasNodeAsset({ canvasId: projectId, domainProjectId, node: picture, source: "canvas-manual" });
                validateSource();
                picture.metadata = { ...picture.metadata, assetId: asset.assetId };
                added.push(picture);
                let end: CanvasNodeData | undefined;
                if (output.endImage && output.renderMode === "beauty") {
                    const endImage = await uploadImage(output.endImage);
                    validateSource();
                    end = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { ...imageMetadata(endImage), assetTags: ["预演台截图"] });
                    end.title = output.title + " · 尾帧";
                    Object.assign(end, fitImageNodeSize(endImage.width, endImage.height));
                    const lastAsset = await ensureCanvasNodeAsset({ canvasId: projectId, domainProjectId, node: end, source: "canvas-manual" });
                    validateSource();
                    end.metadata = { ...end.metadata, assetId: lastAsset.assetId };
                    added.push(end);
                    if (lastAsset.syncPending) message.warning("尾帧已保存到本机，云端同步待完成");
                }
                // 深度、法线和骨架截图仅作为控制素材，避免误当普通首帧提交。
                if (output.renderMode === "beauty" || output.renderMode === "clay") {
                    const video = createCanvasNode(
                        CanvasNodeType.Video,
                        { x: 0, y: 0 },
                        {
                            generationMode: "video",
                            videoEditOperation: "image_to_video",
                            videoStartFrameNodeId: picture.id,
                            ...(end ? { videoEndFrameNodeId: end.id, videoReferenceMode: "frames" as const } : {}),
                            referenceAssetNodeIds: end ? [picture.id, end.id] : [picture.id],
                            prompt: output.prompt,
                            composerContent: output.prompt,
                            seconds: String(output.duration),
                            status: NODE_STATUS_IDLE,
                        },
                    );
                    video.title = `${output.title} · 图生视频`;
                    added.push(video);
                    links.push({ id: nanoid(), fromNodeId: picture.id, toNodeId: video.id });
                    if (end) links.push({ id: nanoid(), fromNodeId: end.id, toNodeId: video.id });
                }
                if (asset.syncPending) message.warning("截图已保存到本机素材库，云端同步待完成");
            }
            // 所有异步操作结束后再读取节点与连线，保留上传期间的新增、移动和删除。
            const source = validateSource();
            const position = findAvailableGenerationGroupPosition(
                nodesRef.current,
                { x: source.position.x + source.width + 48, y: source.position.y },
                {
                    width: added.reduce((sum, node) => sum + node.width, 0) + (added.length - 1) * 48,
                    height: Math.max(...added.map((node) => node.height)),
                },
            );
            let x = position.x;
            for (const node of added) {
                node.position = { x, y: position.y };
                x += node.width + 48;
            }
            nodesRef.current = [...nodesRef.current, ...added];
            connectionsRef.current = [...connectionsRef.current, ...links];
            setNodes(nodesRef.current);
            setConnections(connectionsRef.current);
            setSelectedNodeIds(new Set(added.map((node) => node.id)));
            setSelectedConnectionId(null);
        },
        [connectionsRef, domainProjectId, message, nodesRef, previsNodeId, projectId, setConnections, setNodes, setSelectedConnectionId, setSelectedNodeIds],
    );

    const prepareDramaPrevis = useCallback(
        async (request: DramaPrevisRequest, choose: () => Promise<"keep" | "sync" | "new" | "cancel">) => {
            const scope = getActiveUserScope();
            const { buildDramaPrevisScene, findDramaPrevisDraft, syncDramaPrevisScene } = await import("@/lib/canvas/drama-previs");
            if (projectIdRef.current !== projectId || getActiveUserScope() !== scope) throw new Error("画布或账号已切换，请重新打开剧情段");
            const source = nodesRef.current.find((node) => node.id === request.sourceNodeId);
            const ref = source?.metadata?.dramaRef;
            if (!source || ref?.kind !== "segment" || ref.projectId !== request.episode.projectId || ref.id !== request.segment.id) throw new Error("剧情段来源已变化，请重新投送");
            const scenes = currentPrevisScenes(projectId, previsScenes);
            const existing = findDramaPrevisDraft(nodesRef.current, scenes, request.episode.projectId, request.segment.id);
            const fresh = buildDramaPrevisScene(request);
            const choice = existing ? (existing.scene.dramaSource?.signature === fresh.dramaSource?.signature ? "keep" : await choose()) : "new";
            if (choice === "cancel") return;
            if (projectIdRef.current !== projectId || getActiveUserScope() !== scope) throw new Error("画布或账号已切换，请重新打开剧情段");
            if (choice === "keep") return existing?.node.id;
            const prompt = dramaSegmentPrompt(request.segment);
            const referenceInputs = request.segment.request.references.flatMap((reference) => (reference.sent && reference.resourceId ? [{ ...reference, resourceId: reference.resourceId, firstFrame: false }] : []));
            if (request.segment.request.firstFrameResourceId) {
                const firstFrame = !request.segment.request.tailFrameAsReference;
                referenceInputs.push({ resourceId: request.segment.request.firstFrameResourceId, castId: "", kind: "image", label: firstFrame ? "首帧" : "开场参考", name: `第 ${request.segment.index} 段尾帧`, sent: true, firstFrame });
            }
            const imageFor = (resourceId: string) => nodesRef.current.find((item) => item.type === CanvasNodeType.Image && item.metadata?.storageKey === `resource:${resourceId}`);
            const missing = referenceInputs.filter((reference) => !imageFor(reference.resourceId));
            const assetIds = missing.length
                ? await ensureDramaCanvasAssets(
                      request.episode.projectId,
                      missing.map((reference) => ({ resourceId: reference.resourceId, title: `${reference.label} · ${reference.name}`, category: reference.kind === "image" ? "material" : dramaCastAssetCategory(reference.kind) })),
                  )
                : new Map<string, string>();
            const currentSource = nodesRef.current.find((item) => item.id === source.id)?.metadata?.dramaRef;
            if (projectIdRef.current !== projectId || getActiveUserScope() !== scope || currentSource?.projectId !== ref.projectId || currentSource?.kind !== "segment" || currentSource.id !== ref.id) throw new Error("画布或剧情段已变化，请重新打开");
            if (missing.some((reference) => !assetIds.has(reference.resourceId))) throw new Error("部分参考图已不可用，请在制作台检查后重试");
            const latestScenes = currentPrevisScenes(projectId, previsScenes);
            const raced = findDramaPrevisDraft(nodesRef.current, latestScenes, request.episode.projectId, request.segment.id);
            if (raced?.node.id !== existing?.node.id) throw new Error("预演草稿已变化，请重新打开");
            const draft = choice === "sync" ? raced : undefined;
            const scene = draft ? syncDramaPrevisScene(draft.scene, fresh) : fresh;
            const pendingImages: CanvasNodeData[] = [];
            const references = referenceInputs.map((reference) => {
                const existingImage = imageFor(reference.resourceId) || pendingImages.find((item) => item.metadata?.storageKey === `resource:${reference.resourceId}`);
                if (existingImage) return existingImage;
                const image = createCanvasNode(CanvasNodeType.Image, findAvailableGenerationGroupPosition([...nodesRef.current, ...pendingImages], getCanvasCenter(), { width: 240, height: 160 }), {
                    content: resourceFileUrl(reference.resourceId),
                    storageKey: `resource:${reference.resourceId}`,
                    assetId: assetIds.get(reference.resourceId),
                    status: "success",
                    ...(reference.castId ? { dramaRef: { projectId: request.episode.projectId, kind: "cast", id: reference.castId, baseResourceId: reference.resourceId } as const } : {}),
                });
                image.title = `${reference.label} · ${reference.name}`;
                image.width = 240;
                image.height = 160;
                pendingImages.push(image);
                return image;
            });
            const firstFrameIndex = referenceInputs.findIndex((reference) => reference.firstFrame);
            const firstFrameNodeId = firstFrameIndex >= 0 ? references[firstFrameIndex].id : undefined;
            const previous = draft?.node.metadata;
            const oldRefs = new Set(draft?.scene.dramaSource?.referenceNodeIds ?? [...(previous?.referenceAssetNodeIds || []), previous?.videoStartFrameNodeId]);
            const manual = previous?.referenceAssetNodeIds?.filter((id) => !oldRefs.has(id)) ?? [];
            const refIds = new Set(references.map((item) => item.id));
            if (scene.dramaSource) scene.dramaSource.referenceNodeIds = [...refIds];
            const metadata: CanvasNodeMetadata = {
                ...previous,
                workflowKind: "shot",
                workflowTitle: scene.title,
                workflowDescription: prompt,
                generationMode: "video",
                videoEditOperation: request.segment.request.operation || undefined,
                videoStartFrameNodeId: firstFrameNodeId,
                referenceAssetNodeIds: [...new Set([...references.filter((_, index) => !referenceInputs[index].firstFrame).map((item) => item.id), ...manual])],
                status: previous?.status ?? NODE_STATUS_IDLE,
                composerContent: prompt,
                prompt,
                seconds: String(scene.shots.reduce((total, shot) => total + shot.duration, 0)),
                dramaRef: { ...ref, episodeId: request.episode.id, segmentIndex: request.segment.index, baseResourceId: previous?.dramaRef ? previous.dramaRef.baseResourceId : request.segment.videoResourceId },
                previsSceneId: scene.id,
                previsShotId: scene.activeShotId,
            };
            const node = draft ? { ...draft.node, metadata } : createCanvasNode(CanvasNodeType.Video, findAvailableGenerationGroupPosition([...nodesRef.current, ...pendingImages], getCanvasCenter(), PREVIS_NODE_SIZE), metadata);
            node.title = `${scene.title} · 预演`;
            if (!draft) Object.assign(node, PREVIS_NODE_SIZE);
            const nextNodes = draft ? [...nodesRef.current.map((item) => (item.id === node.id ? node : item)), ...pendingImages] : [...nodesRef.current, ...pendingImages, node];
            const nextConnections = connectionsRef.current.filter((link) => link.toNodeId !== node.id || !oldRefs.has(link.fromNodeId) || refIds.has(link.fromNodeId));
            for (const referenceId of refIds) {
                if (!nextConnections.some((link) => link.fromNodeId === referenceId && link.toNodeId === node.id)) nextConnections.push({ id: nanoid(), fromNodeId: referenceId, toNodeId: node.id });
            }
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            updateProject(projectId, { previsScenes: upsertPrevisSceneById(latestScenes, scene) });
            message.info(draft ? "已同步镜头脚本与参考图，保留原有布景和机位" : "已带入本段镜头脚本与参考图，请安排站位与机位");
            return node.id;
        },
        [connectionsRef, getCanvasCenter, message, nodesRef, previsScenes, projectId, setConnections, setNodes, updateProject],
    );

    return { addPrevisToCanvas, applyPrevisOutput, createPrevisContinuation, createPrevisShot, openPrevisWorkbench, prepareDramaPrevis, savePrevisScene: savePrevisDraft };
}

/**
 * 预演视频节点按录制画幅取尺寸（9:16 是竖框，不再固定 360×220 横框）。
 * 读不到视频宽高时用同一镜头的构图截图比例；用户手动调过尺寸的节点保持不变（preserveImageNodeSize）。
 */
function previsVideoNodeSize(video: { width?: number; height?: number }, fallback: { width: number; height: number }) {
    const valid = (value?: number) => typeof value === "number" && Number.isFinite(value) && value > 0;
    return valid(video.width) && valid(video.height) ? fitNodeSize(video.width!, video.height!) : fitNodeSize(fallback.width, fallback.height);
}
