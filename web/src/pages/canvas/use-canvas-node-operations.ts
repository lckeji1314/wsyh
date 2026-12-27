import { translate } from "@/i18n";
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { App } from "antd";
import copyToClipboard from "copy-to-clipboard";
import { nanoid } from "nanoid";

import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { findAvailableCanvasPosition, NODE_CLEARANCE } from "@/lib/canvas/canvas-generation-layout";
import type { CanvasBounds } from "@/lib/canvas/canvas-viewport";
import {
    FOLDER_COLLAPSED_HEIGHT,
    FOLDER_COLLAPSED_WIDTH,
    FRAME_HEADER_HEIGHT,
    applyFrameDrop,
    canDissolveFrame,
    findFrameDropTarget,
    getFrameChildIds,
    getFrameChildren,
    isCopyDropFrame,
    isFrameNode,
    isOrdinaryCanvasFrame,
} from "@/lib/canvas/canvas-frame";
import { alignCanvasNodes, nextCanvasVersionLabel, spreadCanvasNodes, type CanvasAlignmentMode } from "@/lib/canvas/canvas-layout";
import { arrangeCanvasGraphWithChildren, arrangeCanvasNodes, type CanvasArrangeMode, type ArrangementGraphRect } from "@/lib/canvas/canvas-node-arrangement";
import { applyCanvasConnectionPromptSync } from "@/lib/canvas/canvas-resource-references";
import { createCanvasNode, isHiddenBatchChild, removeCanvasNodes } from "@/lib/canvas/canvas-project-domain";
import { canvasCopySources, cloneCopiedPrevisScenes, createCanvasNodeCopies, isolateCopiedNodeMetadata, nextCopiedNodeTitle } from "@/lib/canvas/canvas-node-copy";
import { selectedNodesWorldBounds } from "@/lib/canvas/canvas-selection";
import { resolveCanvasPasteOffset } from "@/lib/canvas/canvas-paste-placement";
import { resolveCanvasPasteFeedback } from "@/lib/canvas/canvas-paste-feedback";
import { pulseCanvasNodes } from "@/lib/canvas/canvas-node-pulse";
import {
    CANVAS_NODES_CLIPBOARD_CUSTOM_TYPE,
    CANVAS_NODES_CLIPBOARD_PREFIX,
    CANVAS_NODES_JSON_CLIPBOARD_PREFIX,
    canvasNodesClipboardHtml,
    canvasNodesClipboardMarker,
    canvasNodesClipboardPlainText,
    extractCanvasNodesMarker,
} from "@/lib/canvas/canvas-node-clipboard";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { createCanvasImageEditCopy } from "@/lib/canvas/canvas-image-edit-copy";
import { copyImageLayerSources } from "@/lib/canvas/canvas-image-layers";
import { adoptMediaVersion, createNodeFromMediaVersion, mediaVersionAdoptBlock, removeMediaVersion } from "@/lib/canvas/canvas-media-versions";
import { canvasEditLeases } from "@/services/canvas-edit-leases";
import { CanvasNodeType, type CanvasConnection, type CanvasFolderStyle, type CanvasFolderTheme, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId, type ContextMenuState, type Position } from "@/types/canvas";
import { cloneCanvasDrawing } from "@/lib/canvas/canvas-drawing-storage";
import { isDrawingEngineAvailable, type CanvasDrawingEngine } from "@/lib/canvas/canvas-drawing-engine";
import { useUserStore } from "@/stores/use-user-store";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { workflowProviderPluginEnabled } from "@/lib/plugins/builtin/workflows";
import { usePluginStore } from "@/stores/use-plugin-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { getActiveUserScope, scopedStorageKey } from "@/lib/user-scope";
import type { PrevisScene } from "@/types/previs";

type CanvasClipboard = {
    scope: string;
    marker: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    previsScenes: PrevisScene[];
};

function currentPrevisScenes(projectId: string) {
    const store = useCanvasStore.getState();
    const project = store.projects.find((item) => item.id === projectId) ?? store.getDraftProject(projectId);
    return project?.previsScenes ?? [];
}

function copyBounds(sources: CanvasNodeData[]) {
    const first = sources[0];
    return selectedNodesWorldBounds(sources) || { left: first.position.x, top: first.position.y, width: first.width, height: first.height };
}

const CANVAS_NODES_CLIPBOARD_STORAGE_KEY = "open-ai-canvas:nodes-clipboard";

type UseCanvasNodeOperationsOptions = {
    projectId: string;
    updateProject: (projectId: string, patch: { previsScenes: PrevisScene[] }) => void;
    defaultDrawingEngine: CanvasDrawingEngine;
    reconcileNodeHistory: (id: string, resolve: (node: CanvasNodeData) => CanvasNodeData) => void;
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    selectedNodeIdsRef: { current: Set<string> };
    getCanvasCenter: () => Position;
    getCanvasPlacementBounds?: () => CanvasBounds | undefined;
    revealCanvasPlacement?: (position: Position, size: { width: number; height: number }) => void;
    /** 鼠标在画布上的当前位置（画布坐标）；不在画布上时返回 null，粘贴回退到画布中心。 */
    getPasteAnchor?: () => Position | null;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    setSelectedNodeIds: Dispatch<SetStateAction<Set<string>>>;
    setSelectedConnectionId: Dispatch<SetStateAction<string | null>>;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState | null>>;
    setDialogNodeId: Dispatch<SetStateAction<string | null>>;
    onNodesDeleted: (removedIds: Set<string>, nextNodes: CanvasNodeData[]) => void;
    /** 入口守卫：只读、锁定、标记模式、已有确认框等由页面给出，返回 false 时不求解。 */
    canAutoArrange?: () => boolean;
    /** 在写入新坐标前落一份历史快照（例如 commitHistoryNow），使撤销回到整理前。 */
    commitArrangeSnapshot?: () => void;
    /** 整理或还原后的下一帧取景；页面用 arrangeViewportForBounds 计算并以 300ms 应用。 */
    requestArrangeViewport?: (nodes: CanvasNodeData[]) => void;
};

