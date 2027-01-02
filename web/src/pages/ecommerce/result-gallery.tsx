import { Button, Checkbox, Input, Popconfirm, Popover, Select } from "antd";
import { ArrowDownToLine, Crop, Images, Languages, Layers3, Maximize2, RotateCcw, RotateCw, Scissors, Sparkles, Trash2, Type, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ModelPicker } from "@/components/model-picker";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { RollingCreditAmount } from "@/components/rolling-credit-text";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { quoteModel } from "@/services/api/logical-models";
import type { GenerationTask } from "@/services/api/task-center";
import type { WorkbenchTaskBatch } from "@/services/api/workbench";
import type { EcommerceDraft, EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import type { AiConfig } from "@/stores/use-config-store";
import { imageSizeLabel, imageTypes, labelOf } from "./catalog";
import { commerceGenerationRatio, commerceImageResult, commerceEditReferences, commerceImageAllowsText, manuallyEditedCommerceImage } from "./workflow";
import { commercePeopleMode } from "./creative-controls";
import type { EcommerceExportItem } from "./export";
import { writeCommerceImageTransfer } from "./image-transfer";
import { commerceCanvasAspect } from "./canvas-layout";
import { CommerceGeneratingArtwork, CommerceResultImage } from "./result-image";
import { commerceCopyHasDirections } from "./consumer-copy";
import { commerceProductReferenceIssue } from "./model-context";
import { MediaTools } from "@/components/creative-tools/media-tools";
import { RegionEditor, type RegionEditInput, type RegionEditHandle, type RegionSelection } from "./region-edit";

const pendingImageTools = [
    { label: "裁剪", icon: Crop },
    { label: "图层分离", icon: Layers3 },
    { label: "AI 抠图", icon: Scissors },
    { label: "智能延展", icon: Maximize2 },
    { label: "无损放大", icon: Maximize2 },
    { label: "图片翻译", icon: Languages },
    { label: "AI 超清", icon: Sparkles },
    { label: "编辑文字", icon: Type },
    { label: "爆款图片复刻", icon: Images },
] as const;

export const preserveOptions = ["商品外观", "商品颜色", "包装原文与 Logo", "当前视觉风格"];
export const quickEdits = [
    ["更换背景", "将背景改成"],
    ["统一色调", "统一调整为柔和暖色调，保持商品本色"],
    ["调整光线", "提高环境亮度，保留自然阴影"],
    ["修改文字", "将画面中的文字改为"],
    ["调整构图", "调整主体位置，增加留白"],
    ["修正商品", "按商品原图修正轮廓与结构"],
    ["更换模特", "更换画面中的模特，人物要求为"],
] as const;

export type RegenerateArtwork = (
    image: EcommercePlanImage,
    originalResourceId?: string,
    editRequest?: string,
    expectedCost?: number,
    options?: { region?: RegionEditInput; batch?: WorkbenchTaskBatch; signal?: AbortSignal; onWaiting?: () => void },
) => Promise<void | string>;

export function prepareCommerceEdit(draft: EcommerceDraft, edited: EcommercePlanImage, reference: string | undefined, request: string, preserve: string[]) {
    const keep = reference && preserve.length ? `\n请保持${preserve.join("、")}不变。` : "";
    const next = manuallyEditedCommerceImage(edited, {
        ...edited,
        manualPrompt: true,
        prompt: `${edited.prompt}\n\n用户本轮修改要求（优先于原方案）：${request.trim()}${keep}`,
        copy: commerceImageAllowsText(draft, edited) && edited.copy?.trim() && !commerceCopyHasDirections(edited.copy) ? edited.copy : "",
    });
    const issue =
        commerceProductReferenceIssue(draft, edited) ||
        (draft.referenceMode === "detail" && !edited.referenceScreen?.resourceId ? "当前作品缺少对应的详情页参考裁片，暂时无法生成。" : "") ||
        (new TextEncoder().encode(next.prompt).length > 32000 ? "累计修改要求过长，请先精简本次要求" : "");
    const referenceCount = issue ? 0 : commerceEditReferences(draft, next, reference).length;
    return { next, issue, referenceCount };
}

export function commerceEditQuote(config: AiConfig, model: string, ratio: string, resolution: string, count: number) {
    return systemModelQuoteRequest(config, model, "image", {
        capability: "image",
        input: { textCount: 1, imageCount: count, referenceImageCount: count, videoCount: 0, audioCount: 0, characterCount: 0 },
        imageSize: ratio,
        options: { size: ratio, imageResolution: resolution, count: 1 },
    });
}

type EditMode = "copy" | "edit" | "region" | "redesign";

export function SingleImageEditor({
    inModal = false,
    config,
    draft,
    image,
    imageModels,
    onClose,
    onGenerate,
    originalResourceId,
    onSaveCopy,
    tools,
    initialRequest = "",
}: {
    inModal?: boolean;
    config: AiConfig;
    draft: EcommerceDraft;
    image: EcommercePlanImage;
    imageModels: string[];
    onClose: () => void;
    onGenerate: RegenerateArtwork;
    originalResourceId?: string;
    onSaveCopy?: (image: EcommercePlanImage, copy: string) => Promise<void>;
    tools?: { projectId: string; revision: number; disabled: boolean; verify: () => Promise<void> };
    initialRequest?: string;
}) {
    const canEditCopy = Boolean(onSaveCopy && image.taskId && commerceImageAllowsText(draft, image));
    const [mode, setMode] = useState<EditMode>(originalResourceId ? "edit" : "redesign");
    const region = useRef<RegionEditHandle>(null);
    const [selection, setSelection] = useState<RegionSelection>({ count: 0, hasBrush: false });
    const [copy, setCopy] = useState(image.copy || "");
    const [edited, setEdited] = useState(image);
    const [generalRequest, setGeneralRequest] = useState(initialRequest);
    const [regionRequest, setRegionRequest] = useState("");
    const request = mode === "region" ? regionRequest : generalRequest;
    const setRequest = mode === "region" ? setRegionRequest : setGeneralRequest;
    const [preserve, setPreserve] = useState(preserveOptions);
    const peopleMode = commercePeopleMode(draft, image.imageType);
    const [cost, setCost] = useState<number>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const lock = useRef(false);
    const profile = modelCapabilityConfigFor(config, edited.imageModel).image;
    const copyOnly = mode === "copy";
    const local = mode === "region";
    const reference = mode === "edit" || local ? originalResourceId : undefined;
    const { next, issue, referenceCount } = prepareCommerceEdit(draft, edited, reference, request, preserve);
    const maxRefs = Math.min(20, profile?.references.maxImages || 0);
    const annotated = local && referenceCount < maxRefs;
    const needed = referenceCount + Number(local && selection.hasBrush);
    const quoteCount = referenceCount + Number(annotated);
    const unavailable =
        issue ||
        (mode !== "redesign" && !reference ? "原作品暂时不可用，请选择重新设计。" : "") ||
        (referenceCount > maxRefs ? `共需 ${referenceCount} 张参考图，当前模型最多支持 ${maxRefs} 张。请更换模型${reference ? "或选择重新设计" : ""}。` : "") ||
        (local && selection.hasBrush && !annotated ? "涂抹需要额外一张标注图，请换用支持更多参考图的模型或只用框选。" : "");
    // Quote the size the image is generated at (自动 resolves to the platform recommendation).
    const quotedRatio = commerceGenerationRatio(config, draft, edited);
    const [quoteRevision, setQuoteRevision] = useState(0);
    useEffect(() => {
        setCost(undefined);
        setError("");
        if (copyOnly || unavailable) return;
        const controller = new AbortController();
        const request = commerceEditQuote(config, edited.imageModel, quotedRatio, edited.resolution, quoteCount);
        if (request)
            void quoteModel(request, controller.signal)
                .then((value) => {
                    if (!controller.signal.aborted) setCost(value.quote.amountMicrocredits / 1_000_000);
                })
                .catch((cause) => {
                    if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "报价失败");
                });
        else setError("当前模型无法使用这些参数，请重新选择");
        return () => controller.abort();
    }, [config, edited.imageModel, quotedRatio, edited.resolution, quoteCount, copyOnly, unavailable, quoteRevision]);
    const submit = async () => {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            if (copyOnly) {
                if (!canEditCopy || !onSaveCopy) throw new Error("这张作品暂时无法修改文案");
                await onSaveCopy(image, copy);
            } else {
                if (unavailable || cost == null || !request.trim()) return;
                if (local && (!region.current || !selection.count)) throw new Error("请先框选或涂抹修改位置");
                if (tools?.disabled) throw new Error("作品暂不可编辑，请稍后重试");
                if (reference) await tools?.verify();
                const options = local ? { region: await region.current!.prepare(request) } : undefined;
                await onGenerate(next, reference, request.trim(), cost, options);
            }
            onClose();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "修改失败，请重试");
        } finally {
            lock.current = false;
            setBusy(false);
        }
    };
    return (
        <section className={inModal ? "ecommerce-image-editor in-modal" : "ecommerce-image-editor"} aria-label="单张图片 AI 编辑">
            {!inModal && (
                <header>
                    <div>
                        <Sparkles size={17} />
                        <strong>重新编辑这张图片</strong>
                    </div>
                    <Button type="text" aria-label="关闭图片编辑" icon={<X size={17} />} onClick={onClose} disabled={busy} />
                </header>
            )}
            {onSaveCopy ? (
                <SegmentedControl<EditMode>
                    block
                    ariaLabel="改稿方式"
                    value={mode}
                    disabled={busy}
                    onChange={(value) => {
                        if (value === mode) return;
                        setRegionRequest("");
                        setMode(value);
                        setSelection({ count: 0, hasBrush: false });
                    }}
                    options={[
                        { value: "copy", label: "修改配文", disabled: !canEditCopy, title: canEditCopy ? "只保存作品配文" : "请在允许添加文字的已生成作品中修改配文" },
                        { value: "edit", label: "修改画面", disabled: !originalResourceId, title: originalResourceId ? "以当前作品为参考" : "原作品暂不可用" },
                        { value: "region", label: "局部修改", disabled: !originalResourceId, title: originalResourceId ? "框选或涂抹需要调整的位置" : "原作品暂不可用" },
                        { value: "redesign", label: "重新设计" },
                    ]}
                />
            ) : null}
            {copyOnly ? (
                <>
                    <p>只更新这张作品的配文，图片中的文字保持原样。需要改图中文字时请选择“修改画面”。</p>
                    <label className="ecommerce-field">
                        <span>作品配文</span>
                        <Input.TextArea aria-label="作品配文" autoSize={{ minRows: 4, maxRows: 10 }} value={copy} disabled={busy} onChange={(event) => setCopy(event.target.value)} />
                    </label>
                    {error ? <p role="alert">{error}</p> : null}
                    <footer>
                        <span>不生成图片，不消耗积分</span>
                        <Button type="primary" disabled={!canEditCopy || copy.trim() === (image.copy || "").trim()} loading={busy} onClick={submit}>
                            保存文案
                        </Button>
                    </footer>
                </>
            ) : (
                <>
                    {local && reference ? (
                        <RegionEditor key={reference} ref={region} onPromptChange={setRegionRequest} resourceId={reference} annotated={annotated} busy={busy} onSelection={setSelection} />
                    ) : (
                        <p>{reference ? "将原作品作为第一张参考图，尽量保持未指定修改的部分。生成结果可能与原图有差异。" : "根据商品资料、原方案和修改要求生成新版本，不引用当前成图。"}</p>
                    )}
                    {mode === "edit" && tools && reference && imageModels.length > 0 && (
                        <MediaTools
                            allowText={canEditCopy}
                            key={tools.revision}
                            page="ecommerce"
                            kind="image"
                            projectId={tools.projectId}
                            resourceId={reference}
                            skuId={image.skuId}
                            disabled={busy || tools.disabled || !!unavailable}
                            verify={tools.verify}
                            onPrompt={(value) => setGeneralRequest((previous) => [previous.trim(), value].filter(Boolean).join("\n"))}
                        />
                    )}
                    {inModal && (
                        <div className="ecs-edit-shortcuts" role="group" aria-label="快速修改">
                            {quickEdits.map(([label, value]) => {
                                if (label === "修改文字" && !canEditCopy) return null;
                                if (label === "更换模特" && (peopleMode === "none" || peopleMode === "hands" || draft.modelEnabled)) return null;
                                if (label === "更换背景" && image.imageType === "white") return null;
                                return (
                                    <Button key={label} size="small" disabled={busy} onClick={() => setRequest((text) => [text.trim(), value].filter(Boolean).join("\n"))}>
                                        {label}
                                    </Button>
                                );
                            })}
                        </div>
                    )}
                    <label className="ecommerce-field">
                        <span>修改要求</span>
                        <Input.TextArea aria-label="图片修改要求" placeholder="例如，背景换成浅木色桌面，保留商品原有颜色" autoSize={{ minRows: 3, maxRows: 8 }} value={request} disabled={busy} onChange={(event) => setRequest(event.target.value)} />
                    </label>
                    {inModal && reference && (
                        <div className="ecommerce-field">
                            <span>希望保持不变</span>
                            <Checkbox.Group options={preserveOptions} value={preserve} onChange={setPreserve} disabled={busy} />
                        </div>
                    )}
                    <label className="ecommerce-field">
                        <span>图片模型</span>
                        <ModelPicker
                            config={config}
                            capability="image"
                            value={edited.imageModel}
                            modelFilter={(value) => imageModels.includes(value) && (modelCapabilityConfigFor(config, value).image?.references.maxImages || 0) >= needed}
                            requirements={{ input: { textCount: 1, imageCount: needed, referenceImageCount: needed, videoCount: 0, audioCount: 0, characterCount: 0 } }}
                            fullWidth
                            showOptionPrices
                            onChange={(value) => {
                                const next = modelCapabilityConfigFor(config, value).image;
                                setEdited({ ...edited, imageModel: value, ratio: next?.size.default || "1:1", resolution: next?.resolution.supported ? next.resolution.default : next?.quality.default || "auto" });
                            }}
                        />
                    </label>
                    <div className="ecommerce-image-editor-parameters">
                        <label className="ecommerce-field">
                            <span>图片比例</span>
                            <Select aria-label="单图图片比例" value={edited.ratio} options={profile?.size.values.map((value) => ({ value, label: imageSizeLabel(value) }))} onChange={(ratio) => setEdited({ ...edited, ratio })} />
                        </label>
                        <label className="ecommerce-field">
                            <span>分辨率 / 画质</span>
                            <Select
                                aria-label="单图分辨率"
                                value={edited.resolution}
                                options={(profile?.resolution.supported ? profile.resolution.values : [profile?.quality.default || "auto"]).map((value) => ({ value, label: value.toUpperCase() }))}
                                onChange={(resolution) => setEdited({ ...edited, resolution })}
                            />
                        </label>
                    </div>
                    {unavailable || error ? <p role="alert">{unavailable || error}</p> : null}
                    <footer>
                        {unavailable || (error && cost == null) ? (
                            <span>暂时无法生成</span>
                        ) : (
                            <span>
                                1 张 · {cost == null ? "正在计算积分" : "预计 "}
                                <RollingCreditAmount value={cost ?? null} />
                                {cost == null ? null : " 积分"}
                            </span>
                        )}
                        {error && (
                            <Button disabled={busy} onClick={() => setQuoteRevision((value) => value + 1)}>
                                刷新报价
                            </Button>
                        )}
                        <Button type="primary" icon={<Sparkles size={15} />} loading={busy} disabled={Boolean(unavailable) || cost == null || !request.trim() || (local && !selection.count)} onClick={submit}>
                            生成修改版本
                        </Button>
                    </footer>
                </>
            )}
        </section>
    );
}

