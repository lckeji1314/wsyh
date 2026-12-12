import { useEffect, useState, type ReactNode } from "react";
import { Button, Checkbox, Typography } from "antd";
import { useCopyText } from "@/hooks/use-copy-text";
import { ArrowDownToLine, Check, ChevronLeft, ChevronRight, Clapperboard, Copy, GalleryVertical, Image as ImageIcon, ImagePlus, LayoutGrid, RotateCcw, Smartphone, SquareArrowOutUpRight, Trash2 } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import type { GenerationTask } from "@/services/api/task-center";
import type { EcommerceDraft, EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import { modelOptionName, type AiConfig } from "@/stores/use-config-store";
import { parseBackendGenerationResult } from "@/services/api/generation-task";
import { resolveResourceVariantUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import type { EcommerceExportItem } from "./export";
import { imageSizeLabel, imageTypes, labelOf, platforms } from "./catalog";
import { commerceCanvasAspect } from "./canvas-layout";
import { CommerceGeneratingArtwork, CommerceResultImage } from "./result-image";
import { SingleImageEditor, imageResultAsset } from "./result-gallery";
import "./output-gallery.css";

type OutputImage = { image: EcommercePlanImage; index: number; task?: GenerationTask; src?: string; assetId?: string; resourceId?: string };

type OutputFilter = "all" | "active" | "done" | "failed";
type GalleryViewMode = "grid" | "long" | "shelf";

const filters: Array<[OutputFilter, string]> = [
    ["all", "全部"],
    ["active", "进行中"],
    ["done", "已完成"],
    ["failed", "失败"],
];

const viewModes: Array<{ value: GalleryViewMode; label: string; icon: typeof LayoutGrid; hint: string }> = [
    { value: "grid", label: "网格", icon: LayoutGrid, hint: "按序平铺查看与批量勾选" },
    { value: "long", label: "长图连拼", icon: GalleryVertical, hint: "无缝纵向拼接，检查详情页跨屏过渡与叙事节奏" },
    { value: "shelf", label: "货架模拟", icon: Smartphone, hint: "模拟手机端电商搜索双列卡片，检验小图主体与字号可读性" },
];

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
    onSwitchVersion,
    onUseAsReference,
    onOpenInCanvas,
    onRetry,
    generationPending,
    regeneratingIds = new Set<string>(),
    regenerationPreviews = {},
    historyHasMore = false,
    historyLoading = false,
    onLoadMoreHistory,
    stage,
    stageActive = false,
    nextStep,
    exportCount = 0,
    exportDisabled = false,
    onExport,
    preparedDownload,
    progress,
    onMakeVideo,
}: {
    config: AiConfig;
    draft: EcommerceDraft;
    plan: EcommercePlan | null;
    tasks: Record<string, GenerationTask>;
    imageModels: string[];
    qualityIssues?: Record<string, string[]>;
    selected: Set<string>;
    onSelect: (id: string) => void;
    onDownload: (item: EcommerceExportItem) => void;
    onRemove: (image: EcommercePlanImage) => Promise<void>;
    onRegenerate: (image: EcommercePlanImage) => Promise<void>;
    onSwitchVersion?: (image: EcommercePlanImage, versionId: string) => void;
    onUseAsReference?: (resourceId: string, name: string) => void;
    onOpenInCanvas?: () => void;
    onRetry: (image: EcommercePlanImage) => void;
    generationPending: boolean;
    regeneratingIds?: Set<string>;
    regenerationPreviews?: Record<string, string>;
    /** 历史轮次按页读取；还有更早的轮次时显示“加载更多”。 */
    historyHasMore?: boolean;
    historyLoading?: boolean;
    onLoadMoreHistory?: () => void;
    /** 本轮流程：已发送的需求、视觉方向、方案审阅与进度，显示在作品之上。 */
    stage?: ReactNode;
    stageActive?: boolean;
    /** 空态里告诉用户下一步做什么。 */
    nextStep?: string;
    exportCount?: number;
    exportDisabled?: boolean;
    onExport?: () => void;
    preparedDownload?: { url: string; fileName: string };
    /** 流程进度条，固定在作品区顶部。 */
    progress?: ReactNode;
    /** 开放商品视频时：把这张图带到当前电商页面的视频面板做首帧。 */
    onMakeVideo?: (resourceId: string) => void;
}) {
    const copy = useCopyText();
    const [previewId, setPreviewId] = useState<string | null>(null);
    const [editing, setEditing] = useState<string | null>(null);
    const [filter, setFilter] = useState<OutputFilter>("all");
    const [viewMode, setViewMode] = useState<GalleryViewMode>("grid");
    const [copiedField, setCopiedField] = useState<"" | "copy" | "prompt">("");

    const images = [...(plan?.previousImages || []), ...(plan?.images || [])];
    const stateOf = (image: EcommercePlanImage, pending: boolean): OutputFilter => {
        const task = image.taskId ? tasks[image.taskId] : undefined;
        if (task?.status === "succeeded" || (!task && image.deliveryStatus === "delivered")) return "done";
        if (task && ["failed", "cancelled"].includes(task.status)) return "failed";
        return regenerationPending(image, tasks, pending, regeneratingIds) ? "active" : "all";
    };
    const counts = { active: 0, done: 0, failed: 0 };
    for (const image of plan?.images || []) {
        const state = stateOf(image, generationPending);
        if (state !== "all") counts[state] += 1;
    }
    for (const image of plan?.previousImages || []) {
        const state = stateOf(image, false);
        if (state !== "all") counts[state] += 1;
    }
    const visible = (image: EcommercePlanImage, pending: boolean) => filter === "all" || stateOf(image, pending) === filter;

    const current = (plan?.images || []).map((image, index) => ({ image, index })).filter(({ image }) => visible(image, generationPending));
    const previous = (plan?.previousImages || []).map((image, index) => ({ image, index })).filter(({ image }) => visible(image, false));

    const previewableItems: OutputImage[] = [...current.map((entry) => ({ ...entry, pending: generationPending })), ...previous.map((entry) => ({ ...entry, pending: false }))].flatMap(({ image, index, pending }) => {
        const src = outputSource(image, tasks) || (pending ? regenerationPreviews[image.id] : undefined);
        if (!src) return [];
        return [
            {
                image,
                index,
                task: image.taskId ? tasks[image.taskId] : undefined,
                src,
                assetId: image.taskId ? imageResultAsset(tasks[image.taskId]) : image.assetId,
                resourceId: resourceFor(image, tasks),
            },
        ];
    });
    const previewIndex = previewId ? previewableItems.findIndex((item) => item.image.id === previewId) : -1;
    const preview = previewIndex >= 0 ? previewableItems[previewIndex] : null;

    useEffect(() => {
        setCopiedField("");
    }, [previewId]);

    useEffect(() => {
        if (!preview || previewableItems.length <= 1) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if ((event.target as HTMLElement | null)?.closest("input,textarea,select,[contenteditable='true']")) return;
            if (event.key === "ArrowLeft") {
                event.preventDefault();
                const prev = previewableItems[(previewIndex - 1 + previewableItems.length) % previewableItems.length];
                if (prev) setPreviewId(prev.image.id);
            } else if (event.key === "ArrowRight") {
                event.preventDefault();
                const next = previewableItems[(previewIndex + 1) % previewableItems.length];
                if (next) setPreviewId(next.image.id);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [preview, previewIndex, previewableItems]);

    const copyText = async (value: string, kind: "copy" | "prompt") => {
        if (!value.trim()) return;
        if (await copy(value, kind === "copy" ? "已复制成品文案" : "已复制生图提示词")) {
            setCopiedField(kind);
        }
    };

    const card = (image: EcommercePlanImage, index: number, pending: boolean) => (
        <OutputCard
            key={image.id}
            image={image}
            index={index}
            task={image.taskId ? tasks[image.taskId] : undefined}
            selected={selected.has(image.id)}
            working={regenerationPending(image, tasks, pending, regeneratingIds)}
            src={outputSource(image, tasks) || (pending ? regenerationPreviews[image.id] : undefined)}
            assetId={image.taskId ? imageResultAsset(tasks[image.taskId]) : image.assetId}
            resourceId={resourceFor(image, tasks)}
            issues={qualityIssues?.[image.taskId ? imageResultAsset(tasks[image.taskId]) || "" : ""]}
            onSelect={() => onSelect(image.id)}
            onPreview={(value) => setPreviewId(value.image.id)}
            onDownload={onDownload}
            onRetry={() => onRetry(image)}
            onEdit={() => setEditing(image.id)}
            onRemove={() => void onRemove(image)}
            onSwitchVersion={onSwitchVersion ? (versionId) => onSwitchVersion(image, versionId) : undefined}
            onMakeVideo={onMakeVideo}
        />
    );

    const shelfTitle = draft.productName.trim() || plan?.productSummary?.trim() || "新款精选主推商品 · 正品品质保障";
    const platformLabel = labelOf(platforms, draft.platform);

    return (
        <section className="commerce-output-gallery" aria-label="商品作品">
            <header className="commerce-output-gallery-header">
                <div className="commerce-output-title">
                    <h2>方案与作品</h2>
                    <span>
                        {counts.done} 张完成{counts.active ? ` · ${counts.active} 张进行中` : ""}
                        {counts.failed ? ` · ${counts.failed} 张失败` : ""}
                    </span>
                </div>
                <div className="commerce-output-tools">
                    {images.length ? (
                        <>
                            <div className="commerce-output-views" role="group" aria-label="切换检视模式">
                                {viewModes.map(({ value, label, icon: Icon, hint }) => (
                                    <button type="button" key={value} title={hint} aria-pressed={viewMode === value} onClick={() => setViewMode(value)}>
                                        <Icon size={13} aria-hidden="true" />
                                        <span>{label}</span>
                                    </button>
                                ))}
                            </div>
                            <div className="commerce-output-filters" role="group" aria-label="按状态筛选作品">
                                {filters.map(([value, label]) => (
                                    <button type="button" key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
                                        {label}
                                        {value !== "all" && counts[value] ? <span>{counts[value]}</span> : null}
                                    </button>
                                ))}
                            </div>
                        </>
                    ) : null}
                    {preparedDownload ? (
                        <Button size="small" href={preparedDownload.url} download={preparedDownload.fileName}>
                            下载已打包文件
                        </Button>
                    ) : null}
                    {onOpenInCanvas && exportCount > 0 ? (
                        <Button size="small" icon={<SquareArrowOutUpRight size={13} />} disabled={exportDisabled} onClick={onOpenInCanvas}>
                            送入画布
                        </Button>
                    ) : null}
                    {onExport ? (
                        <Button size="small" icon={<ArrowDownToLine size={14} />} disabled={!exportCount || exportDisabled} onClick={onExport} aria-label={`导出图片，共 ${exportCount} 张`}>
                            {selected.size ? `导出已选 ${exportCount}` : exportCount > 1 ? `导出全部 ${exportCount}` : "导出"}
                        </Button>
                    ) : null}
                </div>
            </header>
            {progress}
            <div className="commerce-output-scroll" data-canvas-wheel-scroll>
                {stageActive ? <div className="ecs-stage">{stage}</div> : null}
                {!images.length ? (
                    stageActive ? null : (
                        <div className="commerce-output-empty" role="status">
                            <span className="commerce-output-empty-mark" aria-hidden="true">
                                <ImageIcon size={22} strokeWidth={1.6} />
                            </span>
                            <strong>这一轮的方案和作品会出现在这里</strong>
                            <span>{nextStep || "在右侧选好场景、添加商品图，再描述想要的画面。"}</span>
                        </div>
                    )
                ) : viewMode === "long" ? (
                    <section className="commerce-long-preview-wrap" aria-label="详情长图连拼预览">
                        <header className="commerce-special-view-head">
                            <strong>详情长图连拼检视</strong>
                            <span>零间距模拟手机端连续下滑阅读，检查跨屏配色过渡与叙事衔接；点右上角可单屏精修</span>
                        </header>
                        <div className="commerce-long-preview-stream">
                            {(current.length ? current : previous).map(({ image, index }) => {
                                const pending = current.length ? generationPending : false;
                                const src = outputSource(image, tasks) || (pending ? regenerationPreviews[image.id] : undefined);
                                const working = regenerationPending(image, tasks, pending, regeneratingIds);
                                return (
                                    <div key={image.id} className="commerce-long-screen" data-ecommerce-image-id={image.id}>
                                        {src ? (
                                            <button type="button" className="commerce-long-screen-media" onClick={() => setPreviewId(image.id)} aria-label={`放大查看第 ${index + 1} 屏`}>
                                                <CommerceResultImage ratio={commerceCanvasAspect(image.ratio)} src={src} alt={`第 ${index + 1} 屏详情图`} loading="lazy" />
                                            </button>
                                        ) : (
                                            <div className="commerce-long-screen-placeholder">
                                                {working ? <CommerceGeneratingArtwork queued={!image.taskId || tasks[image.taskId]?.status === "queued"} label={String(index + 1).padStart(2, "0")} /> : <span>第 {index + 1} 屏待生成</span>}
                                            </div>
                                        )}
                                        <div className="commerce-long-screen-bar">
                                            <span>
                                                {String(index + 1).padStart(2, "0")} · {image.goal || labelOf(imageTypes, image.imageType)}
                                            </span>
                                            <button type="button" onClick={() => setEditing(image.id)}>
                                                <RotateCcw size={12} />
                                                修改此屏
                                            </button>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                ) : viewMode === "shelf" ? (
                    <section className="commerce-shelf-preview-wrap" aria-label="手机货架主图模拟预览">
                        <header className="commerce-special-view-head">
                            <strong>手机搜索货架模拟 · {platformLabel}</strong>
                            <span>双列小卡还原真实手机购物信息流尺度，快速检验主图商品占比与缩略文字清晰度</span>
                        </header>
                        <div className="commerce-shelf-phone">
                            <div className="commerce-shelf-grid">
                                {[...current, ...previous].map(({ image, index }) => {
                                    const src = outputSource(image, tasks) || regenerationPreviews[image.id];
                                    return (
                                        <article key={image.id} className="commerce-shelf-card" data-ecommerce-image-id={image.id}>
                                            <button type="button" className="commerce-shelf-media" disabled={!src} onClick={() => src && setPreviewId(image.id)}>
                                                {src ? <CommerceResultImage ratio={commerceCanvasAspect(image.ratio)} src={src} alt={`第 ${index + 1} 张货架预览`} loading="lazy" /> : <span className="commerce-output-empty-card">生成中…</span>}
                                                <span className="commerce-shelf-index">#{index + 1}</span>
                                            </button>
                                            <div className="commerce-shelf-body">
                                                <p className="commerce-shelf-name">{shelfTitle}</p>
                                                <div className="commerce-shelf-tags">
                                                    <span>{platformLabel}</span>
                                                    <span>{labelOf(imageTypes, image.imageType)}</span>
                                                </div>
                                                <div className="commerce-shelf-price-row">
                                                    <strong>{draft.pricePosition?.trim() || "¥ —"}</strong>
                                                    <button type="button" onClick={() => setEditing(image.id)}>
                                                        精修
                                                    </button>
                                                </div>
                                            </div>
                                        </article>
                                    );
                                })}
                            </div>
                        </div>
                    </section>
                ) : (
                    <div className="commerce-output-batches">
                        {current.length ? (
                            <section className="commerce-output-batch" aria-label="当前创作批次">
                                <header>
                                    <strong>{plan!.images.length > 1 ? "本轮作品" : "本次创作"}</strong>
                                    <span>{plan!.images.length} 张</span>
                                </header>
                                <div className="commerce-output-grid">{current.map(({ image, index }) => card(image, index, generationPending))}</div>
                            </section>
                        ) : null}
                        {previous.length ? (
                            <section className="commerce-output-batch" aria-label="之前的商品作品">
                                <header>
                                    <strong>之前的作品</strong>
                                    <span>{plan!.previousImages!.length} 张</span>
                                </header>
                                <div className="commerce-output-grid">{previous.map(({ image, index }) => card(image, index, false))}</div>
                            </section>
                        ) : null}
                        {historyHasMore && onLoadMoreHistory ? (
                            <div className="commerce-output-history-more">
                                <Button size="small" loading={historyLoading} onClick={onLoadMoreHistory}>
                                    加载更早的作品
                                </Button>
                            </div>
                        ) : null}
                        {!current.length && !previous.length ? <p className="commerce-output-filter-empty">没有{filters.find(([value]) => value === filter)?.[1]}的作品。</p> : null}
                    </div>
                )}
            </div>
            {preview ? (
                <AppModal
                    open
                    onCancel={() => setPreviewId(null)}
                    footer={null}
                    centered
                    width="min(1120px, calc(100vw - 24px))"
                    title={`${String(preview.index + 1).padStart(2, "0")} · ${labelOf(imageTypes, preview.image.imageType)}${previewableItems.length > 1 ? ` (${previewIndex + 1}/${previewableItems.length})` : ""}`}
                >
                    <div className="commerce-output-preview">
                        <div className="commerce-output-preview-stage">
                            <CommerceResultImage ratio={commerceCanvasAspect(preview.image.ratio)} src={preview.src || ""} alt={`第 ${preview.index + 1} 张商品图片预览`} />
                            {previewableItems.length > 1 ? (
                                <div className="commerce-output-preview-nav">
                                    <button type="button" aria-label="上一张作品" onClick={() => setPreviewId(previewableItems[(previewIndex - 1 + previewableItems.length) % previewableItems.length].image.id)}>
                                        <ChevronLeft size={18} />
                                    </button>
                                    <button type="button" aria-label="下一张作品" onClick={() => setPreviewId(previewableItems[(previewIndex + 1) % previewableItems.length].image.id)}>
                                        <ChevronRight size={18} />
                                    </button>
                                </div>
                            ) : null}
                        </div>
                        <section className="commerce-output-preview-aside">
                            {preview.image.versions && preview.image.versions.length > 1 && onSwitchVersion ? (
                                <div className="commerce-version-bar" role="group" aria-label="切换本坑位候选版本">
                                    <span>候选版本</span>
                                    <div>
                                        {preview.image.versions.map((ver, vIdx) => (
                                            <button key={ver.id} type="button" aria-pressed={ver.taskId === preview.image.taskId} onClick={() => onSwitchVersion(preview.image, ver.id)}>
                                                v{vIdx + 1}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            ) : null}
                            {preview.image.copy ? (
                                <div className="commerce-preview-copy-block">
                                    <header>
                                        <span>成品文案</span>
                                        <button type="button" onClick={() => void copyText(preview.image.copy, "copy")}>
                                            {copiedField === "copy" ? <Check size={12} /> : <Copy size={12} />}
                                            {copiedField === "copy" ? "已复制" : "复制"}
                                        </button>
                                    </header>
                                    <p>{preview.image.copy}</p>
                                </div>
                            ) : null}
                            <div className="commerce-preview-copy-block">
                                <header>
                                    <span>画面描述</span>
                                    <button type="button" onClick={() => void copyText(preview.image.prompt, "prompt")}>
                                        {copiedField === "prompt" ? <Check size={12} /> : <Copy size={12} />}
                                        {copiedField === "prompt" ? "已复制" : "复制"}
                                    </button>
                                </header>
                                <Typography.Text type="secondary">{preview.image.prompt}</Typography.Text>
                            </div>
                            <dl>
                                <div>
                                    <dt>用途</dt>
                                    <dd>{labelOf(imageTypes, preview.image.imageType)}</dd>
                                </div>
                                <div>
                                    <dt>模型</dt>
                                    <dd>{modelOptionName(preview.image.imageModel)}</dd>
                                </div>
                                <div>
                                    <dt>尺寸</dt>
                                    <dd>
                                        {imageSizeLabel(preview.image.ratio)} · {preview.image.resolution.toUpperCase()}
                                    </dd>
                                </div>
                            </dl>
                            <div className="commerce-preview-actions">
                                {preview.assetId ? (
                                    <Button type="primary" block icon={<ArrowDownToLine size={14} />} onClick={() => onDownload({ image: preview.image, index: preview.index, assetId: preview.assetId!, resourceId: preview.resourceId })}>
                                        下载原图
                                    </Button>
                                ) : null}
                                <div className="commerce-preview-subactions">
                                    <Button
                                        icon={<RotateCcw size={14} />}
                                        onClick={() => {
                                            const id = preview.image.id;
                                            setPreviewId(null);
                                            setEditing(id);
                                        }}
                                    >
                                        修改这张
                                    </Button>
                                    {preview.assetId && preview.resourceId && onMakeVideo ? (
                                        <Button
                                            icon={<Clapperboard size={14} />}
                                            onClick={() => {
                                                const resId = preview.resourceId!;
                                                setPreviewId(null);
                                                onMakeVideo(resId);
                                            }}
                                        >
                                            做成视频
                                        </Button>
                                    ) : null}
                                    {preview.resourceId && onUseAsReference ? (
                                        <Button
                                            icon={<ImagePlus size={14} />}
                                            onClick={() => {
                                                onUseAsReference(preview.resourceId!, `成片参考 #${preview.index + 1}`);
                                                setPreviewId(null);
                                            }}
                                        >
                                            作为参考图
                                        </Button>
                                    ) : null}
                                </div>
                            </div>
                        </section>
                    </div>
                </AppModal>
            ) : null}
            {editing
                ? (() => {
                      const image = images.find((item) => item.id === editing);
                      if (!image) return null;
                      const slotNumber = images.indexOf(image) + 1;
                      const currentPreview = outputSource(image, tasks) || regenerationPreviews[image.id];
                      const slotTitle = `${String(slotNumber).padStart(2, "0")} · ${labelOf(imageTypes, image.imageType)}`;
                      return (
                          <AppModal open onCancel={() => setEditing(null)} footer={null} centered width={currentPreview ? "min(840px, calc(100vw - 24px))" : "min(600px, calc(100vw - 24px))"} title={`修改第 ${slotNumber} 张`}>
                              <SingleImageEditor config={config} draft={image.sourceDraft || draft} image={image} imageModels={imageModels} previewSrc={currentPreview} slotTitle={slotTitle} onClose={() => setEditing(null)} onGenerate={onRegenerate} />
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
    onSwitchVersion,
    onMakeVideo,
}: {
    image: EcommercePlanImage;
    index: number;
    task?: GenerationTask;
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
    onSwitchVersion?: (versionId: string) => void;
    onMakeVideo?: (resourceId: string) => void;
}) {
    const failed = Boolean(task && ["failed", "cancelled"].includes(task.status));
    const status =
        task?.status === "succeeded"
            ? "已完成"
            : task?.status === "failed"
              ? "生成失败"
              : task?.status === "cancelled"
                ? "已取消"
                : working
                  ? task?.status === "queued"
                      ? "排队中"
                      : task?.stage || "生成中"
                  : image.deliveryStatus === "delivered"
                    ? "已完成"
                    : "待生成";
    const title = `${String(index + 1).padStart(2, "0")} · ${labelOf(imageTypes, image.imageType)}`;
    const hasVersions = Boolean(image.versions && image.versions.length > 1 && onSwitchVersion);

    return (
        <article className={`commerce-output-card${selected ? " is-selected" : ""}`} data-ecommerce-image-id={image.id} data-status={failed ? "failed" : working ? "working" : status === "已完成" ? "done" : "idle"}>
            <div className="commerce-output-card-frame">
                <button type="button" className="commerce-output-card-media" disabled={!src} onClick={() => src && onPreview({ image, index, src, assetId, resourceId })} aria-label={`预览第 ${index + 1} 张图片`}>
                    {src ? (
                        <CommerceResultImage ratio={commerceCanvasAspect(image.ratio)} src={src} alt={`${labelOf(imageTypes, image.imageType)}生成结果`} loading="lazy" />
                    ) : working ? (
                        <CommerceGeneratingArtwork queued={!image.taskId || task?.status === "queued"} label={String(index + 1).padStart(2, "0")} />
                    ) : (
                        <span className="commerce-output-empty-card">{task?.error || "等待生成"}</span>
                    )}
                </button>
                <span className="commerce-output-card-check">
                    <Checkbox checked={selected} onChange={onSelect} aria-label={`选择第 ${index + 1} 张图片`} />
                </span>
                {hasVersions ? (
                    <div className="commerce-card-versions" role="group" aria-label={`切换第 ${index + 1} 张版本`}>
                        {image.versions!.map((ver, vIdx) => (
                            <button
                                key={ver.id}
                                type="button"
                                aria-pressed={ver.taskId === image.taskId}
                                disabled={working}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onSwitchVersion!(ver.id);
                                }}
                            >
                                v{vIdx + 1}
                            </button>
                        ))}
                    </div>
                ) : null}
            </div>
            <div className="commerce-output-card-meta">
                <span className="commerce-output-card-title" title={image.goal || image.theme || title}>
                    <strong>{title}</strong>
                    {image.goal || image.theme ? <small>{image.goal || image.theme}</small> : null}
                </span>
                <span className="commerce-output-status">{status}</span>
            </div>
            {image.copy ? <p className="commerce-output-card-copy">{image.copy}</p> : null}
            {issues?.length ? <p className="commerce-output-issue">需要检查：{issues.join("；")}</p> : null}
            <footer>
                {failed ? (
                    <Button size="small" onClick={onRetry}>
                        {task!.canRecoverMedia ? "重新保存" : "重试"}
                    </Button>
                ) : null}
                <Button size="small" type="text" icon={<RotateCcw size={14} />} onClick={onEdit}>
                    修改这张
                </Button>
                {assetId && resourceId && onMakeVideo ? (
                    <Button size="small" type="text" icon={<Clapperboard size={14} />} onClick={() => onMakeVideo(resourceId)}>
                        做成视频
                    </Button>
                ) : null}
                {assetId && resourceId ? <Button size="small" type="text" icon={<ArrowDownToLine size={14} />} aria-label={`下载第 ${index + 1} 张`} onClick={() => onDownload({ image, index, assetId, resourceId })} /> : null}
                <Button size="small" type="text" icon={<Trash2 size={14} />} aria-label={`从本轮移除第 ${index + 1} 张`} onClick={onRemove} />
            </footer>
        </article>
    );
}

function outputSource(image: EcommercePlanImage, tasks: Record<string, GenerationTask>) {
    const task = image.taskId ? tasks[image.taskId] : undefined;
    try {
        const output = task?.status === "succeeded" ? parseBackendGenerationResult(task)?.images?.[0] : undefined;
        if (output?.storageKey) return resolveResourceVariantUrl(output.storageKey, "thumbnail");
        if (output?.dataUrl || task?.previewUrl) return output?.dataUrl || task?.previewUrl;
        if (image.resourceId) return resolveResourceVariantUrl(image.resourceId, "thumbnail");
    } catch {
        if (task?.previewUrl) return task.previewUrl;
    }
    return undefined;
}

function resourceFor(image: EcommercePlanImage, tasks: Record<string, GenerationTask>) {
    const task = image.taskId ? tasks[image.taskId] : undefined;
    try {
        return resourceIdFromStorageKey(task && parseBackendGenerationResult(task)?.images?.[0]?.storageKey) || image.resourceId;
    } catch {
        return image.resourceId;
    }
}

function regenerationPending(image: EcommercePlanImage, tasks: Record<string, GenerationTask>, generationPending: boolean, regeneratingIds: Set<string>) {
    const task = image.taskId ? tasks[image.taskId] : undefined;
    return regeneratingIds.has(image.id) || Boolean(image.taskId && (!task || ["queued", "running"].includes(task.status))) || (!image.taskId && generationPending);
}
