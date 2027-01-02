import { useRef, useState } from "react";
import { Button, Select } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import type { EcommercePlanImage } from "@/services/api/ecommerce";
import type { EcommerceExportItem } from "./export";
import type { commerceImageStatus } from "./flow";
import type { CommerceQualityLookup } from "./use-commerce-quality";
import "./version-compare.css";

export type ComparisonItem = {
    image: EcommercePlanImage;
    index: number;
    taskId: string;
    label: string;
    request?: string;
    src?: string;
    status: ReturnType<typeof commerceImageStatus>;
    statusText: string;
    delivery?: EcommerceExportItem;
    fileCheck?: ReturnType<CommerceQualityLookup>;
};

export function VersionCompare({
    versions,
    currentId,
    disabled,
    onAdopt,
    onDownload,
    onVideo,
    onSample,
    onResave,
    onRedo,
    onClose,
}: {
    versions: ComparisonItem[];
    currentId: string;
    disabled: boolean;
    onAdopt: (taskId: string) => Promise<void>;
    onDownload: (item: EcommerceExportItem) => void;
    onVideo?: (resourceId: string, label: string, image: EcommercePlanImage) => void;
    onSample?: (image: EcommercePlanImage) => void;
    onResave?: (taskId: string) => void;
    onRedo: (request?: string) => void;
    onClose: () => void;
}) {
    const [chosenId, setChosenId] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const lock = useRef(false);
    const current = versions.find((entry) => entry.taskId === currentId);
    const alternatives = versions.filter((entry) => entry.taskId !== currentId);
    const chosen = alternatives.find((entry) => entry.taskId === chosenId) ?? alternatives.at(-1);
    if (!current || !chosen) return null;
    const adopt = async (item: ComparisonItem) => {
        if (disabled || lock.current || !item.delivery) return;
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            await onAdopt(item.taskId);
            onClose();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "版本更新失败，请重试");
        } finally {
            lock.current = false;
            setBusy(false);
        }
    };
    return (
        <AppModal open centered title={`第 ${current.index + 1} 张 · 对比版本`} width="min(1040px, calc(100vw - 24px))" footer={null} onCancel={() => !busy && onClose()}>
            <section className="ecs-version-compare" aria-label="对比作品版本">
                {[current, chosen].map((item) => (
                    <section key={item.taskId}>
                        {item === current ? (
                            <strong>{current.label} · 当前采用</strong>
                        ) : (
                            <Select
                                aria-label="选择对比版本"
                                value={chosen.taskId}
                                options={alternatives.map((entry) => ({ value: entry.taskId, label: `${entry.label} · ${entry.statusText}` }))}
                                disabled={busy}
                                onChange={(id) => {
                                    setChosenId(id);
                                    setError("");
                                }}
                            />
                        )}
                        <div className="ecs-version-art">{item.src ? <img src={item.src} alt={`${item.label}效果`} /> : <span>{item.statusText}</span>}</div>
                        <p>{item.request || (item === versions[0] ? "原始版本" : "重新生成")}</p>
                        {(item.delivery?.deliveryCopy ?? item.image.copy) && (
                            <details>
                                <summary>作品配文</summary>
                                <p>{item.delivery?.deliveryCopy ?? item.image.copy}</p>
                            </details>
                        )}
                        <small>
                            {item.image.imageModel} · {item.image.ratio} · {item.image.resolution}
                        </small>
                        {item.fileCheck && (
                            <small>
                                {item.fileCheck.status === "checking" ? "检查文件中…" : item.fileCheck.issues.join("；") || "文件检查通过"}{" "}
                                {item.fileCheck.retry && (
                                    <Button size="small" type="link" onClick={item.fileCheck.retry}>
                                        重试检查
                                    </Button>
                                )}
                            </small>
                        )}
                        <div className="ecs-version-actions">
                            {item.delivery && (
                                <Button size="small" disabled={disabled} onClick={() => onDownload(item.delivery!)}>
                                    下载该版本
                                </Button>
                            )}
                            {item.delivery?.resourceId && (item.image.layoutMode !== "precise" || item.delivery.deliverableId) && onVideo && (
                                <Button
                                    size="small"
                                    disabled={disabled}
                                    onClick={() => {
                                        onClose();
                                        onVideo(item.delivery!.resourceId!, item.label, item.image);
                                    }}
                                >
                                    用于商品视频
                                </Button>
                            )}
                            {item.delivery?.resourceId && onSample && (
                                <Button
                                    size="small"
                                    disabled={disabled || busy}
                                    onClick={() => {
                                        onClose();
                                        onSample(item.image);
                                    }}
                                >
                                    用此版本作样稿
                                </Button>
                            )}
                            {item.status === "recoverable" && onResave && (
                                <Button size="small" disabled={disabled} onClick={() => onResave(item.taskId)}>
                                    重新保存
                                </Button>
                            )}
                            {(item.status === "failed" || item.status === "cancelled") && (
                                <Button size="small" disabled={disabled || busy} onClick={() => onRedo(item.request)} title="沿用修改要求，以当前采用的版本为基础重新核价">
                                    重新编辑并核价
                                </Button>
                            )}
                        </div>
                    </section>
                ))}
            </section>
            {error && (
                <p role="alert" className="commerce-output-issue">
                    {error}
                </p>
            )}
            <footer className="ecs-version-footer">
                <span>切换版本保留原图和配文，不消耗积分。</span>
                <Button type="primary" onClick={() => adopt(chosen)} disabled={disabled || !chosen.delivery} loading={busy}>
                    采用此版本
                </Button>
            </footer>
        </AppModal>
    );
}
