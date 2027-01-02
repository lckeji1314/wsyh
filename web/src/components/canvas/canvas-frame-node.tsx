import React, { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent } from "react";
import { agentNodeEntranceDelay } from "@/lib/canvas/agent-canvas-entrance";
import { isCanvasNodeGenerating } from "@/lib/canvas/canvas-node-task-state";
import { ChevronDown, ChevronRight, Pencil, Video } from "lucide-react";
import { useTranslation } from "react-i18next";

import { CometCard } from "@/components/ui/aceternity/comet-card";
import { CanvasFolderPreview } from "@/components/canvas/canvas-folder-preview";
import { CanvasNodeTitleInput } from "@/components/canvas/canvas-node";
import { CanvasNodeImageThumbnail } from "@/components/canvas/canvas-node-media-content";
import { CanvasVideoPreviewImage } from "@/components/canvas/canvas-video-preview-image";
import { FRAME_HEADER_HEIGHT, isCanvasFolderNode } from "@/lib/canvas/canvas-frame";
import type { NodeResizeCorner } from "@/lib/canvas/node-resize-geometry";
import { useCanvasNodeResizeStyle } from "./canvas-node-resize-motion";
import { useCanvasNodeResize } from "./use-canvas-node-resize";
import type { CanvasNodeRenderLOD } from "@/lib/canvas/canvas-node-lod";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType, type CanvasFolderStyle, type CanvasFolderTheme, type CanvasNodeData, type Position } from "@/types/canvas";

