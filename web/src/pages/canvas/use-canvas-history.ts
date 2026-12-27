import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

import type { CanvasAppearance } from "@/lib/canvas/canvas-appearance";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ContextMenuState } from "@/types/canvas";

export type CanvasHistorySnapshot = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    canvasAppearance: CanvasAppearance;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
};

type EntityChange<T> = {
    id: string;
    before?: T;
    after?: T;
};

type EntityPatch<T> = {
    changes: EntityChange<T>[];
    beforeOrder?: string[];
    afterOrder?: string[];
};

type ValuePatch<T> = {
    before: T;
    after: T;
};

type CanvasHistoryPatch = {
    nodes?: EntityPatch<CanvasNodeData>;
    connections?: EntityPatch<CanvasConnection>;
    chatSessions?: EntityPatch<CanvasAssistantSession>;
    activeChatId?: ValuePatch<string | null>;
    canvasAppearance?: ValuePatch<CanvasAppearance>;
    backgroundMode?: ValuePatch<CanvasBackgroundMode>;
    showImageInfo?: ValuePatch<boolean>;
};

type UseCanvasHistoryOptions = CanvasHistorySnapshot & {
    onApplyNodeHistory?: (before: CanvasNodeData[], after: CanvasNodeData[]) => void;
    onRetainNodeHistory?: (nodeIds: ReadonlySet<string>) => void;
    projectLoaded: boolean;
    publishNodes: (snapshot: CanvasNodeData[]) => CanvasNodeData[];
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    setChatSessions: Dispatch<SetStateAction<CanvasAssistantSession[]>>;
    setActiveChatId: Dispatch<SetStateAction<string | null>>;
    applyCanvasAppearance: (appearance: CanvasAppearance) => void;
    setBackgroundMode: Dispatch<SetStateAction<CanvasBackgroundMode>>;
    setShowImageInfo: Dispatch<SetStateAction<boolean>>;
    setSelectedNodeIds: Dispatch<SetStateAction<Set<string>>>;
    setSelectedConnectionId: Dispatch<SetStateAction<string | null>>;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState | null>>;
};

