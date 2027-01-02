import { useMemo, useState } from "react";
import { Button, Checkbox, Input, Pagination, Select } from "antd";
import { Check, Pause, Play, RefreshCw, RotateCcw, X } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { CachedResourceImage } from "@/components/cached-resource-image";
import type { CommerceBatch, CommerceBatchAction, CommerceBatchItem } from "@/services/api/ecommerce-batch";
import { resourceStorageKey } from "@/services/api/resources";
import { formatCommerceCredits, labelOf, languages } from "./catalog";
import { CommerceBatchDelivery } from "./batch-delivery";

export const batchLabels: Record<CommerceBatch["status"], string> = {
    quoted: "待确认费用",
    running: "生产中",
    paused: "已暂停",
    awaiting_approval: "待核对样稿",
    completed: "生成完成",
    cancelled: "已取消",
    cancelling: "正在取消",
    failed: "失败",
    partial: "部分完成",
};
const itemLabels: Record<CommerceBatchItem["status"], string> = {
    pending: "待提交",
    queued: "排队中",
    running: "生成中",
    succeeded: "已生成",
    failed: "失败",
    blocked: "待处理",
    cancelled: "已取消",
};
const actionLabels: Record<CommerceBatchAction, string> = {
    start: "确认并开始",
    approve: "确认样稿并继续",
    pause: "暂停",
    resume: "继续生产",
    cancel: "取消批次",
    retry_failed: "仅重试失败项",
    requote: "重新核价",
};
const groupLabels: Record<string, string> = { main: "主图", set: "套图", detail: "详情页", other: "其他" };
const credits = (value: number) => (Number.isSafeInteger(value) && value >= 0 ? formatCommerceCredits(value / 1_000_000) + " 积分" : "待核价");
const pageSize = 20;
function itemSubtitle(item: CommerceBatchItem) {
    return [item.skuName || item.skuId, labelOf(languages, item.language), item.groupId && groupLabels[item.groupId], item.imageName || item.imageId, item.layoutMode === "precise" ? "底图" : ""].filter(Boolean).join(" · ");
}
const itemTitle = (item: CommerceBatchItem) => item.projectName + " · " + itemSubtitle(item);
type Props = {
    batch: CommerceBatch;
    disabled: boolean;
    onOpenProject: (id: string) => void;
    onControl: (snapshot: CommerceBatch, action: CommerceBatchAction) => Promise<void>;
};
export function CommerceBatchProgress({ batch, disabled, onOpenProject, onControl }: Props) {
    const [selection, setSelection] = useState<Set<string>>(() => new Set());
    const [search, setSearch] = useState("");
    const [page, setPage] = useState(1);
    const [preview, setPreview] = useState<CommerceBatchItem>();
    const [confirmation, setConfirmation] = useState<{ snapshot: CommerceBatch; action: CommerceBatchAction }>();
    const [filter, setFilter] = useState<"all" | "sample" | "blocked" | "failed" | "succeeded" | "pending">("all");
    const { items, status } = batch;
    const done = items.filter((item) => item.status === "succeeded");
    const selected = done.filter((item) => selection.has(item.id)).map((item) => item.id);
    const failed = items.filter((item) => item.status === "failed");
    const samples = items.filter((item) => item.isSample);
    const pendingSamples = samples.filter((item) => item.status === "pending");
    const sampleStage = batch.sampleFirst && !batch.approved && pendingSamples.length > 0;
    const sampleBudget = pendingSamples.reduce((sum, item) => sum + item.amountMicrocredits, 0);
    const hasBlocked = items.some((item) => item.status === "blocked");
    const hasPending = items.some((item) => item.status === "pending");
    const approvalReady = samples.length > 0 && samples.every((item) => item.status === "succeeded" && item.resourceId);
    const priced = Number.isSafeInteger(batch.amountMicrocredits) && Number.isSafeInteger(batch.usedMicrocredits) && batch.usedMicrocredits >= 0 && batch.amountMicrocredits >= batch.usedMicrocredits;
    const filtered = useMemo(() => {
        const query = search.trim().toLowerCase();
        return items.filter((item) => {
            if (filter === "sample" ? !item.isSample : filter !== "all" && item.status !== filter) return false;
            return !query || itemTitle(item).toLowerCase().includes(query);
        });
    }, [items, search, filter]);
    const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)));
    const currentItems = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const ask = (action: CommerceBatchAction) => setConfirmation({ action, snapshot: batch });
    const stale = confirmation && (confirmation.snapshot.version !== batch.version || confirmation.snapshot.id !== batch.id || confirmation.snapshot.status !== status || confirmation.snapshot.amountMicrocredits !== batch.amountMicrocredits);
    const confirm = async () => {
        if (!confirmation || disabled || stale) return;
        const { snapshot, action } = confirmation;
        setConfirmation(undefined);
        await onControl(snapshot, action);
    };
    const allowCancel = ["running", "quoted", "paused", "awaiting_approval", "partial", "failed"].includes(status);
    return (
        <section className="ec-batch-progress" aria-label="批次详情">
            <div className="ec-batch-information">
                <div>
                    <strong>{batch.name}</strong>
                    <span>
                        {batchLabels[status] || status} · 并发 {batch.concurrency}
                    </span>
                </div>
                <div>
                    <strong>
                        {done.length} / {items.length}
                    </strong>
                    <span>已生成 · {failed.length} 项失败</span>
                </div>
                <div>
                    <strong>{credits(batch.amountMicrocredits)}</strong>
                    <span>整批出图上限</span>
                </div>
                <div>
                    <strong>{credits(batch.usedMicrocredits)}</strong>
                    <span>含在途预占</span>
                </div>
            </div>
            <progress max={items.length} value={done.length} aria-label="已生成图片" />
            {batch.message && (
                <div className={status === "failed" || status === "partial" || hasBlocked ? "ec-batch-notice" : "ec-batch-note"} role="status">
                    {batch.message}
                </div>
            )}
            {batch.sampleFirst && samples.length > 0 && (
                <div className="ec-batch-actions">
                    <Button
                        size="small"
                        aria-pressed={filter === "sample"}
                        onClick={() => {
                            setSearch("");
                            setPage(1);
                            setFilter(filter === "sample" ? "all" : "sample");
                        }}
                    >
                        {filter === "sample" ? "查看全部" : "查看样稿"} {samples.filter((item) => item.status === "succeeded").length}/{samples.length}
                    </Button>
                    <span>各商品首张作为样稿，占用计划中的一个图位。{status === "awaiting_approval" ? "逐张核对后再继续余图，有疑问可取消剩余任务。" : ""}</span>
                </div>
            )}
            {hasBlocked && <p className="ec-batch-note">部分图位待处理，请核对原因后重新核价。</p>}
            {items.some((item) => item.layoutMode === "precise") && <p className="ec-batch-note">精确排版项完成生成后，请打开商品核对文字并保存成品。</p>}
            <div className="ec-batch-actions">
                {status === "quoted" && (
                    <Button type="primary" disabled={disabled || !priced} icon={<Play size={15} />} onClick={() => ask("start")}>
                        {sampleStage ? "确认费用并试做" : "确认费用并生产"}
                    </Button>
                )}
                {status === "running" && (
                    <Button disabled={disabled} icon={<Pause size={15} />} onClick={() => void onControl(batch, "pause")}>
                        暂停后续派发
                    </Button>
                )}
                {status === "paused" && (
                    <Button type="primary" disabled={disabled || !priced || (hasBlocked && !hasPending)} icon={<Play size={15} />} onClick={() => ask("resume")}>
                        继续生产
                    </Button>
                )}
                {status === "awaiting_approval" && (
                    <Button type="primary" disabled={disabled || !priced || !approvalReady} icon={<Check size={15} />} onClick={() => ask("approve")}>
                        确认样稿并继续
                    </Button>
                )}
                {["failed", "partial"].includes(status) && failed.length > 0 && (
                    <Button disabled={disabled || !priced} icon={<RotateCcw size={15} />} onClick={() => ask("retry_failed")}>
                        仅重试失败项 ({failed.length})
                    </Button>
                )}
                {["paused", "quoted", "partial", "failed"].includes(status) && (
                    <Button disabled={disabled} icon={<RefreshCw size={15} />} onClick={() => void onControl(batch, "requote")}>
                        重新核价
                    </Button>
                )}
                {allowCancel && (
                    <Button disabled={disabled} danger icon={<X size={15} />} onClick={() => ask("cancel")}>
                        取消批次
                    </Button>
                )}
            </div>
            <div className="ec-batch-actions">
                <Input.Search
                    className="ec-batch-search"
                    aria-label="筛选批次商品"
                    placeholder="搜索商品、SKU 或用途"
                    allowClear
                    value={search}
                    onChange={(event) => {
                        setPage(1);
                        setSearch(event.target.value);
                    }}
                />
                <Select
                    aria-label="筛选批次状态"
                    className="ec-batch-status"
                    value={filter}
                    onChange={(value) => {
                        setPage(1);
                        setFilter(value);
                    }}
                    options={[
                        { value: "all", label: "全部状态" },
                        { value: "sample", label: "仅样稿" },
                        { value: "pending", label: "待提交" },
                        { value: "succeeded", label: "已生成" },
                        { value: "failed", label: "失败" },
                        { value: "blocked", label: "待处理" },
                    ]}
                />
                <small>共 {filtered.length} 项</small>
            </div>
            <div className="ec-batch-rows" aria-label="生产明细">
                {currentItems.map((item) => (
                    <div className="ec-batch-item" key={item.id}>
                        <Checkbox
                            aria-label={"选择交付 " + itemTitle(item)}
                            disabled={disabled || item.status !== "succeeded" || !item.resourceId}
                            checked={selection.has(item.id)}
                            onChange={(event) => {
                                const checked = event.target.checked;
                                setSelection((current) => {
                                    const next = new Set(current);
                                    if (checked) next.add(item.id);
                                    else next.delete(item.id);
                                    return next;
                                });
                            }}
                        />
                        {item.resourceId ? (
                            <button type="button" className="ec-batch-thumb" aria-label={"查看原图 " + itemTitle(item)} onClick={() => setPreview(item)}>
                                <CachedResourceImage storageKey={resourceStorageKey(item.resourceId)} variant="thumbnail" alt="" fallback="查看" />
                            </button>
                        ) : (
                            <span className="ec-batch-thumb">{item.isSample ? "样稿" : "待图"}</span>
                        )}
                        <div className="ec-batch-desc">
                            <strong>
                                {item.projectName}
                                {item.isSample && " · 样稿"}
                            </strong>
                            <small>{itemSubtitle(item)}</small>
                            {item.message && <span className="ec-batch-hint">{item.message}</span>}
                        </div>
                        <div className="ec-batch-stats">
                            <span data-issue={item.status === "failed" || item.status === "blocked"}>{itemLabels[item.status] || item.status}</span>
                            <small>{credits(item.amountMicrocredits)}</small>
                        </div>
                        <Button size="small" disabled={disabled} onClick={() => onOpenProject(item.projectId)}>
                            打开商品
                        </Button>
                    </div>
                ))}
                {!filtered.length && <p className="ec-batch-note">没有符合筛选条件的图片。</p>}
            </div>
            {filtered.length > pageSize && <Pagination current={currentPage} pageSize={pageSize} total={filtered.length} onChange={setPage} showSizeChanger={false} size="small" />}
            {done.length > 0 && (
                <div className="ec-batch-actions">
                    {selected.length > 0 ? (
                        <Button type="text" size="small" onClick={() => setSelection(new Set())}>
                            清除已选 {selected.length} 项
                        </Button>
                    ) : (
                        <small>默认包含全部已生成作品，可勾选指定图片。</small>
                    )}
                    <CommerceBatchDelivery batchId={batch.id} disabled={disabled} selectedItemIds={selected.length ? selected : undefined} />
                </div>
            )}
            <AppModal open={!!preview} title={preview ? itemTitle(preview) : ""} onCancel={() => setPreview(undefined)} footer={null} centered width={840}>
                {preview?.resourceId && <CachedResourceImage className="ec-batch-preview" eager storageKey={resourceStorageKey(preview.resourceId)} alt={itemTitle(preview)} fallback="原图暂时无法读取，请重新核对" />}
            </AppModal>
            <AppModal
                open={!!confirmation}
                centered
                title={confirmation && actionLabels[confirmation.action]}
                onCancel={() => setConfirmation(undefined)}
                okText={confirmation ? actionLabels[confirmation.action] : "确认"}
                cancelText="返回核对"
                okButtonProps={{ disabled: disabled || !!stale, danger: confirmation?.action === "cancel" }}
                onOk={confirm}
            >
                {stale ? (
                    <p role="alert">批次或报价已变动，请关闭后重新核对。</p>
                ) : (
                    confirmation && (
                        <>
                            <p>
                                {batch.name} · {new Set(items.map((item) => item.projectId)).size} 个项目 · {items.length} 张 · 已生成 {done.length} 张
                            </p>
                            {confirmation.action === "cancel" ? (
                                <p>停止派发剩余图片。已受理的任务仍可能完成并扣费，现有作品保留。</p>
                            ) : (
                                <>
                                    {confirmation.action === "start" && (
                                        <p>
                                            {sampleStage
                                                ? "先生成 " + pendingSamples.length + " 张样稿，本阶段上限 " + credits(sampleBudget) + (items.some((item) => !item.isSample && item.status === "pending") ? "，核对样稿后再继续余图。" : "。")
                                                : "将按已选商品和方案在后台生成尚未提交的图片。"}
                                        </p>
                                    )}
                                    {confirmation.action === "approve" && <p>请确认已核对 {samples.length} 张样稿的商品、颜色与规格。继续后将生成余下图片。</p>}
                                    {confirmation.action === "retry_failed" && <p>仅重新提交 {failed.length} 个失败项，可能重新计费，已生成的作品保持不变。</p>}
                                    {confirmation.action === "resume" && <p>恢复未完成的任务，沿用当前已确认的预算。</p>}
                                    <p>
                                        整批出图预算上限 <strong>{credits(batch.amountMicrocredits)}</strong>，已占用 {credits(batch.usedMicrocredits)}。确认后后台继续执行，关闭页面不会暂停。
                                    </p>
                                </>
                            )}
                        </>
                    )
                )}
            </AppModal>
        </section>
    );
}