export const CanvasFrameNode = React.memo(function CanvasFrameNode({
    data,
    renderLOD = "full",
    dragOffset,
    childNodes,
    scale,
    isSelected,
    isDimmed = false,
    isDropTarget,
    onMouseDown,
    onResize,
    onToggleCollapsed,
    onFolderStyleChange,
    onFolderThemeChange = () => undefined,
    onTitleChange,
    onContextMenu,
    readOnly = false,
    onHoverStart,
    onHoverEnd,
}: {
    data: CanvasNodeData;
    dragOffset?: Position;
    childNodes: CanvasNodeData[];
    renderLOD?: CanvasNodeRenderLOD;
    scale: number;
    isSelected: boolean;
    isDimmed?: boolean;
    isDropTarget: boolean;
    onMouseDown: (event: ReactMouseEvent, nodeId: string) => void;
    onResize: (nodeId: string, width: number, height: number, position?: Position) => void;
    onToggleCollapsed: (nodeId: string) => void;
    onFolderStyleChange: (nodeId: string, style: CanvasFolderStyle) => void;
    onFolderThemeChange?: (nodeId: string, theme: CanvasFolderTheme) => void;
    onTitleChange: (nodeId: string, title: string) => void;
    onContextMenu: (event: ReactMouseEvent, nodeId: string) => void;
    readOnly?: boolean;
    onHoverStart?: (nodeId: string) => void;
    onHoverEnd?: (nodeId: string) => void;
}) {
    const theme = canvasThemes[useActiveTheme()];
    const collapsed = Boolean(data.metadata?.frame?.collapsed);
    const folder = isCanvasFolderNode(data);
    const { t } = useTranslation();
    const [editing, setEditing] = useState(false);
    const [hovered, setHovered] = useState(false);
    const titleEditable = !readOnly && !data.metadata?.locked && !data.metadata?.folder?.assetFolderId;
    const frameRef = useRef<HTMLDivElement>(null);
    useCanvasNodeResizeStyle(frameRef, data, dragOffset);

    useEffect(() => {
        if (!titleEditable || (folder && collapsed)) setEditing(false);
    }, [titleEditable, folder, collapsed]);

    const canResize = !readOnly && !collapsed && isSelected && !data.metadata?.locked;
    const childBounds = useMemo(() => {
        if (!canResize || !childNodes.length) return null;
        let left = Infinity;
        let top = Infinity;
        let right = -Infinity;
        let bottom = -Infinity;
        for (const node of childNodes) {
            left = Math.min(left, node.position.x);
            top = Math.min(top, node.position.y);
            right = Math.max(right, node.position.x + node.width);
            bottom = Math.max(bottom, node.position.y + node.height);
        }
        return { left, top, right, bottom };
    }, [canResize, childNodes]);

    const startResize = useCanvasNodeResize(data, scale, null, onResize, readOnly || collapsed, childBounds);

    const active = isSelected || isDropTarget;
    const linkedFolder = Boolean(data.metadata?.folder?.assetFolderId);
    const fullDetail = renderLOD === "full" || hovered || editing;
    const [entranceDelay] = useState(() => agentNodeEntranceDelay(data.id));
    // Agent 搭看板时按幕给背板着色；只认语义色名，具体颜色由主题样式决定。
    const frameColor = data.metadata?.frame?.color;

    return (
        <div
            ref={frameRef}
            data-node-id={data.id}
            data-canvas-dimmed={isDimmed || undefined}
            data-node-lod={fullDetail ? "full" : renderLOD}
            data-agent-enter={entranceDelay === null ? undefined : "true"}
            data-frame-color={frameColor || undefined}
            role={folder && collapsed ? "group" : undefined}
            tabIndex={folder && collapsed ? 0 : undefined}
            aria-label={folder && collapsed ? t("canvasB.frameNode.folderAriaLabel", { title: data.title, count: childNodes.length }) : undefined}
            className={`canvas-frame-node absolute z-0 select-none${folder && collapsed ? " canvas-folder-node" : ""} ${dragOffset ? "cursor-grabbing" : "cursor-default"}`}
            style={
                {
                    transform: `translate(${data.position.x + (dragOffset?.x || 0)}px, ${data.position.y + (dragOffset?.y || 0)}px)`,
                    width: data.width,
                    height: data.height,
                    contain: "layout style",
                    ...(entranceDelay === null ? {} : { "--agent-enter-delay": `${entranceDelay}ms` }),
                } as CSSProperties
            }
            onMouseDown={(event) => onMouseDown(event, data.id)}
            onPointerDown={(event) => {
                if (event.pointerType === "touch") onMouseDown(event, data.id);
            }}
            onDoubleClick={(event) => {
                if (!collapsed || (event.target instanceof Element && event.target.closest("button,input"))) return;
                event.stopPropagation();
                onToggleCollapsed(data.id);
            }}
            onContextMenu={(event) => onContextMenu(event, data.id)}
            onKeyDown={(event) => {
                if (!folder || !collapsed || (event.target instanceof Element && event.target.closest("button,input"))) return;
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                onToggleCollapsed(data.id);
            }}
            onMouseEnter={() => {
                setHovered(true);
                onHoverStart?.(data.id);
            }}
            onMouseLeave={() => {
                setHovered(false);
                onHoverEnd?.(data.id);
            }}
        >
            <FrameSurface
                simple={!folder && !collapsed}
                preview={!fullDetail}
                className={folder && collapsed ? "canvas-folder-shell overflow-visible" : `canvas-frame-shell overflow-hidden rounded-[var(--dock-radius)] border${folder ? " canvas-folder-expanded" : ""}`}
                hoverLocked={!collapsed || editing || Boolean(dragOffset) || scale < 0.32}
                style={{
                    background: folder && collapsed ? "transparent" : active ? theme.frame.activeFill : theme.frame.fill,
                    borderColor: folder && collapsed ? "transparent" : active ? theme.frame.activeStroke : theme.frame.stroke,
                    borderWidth: folder && collapsed ? 0 : 1 / Math.max(scale, 0.05),
                    boxShadow: !fullDetail || (folder && collapsed) ? "none" : isSelected ? `0 0 0 ${1 / Math.max(scale, 0.05)}px ${theme.frame.activeStroke}33, 0 24px 72px ${theme.spatial.shadow}` : `0 18px 54px ${theme.spatial.shadow}`,
                }}
            >
                {!fullDetail ? (
                    <div className="relative z-10 flex h-full w-full items-center justify-center rounded-[var(--node-radius)]" style={{ background: theme.frame.fill, color: theme.node.text }}>
                        {data.title} · {childNodes.length}
                    </div>
                ) : folder && collapsed ? (
                    // 素材库目录是单一事实源；画布节点只负责浏览和调用，避免本地改名后被同步结果覆盖。
                    <CanvasFolderPreview
                        data={data}
                        childNodes={childNodes}
                        active={active}
                        isDropTarget={isDropTarget}
                        readOnly={readOnly || linkedFolder}
                        onToggleCollapsed={onToggleCollapsed}
                        onTitleChange={onTitleChange}
                        onStyleChange={onFolderStyleChange}
                        onThemeChange={onFolderThemeChange}
                    />
                ) : (
                    <>
                        <div className="pointer-events-auto absolute inset-x-0 top-0 z-10 flex items-center gap-2 px-2" style={{ height: FRAME_HEADER_HEIGHT, color: theme.node.text }}>
                            <button
                                type="button"
                                className="grid size-8 shrink-0 place-items-center rounded-md transition-colors hover:bg-black/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 dark:hover:bg-white/10"
                                style={{ outlineColor: theme.frame.activeStroke }}
                                aria-label={collapsed ? t("canvasB.frameNode.expandBoard") : t("canvasB.frameNode.collapseBoard")}
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onToggleCollapsed(data.id);
                                }}
                            >
                                {collapsed ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}
                            </button>
                            {editing && titleEditable ? (
                                <CanvasNodeTitleInput
                                    node={data}
                                    label={t("canvasB.folderCard.renameTitle", { title: data.title })}
                                    emptyTitle={folder ? t("canvasB.common.untitledFolder") : t("canvasB.common.untitledBoard")}
                                    onTitleChange={onTitleChange}
                                    onClose={() => setEditing(false)}
                                    className="h-7 min-w-0 flex-1 rounded border bg-transparent px-2 text-sm font-semibold focus-visible:outline focus-visible:outline-1"
                                    style={{ borderColor: theme.frame.activeStroke, color: theme.node.text, outlineColor: theme.frame.activeStroke }}
                                />
                            ) : titleEditable ? (
                                <button
                                    type="button"
                                    className="group flex h-7 min-w-0 items-center gap-1 rounded text-left text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1"
                                    style={{ outlineColor: theme.frame.activeStroke }}
                                    title={t("canvasB.folderPreview.clickToRename", { title: data.title })}
                                    aria-label={t("canvasB.folderCard.renameTitle", { title: data.title })}
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onPointerDown={(event) => event.stopPropagation()}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        setEditing(true);
                                    }}
                                >
                                    <span className="truncate">{data.title}</span>
                                    <Pencil className="size-3 shrink-0 opacity-60 group-hover:opacity-100" aria-hidden="true" />
                                </button>
                            ) : (
                                <span className="min-w-0 truncate text-sm font-semibold" title={data.title}>
                                    {data.title}
                                </span>
                            )}
                            <span className="ml-auto shrink-0 pr-1 text-[var(--fs-label)] tabular-nums" style={{ color: theme.node.muted }}>
                                {childNodes.length}
                            </span>
                        </div>

                        {collapsed ? <FramePreview nodes={childNodes} frame={data} theme={theme} /> : null}
                    </>
                )}
            </FrameSurface>
            {canResize ? (
                <>
                    <ResizeHandle corner="top-left" scale={scale} theme={theme} onPointerDown={startResize} />
                    <ResizeHandle corner="top-right" scale={scale} theme={theme} onPointerDown={startResize} />
                    <ResizeHandle corner="bottom-left" scale={scale} theme={theme} onPointerDown={startResize} />
                    <ResizeHandle corner="bottom-right" scale={scale} theme={theme} onPointerDown={startResize} />
                </>
            ) : null}
        </div>
    );
});

