import { useEffect, type Dispatch, type SetStateAction } from "react";

import type { CanvasNodeData, ContextMenuState } from "@/types/canvas";

type UseCanvasKeyboardOptions = {
    enabled?: boolean;
    nodesRef: { current: CanvasNodeData[] };
    selectedNodeIdsRef: { current: Set<string> };
    selectedConnectionId: string | null;
    setSelectedNodeIds: Dispatch<SetStateAction<Set<string>>>;
    setSelectedConnectionId: Dispatch<SetStateAction<string | null>>;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState | null>>;
    setShortcutRequestNonce: Dispatch<SetStateAction<number>>;
    setInfoNodeId: Dispatch<SetStateAction<string | null>>;
    setCropNodeId: Dispatch<SetStateAction<string | null>>;
    setRegionEditNodeId: Dispatch<SetStateAction<string | null>>;
    setAnnotationNodeId: Dispatch<SetStateAction<string | null>>;
    saveCanvasProject: (options?: { requireRemote?: boolean }) => unknown;
    zoomToActualSize: () => void;
    fitCanvasContent: () => void;
    fitCanvasSelection: () => void;
    undoCanvas: () => void;
    redoCanvas: () => void;
    cancelSelectionBox: () => void;
    copySelectedNodes: () => void;
    duplicateNode?: (id: string) => void;
    duplicateSelection?: (ids: Set<string>) => void;
    nudgeSelection?: (event: KeyboardEvent) => boolean;
    pasteCopiedNodes: () => boolean;
    restoreCopiedNodesFromText: (value: string) => boolean;
    shouldPreferCopiedNodes: () => boolean;
    pasteSystemClipboard: (position?: undefined, clipboardEvent?: ClipboardEvent | null) => Promise<boolean> | boolean;
    deleteNodes: (ids: Set<string>) => void;
    deleteConnection: (connectionId: string) => void;
    deselectCanvas: () => void;
    zoomCanvasIn: () => void;
    zoomCanvasOut: () => void;
    focusMode: boolean;
    exitFocusMode: () => void;
    toggleFocusMode: () => void;
    onOpenSearch: () => void;
    beginBatchConnection: () => void;
};

type TextSelectionLike = {
    isCollapsed: boolean;
    rangeCount: number;
    toString(): string;
};

export function hasCanvasTextSelection(selection: TextSelectionLike | null | undefined) {
    return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.toString());
}

// AntD 可能保留已关闭的浮层 DOM，不能只判断元素存在。
function hasCanvasFocusOverlay() {
    return Array.from(
        document.querySelectorAll<HTMLElement>(".ant-modal-wrap, .ant-dropdown, .ant-select-dropdown, .ant-picker-dropdown, .ant-popover, [data-canvas-context-menu], [data-canvas-onboarding-ui], [data-connection-create-menu], [role='dialog']"),
    ).some((overlay) => overlay.getClientRects().length > 0 && window.getComputedStyle(overlay).visibility !== "hidden" && !overlay.closest('[hidden], [aria-hidden="true"], [inert]'));
}

