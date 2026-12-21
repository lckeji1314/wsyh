import { memo } from "react";
import { useTranslation } from "react-i18next";
import { AudioLines, Clock3, FileText, Image, Layers, Pencil, Search, X } from "lucide-react";

import { CanvasVideoPreviewImage } from "@/components/canvas/canvas-video-preview-image";
import { CanvasNodeImageThumbnail } from "@/components/canvas/canvas-node-media-content";
import { WorkspaceState } from "@/components/layout/workspace-state";
import { canvasNodeMaterialSummary, canvasNodeSearchContext, canvasNodeSearchTimes } from "@/lib/canvas/canvas-node-search";
import type { AiConfig } from "@/stores/use-config-store";
import { getNodeListLabel } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { currentLocale, translate } from "@/i18n";
import { Video as CanvasVideoIcon } from "lucide-react";

export function CanvasWorkspaceNodeListPanel({
    nodes,
    config,
    results,
    query,
    deferredQuery,
    selectedNodeIds,
    onQueryChange,
    onFocus,
}: {
    nodes: CanvasNodeData[];
    config: AiConfig;
    results: CanvasNodeData[];
    query: string;
    deferredQuery: string;
    selectedNodeIds: Set<string>;
    onQueryChange: (value: string) => void;
    onFocus: (nodeId: string) => void;
}) {
    const { t } = useTranslation();
    return (
        <>
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-2">
                <Layers className="size-3.5 shrink-0" />
                <span className="truncate text-xs font-semibold">{t("canvasC.nodeList.title")}</span>
                <span className="tabular-nums text-foreground/70">{nodes.length.toLocaleString(currentLocale())}</span>
            </header>
            <div className="shrink-0 border-b border-border/70 p-2">
                <label className="flex h-8 items-center gap-2 rounded-[var(--r-md)] bg-foreground/[.045] px-2 focus-within:ring-2 focus-within:ring-[var(--workspace-accent-soft)]">
                    <Search className="size-3.5 shrink-0 text-foreground/70" />
                    <input
                        value={query}
                        onChange={(event) => onQueryChange(event.target.value)}
                        className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-foreground/65"
                        placeholder={t("canvasC.nodeList.searchPlaceholder")}
                        aria-label={t("canvasC.nodeList.searchLabel")}
                    />
                    {query ? (
                        <button type="button" onClick={() => onQueryChange("")} className="grid size-5 shrink-0 place-items-center rounded text-foreground/70 hover:bg-surface-hover hover:text-foreground" aria-label={t("canvasC.nodeList.clearSearch")}>
                            <X className="size-3" />
                        </button>
                    ) : null}
                </label>
                <div role="status" className="mt-1 px-0.5 text-[var(--fs-micro)] tabular-nums text-muted-foreground">
                    {deferredQuery.trim() ? t("canvasC.nodeList.found", { count: results.length.toLocaleString(currentLocale()) }) : t("canvasC.nodeList.recent", { count: results.length.toLocaleString(currentLocale()) })}
                </div>
            </div>
            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain py-1" role="listbox" aria-label={t("canvasC.nodeList.listLabel")}>
                {results.length ? (
                    results.map((node) => <CanvasNodeListItem key={node.id} node={node} config={config} active={selectedNodeIds.has(node.id)} onSelect={() => onFocus(node.id)} />)
                ) : (
                    <WorkspaceState icon="canvas" compact title={t("canvasC.nodeList.emptyTitle")} description={t("canvasC.nodeList.emptyDescription")} />
                )}
            </div>
        </>
    );
}