// 展开的普通背板始终禁用 3D 跟随。保留原渐变与内容层级，省去逐块创建的弹簧、透视容器和失焦订阅。
function FrameSurface({
    simple,
    preview,
    hoverLocked,
    className,
    style,
    children,
}: {
    simple: boolean;
    preview: boolean;
    hoverLocked: boolean;
    className: string;
    style: { background: string; borderColor: string; borderWidth: number; boxShadow: string };
    children: React.ReactNode;
}) {
    if (!simple) {
        return (
            <CometCard containerClassName="h-full w-full" className={className} disabled data-canvas-frame-hover-locked={hoverLocked ? "true" : "false"} style={style}>
                {children}
            </CometCard>
        );
    }
    return (
        <div className={`aceternity-comet-card relative h-full w-full ${className}`} data-comet-active="false" data-canvas-frame-hover-locked="true" style={style}>
            {preview ? children : <div className="relative z-10 h-full w-full rounded-[inherit]">{children}</div>}
        </div>
    );
}

function FramePreview({ nodes, frame, theme }: { nodes: CanvasNodeData[]; frame: CanvasNodeData; theme: CanvasTheme }) {
    const { t } = useTranslation();
    const { running, failed } = useMemo(() => {
        let running = 0;
        let failed = 0;
        for (const node of nodes) {
            if (isCanvasNodeGenerating(node)) running++;
            else if (node.metadata?.taskStatus === "failed" || (node.metadata?.status === "error" && node.metadata.taskStatus !== "cancelled" && node.metadata.taskStatus !== "succeeded")) failed++;
        }
        return { running, failed };
    }, [nodes]);
    const hasTasks = running + failed > 0;
    const layout = useMemo(() => {
        if (!nodes.length) return [];
        const previewNodes = nodes.slice(0, 24);
        const left = Math.min(...previewNodes.map((node) => node.position.x));
        const top = Math.min(...previewNodes.map((node) => node.position.y));
        const right = Math.max(...previewNodes.map((node) => node.position.x + node.width));
        const bottom = Math.max(...previewNodes.map((node) => node.position.y + node.height));
        const width = Math.max(right - left, 1);
        const height = Math.max(bottom - top, 1);
        const previewWidth = Math.max(frame.width - 16, 1);
        const previewHeight = Math.max(frame.height - FRAME_HEADER_HEIGHT - 8 - (hasTasks ? 24 : 0), 1);
        const scale = Math.min(previewWidth / width, previewHeight / height);
        const offsetX = (previewWidth - width * scale) / 2;
        const offsetY = (previewHeight - height * scale) / 2;
        return previewNodes.map((node) => ({
            node,
            left: offsetX + (node.position.x - left) * scale,
            top: offsetY + (node.position.y - top) * scale,
            width: Math.max(node.width * scale, 12),
            height: Math.max(node.height * scale, 10),
        }));
    }, [frame.height, frame.width, nodes, hasTasks]);

    return (
        <div className="pointer-events-none absolute inset-x-2 bottom-2 overflow-hidden rounded-md" style={{ top: FRAME_HEADER_HEIGHT, background: theme.frame.preview }}>
            {layout.length ? (
                layout.map(({ node, ...style }) => {
                    return (
                        <div key={node.id} className="absolute overflow-hidden rounded-[var(--r-xs)] border" style={{ ...style, background: theme.node.fill, borderColor: theme.node.stroke }}>
                            {node.type === CanvasNodeType.Image ? <CanvasNodeImageThumbnail node={node} /> : null}
                            {node.type === CanvasNodeType.Video ? (
                                <CanvasVideoPreviewImage node={node} alt="" className="h-full w-full object-cover" loading="lazy" decoding="async" draggable={false} fallback={<Video className="m-auto size-4 h-full opacity-40" />} />
                            ) : null}
                            {node.type === CanvasNodeType.Text ? (
                                <div className="line-clamp-3 p-1 text-[var(--fs-nano)] leading-[9px]" style={{ color: theme.node.text }}>
                                    {node.metadata?.content || node.title}
                                </div>
                            ) : null}
                            {node.type === CanvasNodeType.Script ? (
                                <div className="p-1 text-[var(--fs-nano)] leading-[9px]" style={{ color: theme.node.text }}>
                                    {t("canvasB.frameNode.scriptSummary", { count: node.metadata?.storyboard?.rows.length || 0 })}
                                </div>
                            ) : null}
                        </div>
                    );
                })
            ) : (
                <div className="grid h-full place-items-center text-[var(--fs-label)]" style={{ color: theme.node.faint }}>
                    {t("canvasB.frameNode.emptyBoard")}
                </div>
            )}
            {hasTasks ? (
                <div role="status" className="absolute inset-x-0 bottom-0 flex h-6 items-center justify-center gap-3 text-[var(--fs-label)] font-medium tabular-nums" style={{ color: theme.node.text, background: theme.toolbar.panel }}>
                    {running > 0 ? (
                        <span className="inline-flex items-center gap-1">
                            <span className="size-1.5 rounded-full bg-status-warning" aria-hidden />
                            {t("canvasB.frameNode.runningCount", { count: running })}
                        </span>
                    ) : null}
                    {failed > 0 ? (
                        <span className="inline-flex items-center gap-1">
                            <span className="size-1.5 rounded-full bg-status-error" aria-hidden />
                            {t("canvasB.frameNode.failedCount", { count: failed })}
                        </span>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

function ResizeHandle({ corner, scale, theme, onPointerDown }: { corner: NodeResizeCorner; scale: number; theme: CanvasTheme; onPointerDown: (event: React.PointerEvent<HTMLElement>, corner: NodeResizeCorner) => void }) {
    const { t } = useTranslation();
    const inverseScale = 1 / Math.max(scale, 0.05);
    const size = 14 * inverseScale;
    const offset = -size / 2;
    const fromTop = corner.includes("top");
    const fromLeft = corner.includes("left");
    const cursor = corner === "top-left" || corner === "bottom-right" ? "nwse-resize" : "nesw-resize";

    return (
        <button
            type="button"
            aria-label={t("canvasB.frameNode.resizeBoard")}
            className="pointer-events-auto absolute z-20 touch-none rounded-sm shadow-sm"
            style={{
                top: fromTop ? offset : undefined,
                bottom: fromTop ? undefined : offset,
                left: fromLeft ? offset : undefined,
                right: fromLeft ? undefined : offset,
                width: size,
                height: size,
                cursor,
                background: theme.frame.activeStroke,
                border: `${2 * inverseScale}px solid ${theme.canvas.background}`,
            }}
            onPointerDown={(event) => onPointerDown(event, corner)}
            onMouseDown={(event) => event.stopPropagation()}
        />
    );
}
