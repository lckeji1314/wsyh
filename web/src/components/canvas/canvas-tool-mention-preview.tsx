// 工具标签详情只在点开时读取。非模态浮层复用编辑器表面与焦点令牌，明暗主题跟随画布。
import { useLayoutEffect, useMemo, useRef } from "react";
import { Popover } from "react-aria-components";
import { useQuery } from "@tanstack/react-query";
import { TextCursorInput, X } from "lucide-react";

import { useDismissPopupOnAnchorMove } from "@/hooks/use-dismiss-popup-on-anchor-move";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { assertCurrentUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { getTool } from "@/services/api/tools";
import "./canvas-tool-mention-preview.css";

export type ToolMentionTarget = {
    chip: HTMLElement;
    reference: CanvasResourceReference;
    session: UserSessionSnapshot;
    value: string;
    start: number;
    end: number;
};

type PreviewProps = {
    target: ToolMentionTarget;
    onClose: () => void;
    onExpand: (body: string) => void;
};

export function CanvasToolMentionPreview({ target, onClose, onExpand }: PreviewProps) {
    const { chip, reference, session } = target;
    const anchor = useMemo(() => ({ current: chip }), [chip]);
    const panel = useRef<HTMLDivElement>(null);
    useDismissPopupOnAnchorMove(true, anchor, onClose);
    const query = useQuery({
        queryKey: ["canvas-tools", session.scope, "prompt", session.version, reference.toolType, reference.toolId],
        queryFn: async ({ signal }) => {
            assertCurrentUserSession(session);
            if (!reference.toolId) throw new Error("工具已失效，请重新选择");
            const tool = await getTool(reference.toolId, { signal });
            assertCurrentUserSession(session);
            if (tool.id !== reference.toolId || tool.type !== reference.toolType || !tool.enabled || !tool.prompt?.trim()) throw new Error("工具已不可用，请重新选择");
            return tool;
        },
        retry: false,
        networkMode: "always",
        gcTime: 0,
        refetchOnWindowFocus: false,
    });

    useLayoutEffect(() => {
        if (!chip.isConnected || session.signal.aborted) {
            onClose();
            return;
        }
        panel.current?.focus({ preventScroll: true });
        const outside = (event: PointerEvent) => {
            if (event.target instanceof Node && !panel.current?.contains(event.target) && !chip.contains(event.target)) onClose();
        };
        // 相邻节点可能带完全相同的提示词，编辑器切换目标时不可沿用前一节点的预览。
        const owner = chip.closest("[data-composer-node-id]");
        const observer = owner ? new MutationObserver(onClose) : null;
        if (owner) observer?.observe(owner, { attributes: true, attributeFilter: ["data-composer-node-id"] });
        document.addEventListener("pointerdown", outside, true);
        session.signal.addEventListener("abort", onClose);
        return () => {
            observer?.disconnect();
            document.removeEventListener("pointerdown", outside, true);
            session.signal.removeEventListener("abort", onClose);
        };
    }, [chip, onClose, session]);

    const dismiss = () => {
        onClose();
        if (chip.isConnected) chip.focus({ preventScroll: true });
    };
    const expand = () => {
        try {
            assertCurrentUserSession(session);
        } catch {
            onClose();
            return;
        }
        if (query.data && !query.isError && !query.isFetching) onExpand(query.data.prompt);
    };

    return (
        <Popover
            isOpen
            isNonModal
            triggerRef={anchor}
            placement="top"
            className="canvas-tool-mention-preview thin-scrollbar"
            style={{ zIndex: "var(--z-dialog-menu)" }}
            onOpenChange={(open) => {
                if (!open) onClose();
            }}
        >
            <div
                ref={panel}
                role="dialog"
                tabIndex={-1}
                aria-label={`${reference.label}提示词`}
                data-canvas-resource-mention-menu
                data-canvas-no-zoom
                data-canvas-wheel-scroll
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                onWheel={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Escape") {
                        event.preventDefault();
                        dismiss();
                    }
                }}
            >
                <header>
                    <strong className="truncate">{query.data?.label || reference.label}</strong>
                    <button type="button" aria-label="关闭提示词预览" onClick={dismiss}>
                        <X aria-hidden />
                    </button>
                </header>
                {query.isError ? (
                    <div role="alert">
                        <p>无法读取工具提示词，请重试或重新选择工具。</p>
                        <button type="button" onClick={() => void query.refetch()}>
                            重试
                        </button>
                    </div>
                ) : !query.data || query.isFetching ? (
                    <p role="status">正在读取提示词…</p>
                ) : (
                    <>
                        <p className="thin-scrollbar" tabIndex={0}>
                            {query.data.prompt}
                        </p>
                        <button type="button" onClick={expand}>
                            <TextCursorInput aria-hidden />
                            展开为文本
                        </button>
                    </>
                )}
            </div>
        </Popover>
    );
}
