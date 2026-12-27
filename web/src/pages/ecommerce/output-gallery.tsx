import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Checkbox, Popconfirm } from "antd";
import { ArrowDownToLine, ArrowRight, ChevronDown, Clapperboard, Image as ImageIcon, RotateCcw, Trash2 } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import type { GenerationTask } from "@/services/api/task-center";
import type { EcommerceDraft, EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import type { AiConfig } from "@/stores/use-config-store";
import { commerceImagePositions } from "./continuation";
import type { EcommerceExportItem } from "./export";
import { imageTypes, labelOf } from "./catalog";
import { commerceCanvasAspect } from "./canvas-layout";
import { CommerceGeneratingArtwork, CommerceResultImage } from "./result-image";
import { SingleImageEditor, type RegenerateArtwork } from "./result-gallery";
import { BatchEdit, batchEditIssue, type PriceEdits } from "./batch-edit";
import { commerceBatchCounts, commerceImageStatus, imageResultAsset } from "./flow";
import { commerceImageAllowsText, commerceImageResult, commerceDeliveryItem } from "./workflow";
import { commerceVersionImage, commerceVersionTasks } from "./image-versions";
import { DeliveryPreview } from "./delivery-preview";
import { commerceGroupDraft, commerceGroupLabels, commerceImageGroup } from "./production-groups";
import { DetailWorkspace, type DetailScreen } from "./detail-workspace";
import { VersionCompare, type ComparisonItem } from "./version-compare";
import { SampleReview } from "./sample-review";
import "./output-gallery.css";

type OutputImage = { image: EcommercePlanImage; index: number; task?: GenerationTask; src?: string; assetId?: string; resourceId?: string };
type EditTarget = Pick<EcommercePlanImage, "id" | "taskId" | "roundId"> & { request?: string };
type OutputGroup = keyof typeof commerceGroupLabels;

function productMaterials(draft: EcommerceDraft) {
    return [...(draft.references || []), ...(draft.reserveReferences || [])].filter((ref) => ref.role === "primary" && ref.resourceId).map((ref) => ref.resourceId);
}

export function commerceProductReuseCheck(draft: EcommerceDraft, production: EcommercePlanImage[]) {
    if (draft.cloneOptions || draft.referenceMode === "detail") return () => false;
    const used = new Set(commerceVersionTasks(production));
    const materials = new Set(productMaterials(draft));
    const name = draft.productName?.trim().toLowerCase();
    return (image: EcommercePlanImage) => {
        const previous = image.sourceDraft;
        if (!previous || !image.taskId || used.has(image.taskId)) return false;
        const before = productMaterials(previous);
        if (before.length || materials.size) return before.some((id) => materials.has(id));
        return Boolean(name && previous.productName?.trim().toLowerCase() === name);
    };
}

type OutputFilter = "all" | "active" | "completed" | "failed" | "cancelled";
const filters: Array<[OutputFilter, string]> = [
    ["all", "全部"],
    ["active", "进行中"],
    ["completed", "已完成"],
    ["failed", "失败"],
    ["cancelled", "已取消"],
];

type OutputState = ReturnType<typeof commerceImageStatus>;
const statusLabels: Record<OutputState, string> = {
    active: "生成中",
    saving: "保存中",
    completed: "已完成",
    failed: "生成失败",
    recoverable: "保存失败",
    cancelled: "已取消",
};

function filterCounts(images: EcommercePlanImage[], tasks: Record<string, GenerationTask>) {
    const counts = commerceBatchCounts(images, tasks);
    return { active: counts.active + counts.saving, completed: counts.completed, failed: counts.failed + counts.recoverable, cancelled: counts.cancelled };
}

export function EcommerceOutputGallery({
    config,
    draft,
    plan,
    tasks,
    imageModels,
    qualityIssues,
    selected,
    onSelect,
    onDownload,
    onRemove,
    onRegenerate,
    onPriceEdits,
    onSaveCopy,
    onRetry,
    regeneratingIds = new Set<string>(),
    regenerationPreviews = {},
    historyHasMore = false,
    historyLoading = false,
    onLoadMoreHistory,
    notice,
    focusId,
    onReview,
    nextStep,
    deliveryItems,
    onDeliveryChange,
    exportDisabled = false,
    onExport,
    onExportLong,
    preparedDownload,
    progress,
    onMakeVideo,
    onMakeSelectedVideo,
    onRemake,
    videoPickerRequest,
    onVideoPickerHandled,
    onAdoptVersion,
    onRetryVersion,
    onSampleChange,
    sampleWarning,
    onReuseArtwork,
    reuseSlot,
    choosingArtwork,
    onDetailChange,
    onDetailLong,
    editTarget,
    onEditHandled,
}: {
    config: AiConfig;
    draft: EcommerceDraft;
    plan: EcommercePlan | null;
    tasks: Record<string, GenerationTask>;
    imageModels: string[];
    qualityIssues?: Record<string, string[]>;
    selected: Set<string>;
    onSelect: (taskId: string) => void;
    onDownload: (item: EcommerceExportItem) => void;
    onRemove: (image: EcommercePlanImage) => Promise<void>;
    onRegenerate: RegenerateArtwork;
    onPriceEdits: PriceEdits;
    onSaveCopy: (image: EcommercePlanImage, copy: string) => Promise<void>;
    onRetry: (image: EcommercePlanImage) => void;
    regeneratingIds?: Set<string>;
    regenerationPreviews?: Record<string, string>;
    /** 历史轮次按页读取；还有更早的轮次时显示“加载更多”。 */
    historyHasMore?: boolean;
    historyLoading?: boolean;
    onLoadMoreHistory?: () => void;
    notice?: ReactNode;
    focusId?: string | null;
    onReview?: () => void;
    /** 空态里告诉用户下一步做什么。 */
    nextStep?: string;
    deliveryItems: EcommerceExportItem[];
    onDeliveryChange: (ids: string[]) => void;
    exportDisabled?: boolean;
    onExport?: () => void;
    onExportLong?: () => void;
    preparedDownload?: { url: string; fileName: string };
    /** 流程进度条，固定在作品区顶部。 */
    progress?: ReactNode;
    /** 开放商品视频时：把这张图带到当前电商页面的视频面板做首帧。 */
    onMakeVideo?: (resourceId: string, label: string, image: EcommercePlanImage) => void;
    onRemake?: (resourceId: string) => void;
    onMakeSelectedVideo?: () => void;
    videoPickerRequest?: number;
    onVideoPickerHandled?: () => void;
    onAdoptVersion?: (image: EcommercePlanImage, taskId: string) => Promise<void>;
    onRetryVersion?: (image: EcommercePlanImage, taskId: string) => void;
    onSampleChange?: (sample: EcommercePlan["sample"]) => Promise<void>;
    sampleWarning?: (sample: NonNullable<EcommercePlan["sample"]>) => string;
    onReuseArtwork?: (image: EcommercePlanImage) => Promise<void>;
    reuseSlot?: EcommercePlanImage;
    choosingArtwork?: boolean;
    onDetailChange?: (images: EcommercePlanImage[]) => Promise<void>;
    onDetailLong?: (ids: string[]) => void;
    editTarget?: EditTarget | null;
    onEditHandled?: () => void;
}) {
    const [preview, setPreview] = useState<OutputImage | null>(null);
    const [editing, setEditing] = useState<EditTarget | null>(null);
    const [batchEditing, setBatchEditing] = useState<EcommerceExportItem[] | null>(null);
    const batchIssue = selected.size ? batchEditIssue(deliveryItems, selected) : "";
    const [comparing, setComparing] = useState<EditTarget | null>(null);
    const [groupFilter, setGroupFilter] = useState<OutputGroup | "all">("all");
    const [sampleTarget, setSampleTarget] = useState<Pick<EcommercePlanImage, "id" | "taskId"> | null>();
    const [detailOpen, setDetailOpen] = useState(false);
    const [showDelivery, setShowDelivery] = useState(false);
    const [showSelected, setShowSelected] = useState(false);
    const exportCount = deliveryItems.length;
    const selectedOnly = showSelected && selected.size > 0;
    useEffect(() => {
        if (!selected.size) setShowSelected(false);
        if (!exportCount) setShowDelivery(false);
    }, [selected.size, exportCount]);
    const [videoOpen, setVideoOpen] = useState(false);
    const [actionError, setActionError] = useState("");
    const samplePanel = useRef<HTMLDivElement>(null);
    const [filter, setFilter] = useState<OutputFilter>("all");
    const results = useRef<HTMLDivElement>(null);
    const history = useRef<HTMLDetailsElement>(null);
    const pending = plan?.images.filter((image) => !image.taskId).length ?? 0;
    const submitted = (plan?.images.length ?? 0) - pending;
    const [historyOpen, setHistoryOpen] = useState(!submitted);
    const lastHandled = useRef<EditTarget | null>(null);
    useEffect(() => {
        if (!editTarget || editTarget === lastHandled.current) return;
        lastHandled.current = editTarget;
        setEditing(editTarget);
        onEditHandled?.();
    }, [editTarget, onEditHandled]);
    useEffect(() => {
        if (!videoPickerRequest) return;
        setVideoOpen(true);
        onVideoPickerHandled?.();
    }, [videoPickerRequest, onVideoPickerHandled]);
    useEffect(() => {
        if (plan?.trialImageId) setSampleTarget(undefined);
    }, [plan?.trialImageId]);
    useEffect(() => {
        if (!choosingArtwork) return;
        setShowSelected(false);
        setFilter("all");
        setHistoryOpen(true);
        const frame = window.requestAnimationFrame(() => history.current?.scrollIntoView?.({ block: "start" }));
        return () => window.cancelAnimationFrame(frame);
    }, [choosingArtwork, reuseSlot?.id]);
    const historicalFocus = focusId && !plan?.images.some((item) => item.id === focusId) && plan?.previousImages?.some((item) => item.id === focusId) ? focusId : null;
    useEffect(() => {
        if (!historicalFocus) return;
        setShowSelected(false);
        setFilter("all");
        setHistoryOpen(true);
        const frame = window.requestAnimationFrame(() => {
            const target = Array.from(history.current?.querySelectorAll<HTMLElement>("[data-ecommerce-image-id]") ?? []).find((element) => element.dataset.ecommerceImageId === historicalFocus);
            target?.scrollIntoView?.({ block: "center" });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [historicalFocus]);
    const selectFilter = (value: OutputFilter) => {
        setFilter(value);
        if (value !== "all") setHistoryOpen(true);
        window.requestAnimationFrame(() => {
            const batch = results.current?.querySelector<HTMLElement>(".commerce-output-card");
            (batch || results.current)?.scrollIntoView?.({ block: "start", inline: "nearest" });
        });
    };
    const images = [...(plan?.previousImages || []), ...(plan?.images || [])];
    const resolveTarget = (target: EditTarget | null) => {
        if (!target) return;
        const matches = (entry: EcommercePlanImage) => entry.id === target.id && entry.taskId === target.taskId;
        if (!target.roundId) {
            const active = plan?.images.find(matches);
            if (active) return active;
        }
        return images.find((entry) => matches(entry) && entry.roundId === target.roundId);
    };
    const edit = (image: EcommercePlanImage, request?: string) => setEditing({ id: image.id, taskId: image.taskId, roundId: image.roundId, request });
    const runAction = async (action: () => Promise<void>) => {
        setActionError("");
        try {
            await action();
        } catch (cause) {
            setActionError(cause instanceof Error ? cause.message : "保存失败，请重试");
        }
    };
    const production = plan?.images ?? [];
    const canReuseProduct = useMemo(() => reuseSlot && commerceProductReuseCheck(draft, production), [draft, production, reuseSlot]);
    const groupOf = (image: EcommercePlanImage, index: number) => commerceImageGroup(image, image.sourceDraft || draft, index);
    const positions = useMemo(() => commerceImagePositions(plan), [plan]);
    const positionOf = (image: EcommercePlanImage) => positions.get(image) ?? -1;
    const slotGroup = reuseSlot && groupOf(reuseSlot, positionOf(reuseSlot));
    const slotTitle = reuseSlot && slotGroup ? `${commerceGroupLabels[slotGroup]} · 第 ${production.filter((entry, i) => groupOf(entry, i) === slotGroup).indexOf(reuseSlot) + 1} ${slotGroup === "detail" ? "屏" : "张"}` : "";
    const videoLabel = (image: EcommercePlanImage, version?: string) => {
        const index = positionOf(image);
        const number = (image.versions?.findIndex((v) => v.taskId === image.taskId) ?? -1) + 1;
        return `${production.includes(image) ? "" : "历史 · "}${commerceGroupLabels[groupOf(image, index)]} · 第 ${index + 1} 张 · ${version || `版本 ${number || 1}`}`;
    };
    const groups = [...new Set(production.map(groupOf))];
    const scope = groupFilter !== "all" && groups.includes(groupFilter) ? groupFilter : "all";
    const deliverable = (image: EcommercePlanImage, index: number): EcommerceExportItem | undefined => {
        const task = image.taskId ? tasks[image.taskId] : undefined;
        const item = commerceDeliveryItem(image, index, task);
        return item && { ...item, groupId: groupOf(image, index) };
    };
    const chooseSample = (image: EcommercePlanImage) => {
        setSampleTarget({ id: image.id, taskId: image.taskId });
        window.requestAnimationFrame(() => samplePanel.current?.scrollIntoView?.({ block: "start" }));
    };
    const sampleSlot = !pending || !onSampleChange ? undefined : production.find((item) => item.id === (sampleTarget === undefined && !plan?.sample ? plan?.trialImageId : sampleTarget?.id));
    const sampleImage =
        sampleTarget?.taskId && sampleSlot ? (sampleSlot.taskId === sampleTarget.taskId || sampleSlot.versions?.some((version) => version.taskId === sampleTarget.taskId) ? commerceVersionImage(sampleSlot, sampleTarget.taskId) : undefined) : sampleSlot;
    const sampleResource = sampleImage && sampleSlot && deliverable(sampleImage, production.indexOf(sampleSlot))?.resourceId;
    const compareImage = resolveTarget(comparing);
    const versions: ComparisonItem[] =
        compareImage?.versions?.map((version, i) => {
            const image = commerceVersionImage(compareImage, version.taskId);
            const task = tasks[version.taskId];
            const status = commerceImageStatus(task);
            const index = positionOf(compareImage);
            return {
                image,
                index,
                taskId: version.taskId,
                label: `版本 ${i + 1}`,
                request: version.editRequest,
                src: outputSource(image, tasks, "original"),
                status,
                statusText: task ? statusLabels[status] : "查询中",
                delivery: deliverable(image, index),
            };
        }) ?? [];
    const detailScreens: DetailScreen[] = detailOpen
        ? production.flatMap((image, index) => {
              if (groupOf(image, index) !== "detail") return [];
              const state = image.taskId ? commerceImageStatus(tasks[image.taskId]) : undefined;
              return [
                  {
                      image,
                      delivery: deliverable(image, index),
                      src: outputSource(image, tasks, "original"),
                      status: state ? statusLabels[state] : "待制作",
                      allowText: commerceImageAllowsText(draft, image),
                      working: state === "active" || state === "saving" || regeneratingIds.has(image.id),
                  },
              ];
          })
        : [];
    const videoItems = onMakeVideo && (videoOpen || (onMakeSelectedVideo && exportCount > 1)) ? deliveryItems.filter((item) => item.resourceId) : [];
    const counts = filterCounts(plan?.images || [], tasks);
    const historical = filterCounts(plan?.previousImages || [], tasks);
    const historySummary = filter === "all" ? ` · ${historical.completed} 张完成${historical.failed ? ` · ${historical.failed} 张失败` : ""}` : "符合筛选";
    const emptyHint = () => {
        if (!pending) return nextStep || "在创作中添加商品图，生成的图片会出现在这里。";
        if (!onReview) return "资料已更新，请重新策划。";
        return pending > 1 ? "可以先试一张，或勾选需要制作的图片。" : "请回到方案确认出图。";
    };
    const selectedHistory = useMemo(() => {
        if (!selected.size) return 0;
        const active = new Set(production.map((image) => image.taskId));
        return [...selected].filter((id) => !active.has(id)).length;
    }, [selected, production]);
    const filtered = (items: EcommercePlanImage[]) =>
        items.flatMap((image, index) => {
            // 先试一张时只展示已提交的作品，保留原始方案序号，待制作项回到方案选择。
            if (!image.taskId) return [];
            const task = tasks[image.taskId];
            const state = commerceImageStatus(task);
            const group = state === "saving" ? "active" : state === "recoverable" ? "failed" : state;
            if (filter !== "all" && group !== filter) return [];
            const assetId = state === "completed" ? imageResultAsset(task) : undefined;
            return [{ image, index, task, state, assetId } as const];
        });
    const current = filtered(production).filter(({ image, index }) => scope === "all" || groupOf(image, index) === scope);
    const previous = filtered(plan?.previousImages || []);
    const selectable = current.flatMap(({ image, assetId }) => (image.taskId && assetId ? [image.taskId] : []));
    const selectedAll = selectable.length > 0 && selectable.every((id) => selected.has(id));
    const card = ({ image, index, task, state, assetId }: (typeof current)[number], history: boolean) => {
        const { src, resourceId } = commerceImageResult(image, task, "thumbnail");
        return (
            <OutputCard
                key={`${image.roundId || "active"}:${image.id}:${image.taskId}`}
                image={image}
                index={index}
                task={task}
                state={state}
                history={history}
                selected={Boolean(assetId && image.taskId && selected.has(image.taskId))}
                working={regeneratingIds.has(image.id) || state === "active" || state === "saving"}
                src={src || (!history ? regenerationPreviews[image.id] : undefined)}
                assetId={assetId}
                resourceId={resourceId}
                issues={assetId ? qualityIssues?.[assetId] : undefined}
                onSelect={() => {
                    if (assetId && image.taskId) onSelect(image.taskId);
                }}
                onPreview={(value) => setPreview(value)}
                onDownload={onDownload}
                onRetry={() => onRetry(image)}
                onEdit={() => edit(image)}
                onRemove={() => void onRemove(image)}
                onMakeVideo={onMakeVideo ? (resourceId) => onMakeVideo(resourceId, videoLabel(image), image) : undefined}
                onRemake={onRemake}
                versionAction={
                    onAdoptVersion && image.versions && image.versions.length > 1 ? (
                        <Button size="small" type="link" onClick={() => setComparing(image)}>
                            对比版本 · {image.versions.length} 版{image.versions.at(-1)?.taskId !== image.taskId && ` · ${statusLabels[commerceImageStatus(tasks[image.versions.at(-1)!.taskId])]}`}
                        </Button>
                    ) : null
                }
                sampleAction={
                    !history && pending > 0 && assetId && resourceId && onSampleChange && plan?.sample?.taskId !== image.taskId ? (
                        <Button size="small" type="text" disabled={exportDisabled} onClick={() => chooseSample(image)}>
                            {plan?.sample ? "换用此样稿" : "用作样稿"}
                        </Button>
                    ) : null
                }
                reuseAction={
                    history && assetId && onReuseArtwork && reuseSlot && canReuseProduct?.(image) ? (
                        <Popconfirm
                            title={`用这张作品填入「${slotTitle}」？`}
                            description={`${groupOf(image, positionOf(image)) !== slotGroup ? "原图用途不同。" : ""}${image.ratio !== reuseSlot.ratio ? `保留原图 ${image.ratio}，不裁成 ${reuseSlot.ratio}。` : ""}直接使用已采用版本，不生成、不收费。`}
                            okText="确认复用"
                            cancelText="取消"
                            onConfirm={() => runAction(() => onReuseArtwork(image))}
                        >
                            <Button size="small" disabled={exportDisabled}>
                                {choosingArtwork ? `用于${slotTitle}` : "复用为主图"}
                            </Button>
                        </Popconfirm>
                    ) : null
                }
            />
        );
    };

    return (
        <section className="commerce-output-gallery" aria-label="商品作品">
            {images.length || historyHasMore ? (
                <header className="commerce-output-gallery-header">
                    <div className="commerce-output-title">
                        <h2>{selectedOnly ? "已选作品" : "本轮作品"}</h2>
                        <span>{selectedOnly ? `共 ${exportCount} 张` : submitted ? `已完成 ${counts.completed} / ${plan!.images.length} 张` : "暂无成图"}</span>
                    </div>
                    <div className="commerce-output-tools">
                        {selected.size > 0 && (
                            <Button size="small" aria-pressed={selectedOnly} onClick={() => setShowSelected(!selectedOnly)}>
                                {selectedOnly ? "查看全部作品" : "只看已选"}
                            </Button>
                        )}
                        {!selectedOnly && (submitted || plan?.previousImages?.length) ? (
                            <div className="commerce-output-filters" role="group" aria-label="按状态筛选作品">
                                {filters.map(([value, label]) =>
                                    value === "cancelled" && !counts.cancelled && !historical.cancelled && filter !== value ? null : (
                                        <button type="button" key={value} aria-pressed={filter === value} onClick={() => selectFilter(value)}>
                                            {label}
                                            {value !== "all" && counts[value] ? <span>{counts[value]}</span> : null}
                                        </button>
                                    ),
                                )}
                            </div>
                        ) : null}
                        {onReview && pending > 0 && (submitted > 0 || choosingArtwork) ? (
                            <Button onClick={onReview} title="回到方案查看报价，确认后才生成">
                                {choosingArtwork ? "返回方案" : counts.active ? "查看方案" : `继续制作剩余 ${pending} 张`}
                                <ArrowRight size={14} aria-hidden />
                            </Button>
                        ) : null}
                    </div>
                </header>
            ) : null}
            {submitted > 0 ? progress : null}
            <div className="commerce-output-scroll" data-canvas-wheel-scroll>
                {notice}
                {actionError && (
                    <p role="alert" className="commerce-output-issue">
                        {actionError}
                    </p>
                )}
                {choosingArtwork && reuseSlot && !selectedOnly && (
                    <p role="status" className="commerce-output-filter-empty">
                        为「{slotTitle}」选择同一商品的历史作品，复用后无需生成。
                    </p>
                )}
                {plan?.sample && onSampleChange && (
                    <div className="commerce-output-actions">
                        <span>
                            已采用第 {production.findIndex((entry) => entry.id === plan.sample?.imageId) + 1} 张样稿 · {plan.sample.groupId ? commerceGroupLabels[plan.sample.groupId as OutputGroup] : "整套图片"}
                        </span>
                        <Button
                            size="small"
                            disabled={exportDisabled}
                            onClick={() =>
                                runAction(async () => {
                                    await onSampleChange(undefined);
                                    setSampleTarget(null);
                                })
                            }
                        >
                            取消样稿
                        </Button>
                    </div>
                )}
                {plan && sampleImage && sampleResource && onSampleChange && (
                    <div ref={samplePanel}>
                        <SampleReview
                            key={sampleImage.taskId}
                            draft={draft}
                            plan={plan}
                            image={sampleImage}
                            resourceId={sampleResource}
                            disabled={exportDisabled}
                            warning={sampleWarning}
                            onSave={onSampleChange}
                            onEdit={sampleSlot?.taskId === sampleImage.taskId ? (request) => edit(sampleImage, request) : undefined}
                            onDismiss={() => setSampleTarget(null)}
                        />
                    </div>
                )}
                {!selectedOnly && (groups.length > 1 || groups.includes("detail") || selectable.length > 1) && (
                    <div className="commerce-output-actions">
                        {groups.length > 1 && (
                            <div className="commerce-output-filters" role="group" aria-label="按用途查看本轮作品">
                                <button type="button" aria-pressed={scope === "all"} onClick={() => setGroupFilter("all")}>
                                    全部用途
                                </button>
                                {groups.map((id) => (
                                    <button key={id} type="button" aria-pressed={scope === id} onClick={() => setGroupFilter(id)}>
                                        {commerceGroupLabels[id]} <span>{production.filter((entry, i) => groupOf(entry, i) === id && entry.taskId).length}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                        {groups.includes("detail") && (
                            <Button size="small" onClick={() => setDetailOpen(true)}>
                                连续预览详情页
                            </Button>
                        )}
                        {selectable.length > 0 && (
                            <Button
                                size="small"
                                type="text"
                                onClick={() =>
                                    selectable.forEach((id) => {
                                        if (selected.has(id) === selectedAll) onSelect(id);
                                    })
                                }
                            >
                                {selectedAll ? "取消全选" : "全选"}
                                {scope === "all" ? "当前结果" : "当前组"} · {selectable.length} 张
                            </Button>
                        )}
                    </div>
                )}
                {!selectedOnly && !submitted && (pending > 0 || !images.length) ? (
                    <div className="commerce-output-empty" role="status">
                        <span className="commerce-output-empty-mark" aria-hidden="true">
                            <ImageIcon size={22} strokeWidth={1.6} />
                        </span>
                        <strong>{pending ? `${pending} 张图片待制作` : "还没有商品作品"}</strong>
                        <span>{emptyHint()}</span>
                        {pending > 0 && onReview ? <Button onClick={onReview}>查看方案</Button> : null}
                    </div>
                ) : null}
                {selectedOnly ? (
                    <div className="commerce-output-grid">{deliveryItems.map(({ image, assetId }) => card({ image, index: positionOf(image), task: tasks[image.taskId!], state: "completed", assetId }, !production.includes(image)))}</div>
                ) : images.length || historyHasMore ? (
                    <div className="commerce-output-batches" ref={results}>
                        {!current.length && submitted > 0 && (filter !== "all" || scope !== "all") ? (
                            <p role="status" className="commerce-output-filter-empty">
                                {scope === "all" ? "本轮" : commerceGroupLabels[scope]}没有{filter === "all" ? "已提交" : filters.find(([value]) => value === filter)?.[1]}的作品。
                            </p>
                        ) : null}
                        {current.length ? (
                            <section className="commerce-output-batch" aria-label="当前创作批次">
                                <div className="commerce-output-grid">{current.map((item) => card(item, false))}</div>
                            </section>
                        ) : null}
                        {previous.length || historyHasMore ? (
                            <details className="commerce-output-history" aria-label="之前的商品作品" ref={history} open={historyOpen} onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
                                <summary>
                                    <strong>之前的作品</strong>
                                    <span>
                                        {previous.length} 张{historySummary}
                                        {selectedHistory > 0 ? ` · 已选 ${selectedHistory} 张` : ""}
                                    </span>
                                    <ChevronDown size={16} aria-hidden />
                                </summary>
                                <div className="commerce-output-grid">{previous.map((item) => card(item, true))}</div>
                                {historyHasMore && onLoadMoreHistory ? (
                                    <div className="commerce-output-history-more">
                                        <Button size="small" loading={historyLoading} onClick={onLoadMoreHistory}>
                                            加载更早的作品
                                        </Button>
                                    </div>
                                ) : null}
                            </details>
                        ) : null}
                    </div>
                ) : null}
            </div>
            {exportCount || selected.size || preparedDownload ? (
                <footer className="commerce-output-delivery" aria-label="交付商品作品">
                    <div className="commerce-output-selection">
                        <span aria-live="polite">{selected.size ? `已选 ${selected.size} 张${selectedHistory ? `，含历史 ${selectedHistory} 张` : ""}` : `本轮可交付 ${exportCount} 张`}</span>
                        {selected.size ? (
                            <Button type="link" size="small" onClick={() => selected.forEach(onSelect)}>
                                清空选择
                            </Button>
                        ) : null}
                    </div>
                    <div className="commerce-output-delivery-actions">
                        {selected.size > 0 && (
                            <>
                                <Button disabled={exportDisabled || !!batchIssue} onClick={() => setBatchEditing(deliveryItems)}>
                                    批量修改
                                </Button>
                                {batchIssue && <span role="alert">{batchIssue}</span>}
                            </>
                        )}
                        {exportCount > 0 && <Button onClick={() => setShowDelivery(true)}>整套预览</Button>}
                        {preparedDownload ? (
                            <Button href={preparedDownload.url} download={preparedDownload.fileName}>
                                下载已打包文件
                            </Button>
                        ) : null}
                        {onMakeSelectedVideo && exportCount > 0 ? (
                            <Button disabled={exportDisabled} onClick={videoItems.length > 1 ? () => setVideoOpen(true) : onMakeSelectedVideo} title={videoItems.length > 1 ? "选择一张作品作为视频首帧" : "使用该作品作为视频首帧"}>
                                做成视频
                            </Button>
                        ) : null}
                        {onExportLong && exportCount >= 2 ? (
                            <Button disabled={exportDisabled} onClick={onExportLong} aria-label={`将${selected.size ? "已选" : "本轮"} ${exportCount} 张图片拼成长图`}>
                                拼成长图
                            </Button>
                        ) : null}
                        {onExport && exportCount > 0 ? (
                            <Button type="primary" icon={<ArrowDownToLine size={14} />} disabled={exportDisabled} onClick={onExport} aria-label={`导出图片，共 ${exportCount} 张`}>
                                {selected.size ? `导出已选 ${exportCount} 张` : `导出本轮 ${exportCount} 张`}
                            </Button>
                        ) : null}
                    </div>
                </footer>
            ) : null}
            {showDelivery && exportCount > 0 && (
                <DeliveryPreview
                    items={deliveryItems}
                    draft={draft}
                    source={(image, variant) => outputSource(image, tasks, variant)}
                    missing={selected.size ? [] : production.filter((image, i) => groupOf(image, i) === "detail").flatMap((image, i) => (deliverable(image, positionOf(image)) ? [] : [i + 1]))}
                    disabled={exportDisabled}
                    onChange={onDeliveryChange}
                    onExport={onExport}
                    onLong={onExportLong}
                    onClose={() => setShowDelivery(false)}
                />
            )}
            {videoOpen && onMakeVideo && (
                <AppModal open centered title="选择商品视频首帧" footer={null} onCancel={() => setVideoOpen(false)}>
                    <p>{videoItems.length ? "仅带入这一张作为首帧。制作分镜时可继续选择其他素材。" : "暂无可用首帧，请等待作品保存完成。"}</p>
                    <div className="ecs-frame-picker">
                        {videoItems.map(({ image, resourceId }) => {
                            const src = outputSource(image, tasks);
                            const label = videoLabel(image);
                            return (
                                <button
                                    type="button"
                                    key={image.taskId}
                                    disabled={exportDisabled}
                                    onClick={() => {
                                        setVideoOpen(false);
                                        onMakeVideo(resourceId!, label, image);
                                    }}
                                >
                                    {src && <img loading="lazy" src={src} alt="" />}
                                    <span>{label}</span>
                                </button>
                            );
                        })}
                    </div>
                </AppModal>
            )}
            {detailOpen && plan && detailScreens.length > 0 && (
                <DetailWorkspace
                    plan={plan}
                    screens={detailScreens}
                    disabled={exportDisabled}
                    onChange={draft.referenceMode === "detail" || draft.cloneOptions ? undefined : onDetailChange}
                    onReview={
                        onReview
                            ? () => {
                                  setDetailOpen(false);
                                  onReview();
                              }
                            : undefined
                    }
                    onEdit={(image) => {
                        setDetailOpen(false);
                        edit(image);
                    }}
                    onDownload={onDownload}
                    onLong={onDetailLong}
                    onClose={() => setDetailOpen(false)}
                />
            )}
            {compareImage && compareImage.taskId && onAdoptVersion && (
                <VersionCompare
                    versions={versions}
                    currentId={compareImage.taskId}
                    disabled={exportDisabled}
                    onAdopt={(taskId) => onAdoptVersion(compareImage, taskId)}
                    onDownload={onDownload}
                    onVideo={onMakeVideo ? (resourceId, version, image) => onMakeVideo(resourceId, videoLabel(compareImage, version), image) : undefined}
                    onSample={onSampleChange && pending > 0 && production.includes(compareImage) ? chooseSample : undefined}
                    onResave={onRetryVersion ? (taskId) => onRetryVersion(compareImage, taskId) : undefined}
                    onRedo={(request) => {
                        setComparing(null);
                        edit(compareImage, request);
                    }}
                    onClose={() => setComparing(null)}
                />
            )}
            {preview ? (
                <AppModal open centered onCancel={() => setPreview(null)} footer={null} width="min(1120px, calc(100vw - 32px))" title={`${String(preview.index + 1).padStart(2, "0")} · ${labelOf(imageTypes, preview.image.imageType)}`}>
                    <div className="commerce-output-preview">
                        <CommerceResultImage ratio={commerceCanvasAspect(preview.image.ratio)} src={preview.src || ""} alt={`第 ${preview.index + 1} 张商品图片预览`} />
                        <div className="commerce-output-preview-details">
                            {preview.image.copy ? (
                                <section className="commerce-output-preview-copy">
                                    <h3>商品文案</h3>
                                    <p>{preview.image.copy}</p>
                                </section>
                            ) : null}
                            <details className="ecs-fold commerce-output-preview-prompt">
                                <summary>查看生图提示词</summary>
                                <div role="region" aria-label="生成提示词" tabIndex={0}>
                                    {preview.image.prompt}
                                </div>
                            </details>
                            <dl>
                                <div>
                                    <dt>用途</dt>
                                    <dd>{labelOf(imageTypes, preview.image.imageType)}</dd>
                                </div>
                                <div>
                                    <dt>模型</dt>
                                    <dd>{preview.image.imageModel}</dd>
                                </div>
                                <div>
                                    <dt>尺寸</dt>
                                    <dd>
                                        {preview.image.ratio} · {preview.image.resolution}
                                    </dd>
                                </div>
                            </dl>
                            {preview.assetId ? (
                                <Button type="primary" block size="large" icon={<ArrowDownToLine size={16} />} onClick={() => onDownload({ image: preview.image, index: preview.index, assetId: preview.assetId!, resourceId: preview.resourceId })}>
                                    下载原图
                                </Button>
                            ) : null}
                        </div>
                    </div>
                </AppModal>
            ) : null}
            {batchEditing && (
                <BatchEdit
                    items={batchEditing}
                    selected={selected}
                    config={config}
                    draft={draft}
                    tasks={tasks}
                    imageModels={imageModels}
                    onPrice={onPriceEdits}
                    onGenerate={onRegenerate}
                    onResave={onRetryVersion}
                    disabled={exportDisabled}
                    onClose={() => setBatchEditing(null)}
                />
            )}
            {editing
                ? (() => {
                      const image = resolveTarget(editing);
                      if (!image) return null;
                      const batch = plan?.previousImages?.includes(image) ? plan.previousImages : plan!.images;
                      return (
                          <AppModal open onCancel={() => setEditing(null)} footer={null} width="min(600px, calc(100vw - 32px))" title={`修改第 ${batch.indexOf(image) + 1} 张`}>
                              <SingleImageEditor
                                  inModal
                                  initialRequest={editing.request}
                                  key={`${image.id}:${image.taskId}`}
                                  config={config}
                                  draft={commerceGroupDraft(image.sourceDraft || draft, image)}
                                  image={image}
                                  imageModels={imageModels}
                                  onClose={() => setEditing(null)}
                                  onGenerate={onRegenerate}
                                  originalResourceId={commerceImageResult(image, image.taskId ? tasks[image.taskId] : undefined).resourceId}
                                  onSaveCopy={onSaveCopy}
                              />
                          </AppModal>
                      );
                  })()
                : null}
        </section>
    );
}

function OutputCard({
    image,
    index,
    task,
    state,
    history,
    selected,
    working,
    src,
    assetId,
    resourceId,
    issues,
    onSelect,
    onPreview,
    onDownload,
    onRetry,
    onEdit,
    onRemove,
    onMakeVideo,
    onRemake,
    versionAction,
    sampleAction,
    reuseAction,
}: {
    image: EcommercePlanImage;
    index: number;
    task?: GenerationTask;
    state: OutputState;
    history: boolean;
    selected: boolean;
    working: boolean;
    src?: string;
    assetId?: string;
    resourceId?: string;
    issues?: string[];
    onSelect: () => void;
    onPreview: (image: OutputImage) => void;
    onDownload: (item: EcommerceExportItem) => void;
    onRetry: () => void;
    onEdit: () => void;
    onRemove: () => void;
    onMakeVideo?: (resourceId: string) => void;
    onRemake?: (resourceId: string) => void;
    versionAction?: ReactNode;
    sampleAction?: ReactNode;
    reuseAction?: ReactNode;
}) {
    const failed = state === "failed" || state === "recoverable";
    const status = state === "active" ? (!task ? "查询中" : task.status === "queued" ? "排队中" : task.stage || "生成中") : statusLabels[state];
    const title = `${String(index + 1).padStart(2, "0")} · ${labelOf(imageTypes, image.imageType)}`;
    return (
        <article className={`commerce-output-card${selected ? " is-selected" : ""}`} data-ecommerce-image-id={image.id} data-status={failed ? "failed" : working ? "working" : state === "completed" ? "done" : "idle"}>
            <div className="commerce-output-card-frame">
                <button type="button" className="commerce-output-card-media" disabled={!src} onClick={() => src && onPreview({ image, index, src, assetId, resourceId })} aria-label={`预览第 ${index + 1} 张图片`}>
                    {src ? (
                        <CommerceResultImage ratio={commerceCanvasAspect(image.ratio)} src={src} alt={`${labelOf(imageTypes, image.imageType)}生成结果`} loading="lazy" />
                    ) : working && state === "active" && task ? (
                        <CommerceGeneratingArtwork queued={task.status === "queued"} label={String(index + 1).padStart(2, "0")} />
                    ) : (
                        <span className="commerce-output-empty-card">{task?.error || status}</span>
                    )}
                </button>
                {assetId && image.taskId ? (
                    <span className="commerce-output-card-check">
                        <Checkbox checked={selected} onChange={onSelect} aria-label={`选择${history ? "历史" : ""}第 ${index + 1} 张图片用于交付`} />
                    </span>
                ) : null}
            </div>
            <div className="commerce-output-card-meta">
                <span className="commerce-output-card-title" title={image.goal || image.theme || title}>
                    <strong>{title}</strong>
                    {(image.goal || image.theme) && (image.goal || image.theme) !== labelOf(imageTypes, image.imageType) ? <small>{image.goal || image.theme}</small> : null}
                </span>
                <span className="commerce-output-status">{status}</span>
            </div>
            {image.copy ? <p className="commerce-output-card-copy">{image.copy}</p> : null}
            {(versionAction || image.reused) && (
                <div className="commerce-output-actions">
                    {image.reused && <small>复用已有作品</small>}
                    {versionAction}
                </div>
            )}
            {src && failed && task?.error ? <p className="commerce-output-issue">{task.error}</p> : null}
            {issues?.length ? <p className="commerce-output-issue">需要检查：{issues.join("；")}</p> : null}
            <footer>
                {failed || state === "cancelled" ? (
                    <Button size="small" onClick={onRetry}>
                        {state === "recoverable" ? "重新保存" : state === "cancelled" ? "重新提交" : "重试"}
                    </Button>
                ) : null}
                <Button size="small" type="text" icon={<RotateCcw size={14} />} onClick={onEdit} disabled={working}>
                    修改这张
                </Button>
                {assetId && resourceId && onMakeVideo ? (
                    <Button className="ecs-make-video" size="small" type="text" icon={<Clapperboard size={14} />} onClick={() => onMakeVideo(resourceId)}>
                        做成视频
                    </Button>
                ) : null}
                {sampleAction}
                {reuseAction}
                {assetId && resourceId && onRemake && (
                    <Button size="small" type="text" onClick={() => onRemake(resourceId)}>
                        用作复刻参考
                    </Button>
                )}
                {assetId && resourceId ? <Button size="small" type="text" icon={<ArrowDownToLine size={14} />} aria-label={`下载第 ${index + 1} 张`} onClick={() => onDownload({ image, index, assetId, resourceId })} /> : null}
                <Button size="small" type="text" icon={<Trash2 size={14} />} aria-label={`从${history ? "历史" : "本轮"}移除第 ${index + 1} 张`} onClick={onRemove} />
            </footer>
        </article>
    );
}

function outputSource(image: EcommercePlanImage, tasks: Record<string, GenerationTask>, variant: "thumbnail" | "original" = "thumbnail") {
    const task = image.taskId ? tasks[image.taskId] : undefined;
    return commerceImageResult(image, task, variant).src;
}