export function useCanvasHistory({
    onApplyNodeHistory,
    onRetainNodeHistory,
    projectLoaded,
    nodes,
    connections,
    chatSessions,
    activeChatId,
    canvasAppearance,
    backgroundMode,
    showImageInfo,
    publishNodes,
    setConnections,
    setChatSessions,
    setActiveChatId,
    applyCanvasAppearance,
    setBackgroundMode,
    setShowImageInfo,
    setSelectedNodeIds,
    setSelectedConnectionId,
    setContextMenu,
}: UseCanvasHistoryOptions) {
    const historyRef = useRef<{ past: CanvasHistoryPatch[]; future: CanvasHistoryPatch[] }>({ past: [], future: [] });
    const lastHistoryRef = useRef<CanvasHistorySnapshot | null>(null);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingRef = useRef<CanvasHistorySnapshot | null>(null);
    const applyingHistoryRef = useRef(false);
    const historyPausedRef = useRef(false);
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });

    const createHistorySnapshot = useCallback(
        (): CanvasHistorySnapshot => ({ nodes, connections, chatSessions, activeChatId, canvasAppearance, backgroundMode, showImageInfo }),
        [activeChatId, backgroundMode, canvasAppearance, chatSessions, connections, nodes, showImageInfo],
    );

    const clearCommitTimer = useCallback(() => {
        if (!historyCommitTimerRef.current) return;
        clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = null;
    }, []);

    const retainNodeHistory = useCallback(() => {
        if (!onRetainNodeHistory) return;
        const nodeIds = new Set<string>();
        for (const patch of [...historyRef.current.past, ...historyRef.current.future]) {
            for (const change of patch.nodes?.changes || []) nodeIds.add(change.id);
        }
        onRetainNodeHistory(nodeIds);
    }, [onRetainNodeHistory]);

    const resetHistory = useCallback(
        (snapshot: CanvasHistorySnapshot) => {
            clearCommitTimer();
            pendingRef.current = null;
            historyRef.current = { past: [], future: [] };
            retainNodeHistory();
            lastHistoryRef.current = snapshot;
            applyingHistoryRef.current = false;
            historyPausedRef.current = false;
            setHistoryState({ canUndo: false, canRedo: false });
        },
        [clearCommitTimer, retainNodeHistory],
    );

    const commitHistoryNow = useCallback(() => {
        clearCommitTimer();
        const next = pendingRef.current;
        const previous = lastHistoryRef.current;
        if (!next || !previous) return;
        pendingRef.current = null;
        lastHistoryRef.current = next;
        const patch = createCanvasHistoryPatch(previous, next);
        if (!patch) {
            const canUndo = historyRef.current.past.length > 0;
            const canRedo = historyRef.current.future.length > 0;
            setHistoryState((state) => (state.canUndo === canUndo && state.canRedo === canRedo ? state : { canUndo, canRedo }));
            return;
        }
        historyRef.current.past = [...historyRef.current.past.slice(-49), patch];
        historyRef.current.future = [];
        retainNodeHistory();
        setHistoryState({ canUndo: true, canRedo: false });
    }, [clearCommitTimer, retainNodeHistory]);

    const applyHistorySnapshot = useCallback(
        (snapshot: CanvasHistorySnapshot) => {
            clearCommitTimer();
            onApplyNodeHistory?.(lastHistoryRef.current?.nodes || [], snapshot.nodes);
            applyingHistoryRef.current = true;
            // 恢复提示词等字段时，编辑器会更新时间戳。以实际发布的节点为基线，避免将它当成另一次编辑清空重做栈。
            const publishedNodes = publishNodes(snapshot.nodes);
            lastHistoryRef.current = { ...snapshot, nodes: publishedNodes };
            setConnections(snapshot.connections);
            setChatSessions(snapshot.chatSessions);
            setActiveChatId(snapshot.activeChatId);
            applyCanvasAppearance(snapshot.canvasAppearance);
            setBackgroundMode(snapshot.backgroundMode);
            setShowImageInfo(snapshot.showImageInfo);
            setSelectedNodeIds(new Set());
            setSelectedConnectionId(null);
            setContextMenu(null);
            setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: historyRef.current.future.length > 0 });
        },
        [applyCanvasAppearance, clearCommitTimer, onApplyNodeHistory, publishNodes, setActiveChatId, setBackgroundMode, setChatSessions, setConnections, setContextMenu, setSelectedConnectionId, setSelectedNodeIds, setShowImageInfo],
    );

    const undoCanvas = useCallback(() => {
        if (historyPausedRef.current) return;
        commitHistoryNow();
        const patch = historyRef.current.past.pop();
        const current = lastHistoryRef.current;
        if (!patch || !current) return;
        historyRef.current.future.push(patch);
        applyHistorySnapshot(applyCanvasHistoryPatch(current, patch, "before"));
    }, [applyHistorySnapshot, commitHistoryNow]);

    const redoCanvas = useCallback(() => {
        if (historyPausedRef.current) return;
        commitHistoryNow();
        const patch = historyRef.current.future.pop();
        const current = lastHistoryRef.current;
        if (!patch || !current) return;
        historyRef.current.past.push(patch);
        applyHistorySnapshot(applyCanvasHistoryPatch(current, patch, "after"));
    }, [applyHistorySnapshot, commitHistoryNow]);

    const getHistoryCleanupContext = useCallback(() => ({ history: historyRef.current, lastHistory: lastHistoryRef.current }), []);

    // 上传和绘图克隆的异步结果随创建操作一起回放。临时进度只更新比较基线。
    const reconcileNodeHistory = useCallback((id: string, resolve: (node: CanvasNodeData) => CanvasNodeData, progressOnly = false) => {
        if (!progressOnly) {
            for (const stack of [historyRef.current.past, historyRef.current.future]) {
                for (const { nodes } of stack) {
                    const change = nodes?.changes.find((item) => item.id === id);
                    if (change?.before) change.before = resolve(change.before);
                    if (change?.after) change.after = resolve(change.after);
                }
            }
        }
        for (const ref of [lastHistoryRef, pendingRef]) {
            const snapshot = ref.current;
            if (!snapshot) continue;
            const index = snapshot.nodes.findIndex((node) => node.id === id);
            if (index < 0) continue;
            const next = resolve(snapshot.nodes[index]);
            if (next === snapshot.nodes[index]) continue;
            const nodes = snapshot.nodes.slice();
            nodes[index] = next;
            ref.current = { ...snapshot, nodes };
        }
    }, []);

    useLayoutEffect(() => {
        if (!projectLoaded) return;
        const next = createHistorySnapshot();
        if (applyingHistoryRef.current || !lastHistoryRef.current) {
            // 回放时编辑器会规范化外观和节点时间戳，以实际回放结果为下一步基线。
            applyingHistoryRef.current = false;
            lastHistoryRef.current = next;
            return;
        }
        // 拖动预览只写 DOM。按住鼠标时仍要记录标题失焦等真实编辑，暂停仅限制回放。
        const previous = pendingRef.current ?? lastHistoryRef.current;
        if (snapshotsShareReferences(previous, next)) return;
        // 结构和几何操作在当前提交中独立成步，不能吃掉前一笔尚未落入历史的输入。
        const discrete = isDiscreteEdit(previous, next);
        if (discrete) commitHistoryNow();
        clearCommitTimer();
        pendingRef.current = next;
        if (discrete) commitHistoryNow();
        else {
            setHistoryState((state) => (state.canUndo && !state.canRedo ? state : { canUndo: true, canRedo: false }));
            historyCommitTimerRef.current = setTimeout(commitHistoryNow, 180);
        }
    }, [clearCommitTimer, commitHistoryNow, createHistorySnapshot, projectLoaded]);

    useEffect(
        () => () => {
            clearCommitTimer();
            onRetainNodeHistory?.(new Set());
        },
        [clearCommitTimer, onRetainNodeHistory],
    );

    return { commitHistoryNow, getHistoryCleanupContext, historyPausedRef, historyState, reconcileNodeHistory, redoCanvas, resetHistory, undoCanvas };
}