export function useCanvasNodeOperations({
    projectId,
    updateProject,
    defaultDrawingEngine,
    reconcileNodeHistory,
    nodesRef,
    connectionsRef,
    selectedNodeIdsRef,
    getCanvasCenter,
    getCanvasPlacementBounds,
    revealCanvasPlacement,
    getPasteAnchor,
    setNodes,
    setConnections,
    setSelectedNodeIds,
    setSelectedConnectionId,
    setContextMenu,
    setDialogNodeId,
    onNodesDeleted,
    canAutoArrange,
    commitArrangeSnapshot,
    requestArrangeViewport,
}: UseCanvasNodeOperationsOptions) {
    const { message } = App.useApp();
    const effectiveConfig = useEffectiveConfig();
    const tldrawLicenseKey = useUserStore((state) => state.drawingEngine.tldrawLicenseKey);
    const runtimeStatuses = usePluginStore((state) => state.runtimeStatuses);
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const preferCopiedNodesRef = useRef(false);
    const markerWritePendingRef = useRef(false);
    const markerWriteSequenceRef = useRef(0);
    const internalMarkerWriteRef = useRef(false);
    const [hasCopiedNodes, setHasCopiedNodes] = useState(false);
    const projectIdRef = useRef(projectId);
    projectIdRef.current = projectId;
    const arrangePreviewRef = useRef<{ projectId: string; previousPositions: Map<string, Position> } | null>(null);
    const arrangeFrameRef = useRef<number | null>(null);
    const [hasArrangePreview, setHasArrangePreview] = useState(false);

    const cancelArrangeFrame = useCallback(() => {
        if (arrangeFrameRef.current === null) return;
        cancelAnimationFrame(arrangeFrameRef.current);
        arrangeFrameRef.current = null;
    }, []);

    const clearArrangePreview = useCallback(() => {
        if (!arrangePreviewRef.current) return;
        arrangePreviewRef.current = null;
        setHasArrangePreview(false);
    }, []);

    // 切换画布后，旧画布的整理还原记录与待执行的取景一并失效。
    useEffect(() => {
        clearArrangePreview();
        cancelArrangeFrame();
    }, [projectId, cancelArrangeFrame, clearArrangePreview]);

    useEffect(() => cancelArrangeFrame, [cancelArrangeFrame]);

    const releaseCopiedNodesPastePriority = useCallback(() => {
        if (internalMarkerWriteRef.current) return;
        markerWriteSequenceRef.current += 1;
        markerWritePendingRef.current = false;
        preferCopiedNodesRef.current = false;
    }, []);

    const shouldPreferCopiedNodes = useCallback(() => markerWritePendingRef.current || preferCopiedNodesRef.current, []);

    useEffect(() => {
        window.addEventListener("copy", releaseCopiedNodesPastePriority);
        window.addEventListener("cut", releaseCopiedNodesPastePriority);
        window.addEventListener("blur", releaseCopiedNodesPastePriority);
        return () => {
            window.removeEventListener("copy", releaseCopiedNodesPastePriority);
            window.removeEventListener("cut", releaseCopiedNodesPastePriority);
            window.removeEventListener("blur", releaseCopiedNodesPastePriority);
        };
    }, [releaseCopiedNodesPastePriority]);

    const commitNodes = useCallback(
        (nextNodes: CanvasNodeData[]) => {
            nodesRef.current = nextNodes;
            setNodes(nextNodes);
        },
        [nodesRef, setNodes],
    );

    const commitConnections = useCallback(
        (nextConnections: CanvasConnection[]) => {
            connectionsRef.current = nextConnections;
            setConnections(nextConnections);
        },
        [connectionsRef, setConnections],
    );

    const cloneDrawingForNode = useCallback(
        (source: CanvasNodeData, target: CanvasNodeData, failureMessage: string) => {
            const sourceDrawingId = source.metadata?.drawingId;
            const targetDrawingId = target.metadata?.drawingId;
            if (!projectId || !sourceDrawingId || !targetDrawingId) return;
            void cloneCanvasDrawing(projectId, sourceDrawingId, targetDrawingId)
                .then((saved) => {
                    if (!saved) {
                        if (source.metadata?.drawingShapeCount) message.warning(translate("canvasPage.nodeOps.drawingNotFound"));
                        return;
                    }
                    // 只回填尚未编辑的副本，历史和画布共享同一份节点，避免回填单独占用一步撤销。
                    const resolved = new Map<CanvasNodeData, CanvasNodeData>();
                    const resolve = (node: CanvasNodeData) => {
                        if (node.id !== target.id || node.metadata?.drawingId !== targetDrawingId || node.metadata.drawingRevision !== 0) return node;
                        const cached = resolved.get(node);
                        if (cached) return cached;
                        const next = { ...node, metadata: { ...node.metadata, drawingEngine: saved.engine, drawingRevision: saved.revision, drawingUpdatedAt: saved.updatedAt, drawingShapeCount: saved.shapeCount, drawingPageCount: saved.pageCount } };
                        resolved.set(node, next);
                        return next;
                    };
                    reconcileNodeHistory(target.id, resolve);
                    const current = nodesRef.current.find((node) => node.id === target.id);
                    if (current && current !== resolve(current)) commitNodes(nodesRef.current.map(resolve));
                })
                .catch(() => message.error(failureMessage));
        },
        [commitNodes, message, nodesRef, projectId, reconcileNodeHistory],
    );

    const selectNodes = useCallback(
        (ids: Set<string>) => {
            selectedNodeIdsRef.current = ids;
            setSelectedNodeIds(ids);
            setSelectedConnectionId(null);
        },
        [selectedNodeIdsRef, setSelectedConnectionId, setSelectedNodeIds],
    );

    const createNode = useCallback(
        (type: CanvasNodeTypeId, position?: Position, workflowProvider?: "runninghub") => {
            if (type === CanvasNodeType.Drawing && !isDrawingEngineAvailable(defaultDrawingEngine, tldrawLicenseKey)) {
                message.error(translate("canvasPage.connection.tldrawLicenseMissing"));
                return;
            }
            const selectedWorkflowProvider = type === CanvasNodeType.Config ? workflowProvider || (workflowProviderPluginEnabled(runtimeStatuses, "runninghub") ? "runninghub" : undefined) : undefined;
            if (selectedWorkflowProvider && !workflowProviderPluginEnabled(runtimeStatuses, selectedWorkflowProvider)) {
                message.error(translate("canvasPage.connection.runningHubDisabled"));
                return;
            }
            const workflowTitle = type === CanvasNodeType.Config && selectedWorkflowProvider === "runninghub" ? translate("canvasPage.connection.runningHubWorkflow") : undefined;
            const metadata: CanvasNodeMetadata | undefined =
                type === CanvasNodeType.Drawing ? { drawingEngine: defaultDrawingEngine } : type === CanvasNodeType.Config ? { generationMode: "image", workflowProvider: selectedWorkflowProvider || "model" } : undefined;
            const node = createCanvasNode(type, position || getCanvasCenter(), metadata);
            if (!position) {
                node.position = findAvailableCanvasPosition(nodesRef.current, node.position, node, getCanvasPlacementBounds?.());
                revealCanvasPlacement?.(node.position, node);
            }
            if (workflowTitle) node.title = workflowTitle;
            commitNodes([...nodesRef.current, node]);
            selectNodes(new Set([node.id]));
            if (type === CanvasNodeType.Script) setDialogNodeId(null);
            if (
                type !== CanvasNodeType.Text &&
                type !== CanvasNodeType.Script &&
                type !== CanvasNodeType.BatchTable &&
                type !== CanvasNodeType.Audio &&
                type !== CanvasNodeType.Frame &&
                type !== CanvasNodeType.Drawing &&
                type !== CanvasNodeType.MediaConversion
            )
                setDialogNodeId(node.id);
        },
        [
            commitNodes,
            defaultDrawingEngine,
            effectiveConfig.runningHub.enabled,
            effectiveConfig.runningHub.workflows.length,
            getCanvasCenter,
            getCanvasPlacementBounds,
            revealCanvasPlacement,
            message,
            nodesRef,
            runtimeStatuses,
            selectNodes,
            setDialogNodeId,
            tldrawLicenseKey,
        ],
    );

    const createFolder = useCallback(
        (position?: Position, linked?: { id: string; projectId: string; title: string; style: CanvasFolderStyle; theme: CanvasFolderTheme; createdAt: string }) => {
            const center = position || getCanvasCenter();
            const folder = createCanvasNode(CanvasNodeType.Frame, center, {
                frame: {
                    collapsed: true,
                    expandedWidth: NODE_DEFAULT_SIZE[CanvasNodeType.Frame].width,
                    expandedHeight: NODE_DEFAULT_SIZE[CanvasNodeType.Frame].height,
                },
                folder: {
                    style: linked?.style || "glass",
                    theme: linked?.theme || "aurora",
                    createdAt: linked?.createdAt || new Date().toISOString(),
                    assetFolderId: linked?.id,
                    projectId: linked?.projectId,
                },
            });
            folder.title = linked?.title || translate("canvasPage.nodeOps.myFiles");
            folder.width = FOLDER_COLLAPSED_WIDTH;
            folder.height = FOLDER_COLLAPSED_HEIGHT;
            if (!position) {
                folder.position = findAvailableCanvasPosition(nodesRef.current, { x: center.x - folder.width / 2, y: center.y - folder.height / 2 }, folder, getCanvasPlacementBounds?.());
                revealCanvasPlacement?.(folder.position, folder);
            }
            commitNodes([...nodesRef.current, folder]);
            selectNodes(new Set([folder.id]));
            message.success(linked ? translate("canvasPage.nodeOps.assetFolderPlaced") : translate("canvasPage.nodeOps.folderCreated"));
        },
        [commitNodes, getCanvasCenter, getCanvasPlacementBounds, revealCanvasPlacement, message, nodesRef, selectNodes],
    );

    const createFrameAroundSelection = useCallback(() => {
        const currentNodes = nodesRef.current;
        const selected = currentNodes.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && !isFrameNode(node) && !isHiddenBatchChild(node, currentNodes));
        if (!selected.length) {
            message.info("请选择要放入背板的节点");
            return;
        }
        const padding = 24;
        const left = Math.min(...selected.map((node) => node.position.x)) - padding;
        const top = Math.min(...selected.map((node) => node.position.y)) - FRAME_HEADER_HEIGHT - padding;
        const right = Math.max(...selected.map((node) => node.position.x + node.width)) + padding;
        const bottom = Math.max(...selected.map((node) => node.position.y + node.height)) + padding;
        const frame = createCanvasNode(
            CanvasNodeType.Frame,
            { x: left, y: top },
            {
                frame: { collapsed: false, expandedWidth: right - left, expandedHeight: bottom - top },
            },
        );
        frame.position = { x: left, y: top };
        frame.width = right - left;
        frame.height = bottom - top;
        const selectedIds = new Set(selected.map((node) => node.id));
        commitNodes([...currentNodes.map((node) => (selectedIds.has(node.id) ? { ...node, parentId: frame.id } : node)), frame]);
        selectNodes(new Set([frame.id]));
        message.success("已创建背板");
    }, [commitNodes, message, nodesRef, selectNodes, selectedNodeIdsRef]);

    const arrangeSelectedNodes = useCallback(
        (mode: CanvasArrangeMode) => {
            const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && !isFrameNode(node));
            if (selected.length < 2) return;
            const positions = arrangeCanvasNodes(
                selected.map((node) => ({ id: node.id, position: node.position, width: node.width, height: node.height })),
                connectionsRef.current.map((connection) => ({ source: connection.fromNodeId, target: connection.toNodeId })),
                mode,
            );
            commitNodes(nodesRef.current.map((node) => (positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node)));
            message.success(mode === "flow" ? translate("canvasPage.nodeOps.arrangedByFlow") : translate("canvasPage.nodeOps.arrangedSelection"));
        },
        [commitNodes, connectionsRef, message, nodesRef, selectedNodeIdsRef],
    );

    const autoArrangeCanvasNodes = useCallback(() => {
        // 左下「整理」始终整理全画布：只取没有 parentId 的顶层节点，与当前选区无关。
        if (arrangePreviewRef.current || (canAutoArrange && !canAutoArrange())) return;
        const sourceNodes = nodesRef.current;
        const candidates = sourceNodes.filter((node) => !node.parentId && !node.metadata?.batchRootId && !node.metadata?.locked && !isHiddenBatchChild(node, sourceNodes));
        if (candidates.length <= 1) {
            message.info(translate("canvasPage.nodeOps.canvasNeedsTwo"));
            return;
        }
        const instance = projectIdRef.current;
        // 只把可整理的顶层根交给分层求解；父链后代与批次子项由纯函数按根位移一起带出。
        const candidateIds = new Set(candidates.map((node) => node.id));
        const graphNodes: ArrangementGraphRect[] = [];
        for (const node of sourceNodes) {
            const batchRootId = node.metadata?.batchRootId;
            const attachedToCandidate = !node.parentId && batchRootId && candidateIds.has(batchRootId);
            const isVisibleDescendant = Boolean(node.parentId) && !isHiddenBatchChild(node, sourceNodes);
            if (!candidateIds.has(node.id) && !attachedToCandidate && !isVisibleDescendant) continue;
            graphNodes.push({ id: node.id, parentId: node.parentId, batchRootId, position: node.position, width: node.width, height: node.height });
        }
        const positions = arrangeCanvasGraphWithChildren(
            graphNodes,
            connectionsRef.current.map((connection) => ({ source: connection.fromNodeId, target: connection.toNodeId })),
        );
        if (!positions.size) return;
        // O(n)：一次遍历收集旧位置并生成新位置，子项与根节点使用同一个位移。
        const previousPositions = new Map<string, Position>();
        for (const node of sourceNodes) {
            const next = positions.get(node.id);
            if (!next || (next.x === node.position.x && next.y === node.position.y)) continue;
            previousPositions.set(node.id, { ...node.position });
        }
        if (!previousPositions.size) return;
        const nextNodes = sourceNodes.map((node) => {
            const position = positions.get(node.id);
            return position && previousPositions.has(node.id) ? { ...node, position: { ...position } } : node;
        });
        // 先落旧坐标的历史快照，再更新位置；确认条只保留临时记录，不改历史。
        commitArrangeSnapshot?.();
        commitNodes(nextNodes);
        arrangePreviewRef.current = { projectId: instance, previousPositions };
        setHasArrangePreview(true);
        cancelArrangeFrame();
        const frame = requestAnimationFrame(() => {
            if (arrangeFrameRef.current === frame) arrangeFrameRef.current = null;
            if (projectIdRef.current !== instance) return;
            requestArrangeViewport?.(nextNodes);
        });
        arrangeFrameRef.current = frame;
    }, [canAutoArrange, cancelArrangeFrame, commitArrangeSnapshot, commitNodes, connectionsRef, message, nodesRef, requestArrangeViewport]);

    /** 确认条的「保留」、Escape 与 close-press：只丢弃临时还原记录。 */
    const keepArrangePreview = useCallback(() => {
        clearArrangePreview();
    }, [clearArrangePreview]);

    /** 确认条的「还原」：回写整理前的坐标，落快照并重新取景。 */
    const restoreArrangePreview = useCallback(() => {
        const preview = arrangePreviewRef.current;
        arrangePreviewRef.current = null;
        setHasArrangePreview(false);
        if (!preview || preview.projectId !== projectIdRef.current) return;
        const currentNodes = nodesRef.current;
        let changed = false;
        const restoredNodes = currentNodes.map((node) => {
            const previous = preview.previousPositions.get(node.id);
            if (!previous || (node.position.x === previous.x && node.position.y === previous.y)) return node;
            changed = true;
            return { ...node, position: { ...previous } };
        });
        if (!changed) return;
        commitArrangeSnapshot?.();
        commitNodes(restoredNodes);
        cancelArrangeFrame();
        const instance = projectIdRef.current;
        const frame = requestAnimationFrame(() => {
            if (arrangeFrameRef.current === frame) arrangeFrameRef.current = null;
            if (projectIdRef.current !== instance) return;
            requestArrangeViewport?.(restoredNodes);
        });
        arrangeFrameRef.current = frame;
    }, [cancelArrangeFrame, commitArrangeSnapshot, commitNodes, nodesRef, requestArrangeViewport]);

    const spreadSelectedNodes = useCallback(() => {
        const currentNodes = nodesRef.current;
        const selected = currentNodes.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && !isFrameNode(node) && !isHiddenBatchChild(node, currentNodes));
        if (selected.length < 2) {
            message.info(translate("canvasPage.nodeOps.selectTwoArrangeable"));
            return;
        }
        const positions = spreadCanvasNodes(selected);
        if (!positions.size) return;
        commitNodes(currentNodes.map((node) => (positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node)));
        message.success(translate("canvasPage.nodeOps.spacingIncreased"));
    }, [commitNodes, message, nodesRef, selectedNodeIdsRef]);

    const alignSelectedNodes = useCallback(
        (mode: CanvasAlignmentMode) => {
            const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && !isFrameNode(node));
            if (selected.length < 2 || ((mode === "distributeX" || mode === "distributeY") && selected.length < 3)) return;
            const positions = alignCanvasNodes(selected, mode);
            commitNodes(nodesRef.current.map((node) => (positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node)));
            message.success(mode === "distributeX" || mode === "distributeY" ? translate("canvasPage.nodeOps.distributed") : translate("canvasPage.nodeOps.aligned"));
        },
        [commitNodes, message, nodesRef, selectedNodeIdsRef],
    );

    const createStoryboardGroup = useCallback(() => {
        const images = nodesRef.current
            .filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && node.type === CanvasNodeType.Image && Boolean(node.metadata?.content))
            .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        if (images.length < 2) {
            message.warning(translate("canvasPage.nodeOps.selectTwoImages"));
            return;
        }
        const gap = 24;
        const padding = 24;
        const columns = Math.min(4, Math.ceil(Math.sqrt(images.length)));
        const rows = Math.ceil(images.length / columns);
        const cellWidth = Math.max(...images.map((node) => node.width));
        const cellHeight = Math.max(...images.map((node) => node.height));
        const left = Math.min(...images.map((node) => node.position.x));
        const top = Math.min(...images.map((node) => node.position.y));
        const frameWidth = padding * 2 + columns * cellWidth + (columns - 1) * gap;
        const frameHeight = FRAME_HEADER_HEIGHT + padding * 2 + rows * cellHeight + (rows - 1) * gap;
        const frame = createCanvasNode(
            CanvasNodeType.Frame,
            { x: left + frameWidth / 2 - padding, y: top + frameHeight / 2 - FRAME_HEADER_HEIGHT - padding },
            {
                workflowKind: "storyboard",
                workflowTitle: translate("canvasPage.nodeOps.storyboardGroup"),
                frame: { collapsed: false, expandedWidth: frameWidth, expandedHeight: frameHeight },
            },
        );
        frame.title = translate("canvasPage.nodeOps.storyboardGroupTitle", { count: images.length });
        frame.position = { x: left - padding, y: top - FRAME_HEADER_HEIGHT - padding };
        frame.width = frameWidth;
        frame.height = frameHeight;
        const imageIndex = new Map(images.map((node, index) => [node.id, index]));
        const nextNodes: CanvasNodeData[] = [
            ...nodesRef.current.map((node) => {
                const index = imageIndex.get(node.id);
                if (index === undefined) return node;
                const column = index % columns;
                const row = Math.floor(index / columns);
                return {
                    ...node,
                    parentId: frame.id,
                    position: {
                        x: frame.position.x + padding + column * (cellWidth + gap) + (cellWidth - node.width) / 2,
                        y: frame.position.y + FRAME_HEADER_HEIGHT + padding + row * (cellHeight + gap) + (cellHeight - node.height) / 2,
                    },
                    metadata: { ...node.metadata, workflowKind: node.metadata?.workflowKind || "shot", shotIndex: node.metadata?.shotIndex || index + 1 },
                };
            }),
            frame,
        ];
        commitNodes(nextNodes);
        selectNodes(new Set([frame.id]));
        message.success(translate("canvasPage.nodeOps.storyboardGroupCreated", { count: images.length }));
    }, [commitNodes, message, nodesRef, selectNodes, selectedNodeIdsRef]);

    const createReferenceGroup = useCallback(() => {
        const media = nodesRef.current
            .filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) && Boolean(node.metadata?.content))
            .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        if (media.length < 2) {
            message.warning(translate("canvasPage.nodeOps.selectTwoMedia"));
            return;
        }
        const gap = 20;
        const padding = 24;
        const columns = Math.min(3, Math.ceil(Math.sqrt(media.length)));
        const rows = Math.ceil(media.length / columns);
        const cellWidth = Math.max(...media.map((node) => node.width));
        const cellHeight = Math.max(...media.map((node) => node.height));
        const left = Math.min(...media.map((node) => node.position.x));
        const top = Math.min(...media.map((node) => node.position.y));
        const frameWidth = padding * 2 + columns * cellWidth + (columns - 1) * gap;
        const frameHeight = FRAME_HEADER_HEIGHT + padding * 2 + rows * cellHeight + (rows - 1) * gap;
        const frame = createCanvasNode(
            CanvasNodeType.Frame,
            { x: left + frameWidth / 2, y: top + frameHeight / 2 },
            {
                workflowKind: "reference_set",
                workflowTitle: translate("canvasPage.nodeOps.referenceGroup"),
                referenceAssetNodeIds: media.map((node) => node.id),
                frame: { collapsed: false, expandedWidth: frameWidth, expandedHeight: frameHeight },
            },
        );
        frame.title = translate("canvasPage.nodeOps.referenceGroupTitle", { count: media.length });
        frame.position = { x: left - padding, y: top - FRAME_HEADER_HEIGHT - padding };
        frame.width = frameWidth;
        frame.height = frameHeight;
        const mediaIndex = new Map(media.map((node, index) => [node.id, index]));
        commitNodes([
            ...nodesRef.current.map((node) => {
                const index = mediaIndex.get(node.id);
                if (index === undefined) return node;
                const column = index % columns;
                const row = Math.floor(index / columns);
                return {
                    ...node,
                    parentId: frame.id,
                    position: {
                        x: frame.position.x + padding + column * (cellWidth + gap) + (cellWidth - node.width) / 2,
                        y: frame.position.y + FRAME_HEADER_HEIGHT + padding + row * (cellHeight + gap) + (cellHeight - node.height) / 2,
                    },
                    metadata: { ...node.metadata, referenceSetId: frame.id },
                };
            }),
            frame,
        ]);
        selectNodes(new Set([frame.id]));
        message.success(translate("canvasPage.nodeOps.referenceGroupCreated", { count: media.length }));
    }, [commitNodes, message, nodesRef, selectNodes, selectedNodeIdsRef]);

    const toggleNodeLocked = useCallback(
        (nodeId: string) => {
            const target = nodesRef.current.find((node) => node.id === nodeId);
            if (!target) return;
            const locked = !target.metadata?.locked;
            commitNodes(nodesRef.current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, locked } } : node)));
            message.success(locked ? translate("canvasPage.nodeOps.locked") : translate("canvasPage.nodeOps.unlocked"));
        },
        [commitNodes, message, nodesRef],
    );

    const deleteNodes = useCallback(
        (ids: Set<string>) => {
            if (!ids.size) return;
            const previousNodes = nodesRef.current;
            const previousConnections = connectionsRef.current;
            const result = removeCanvasNodes(previousNodes, ids);
            const nextConnections = previousConnections.filter((connection) => !result.removedIds.has(connection.fromNodeId) && !result.removedIds.has(connection.toNodeId));
            const nextNodes = applyCanvasConnectionPromptSync(previousNodes, previousConnections, result.nodes, nextConnections);
            commitNodes(nextNodes);
            commitConnections(nextConnections);
            selectNodes(new Set());
            onNodesDeleted(result.removedIds, nextNodes);
        },
        [commitConnections, commitNodes, connectionsRef, nodesRef, onNodesDeleted, selectNodes],
    );

    const dissolveFrame = useCallback(
        (nodeId: string) => {
            const nodes = nodesRef.current;
            if (
                !canDissolveFrame(
                    nodes.find((node) => node.id === nodeId),
                    nodes,
                )
            )
                return;
            const children = getFrameChildIds(nodeId, nodes);
            // 子节点采用画布绝对坐标，删除背板只解除 parentId。
            deleteNodes(new Set([nodeId]));
            selectNodes(children);
        },
        [deleteNodes, nodesRef, selectNodes],
    );

    const deleteConnections = useCallback(
        (ids: ReadonlySet<string>) => {
            if (!ids.size) return;
            const previousNodes = nodesRef.current;
            const previousConnections = connectionsRef.current;
            const nextConnections = previousConnections.filter((item) => !ids.has(item.id));
            // 一次删除只重算一次引用，避免中间结果反复改写同一个提示词。
            if (nextConnections.length !== previousConnections.length) {
                const nextNodes = applyCanvasConnectionPromptSync(previousNodes, previousConnections, previousNodes, nextConnections);
                if (nextNodes !== previousNodes) commitNodes(nextNodes);
                commitConnections(nextConnections);
            }
            setSelectedConnectionId((current) => (current !== null && ids.has(current) ? null : current));
            setContextMenu((current) => (current?.type === "connection" && ids.has(current.connectionId) ? null : current));
        },
        [commitConnections, commitNodes, connectionsRef, nodesRef, setContextMenu, setSelectedConnectionId],
    );
    const deleteConnection = useCallback((id: string) => deleteConnections(new Set([id])), [deleteConnections]);

    const copyPrevisForNodes = useCallback(
        (copies: CanvasNodeData[], snapshots?: PrevisScene[]) => {
            if (!copies.some((node) => node.metadata?.previsSceneId)) return true;
            const scenes = currentPrevisScenes(projectId);
            const created = cloneCopiedPrevisScenes(copies, snapshots ?? scenes, nodesRef.current);
            if (!created) {
                message.warning(translate("canvasPage.previs.shotMissing"));
                return false;
            }
            updateProject(projectId, { previsScenes: [...scenes, ...created] });
            return true;
        },
        [message, nodesRef, projectId, updateProject],
    );

    const insertNodeCopies = useCallback(
        (sources: CanvasNodeData[], offset: Position, options?: { clipboard?: CanvasClipboard; drop?: boolean }) => {
            const clipboard = options?.clipboard;
            const copies = createCanvasNodeCopies(sources, nodesRef.current, connectionsRef.current, offset, clipboard?.connections);
            if (!copyPrevisForNodes(copies.nodes, clipboard?.previsScenes)) return;
            const roots = copies.nodes.filter((node) => !node.parentId && !node.metadata.batchRootId);
            const rootIds = new Set(roots.map((node) => node.id));
            const nextNodes = [...nodesRef.current, ...copies.nodes];
            const target = options?.drop ? findFrameDropTarget([...nodesRef.current.filter(isCopyDropFrame), ...roots], rootIds) : null;
            commitNodes(target ? applyFrameDrop(nextNodes, rootIds, target) : nextNodes);
            if (copies.connections.length) commitConnections([...connectionsRef.current, ...copies.connections]);
            const feedback = clipboard ? resolveCanvasPasteFeedback(roots.length ? roots : copies.nodes) : undefined;
            selectNodes(feedback ? new Set(feedback.highlightIds) : rootIds);
            setContextMenu(null);
            const primary = clipboard && copies.nodes.length === 1 ? roots[0] : undefined;
            setDialogNodeId(primary && !isFrameNode(primary) && primary.type !== CanvasNodeType.Drawing && primary.type !== CanvasNodeType.Script ? primary.id : null);
            if (feedback) {
                pulseCanvasNodes(feedback.highlightIds);
                message.success(feedback.toast);
            }
            copies.nodes.forEach((target, index) => {
                if (target.type === CanvasNodeType.Drawing) cloneDrawingForNode(sources[index], target, translate(clipboard ? "canvasPage.nodeOps.drawingPasteFailed" : "canvasPage.nodeOps.drawingCopyFailed"));
            });
        },
        [cloneDrawingForNode, commitConnections, commitNodes, connectionsRef, copyPrevisForNodes, message, nodesRef, selectNodes, setContextMenu, setDialogNodeId],
    );

    const duplicateSelection = useCallback(
        (ids: Set<string>, offset?: Position) => {
            if (!ids.size) return;
            const sources = canvasCopySources(nodesRef.current, ids);
            if (!sources.length) return;
            const drop = Boolean(offset);
            if (!offset) {
                const bounds = copyBounds(sources);
                const origin = findAvailableCanvasPosition(nodesRef.current, { x: bounds.left + bounds.width + NODE_CLEARANCE, y: bounds.top }, bounds, getCanvasPlacementBounds?.());
                revealCanvasPlacement?.(origin, bounds);
                offset = { x: origin.x - bounds.left, y: origin.y - bounds.top };
            }
            insertNodeCopies(sources, offset, { drop });
        },
        [getCanvasPlacementBounds, insertNodeCopies, nodesRef, revealCanvasPlacement],
    );

    const duplicateNode = useCallback(
        (nodeId: string, duplicateMode: "variant" | "copy" | "linked-copy" = "variant") => {
            const source = nodesRef.current.find((node) => node.id === nodeId);
            if (!source) return;
            if (isOrdinaryCanvasFrame(source) || (source.metadata?.batchRootId && duplicateMode !== "linked-copy")) return duplicateSelection(new Set([nodeId]));
            if (duplicateMode === "linked-copy") {
                const copy = createCanvasImageEditCopy(source, nodesRef.current);
                if (!copy) return;
                commitNodes([...nodesRef.current, copy.node]);
                commitConnections([...connectionsRef.current, copy.connection]);
                selectNodes(new Set([copy.node.id]));
                setDialogNodeId(null);
                return copy.node.id;
            }
            const sources = isFrameNode(source) ? [source, ...getFrameChildren(source.id, nodesRef.current)] : copyImageLayerSources(source, nodesRef.current);
            const idMap = new Map(sources.map((node, index) => [node.id, `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`]));
            const independentVideoVariant = duplicateMode === "variant" && source.type === CanvasNodeType.Video;
            const sourceParent = source.parentId ? nodesRef.current.find((node) => node.id === source.parentId) : undefined;
            const detachIndependentVideoParent = independentVideoVariant && Boolean(source.metadata?.dramaRef || sourceParent?.metadata?.dramaRef);
            const versionRootId = duplicateMode === "variant" && !isFrameNode(source) && !independentVideoVariant ? source.metadata?.versionOfNodeId || source.id : undefined;
            const versionLabel = versionRootId ? nextCanvasVersionLabel(versionRootId, nodesRef.current) : undefined;
            const copyTitle =
                duplicateMode !== "variant"
                    ? nextCopiedNodeTitle(
                          source.title,
                          nodesRef.current.map((node) => node.title),
                      )
                    : undefined;
            const copiedNodes = sources.map((node) => {
                const metadata = isolateCopiedNodeMetadata(node, idMap, {
                    clearMediaResult: independentVideoVariant && node.type === CanvasNodeType.Video,
                    preserveExternalReferences: independentVideoVariant && node.type === CanvasNodeType.Video,
                    clearDramaBinding: independentVideoVariant && node.type === CanvasNodeType.Video,
                });
                if (node.type === CanvasNodeType.Drawing) {
                    metadata.drawingId = `${idMap.get(node.id)}-document`;
                    metadata.drawingRevision = 0;
                    metadata.drawingUpdatedAt = undefined;
                    metadata.drawingShapeCount = 0;
                    metadata.drawingPageCount = 1;
                }
                if (node.id === source.id && versionRootId) {
                    metadata.versionOfNodeId = versionRootId;
                    metadata.versionLabel = versionLabel;
                    metadata.versionPrimary = false;
                }
                return {
                    ...node,
                    id: idMap.get(node.id)!,
                    title: node.id === source.id ? copyTitle || translate("canvasPage.nodeOps.copyTitle", { title: node.title.replace(/ · [A-Z]$/, ""), label: versionLabel || translate("canvasPage.nodeOps.copy") }) : node.title,
                    position: { x: node.position.x + 36, y: node.position.y + 36 },
                    parentId: node.id === source.id && detachIndependentVideoParent ? undefined : node.parentId ? idMap.get(node.parentId) || node.parentId : undefined,
                    metadata,
                };
            });
            if (!copyPrevisForNodes(copiedNodes)) return;
            const copiedIds = new Set(sources.map((node) => node.id));
            const copiedConnections = connectionsRef.current
                .filter((connection) => copiedIds.has(connection.fromNodeId) && copiedIds.has(connection.toNodeId))
                .map((connection) => ({ ...connection, id: nanoid(), fromNodeId: idMap.get(connection.fromNodeId)!, toNodeId: idMap.get(connection.toNodeId)! }));
            if (!isFrameNode(source)) {
                connectionsRef.current.filter((connection) => connection.toNodeId === source.id && !copiedIds.has(connection.fromNodeId)).forEach((connection) => copiedConnections.push({ ...connection, id: nanoid(), toNodeId: idMap.get(source.id)! }));
            }
            const id = idMap.get(source.id)!;
            const nextNodes = [
                ...nodesRef.current.map((node) =>
                    node.id === source.id && versionRootId && !node.metadata?.versionLabel
                        ? { ...node, title: `${node.title} · A`, metadata: { ...node.metadata, versionOfNodeId: versionRootId, versionLabel: "A", versionPrimary: true, generationResultPlacement: "replace-node" as const } }
                        : node,
                ),
                ...copiedNodes,
            ];
            commitNodes(nextNodes);
            commitConnections([...connectionsRef.current, ...copiedConnections]);
            selectNodes(new Set([id]));
            const sourceByTargetId = new Map(sources.map((sourceNode) => [idMap.get(sourceNode.id), sourceNode]));
            copiedNodes
                .filter((node) => node.type === CanvasNodeType.Drawing)
                .forEach((targetNode) => {
                    const sourceNode = sourceByTargetId.get(targetNode.id);
                    if (sourceNode) cloneDrawingForNode(sourceNode, targetNode, translate("canvasPage.nodeOps.drawingCopyFailed"));
                });
            if (source.type === CanvasNodeType.Script) setDialogNodeId(null);
            else if (!isFrameNode(source) && source.type !== CanvasNodeType.Drawing) setDialogNodeId(id);
        },
        [cloneDrawingForNode, commitConnections, commitNodes, connectionsRef, copyPrevisForNodes, duplicateSelection, nodesRef, selectNodes, setDialogNodeId],
    );

    const setPrimaryVersion = useCallback(
        (nodeId: string) => {
            const target = nodesRef.current.find((node) => node.id === nodeId);
            if (!target) return;
            const rootId = target.metadata?.versionOfNodeId || target.id;
            commitNodes(nodesRef.current.map((node) => ((node.metadata?.versionOfNodeId || node.id) === rootId ? { ...node, metadata: { ...node.metadata, versionPrimary: node.id === nodeId } } : node)));
            message.success(translate("canvasPage.nodeOps.setPrimary", { label: target.metadata?.versionLabel || target.title }));
        },
        [commitNodes, message, nodesRef],
    );

    // 版本切换改写节点媒体，与正文编辑一样受锁定和编辑租约约束。
    const canEditMediaVersions = useCallback(
        (node: CanvasNodeData | undefined): node is CanvasNodeData => {
            const block = mediaVersionAdoptBlock(node);
            if (block === "locked") message.warning(translate("canvasPage.nodeOps.lockedNoSwitch"));
            else if (block === "loading") message.warning(translate("canvasPage.nodeOps.busyNoSwitch"));
            else if (block === "missing") message.error(translate("canvasPage.nodeOps.nodeMissing"));
            else if (!canvasEditLeases.input(projectId, node!.id)) message.warning(translate("canvasPage.nodeOps.canvasNotReady"));
            else return true;
            return false;
        },
        [message, projectId],
    );

    const adoptNodeMediaVersion = useCallback(
        (nodeId: string, versionId: string) => {
            const target = nodesRef.current.find((node) => node.id === nodeId);
            if (!canEditMediaVersions(target)) return false;
            const adopted = adoptMediaVersion(target, versionId);
            if (!adopted) {
                message.error(translate("canvasPage.nodeOps.versionMediaUnavailable"));
                return false;
            }
            commitNodes(nodesRef.current.map((node) => (node.id === nodeId ? adopted : node)));
            const version = adopted.metadata?.mediaVersions?.find((item) => item.id === versionId);
            message.success(translate("canvasPage.nodeOps.switchedVersion", { number: version?.number ?? "" }));
            return true;
        },
        [canEditMediaVersions, commitNodes, message, nodesRef],
    );

    const deleteNodeMediaVersion = useCallback(
        (nodeId: string, versionId: string) => {
            const target = nodesRef.current.find((node) => node.id === nodeId);
            if (!canEditMediaVersions(target)) return false;
            const next = removeMediaVersion(target, versionId);
            if (!next) {
                message.warning(translate("canvasPage.nodeOps.cannotDeleteCurrent"));
                return false;
            }
            commitNodes(nodesRef.current.map((node) => (node.id === nodeId ? next : node)));
            return true;
        },
        [canEditMediaVersions, commitNodes, message, nodesRef],
    );

    const extractNodeMediaVersion = useCallback(
        (nodeId: string, versionId: string) => {
            const target = nodesRef.current.find((node) => node.id === nodeId);
            if (!target) return null;
            const extracted = createNodeFromMediaVersion(target, versionId, `${target.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
            if (!extracted) {
                message.error(translate("canvasPage.nodeOps.versionMediaUnavailable"));
                return null;
            }
            commitNodes([...nodesRef.current, extracted]);
            selectNodes(new Set([extracted.id]));
            message.success(translate("canvasPage.nodeOps.savedAsNewNode", { title: extracted.title }));
            return extracted.id;
        },
        [commitNodes, message, nodesRef, selectNodes],
    );

    const copyNodesToClipboard = useCallback(
        (targetIds: Set<string>) => {
            if (!targetIds.size) return;
            const copiedNodes = canvasCopySources(nodesRef.current, targetIds).map((node) => ({
                ...node,
                position: { ...node.position },
                metadata: node.metadata ? { ...node.metadata, frame: node.metadata.frame ? { ...node.metadata.frame } : undefined } : undefined,
            }));
            if (!copiedNodes.length) return;
            const copyIds = new Set(copiedNodes.map((node) => node.id));
            const copiedConnections = connectionsRef.current.filter((connection) => copyIds.has(connection.toNodeId)).map((connection) => ({ ...connection }));
            const sceneIds = new Set(copiedNodes.flatMap((node) => (node.metadata?.previsSceneId ? [node.metadata.previsSceneId] : [])));
            const previsScenes = sceneIds.size ? structuredClone(currentPrevisScenes(projectId).filter((scene) => sceneIds.has(scene.id))) : [];
            const marker = canvasNodesClipboardMarker(copiedNodes.length);
            clipboardRef.current = { scope: getActiveUserScope(), marker, nodes: copiedNodes, connections: copiedConnections, previsScenes };
            try {
                sessionStorage.setItem(scopedStorageKey(CANVAS_NODES_CLIPBOARD_STORAGE_KEY), JSON.stringify(clipboardRef.current));
            } catch {
                // 大型媒体节点可能超过浏览器存储配额，当前页面内仍可正常粘贴。
            }
            setHasCopiedNodes(true);
            // 纯文本写品牌提示句（粘到文本框不暴露内部标记），节点标记走自定义格式与 text/html 注释。
            // 写入完成前或写入失败时优先内部节点，避免快速粘贴读到系统残留图片。
            const plainText = canvasNodesClipboardPlainText(useAppearanceStore.getState().appearance.brandName);
            const sequence = markerWriteSequenceRef.current + 1;
            markerWriteSequenceRef.current = sequence;
            markerWritePendingRef.current = true;
            preferCopiedNodesRef.current = true;
            const finishWrite = () => {
                if (markerWriteSequenceRef.current !== sequence) return;
                markerWritePendingRef.current = false;
                preferCopiedNodesRef.current = true;
            };
            void (async () => {
                try {
                    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
                        await navigator.clipboard.write([
                            new ClipboardItem({
                                "text/plain": new Blob([plainText], { type: "text/plain" }),
                                "text/html": new Blob([canvasNodesClipboardHtml(marker, plainText)], { type: "text/html" }),
                                [CANVAS_NODES_CLIPBOARD_CUSTOM_TYPE]: new Blob([marker], { type: CANVAS_NODES_CLIPBOARD_CUSTOM_TYPE }),
                            }),
                        ]);
                    } else {
                        internalMarkerWriteRef.current = true;
                        copyToClipboard(plainText, { format: "text/plain" });
                        internalMarkerWriteRef.current = false;
                    }
                } catch {
                    try {
                        internalMarkerWriteRef.current = true;
                        copyToClipboard(plainText, { format: "text/plain" });
                    } catch {
                        // 剪贴板不可用时当前页面内仍可粘贴。
                    } finally {
                        internalMarkerWriteRef.current = false;
                    }
                }
                finishWrite();
            })();
        },
        [connectionsRef, nodesRef, projectId],
    );

    const copySelectedNodes = useCallback(() => {
        copyNodesToClipboard(new Set(selectedNodeIdsRef.current));
    }, [copyNodesToClipboard, selectedNodeIdsRef]);

    const pasteCopiedNodes = useCallback(
        (position?: Position) => {
            const clipboard = clipboardRef.current;
            if (!clipboard?.nodes.length || clipboard.scope !== getActiveUserScope()) return false;
            // 有明确落点（右键菜单处）或鼠标在画布上时，整组左上角落在该处，
            // 与已有节点重叠则就近找空位（右→下→右下…）；否则回退原行为：整组中心对齐画布中心。
            const anchor = position || getPasteAnchor?.() || null;
            let offset: Position;
            if (anchor) {
                offset = resolveCanvasPasteOffset(clipboard.nodes, nodesRef.current, anchor);
            } else {
                const center = getCanvasCenter();
                const bounds = copyBounds(clipboard.nodes);
                offset = { x: center.x - bounds.left - bounds.width / 2, y: center.y - bounds.top - bounds.height / 2 };
            }
            insertNodeCopies(clipboard.nodes, offset, { clipboard });
            return true;
        },
        [getCanvasCenter, getPasteAnchor, insertNodeCopies, nodesRef],
    );

    const restoreCopiedNodesFromText = useCallback((value: string) => {
        const marker = extractCanvasNodesMarker({ custom: value, html: value, plain: value }) || value;
        const isMarker = marker.startsWith(CANVAS_NODES_CLIPBOARD_PREFIX);
        const isLegacyJSON = marker.startsWith(CANVAS_NODES_JSON_CLIPBOARD_PREFIX);
        if (!isMarker && !isLegacyJSON) return false;
        try {
            const serialized = isLegacyJSON ? marker.slice(CANVAS_NODES_JSON_CLIPBOARD_PREFIX.length) : sessionStorage.getItem(scopedStorageKey(CANVAS_NODES_CLIPBOARD_STORAGE_KEY));
            if (!serialized) return false;
            const parsed = JSON.parse(serialized) as Partial<CanvasClipboard>;
            if (!parsed.nodes?.length) return false;
            const scope = getActiveUserScope();
            if (isMarker && (parsed.scope !== scope || parsed.marker !== marker)) return false;
            clipboardRef.current = { scope, marker, nodes: parsed.nodes, connections: parsed.connections || [], previsScenes: isMarker ? parsed.previsScenes || [] : [] };
            setHasCopiedNodes(true);
            preferCopiedNodesRef.current = true;
            markerWritePendingRef.current = false;
            return true;
        } catch {
            return false;
        }
    }, []);

    return {
        alignSelectedNodes,
        autoArrangeCanvasNodes,
        hasArrangePreview,
        keepArrangePreview,
        restoreArrangePreview,
        arrangeSelectedNodes,
        spreadSelectedNodes,
        copyNodesToClipboard,
        copySelectedNodes,
        createFolder,
        createFrameAroundSelection,
        createNode,
        createReferenceGroup,
        createStoryboardGroup,
        deleteConnection,
        deleteConnections,
        deleteNodes,
        dissolveFrame,
        duplicateNode,
        duplicateSelection,
        hasCopiedNodes,
        pasteCopiedNodes,
        restoreCopiedNodesFromText,
        releaseCopiedNodesPastePriority,
        setPrimaryVersion,
        adoptNodeMediaVersion,
        deleteNodeMediaVersion,
        extractNodeMediaVersion,
        shouldPreferCopiedNodes,
        toggleNodeLocked,
    };
}