type ResizeDirection = "top-left" | "top-center" | "top-right" | "middle-left" | "middle-right" | "bottom-left" | "bottom-center" | "bottom-right";
const resizeDirections: ResizeDirection[] = ["top-left", "top-center", "top-right", "middle-left", "middle-right", "bottom-left", "bottom-center", "bottom-right"];

export function EcommerceResultGallery({
    config,
    draft,
    plan,
    tasks,
    selected,
    focused,
    imageModels,
    qualityIssues,
    onSelect,
    onFocus,
    onDownload,
    onCanvas,
    onRemove,
    onRegenerate,
    onRetry,
    regenerationPreviews = {},
    regeneratingIds = new Set<string>(),
    generationPending = false,
}: {
    config: AiConfig;
    draft: EcommerceDraft;
    plan: EcommercePlan;
    tasks: Record<string, GenerationTask>;
    selected: Set<string>;
    imageModels: string[];
    qualityIssues?: Record<string, string[]>;
    regenerationPreviews?: Record<string, string>;
    regeneratingIds?: Set<string>;
    generationPending?: boolean;
    focused?: string;
    onSelect: (id: string) => void;
    onFocus: (id?: string) => void;
    onDownload: (item: EcommerceExportItem) => void;
    onCanvas: (ids: string[]) => void;
    onRemove: (image: EcommercePlanImage) => Promise<void>;
    onRegenerate: (image: EcommercePlanImage) => Promise<void>;
    onRetry: (image: EcommercePlanImage) => void;
}) {
    const [editing, setEditing] = useState<string>();
    const [rotations, setRotations] = useState<Record<string, number>>({});
    const [dimensions, setDimensions] = useState<Record<string, string>>({});
    const [frameSizes, setFrameSizes] = useState<Record<string, { width: number; height: number; left: number; top: number }>>({});
    const resizing = useRef<{ id: string; pointerId: number; direction: ResizeDirection; x: number; y: number; width: number; height: number; left: number; top: number; scale: number } | null>(null);
    const startResize = (event: ReactPointerEvent<HTMLSpanElement>, id: string, direction: ResizeDirection) => {
        const frame = event.currentTarget.closest<HTMLElement>(".ecommerce-result");
        if (!frame) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        const world = frame.closest<HTMLElement>(".commerce-canvas-results");
        const scale = world && world.offsetWidth ? world.getBoundingClientRect().width / world.offsetWidth : 1;
        resizing.current = { id, pointerId: event.pointerId, direction, x: event.clientX, y: event.clientY, width: frame.offsetWidth, height: frame.offsetHeight, left: frameSizes[id]?.left || 0, top: frameSizes[id]?.top || 0, scale };
    };
    const moveResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
        const state = resizing.current;
        if (!state || state.pointerId !== event.pointerId) return;
        const dx = (event.clientX - state.x) / state.scale;
        const dy = (event.clientY - state.y) / state.scale;
        const horizontal = state.direction.includes("left") ? -dx : state.direction.includes("right") ? dx : 0;
        const vertical = state.direction.includes("top") ? -dy : state.direction.includes("bottom") ? dy : 0;
        const width = Math.max(120, Math.min(1200, Math.round(state.width + horizontal)));
        const height = Math.max(120, Math.min(1600, Math.round(state.height + vertical)));
        setFrameSizes((current) => ({ ...current, [state.id]: { width, height, left: state.left + (state.direction.includes("left") ? state.width - width : 0), top: state.top + (state.direction.includes("top") ? state.height - height : 0) } }));
    };
    const endResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
        if (resizing.current?.pointerId === event.pointerId) resizing.current = null;
    };
    const keyResize = (event: ReactKeyboardEvent<HTMLSpanElement>, id: string) => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
        const frame = event.currentTarget.closest<HTMLElement>(".ecommerce-result");
        if (!frame) return;
        event.preventDefault();
        const current = frameSizes[id] || { width: frame.offsetWidth, height: frame.offsetHeight, left: 0, top: 0 };
        const step = event.shiftKey ? 20 : 5;
        setFrameSizes((sizes) => ({
            ...sizes,
            [id]: {
                ...current,
                width: Math.max(120, Math.min(1200, current.width + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0))),
                height: Math.max(120, Math.min(1600, current.height + (event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0))),
            },
        }));
    };
    return (
        <>
            <div className="ecommerce-result-grid">
                {plan.images.map((image, index) => {
                    const task = image.taskId ? tasks[image.taskId] : undefined;
                    const { assetId, resourceId, src } = commerceImageResult(image, task, "thumbnail");
                    const retryable = task?.status === "failed" || task?.status === "cancelled";
                    const working = regeneratingIds.has(image.id) || (image.taskId ? !retryable && task?.status !== "succeeded" : generationPending);
                    const label = `${String(index + 1).padStart(2, "0")} · ${labelOf(imageTypes, image.imageType)}`;
                    let placeholder = "等待确认生成";
                    if (task?.status === "failed") placeholder = task.canRecoverMedia ? "作品已生成，保存未完成" : "生成失败";
                    if (task?.status === "cancelled") placeholder = "任务已取消";
                    const displaySrc = src || (working ? regenerationPreviews[image.id] : undefined);
                    const frameSize = frameSizes[image.id];
                    return (
                        <article
                            key={image.id}
                            data-ecommerce-image-id={image.id}
                            data-node-id={image.id}
                            data-resized={Boolean(frameSize)}
                            style={frameSize ? { width: frameSize.width, height: frameSize.height, left: frameSize.left, top: frameSize.top } : undefined}
                            className={`ecommerce-result${selected.has(image.id) ? " is-selected" : ""}${focused === image.id ? " is-focused" : ""}${editing === image.id ? " is-editing" : ""}${working ? " is-generating" : ""}`}
                            aria-label={`第 ${index + 1} 张 · ${labelOf(imageTypes, image.imageType)}`}
                        >
                            <div className="ecommerce-result-media">
                                {displaySrc ? (
                                    <button
                                        type="button"
                                        className="ecommerce-result-open"
                                        aria-label={`选中第 ${index + 1} 张图片`}
                                        aria-pressed={focused === image.id}
                                        title="拖动可自由移动图片；按住 Alt 拖到商品参考区可继续创作"
                                        onClick={(event) => {
                                            if (event.shiftKey || event.ctrlKey || event.metaKey) onSelect(image.id);
                                            else onFocus(focused === image.id ? undefined : image.id);
                                        }}
                                    >
                                        <CommerceResultImage
                                            key={displaySrc}
                                            ratio={commerceCanvasAspect(image.ratio)}
                                            src={displaySrc}
                                            alt={`第${index + 1}张生成结果`}
                                            rotation={rotations[image.id] || 0}
                                            frameRatio={frameSize ? frameSize.width / frameSize.height : undefined}
                                            draggable={false}
                                            onPointerDown={(event) => {
                                                event.currentTarget.draggable = event.altKey && !working;
                                                if (event.altKey) event.stopPropagation();
                                            }}
                                            onLoad={(event) => {
                                                const { naturalWidth, naturalHeight } = event.currentTarget;
                                                if (naturalWidth && naturalHeight) setDimensions((current) => (current[image.id] === `${naturalWidth} × ${naturalHeight}` ? current : { ...current, [image.id]: `${naturalWidth} × ${naturalHeight}` }));
                                            }}
                                            onDragStart={(event) => writeCommerceImageTransfer(event.dataTransfer, { resourceId, name: `第 ${index + 1} 张生成结果`, url: displaySrc })}
                                        />
                                    </button>
                                ) : (
                                    <div className="ecommerce-result-placeholder commerce-branded-placeholder" style={{ aspectRatio: commerceCanvasAspect(image.ratio) }} role="status">
                                        <div className="commerce-placeholder-brand">
                                            <img src="/commerce/agent-mark.svg" alt="" />
                                            <span>电商影棚</span>
                                        </div>
                                        {working ? (
                                            <CommerceGeneratingArtwork queued={!image.taskId || task?.status === "queued"} label={label} />
                                        ) : (
                                            <>
                                                <Images size={27} />
                                                <strong>{placeholder}</strong>
                                                <span>{label}</span>
                                            </>
                                        )}
                                        {task?.error ? <p>{task.error}</p> : null}
                                        {retryable ? (
                                            <Button size="small" onClick={() => onRetry(image)}>
                                                {task.canRecoverMedia ? "重新保存（不扣费）" : "重试这张图片"}
                                            </Button>
                                        ) : null}
                                    </div>
                                )}
                            </div>
                            {src && !working && focused === image.id && selected.size <= 1 ? (
                                <>
                                    {resizeDirections.map((direction) => {
                                        const vertical = direction === "top-center" || direction === "bottom-center";
                                        return (
                                            <span
                                                key={direction}
                                                role="slider"
                                                aria-label={`拉伸第 ${index + 1} 张图片${direction}`}
                                                aria-valuemin={120}
                                                aria-valuemax={vertical ? 1600 : 1200}
                                                aria-valuenow={vertical ? frameSize?.height || Math.round(260 / commerceCanvasAspect(image.ratio)) : frameSize?.width || 260}
                                                tabIndex={0}
                                                className={`commerce-selection-handle ${direction}`}
                                                onPointerDown={(event) => startResize(event, image.id, direction)}
                                                onPointerMove={moveResize}
                                                onPointerUp={endResize}
                                                onLostPointerCapture={endResize}
                                                onKeyDown={(event) => keyResize(event, image.id)}
                                            />
                                        );
                                    })}
                                    {dimensions[image.id] ? <span className="commerce-selection-dimensions">{dimensions[image.id]}</span> : null}
                                    <button
                                        type="button"
                                        className="commerce-selection-rotate"
                                        title="顺时针旋转 90° 预览"
                                        aria-label="顺时针旋转图片预览"
                                        onClick={() => setRotations((current) => ({ ...current, [image.id]: ((current[image.id] || 0) + 90) % 360 }))}
                                    >
                                        <RotateCw size={15} />
                                    </button>
                                    <div className="commerce-selected-tools" role="group" aria-label="图片编辑功能" data-canvas-no-zoom>
                                        <div className="commerce-selected-tools-cost">
                                            图片编辑<small>功能即将开放</small>
                                        </div>
                                        {pendingImageTools.map(({ label, icon: Icon }) => (
                                            <button type="button" key={label} disabled title={`${label}功能将在 API 接入后开放`}>
                                                <Icon size={15} strokeWidth={1.8} />
                                                <span>{label}</span>
                                                <small>99 积分</small>
                                            </button>
                                        ))}
                                        <div className="commerce-selected-tools-divider" />
                                        <button type="button" disabled={!assetId} title={rotations[image.id] ? "下载原图；旋转仅用于预览" : "下载这张图片"} onClick={() => assetId && onDownload({ image, index, assetId })}>
                                            <ArrowDownToLine size={15} />
                                            <span>下载原图</span>
                                        </button>
                                        <button type="button" disabled={!assetId} onClick={() => assetId && onCanvas([assetId])}>
                                            <Images size={15} />
                                            <span>导入画布</span>
                                        </button>
                                        <Popover
                                            open={editing === image.id}
                                            onOpenChange={(open) => setEditing(open ? image.id : undefined)}
                                            trigger="click"
                                            placement="leftTop"
                                            destroyOnHidden
                                            content={
                                                <SingleImageEditor
                                                    key={`${image.id}:${image.taskId}`}
                                                    config={config}
                                                    draft={image.sourceDraft || draft}
                                                    image={image}
                                                    imageModels={imageModels}
                                                    onClose={() => setEditing(undefined)}
                                                    onGenerate={onRegenerate}
                                                />
                                            }
                                        >
                                            <button type="button" onClick={() => setEditing(image.id)}>
                                                <RotateCcw size={15} />
                                                <span>重新生成</span>
                                            </button>
                                        </Popover>
                                        <Popconfirm title="从结果区移除这张图片？" description="原图片仍保留在素材库与创作历史中。" onConfirm={() => onRemove(image)}>
                                            <button type="button">
                                                <Trash2 size={15} />
                                                <span>移除图片</span>
                                            </button>
                                        </Popconfirm>
                                    </div>
                                </>
                            ) : null}
                            {displaySrc && working ? (
                                <div className="ecommerce-result-regenerating" role="status">
                                    <img src="/commerce/agent-mark.svg" alt="" />
                                    <strong>电商影棚正在生成中</strong>
                                    <span>新图片完成后自动更新</span>
                                </div>
                            ) : null}
                            {assetId && qualityIssues?.[assetId]?.length ? (
                                <div className="ecommerce-quality-warning" role="status" title={qualityIssues[assetId].join("；")}>
                                    技术质检：{qualityIssues[assetId].join("；")}
                                </div>
                            ) : null}
                        </article>
                    );
                })}
            </div>
        </>
    );
}
