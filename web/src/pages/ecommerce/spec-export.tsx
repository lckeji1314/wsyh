import { lazy, Suspense, useState } from "react";
import { Button, Dropdown, Space, Spin } from "antd";
import { ArrowDownToLine, ChevronDown, SlidersHorizontal } from "lucide-react";
import { getActiveUserScope } from "@/lib/user-scope";
import type { EcommerceDraft } from "@/services/api/ecommerce";
import type { CommerceSpecSource } from "@/services/api/ecommerce-spec";
import type { EcommerceExportItem } from "./export";

const SpecDialog = lazy(() => import("./spec-dialog"));

type Common = {
    disabled?: boolean;
    onOriginal?: () => void;
    originalLabel?: string;
    originalAriaLabel?: string;
};
type Project = {
    projectId?: string;
    activeRoundId?: string;
    items: EcommerceExportItem[];
    draft: EcommerceDraft;
    verify?: () => Promise<void>;
};
type Batch = { batchId: string; approvedOnly: boolean; itemIds?: string[]; count: number };
type Translation = { assets: Pick<CommerceSpecSource, "resourceId" | "name" | "language">[]; verify?: (signal: AbortSignal) => Promise<void> };
export type SpecSourceProps = Project | Batch | Translation;

export function CommerceSpecExport(props: Common & SpecSourceProps) {
    const { disabled, onOriginal, originalLabel } = props;
    const [dialog, setDialog] = useState<{ custom: boolean; owner: string }>();
    const owner = getActiveUserScope();
    const start = (custom: boolean) => setDialog({ custom, owner });
    const canProcess = !disabled && ("items" in props ? !!props.projectId && !!props.verify && !!props.items.length : "assets" in props ? !!props.assets.length : !!props.batchId && !!props.count);
    return (
        <>
            {onOriginal ? (
                <Space.Compact>
                    <Button type="primary" icon={<ArrowDownToLine size={14} />} disabled={disabled} onClick={onOriginal} aria-label={props.originalAriaLabel ?? ("items" in props ? `导出图片，共 ${props.items.length} 张` : undefined)}>
                        {originalLabel}
                    </Button>
                    <Dropdown
                        disabled={!canProcess}
                        trigger={["click"]}
                        menu={{
                            items: [
                                { key: "original", label: "下载原图" },
                                { key: "platform", label: "按平台规格导出" },
                                { key: "custom", label: "自定义规格导出" },
                            ],
                            onClick: ({ key }) => (key === "original" ? onOriginal() : start(key === "custom")),
                        }}
                    >
                        <Button type="primary" aria-label="更多导出方式" aria-haspopup="menu" icon={<ChevronDown size={14} />} disabled={!canProcess} />
                    </Dropdown>
                </Space.Compact>
            ) : (
                <Button disabled={!canProcess} icon={<SlidersHorizontal size={14} />} onClick={() => start(false)}>
                    按规格导出
                </Button>
            )}
            {dialog && canProcess && dialog.owner === owner && (
                <Suspense fallback={<Spin size="small" aria-label="打开规格设置" />}>
                    <SpecDialog source={props} custom={dialog.custom} onClose={() => setDialog(undefined)} />
                </Suspense>
            )}
        </>
    );
}