function isDiscreteEdit(before: CanvasHistorySnapshot, after: CanvasHistorySnapshot) {
    if (before.nodes.length !== after.nodes.length || before.connections.length !== after.connections.length) return true;
    if (before.connections !== after.connections && before.connections.some((edge, index) => edge !== after.connections[index])) return true;
    return (
        before.nodes !== after.nodes &&
        before.nodes.some((node, index) => {
            const next = after.nodes[index];
            return (
                node !== next &&
                (node.id !== next.id || node.parentId !== next.parentId || node.title !== next.title || node.position.x !== next.position.x || node.position.y !== next.position.y || node.width !== next.width || node.height !== next.height)
            );
        })
    );
}

function snapshotsShareReferences(before: CanvasHistorySnapshot, after: CanvasHistorySnapshot) {
    return (
        (before.nodes === after.nodes || (before.nodes.length === after.nodes.length && before.nodes.every((node, index) => node === after.nodes[index]))) &&
        before.connections === after.connections &&
        before.chatSessions === after.chatSessions &&
        before.activeChatId === after.activeChatId &&
        before.canvasAppearance === after.canvasAppearance &&
        before.backgroundMode === after.backgroundMode &&
        before.showImageInfo === after.showImageInfo
    );
}

function createCanvasHistoryPatch(before: CanvasHistorySnapshot, after: CanvasHistorySnapshot): CanvasHistoryPatch | null {
    const patch: CanvasHistoryPatch = {};
    patch.nodes = createEntityPatch(before.nodes, after.nodes);
    patch.connections = createEntityPatch(before.connections, after.connections);
    patch.chatSessions = createEntityPatch(before.chatSessions, after.chatSessions);
    if (before.activeChatId !== after.activeChatId) patch.activeChatId = { before: before.activeChatId, after: after.activeChatId };
    if (before.canvasAppearance !== after.canvasAppearance) patch.canvasAppearance = { before: before.canvasAppearance, after: after.canvasAppearance };
    if (before.backgroundMode !== after.backgroundMode) patch.backgroundMode = { before: before.backgroundMode, after: after.backgroundMode };
    if (before.showImageInfo !== after.showImageInfo) patch.showImageInfo = { before: before.showImageInfo, after: after.showImageInfo };
    return Object.values(patch).some(Boolean) ? patch : null;
}

function createEntityPatch<T extends { id: string }>(before: T[], after: T[]): EntityPatch<T> | undefined {
    if (before === after) return undefined;
    const beforeById = new Map(before.map((item) => [item.id, item]));
    const afterById = new Map(after.map((item) => [item.id, item]));
    const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
    const changes: EntityChange<T>[] = [];
    ids.forEach((id) => {
        const beforeItem = beforeById.get(id);
        const afterItem = afterById.get(id);
        if (beforeItem !== afterItem) changes.push({ id, before: beforeItem, after: afterItem });
    });

    const beforeOrder = before.map((item) => item.id);
    const afterOrder = after.map((item) => item.id);
    const orderChanged = beforeOrder.length !== afterOrder.length || beforeOrder.some((id, index) => id !== afterOrder[index]);
    if (!changes.length && !orderChanged) return undefined;
    return {
        changes,
        beforeOrder: orderChanged ? beforeOrder : undefined,
        afterOrder: orderChanged ? afterOrder : undefined,
    };
}

function applyCanvasHistoryPatch(snapshot: CanvasHistorySnapshot, patch: CanvasHistoryPatch, side: "before" | "after"): CanvasHistorySnapshot {
    return {
        nodes: patch.nodes ? applyEntityPatch(snapshot.nodes, patch.nodes, side) : snapshot.nodes,
        connections: patch.connections ? applyEntityPatch(snapshot.connections, patch.connections, side) : snapshot.connections,
        chatSessions: patch.chatSessions ? applyEntityPatch(snapshot.chatSessions, patch.chatSessions, side) : snapshot.chatSessions,
        activeChatId: patch.activeChatId ? patch.activeChatId[side] : snapshot.activeChatId,
        canvasAppearance: patch.canvasAppearance ? patch.canvasAppearance[side] : snapshot.canvasAppearance,
        backgroundMode: patch.backgroundMode ? patch.backgroundMode[side] : snapshot.backgroundMode,
        showImageInfo: patch.showImageInfo ? patch.showImageInfo[side] : snapshot.showImageInfo,
    };
}

function applyEntityPatch<T extends { id: string }>(current: T[], patch: EntityPatch<T>, side: "before" | "after") {
    const byId = new Map(current.map((item) => [item.id, item]));
    patch.changes.forEach((change) => {
        const value = change[side];
        if (value) byId.set(change.id, value);
        else byId.delete(change.id);
    });

    // 成员增删时按补丁记录恢复精确顺序；仅内容变化时保留当前顺序，避免无意义数组抖动。
    const order = side === "before" ? patch.beforeOrder : patch.afterOrder;
    if (!order) return current.map((item) => byId.get(item.id)).filter((item): item is T => Boolean(item));
    return order.map((id) => byId.get(id)).filter((item): item is T => Boolean(item));
}
