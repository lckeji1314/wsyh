import { Button, Input } from "antd";
import { Download, RefreshCw, Search } from "lucide-react";
import type { ReactNode } from "react";

import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { AntTooltip as Tooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { cn } from "@/lib/utils";

import "./artwork-gallery-shell.css";

export type ArtworkGalleryFilter = "all" | "active" | "done" | "failed";

export function ArtworkGalleryShell({
    className,
    scrollClassName,
    outputCount,
    generatingCount = 0,
    activeBatches = 0,
    failedBatches = 0,
    unit = "张",
    filter,
    onFilterChange,
    search,
    onRefresh,
    onExport,
    exportCount = 0,
    exportCountUnknown = false,
    exportBusy = false,
    exportDisabled = false,
    selectedCount = 0,
    preparedDownload,
    beforeContent,
    children,
}: {
    className?: string;
    scrollClassName?: string;
    outputCount: number;
    generatingCount?: number;
    activeBatches?: number;
    failedBatches?: number;
    unit?: string;
    filter: ArtworkGalleryFilter;
    onFilterChange: (filter: ArtworkGalleryFilter) => void;
    search?: { value: string; onChange: (value: string) => void; placeholder?: string };
    onRefresh?: () => void;
    onExport?: () => void;
    exportCount?: number;
    exportCountUnknown?: boolean;
    exportBusy?: boolean;
    exportDisabled?: boolean;
    selectedCount?: number;
    preparedDownload?: { url: string; fileName: string };
    beforeContent?: ReactNode;
    children: ReactNode;
}) {
    return (
        <section className={cn("artwork-gallery", className)} aria-label="作品">
            <header className="artwork-gallery-header">
                <div className="artwork-gallery-heading">
                    <div className="artwork-gallery-title">
                        <h2>作品</h2>
                        <span>
                            {outputCount} {unit}
                            {generatingCount ? ` · ${generatingCount} ${unit}生成中` : ""}
                        </span>
                    </div>
                    <div className="artwork-gallery-actions">
                        {preparedDownload ? (
                            <Button size="small" href={preparedDownload.url} download={preparedDownload.fileName}>
                                下载已打包文件
                            </Button>
                        ) : null}
                        {onExport ? (
                            <Button
                                size="small"
                                icon={<Download size={14} />}
                                loading={exportBusy}
                                disabled={exportDisabled || (!exportCount && !exportCountUnknown)}
                                onClick={onExport}
                                aria-label={exportCountUnknown ? "导出全部" : `导出作品，共 ${exportCount} ${unit}`}
                            >
                                {exportCountUnknown ? "导出全部" : selectedCount ? `导出已选 ${exportCount}` : exportCount > 1 ? `导出全部 ${exportCount}` : "导出"}
                            </Button>
                        ) : null}
                    </div>
                </div>
                <div className="artwork-gallery-toolbar">
                    <SegmentedControl<ArtworkGalleryFilter>
                        size="sm"
                        ariaLabel="按状态筛选作品"
                        value={filter}
                        onChange={onFilterChange}
                        options={[
                            { value: "all", label: "全部" },
                            { value: "active", label: activeBatches ? `进行中 ${activeBatches}` : "进行中" },
                            { value: "done", label: "已完成" },
                            { value: "failed", label: failedBatches ? `失败 ${failedBatches}` : "失败" },
                        ]}
                    />
                    <div className="artwork-gallery-search-tools">
                        {search ? (
                            <Input
                                className="artwork-gallery-search"
                                size="small"
                                allowClear
                                prefix={<Search size={14} />}
                                placeholder={search.placeholder || "搜索提示词或场景"}
                                aria-label="搜索作品"
                                value={search.value}
                                onChange={(event) => search.onChange(event.target.value)}
                            />
                        ) : null}
                        {onRefresh ? (
                            <Tooltip title="刷新">
                                <Button size="small" type="text" className="artwork-gallery-refresh" icon={<RefreshCw size={14} />} aria-label="刷新作品列表" onClick={onRefresh} />
                            </Tooltip>
                        ) : null}
                    </div>
                </div>
            </header>
            {beforeContent}
            <div className={cn("artwork-gallery-scroll", scrollClassName)} data-canvas-wheel-scroll>
                {children}
            </div>
        </section>
    );
}