const CanvasNodeListItem = memo(function CanvasNodeListItem({ node, config, active, onSelect }: { node: CanvasNodeData; config: AiConfig; active: boolean; onSelect: () => void }) {
    const times = canvasNodeSearchTimes(node);
    const materialSummary = canvasNodeMaterialSummary(node, config);
    const context = canvasNodeSearchContext(node);
    return (
        <button
            type="button"
            role="option"
            aria-selected={active}
            className="grid w-full grid-cols-[44px_minmax(0,1fr)] items-center gap-2 rounded-[var(--r-md)] px-2 py-2 text-left transition-[background-color,box-shadow] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35"
            style={{
                background: active ? "var(--surface-active)" : undefined,
                boxShadow: active ? "inset 0 0 0 1px color-mix(in srgb, var(--foreground) 10%, transparent)" : undefined,
                contentVisibility: "auto",
                containIntrinsicSize: "48px",
            }}
            onClick={onSelect}
        >
            <CanvasNodeListThumbnail node={node} />
            <span className="min-w-0 self-center">
                <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate text-xs font-medium leading-4 text-foreground" title={node.title}>
                        {node.title || getNodeListLabel(node.type)}
                    </span>
                </span>
                <span className="mt-0.5 block truncate text-[var(--fs-label)] leading-3 text-foreground/70" title={materialSummary}>
                    {materialSummary}
                </span>
                <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[var(--fs-label)] leading-3 text-foreground/70">
                    <Clock3 className="size-2.5 shrink-0" />
                    <span className="mt-0.5 block text-[var(--fs-label)] tabular-nums text-foreground/70" title={fullTime(times.updatedAt)}>
                        {times.updatedLabel}
                    </span>
                </span>
            </span>
        </button>
    );
});

export function CanvasNodeListThumbnail({ node, large = false }: { node: CanvasNodeData; large?: boolean }) {
    const preview = node.metadata?.drawingPreviewUrl || node.metadata?.characterCoverUrl || node.metadata?.folder?.themeCover;
    const isImage = node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Panorama || node.type === CanvasNodeType.ColorGrade;
    const size = large ? "h-11 w-16" : "h-9 w-11";
    const commonClass = `${size} overflow-hidden rounded-[var(--r-sm)] border`;
    const commonStyle = { borderColor: "color-mix(in srgb, var(--foreground) 9%, transparent)", background: "color-mix(in srgb, var(--foreground) 5%, transparent)" };
    const Icon = isImage ? Image : node.type === CanvasNodeType.Video ? CanvasVideoIcon : node.type === CanvasNodeType.Audio ? AudioLines : node.type === CanvasNodeType.Drawing ? Pencil : FileText;
    const icon = <Icon aria-hidden="true" className={large ? "size-4" : "size-3.5"} />;

    if (node.type === CanvasNodeType.Video) {
        return (
            <span className={`${commonClass} grid place-items-center text-foreground/48`} style={commonStyle}>
                <CanvasVideoPreviewImage node={node} alt="" loading="lazy" decoding="async" className="size-full object-cover" fallback={icon} />
            </span>
        );
    }
    if (preview || (isImage && (node.metadata?.content || node.metadata?.storageKey || node.metadata?.previewContent))) {
        return (
            <span className={`${commonClass} text-foreground/48`} style={commonStyle}>
                <CanvasNodeImageThumbnail node={node} cover={preview} fallback={icon} />
            </span>
        );
    }
    const textPreview = node.metadata?.previewContent || node.metadata?.composerContent || node.metadata?.prompt || node.metadata?.content;
    if (textPreview && (node.type === CanvasNodeType.Text || node.type === CanvasNodeType.Script)) {
        return (
            <span aria-hidden="true" className={`${commonClass} line-clamp-3 text-foreground/55 ${large ? "px-2 py-1 text-[var(--fs-label)] leading-[11px]" : "px-1 py-0.5 text-[7px] leading-[10px]"}`} style={commonStyle}>
                {textPreview}
            </span>
        );
    }
    return (
        <span aria-hidden="true" className={`${commonClass} grid place-items-center text-foreground/48`} style={commonStyle}>
            {icon}
        </span>
    );
}

function fullTime(value?: string) {
    if (!value) return translate("canvasC.nodeList.timeUnknown");
    return new Date(value).toLocaleString(currentLocale(), { hour12: false });
}
