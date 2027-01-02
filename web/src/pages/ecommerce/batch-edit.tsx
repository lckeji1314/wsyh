import { Button, Checkbox, Input } from "antd";
import { useEffect, useRef, useState } from "react";
import { RollingCreditAmount } from "@/components/rolling-credit-text";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { createClientUUID } from "@/lib/client-id";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import type { EcommerceDraft, EcommercePlanImage } from "@/services/api/ecommerce";
import { resolveResourceVariantUrl, resourceStorageKey } from "@/services/api/resources";
import type { GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";
import type { EcommerceExportItem } from "./export";
import { commerceImageStatus } from "./flow";
import { commerceGroupDraft, commerceGroupLabels } from "./production-groups";
import { commerceEditQuote, prepareCommerceEdit, preserveOptions, quickEdits, type RegenerateArtwork } from "./result-gallery";
import { commerceGenerationRatio, commerceImageAllowsText } from "./workflow";

export type PriceEdits = (requests: ReturnType<typeof commerceEditQuote>[], signal?: AbortSignal) => Promise<(number | null)[]>;
type Submission = { taskId?: string; error?: string; pending?: string };

/** 交付允许空选择时导出整轮。改稿必须逐一核对用户实际勾选的作品。 */
export function batchEditIssue(items: EcommerceExportItem[], selected: Set<string>) {
    if (!selected.size) return "请先勾选要修改的作品";
    const ids = new Set(items.map(({ image, selectionKey }) => selectionKey ?? image.taskId));
    if (ids.size !== selected.size || ids.size !== items.length || [...selected].some((id) => !id || !ids.has(id))) return "已选作品已变化，请重新勾选";
    if (items.some(({ resourceId, assetId }) => !resourceId || !assetId)) return "部分已选作品缺少原图，请取消勾选后再批量修改";
    return "";
}

export function batchEditState(submission: Submission | undefined, tasks: Record<string, GenerationTask>) {
    if (!submission) return { label: "待提交", canSubmit: true };
    if (submission.error) return { label: submission.error, canSubmit: true, retry: true };
    if (!submission.taskId) return { label: submission.pending || "提交中", canSubmit: false };
    const status = commerceImageStatus(tasks[submission.taskId]);
    const labels = { active: "已提交", saving: "保存中", completed: "可对比版本", recoverable: "保存失败", failed: "生成失败", cancelled: "已取消" };
    const retry = status === "failed" || status === "cancelled";
    return { label: labels[status], canSubmit: retry, retry, resave: status === "recoverable" };
}

type PendingEdit = { index: number; next: EcommercePlanImage; resourceId: string; cost: number };

// 同一项目的版本写入必须串行。任务中心按每批最多 20 张分组，重试只包含失败项。
export async function submitBatchEdits(rows: PendingEdit[], request: string, signal: AbortSignal, generate: RegenerateArtwork, update: (index: number, value: Submission) => void) {
    for (let start = 0; start < rows.length; start += 20) {
        const batch = rows.slice(start, start + 20);
        const id = createClientUUID();
        for (const [position, row] of batch.entries()) {
            if (signal.aborted) return;
            update(row.index, { pending: "提交中" });
            try {
                const taskId = await generate(row.next, row.resourceId, request, row.cost, {
                    batch: { id, index: position, count: batch.length },
                    signal,
                    onWaiting: () => update(row.index, { pending: "等待任务空位" }),
                });
                if (!taskId) return;
                update(row.index, { taskId });
            } catch (cause) {
                update(row.index, { error: cause instanceof Error ? cause.message : "提交失败，请重试" });
            }
        }
    }
}

export function BatchEdit({
    items,
    selected,
    config,
    draft,
    tasks,
    imageModels,
    onPrice,
    onGenerate,
    onResave,
    onClose,
    disabled,
}: {
    items: EcommerceExportItem[];
    selected: Set<string>;
    config: AiConfig;
    draft: EcommerceDraft;
    tasks: Record<string, GenerationTask>;
    imageModels: string[];
    onPrice: PriceEdits;
    onGenerate: RegenerateArtwork;
    onResave?: (image: EcommercePlanImage, taskId: string) => void;
    onClose: () => void;
    disabled: boolean;
}) {
    const [request, setRequest] = useState("");
    const [preserve, setPreserve] = useState(preserveOptions);
    const [submissions, setSubmissions] = useState<Record<number, Submission>>({});
    const [pricing, setPricing] = useState<{ key: string; costs: (number | null)[] }>();
    const [refresh, setRefresh] = useState(0);
    const [busy, setBusy] = useState(false);
    const running = useRef<AbortController | null>(null);
    useEffect(() => () => running.current?.abort(), []);
    const selectionIssue = batchEditIssue(items, selected);
    const rows = items.map(({ image, resourceId }, index) => {
        const source = commerceGroupDraft(image.sourceDraft || draft, image);
        const { next, issue, referenceCount } = prepareCommerceEdit(source, image, resourceId, request, preserve);
        const profile = modelCapabilityConfigFor(config, image.imageModel).image;
        const reason =
            issue ||
            (!profile || !imageModels.includes(image.imageModel)
                ? "原模型不可用，请单独修改这张图"
                : referenceCount > Math.min(20, profile.references.maxImages)
                  ? "原模型无法放下全部参考图，请单独更换模型"
                  : !profile.size.values.includes(image.ratio) || (profile.resolution.supported && !profile.resolution.values.includes(image.resolution))
                    ? "原尺寸已不支持，请单独修改这张图"
                    : "");
        return {
            next,
            reason,
            resourceId,
            state: batchEditState(submissions[index], tasks),
            canEditCopy: commerceImageAllowsText(source, image),
            quote: reason || selectionIssue ? undefined : commerceEditQuote(config, image.imageModel, commerceGenerationRatio(config, source, image), image.resolution, referenceCount),
        };
    });
    // 修改文字通常不改变价格。仅在实际模型参数、参考张数或刷新操作变化时重新询价。
    const quoteKey = JSON.stringify([refresh, rows.map((row) => row.quote)]);
    useEffect(() => {
        if (selectionIssue) return;
        const controller = new AbortController();
        void onPrice(
            rows.map((row) => row.quote),
            controller.signal,
        )
            .then((costs) => {
                if (!controller.signal.aborted) setPricing({ key: quoteKey, costs });
            })
            .catch(() => {
                if (!controller.signal.aborted) setPricing({ key: quoteKey, costs: [] });
            });
        return () => controller.abort();
    }, [onPrice, quoteKey, selectionIssue]);
    const costs = pricing?.key === quoteKey ? pricing.costs : undefined;
    const remaining = rows.flatMap(({ state }, index) => (state.canSubmit ? [index] : []));
    const canPrice = (index: number) => !rows[index].reason && costs?.[index] != null;
    const priced = remaining.every(canPrice);
    const total = priced ? remaining.reduce((sum, index) => sum + Math.round(costs![index]! * 1_000_000), 0) / 1_000_000 : undefined;
    const locked = busy || Object.values(submissions).some((row) => row.taskId);
    const submit = async (indices: number[]) => {
        if (running.current || disabled || selectionIssue || !request.trim() || !indices.length || !indices.every((index) => canPrice(index) && rows[index].state.canSubmit)) return;
        const controller = new AbortController();
        running.current = controller;
        setBusy(true);
        try {
            const pending = indices.map((index) => ({ index, next: rows[index].next, resourceId: rows[index].resourceId!, cost: costs![index]! }));
            await submitBatchEdits(pending, request.trim(), controller.signal, onGenerate, (index, value) => {
                setSubmissions((current) => ({ ...current, [index]: value }));
            });
        } finally {
            running.current = null;
            setBusy(false);
        }
    };
    return (
        <AppModal
            open
            title={`批量修改已选 ${items.length} 张`}
            footer={null}
            width="min(640px, calc(100vw - 32px))"
            closable={!busy}
            keyboard={!busy}
            onCancel={() => {
                if (!running.current) onClose();
            }}
        >
            <section className="ecommerce-image-editor in-modal ecs-batch-edit" aria-label="批量修改画面">
                <p>每张图沿用自己的商品素材、模型和尺寸，分别生成候选版本。采用新版前，原图仍可交付。</p>
                <div className="ecs-batch-edit-list" aria-live="polite">
                    {rows.map(({ next, resourceId, state, reason }, index) => {
                        const taskId = submissions[index]?.taskId;
                        const group = items[index].groupId;
                        return (
                            <div key={items[index].selectionKey ?? next.taskId} className="ecs-batch-edit-row">
                                {resourceId && <img src={resolveResourceVariantUrl(resourceStorageKey(resourceId), "thumbnail")} alt={`已选第 ${index + 1} 张${group ? commerceGroupLabels[group] : ""}`} />}
                                <div>
                                    <strong>
                                        {index + 1}. {group ? commerceGroupLabels[group] : "商品图"} · {next.ratio}
                                    </strong>
                                    <span role={reason || state.retry ? "alert" : undefined}>{reason || state.label}</span>
                                </div>
                                {state.canSubmit && !reason && <span>{costs?.[index] != null ? `${costs[index]} 积分` : costs ? "报价失败" : "询价中"}</span>}
                                {state.retry && (
                                    <Button size="small" disabled={busy || disabled || !canPrice(index) || !request.trim() || !!selectionIssue} onClick={() => submit([index])}>
                                        单独重试
                                    </Button>
                                )}
                                {state.resave && taskId && onResave && (
                                    <Button size="small" disabled={busy || disabled} onClick={() => onResave(items[index].image, taskId)}>
                                        重新保存，不扣费
                                    </Button>
                                )}
                            </div>
                        );
                    })}
                </div>
                {selectionIssue && <p role="alert">{selectionIssue}</p>}
                <div className="ecs-edit-shortcuts" role="group" aria-label="批量快速修改">
                    {quickEdits.slice(0, 4).map(([label, value]) => {
                        const blocked = label === "修改文字" && rows.some((row) => !row.canEditCopy) ? "含不允许新增文字的图片" : label === "更换背景" && rows.some((row) => row.next.imageType === "white") ? "含白底图" : "";
                        return (
                            <Button key={label} title={blocked || undefined} disabled={locked || !!blocked} size="small" onClick={() => setRequest((text) => [text.trim(), value].filter(Boolean).join("\n"))}>
                                {label}
                            </Button>
                        );
                    })}
                </div>
                <label className="ecommerce-field">
                    <span>统一修改要求</span>
                    <Input.TextArea aria-label="统一修改要求" value={request} disabled={locked} autoSize={{ minRows: 3, maxRows: 7 }} placeholder="例如，把背景换成浅灰色，统一为自然日光" onChange={(event) => setRequest(event.target.value)} />
                </label>
                <div className="ecommerce-field">
                    <span>希望保持不变</span>
                    <Checkbox.Group options={preserveOptions} value={preserve} onChange={setPreserve} disabled={locked} />
                </div>
                <footer>
                    {busy ? (
                        <>
                            <span>正在逐张提交，已提交的任务会继续运行</span>
                            <Button onClick={() => running.current?.abort()}>停止后续提交</Button>
                        </>
                    ) : remaining.length ? (
                        <>
                            <span>
                                {remaining.length} 张 ·{" "}
                                {total != null ? (
                                    <>
                                        预计共 <RollingCreditAmount value={total} /> 积分
                                    </>
                                ) : costs || selectionIssue ? (
                                    "请先检查上方提示"
                                ) : (
                                    "正在计算积分"
                                )}
                            </span>
                            {costs && <Button onClick={() => setRefresh((value) => value + 1)}>刷新报价</Button>}
                            <Button type="primary" disabled={!priced || disabled || !!selectionIssue || !request.trim()} onClick={() => submit(remaining)}>
                                {remaining.every((index) => rows[index].state.retry) ? "重试失败的" : "生成修改版本"} {remaining.length} 张
                            </Button>
                        </>
                    ) : (
                        <>
                            <span>已提交，完成后可在作品中对比并采用新版</span>
                            <Button type="primary" onClick={onClose}>
                                返回作品
                            </Button>
                        </>
                    )}
                </footer>
            </section>
        </AppModal>
    );
}