export function useCanvasKeyboard({
    enabled = true,
    nodesRef,
    selectedNodeIdsRef,
    selectedConnectionId,
    setSelectedNodeIds,
    setSelectedConnectionId,
    setContextMenu,
    setShortcutRequestNonce,
    setInfoNodeId,
    setCropNodeId,
    setRegionEditNodeId,
    setAnnotationNodeId,
    saveCanvasProject,
    zoomToActualSize,
    fitCanvasContent,
    fitCanvasSelection,
    undoCanvas,
    redoCanvas,
    cancelSelectionBox,
    copySelectedNodes,
    duplicateNode,
    duplicateSelection,
    nudgeSelection,
    pasteCopiedNodes,
    restoreCopiedNodesFromText,
    shouldPreferCopiedNodes,
    pasteSystemClipboard,
    deleteNodes,
    deleteConnection,
    deselectCanvas,
    zoomCanvasIn,
    zoomCanvasOut,
    focusMode,
    exitFocusMode,
    toggleFocusMode,
    onOpenSearch,
    beginBatchConnection,
}: UseCanvasKeyboardOptions) {
    useEffect(() => {
        if (!enabled) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            // 拉伸手柄先消费 Esc，保留原选择和已打开的节点面板。
            if (event.key === "Escape" && (event.defaultPrevented || document.querySelector('[data-canvas-node-resizing="true"]'))) return;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest(".canvas-node-toolbar, .canvas-node-toolbar-menu, [data-canvas-onboarding-ui], .ant-modal-wrap, .ant-dropdown, .ant-popover, [role='dialog']")) return;
            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;
            const isTextEditingTarget = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || Boolean(target?.closest("[contenteditable='true']"));
            if ((isModifierShortcut || (!isTextEditingTarget && (key === "delete" || key === "backspace" || key === "?" || (event.altKey && key === "l")))) && hasCanvasFocusOverlay()) return;

            if (isModifierShortcut && !event.altKey && (key === "+" || key === "=" || event.code === "NumpadAdd")) {
                event.preventDefault();
                if (!isTextEditingTarget) zoomCanvasIn();
                return;
            }
            if (isModifierShortcut && !event.altKey && (key === "-" || key === "_" || event.code === "NumpadSubtract")) {
                event.preventDefault();
                if (!isTextEditingTarget) zoomCanvasOut();
                return;
            }
            if (isModifierShortcut && !event.altKey && (key === "0" || event.code === "Numpad0")) {
                event.preventDefault();
                if (!isTextEditingTarget) zoomToActualSize();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "s") {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) {
                    // 捕获阶段早于输入框的键盘事件，先让失焦提交标题到 nodesRef。
                    if (target instanceof HTMLInputElement && target.hasAttribute("data-canvas-title-input")) {
                        if (event.isComposing) return;
                        target.blur();
                    }
                    void saveCanvasProject({ requireRemote: false });
                }
                return;
            }
            // Ctrl/Cmd+F is the normal shortcut; Ctrl/Cmd+F5 is also accepted
            // for canvas users whose browser or desktop maps search to F5.
            if (isModifierShortcut && !event.altKey && (key === "f" || event.code === "F5")) {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) {
                    if (event.shiftKey) toggleFocusMode();
                    else onOpenSearch();
                }
                return;
            }
            if (isTextEditingTarget) return;
            const isCanvasControlTarget = Boolean(target?.closest("[data-canvas-no-zoom]"));
            // 清空确认框关闭后焦点回到主工具栏，仍可直接撤销清空。
            const toolbarHistory = (key === "z" || key === "y") && target?.closest(".canvas-main-toolbar");
            if (isCanvasControlTarget && !(isModifierShortcut && !event.altKey && (key === "c" || key === "v" || toolbarHistory))) return;
            const duplicate = isModifierShortcut && !event.altKey && !event.shiftKey && key === "d";
            const nudge = !isModifierShortcut && !event.altKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key);
            if (duplicate || nudge) {
                const selected = selectedNodeIdsRef.current;
                if (!selected.size || event.defaultPrevented || event.isComposing || hasCanvasTextSelection(window.getSelection())) return;
                if (target?.closest("button, a[href], video, audio, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='slider'], [role='button'], [role='menu'], [role='listbox'], [data-canvas-wheel-scroll]")) return;
                if ((nudge && hasCanvasFocusOverlay()) || document.querySelector('[data-canvas-node-resizing="true"]')) return;
                if (duplicate) {
                    if (document.querySelector('[data-canvas-node-dragging="true"]') || !(selected.size === 1 ? duplicateNode : duplicateSelection)) return;
                    event.preventDefault();
                    if (event.repeat) return;
                    if (selected.size === 1) duplicateNode?.([...selected][0]);
                    else duplicateSelection?.(new Set(selected));
                } else if (nudgeSelection?.(event)) event.preventDefault();
                return;
            }
            if (event.altKey && !isModifierShortcut && key === "l") {
                event.preventDefault();
                if (!event.repeat && selectedNodeIdsRef.current.size > 0) beginBatchConnection();
                return;
            }
            if (event.key === "?" && !isModifierShortcut && !event.altKey) {
                event.preventDefault();
                setShortcutRequestNonce((value) => value + 1);
                return;
            }
            if (isModifierShortcut && !event.altKey && (key === "1" || key === "2" || key === "3")) {
                event.preventDefault();
                if (key === "1") zoomToActualSize();
                else if (key === "2") fitCanvasContent();
                else fitCanvasSelection();
                return;
            }
            if (isModifierShortcut && !event.altKey && key === "z") {
                event.preventDefault();
                if (event.shiftKey) redoCanvas();
                else undoCanvas();
                return;
            }
            if (isModifierShortcut && !event.altKey && key === "y") {
                event.preventDefault();
                redoCanvas();
                return;
            }
            if (isModifierShortcut && !event.altKey && key === "a") {
                event.preventDefault();
                setSelectedNodeIds(new Set(nodesRef.current.map((node) => node.id)));
                setSelectedConnectionId(null);
                setContextMenu(null);
                cancelSelectionBox();
                return;
            }
            if (isModifierShortcut && !event.altKey && key === "c") {
                if (hasCanvasTextSelection(window.getSelection())) return;
                event.preventDefault();
                copySelectedNodes();
                return;
            }
            if (isModifierShortcut && !event.altKey && key === "v") {
                // 有些浏览器/焦点状态不会继续派发 paste 事件；内部节点复制必须有 keydown 兜底。
                if (shouldPreferCopiedNodes()) {
                    event.preventDefault();
                    if (pasteCopiedNodes()) return;
                    void navigator.clipboard
                        ?.readText?.()
                        .then((text) => {
                            if (restoreCopiedNodesFromText(text)) pasteCopiedNodes();
                        })
                        .catch(() => undefined);
                }
                return;
            }
            if (event.key === "Delete" || event.key === "Backspace") {
                if (selectedNodeIdsRef.current.size) deleteNodes(new Set(selectedNodeIdsRef.current));
                else if (selectedConnectionId) deleteConnection(selectedConnectionId);
            }
            if (event.key === "Escape") {
                // 先让可见浮层处理 Esc，避免关闭弹窗时连底层选择和播放一起取消。
                if (hasCanvasFocusOverlay()) return;
                if (focusMode && !selectedNodeIdsRef.current.size) {
                    event.stopPropagation();
                    exitFocusMode();
                    return;
                }
                deselectCanvas();
                setInfoNodeId(null);
                setCropNodeId(null);
                setRegionEditNodeId(null);
                setAnnotationNodeId(null);
            }
        };

        const handlePaste = (event: ClipboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("[data-canvas-onboarding-ui], .ant-modal-wrap, .ant-dropdown, .ant-popover, [role='dialog']") || hasCanvasFocusOverlay()) return;
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true']")) return;
            // 节点标记写入失败或仍在写入时避开旧系统图片，其余情况保持系统内容优先。
            event.preventDefault();
            const text = event.clipboardData?.getData("text/plain") || "";
            if (text && restoreCopiedNodesFromText(text) && pasteCopiedNodes()) return;
            if (shouldPreferCopiedNodes() && pasteCopiedNodes()) return;
            void (async () => {
                const handled = await pasteSystemClipboard(undefined, event);
                if (!handled) pasteCopiedNodes();
            })();
        };

        window.addEventListener("keydown", handleKeyDown, true);
        window.addEventListener("paste", handlePaste, true);
        return () => {
            window.removeEventListener("keydown", handleKeyDown, true);
            window.removeEventListener("paste", handlePaste, true);
        };
    }, [
        enabled,
        beginBatchConnection,
        cancelSelectionBox,
        copySelectedNodes,
        deleteConnection,
        deleteNodes,
        deselectCanvas,
        duplicateNode,
        duplicateSelection,
        exitFocusMode,
        fitCanvasContent,
        fitCanvasSelection,
        focusMode,
        nodesRef,
        nudgeSelection,
        onOpenSearch,
        pasteCopiedNodes,
        pasteSystemClipboard,
        redoCanvas,
        restoreCopiedNodesFromText,
        saveCanvasProject,
        selectedConnectionId,
        selectedNodeIdsRef,
        setAnnotationNodeId,
        setContextMenu,
        setCropNodeId,
        setInfoNodeId,
        setRegionEditNodeId,
        setSelectedConnectionId,
        setSelectedNodeIds,
        setShortcutRequestNonce,
        shouldPreferCopiedNodes,
        toggleFocusMode,
        undoCanvas,
        zoomCanvasIn,
        zoomCanvasOut,
        zoomToActualSize,
    ]);
}
