import { useEffect, useState } from "react";
import { Alert, App, Button, Checkbox, Spin } from "antd";
import { Download, RotateCw } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { getActiveUserScope } from "@/lib/user-scope";
import { commerceArchiveDownload, previewCommerceArchive, type CommerceArchivePart, type CommerceArchivePreview } from "@/services/api/ecommerce-download";
import { startCommerceArchive } from "./export";
import { CommerceSpecExport } from "./spec-export";
import "./batch-delivery.css";

type Props = { batchId: string; selectedItemIds?: string[]; disabled?: boolean };

export function CommerceBatchDelivery({ batchId, selectedItemIds, disabled }: Props) {
    const [selection, setSelection] = useState<{ batchId: string; owner: string; ids?: string[] }>();
    const selectedCount = selectedItemIds?.length ?? 0;
    return (
        <>
            <Button disabled={disabled || !batchId} icon={<Download size={15} aria-hidden />} onClick={() => setSelection({ batchId, owner: getActiveUserScope(), ids: selectedCount ? selectedItemIds?.slice() : undefined })}>
                {selectedCount ? `交付已选 ${selectedCount} 项` : "批量下载"}
            </Button>
            {selection && selection.batchId === batchId && selection.owner === getActiveUserScope() && <BatchDeliveryModal {...selection} disabled={disabled} onClose={() => setSelection(undefined)} />}
        </>
    );
}

function BatchDeliveryModal({ batchId, owner, ids, disabled, onClose }: { batchId: string; owner: string; ids?: string[]; disabled?: boolean; onClose: () => void }) {
    const { message } = App.useApp();
    const [approvedOnly, setApprovedOnly] = useState(false);
    const [revision, setRevision] = useState(0);
    const [preview, setPreview] = useState<CommerceArchivePreview>();
    const count = preview?.parts.reduce((sum, part) => sum + part.itemIds.length, 0) ?? 0;
    const [error, setError] = useState("");
    useEffect(() => {
        const controller = new AbortController();
        const current = () => owner === getActiveUserScope() && !controller.signal.aborted;
        void previewCommerceArchive(batchId, approvedOnly, ids, controller.signal).then(
            (data) => {
                if (current()) setPreview(data);
            },
            (cause) => {
                if (current()) setError(cause instanceof Error ? cause.message : "无法核对交付清单");
            },
        );
        return () => controller.abort();
    }, [batchId, ids, owner, approvedOnly, revision]);
    const refresh = () => {
        setError("");
        setPreview(undefined);
        setRevision((n) => n + 1);
    };
    const download = (part: CommerceArchivePart) => {
        if (owner !== getActiveUserScope() || disabled) return;
        try {
            const request = commerceArchiveDownload(batchId, approvedOnly, part);
            if (!startCommerceArchive(request.endpoint, request.fields)) throw new Error("无法开始下载，请刷新清单后重试");
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : "下载未能开始");
        }
    };
    return (
        <AppModal open centered title={ids ? `核对已选 ${ids.length} 项` : "核对整批交付"} onCancel={onClose} width={560} footer={null}>
            <section className="ecs-batch-delivery" aria-label="批量交付清单">
                <header>
                    <Checkbox
                        checked={approvedOnly}
                        onChange={(event) => {
                            setApprovedOnly(event.target.checked);
                            refresh();
                        }}
                    >
                        仅下载人工确认的成品
                    </Checkbox>
                    <Button type="text" icon={<RotateCw size={14} aria-hidden />} disabled={!error && !preview} onClick={refresh}>
                        重新核对
                    </Button>
                </header>
                <p>每卷附交付清单和质检报告。相同资源在本卷仅保存一份，可按清单查找对应文件。</p>
                {!preview && !error && <Spin aria-label="正在核对交付项" />}
                {error && <Alert type="error" title={error} showIcon />}
                {preview && (
                    <>
                        <header>
                            <strong role="status">
                                可下载 {count} 项 · 暂缺 {preview.skipped.length} 项
                            </strong>
                            <CommerceSpecExport batchId={batchId} approvedOnly={approvedOnly} itemIds={ids} count={count} disabled={disabled} />
                        </header>
                        {preview.parts.map((part) => (
                            <article key={part.part}>
                                <span>
                                    第 {part.part} 卷 · {part.files} 张 · {Math.max(0.1, part.bytes / 1048576).toFixed(1)} MB
                                </span>
                                <Button disabled={disabled} icon={<Download size={15} aria-hidden />} onClick={() => download(part)}>
                                    下载 ZIP
                                </Button>
                            </article>
                        ))}
                        {preview.skipped.length > 0 && (
                            <details open={!preview.parts.length}>
                                <summary>查看暂未交付的项目</summary>
                                <ul>
                                    {preview.skipped.map((row) => (
                                        <li key={row.itemId}>
                                            {row.name} · {row.reason}
                                        </li>
                                    ))}
                                </ul>
                            </details>
                        )}
                    </>
                )}
            </section>
        </AppModal>
    );
}
