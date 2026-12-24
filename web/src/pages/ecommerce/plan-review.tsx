import { Button, Input, Select } from "antd";
import { Fragment, useState } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { AppModal } from "@/components/ui/product/app-modal";
import { resourceStorageKey } from "@/services/api/resources";
import { ChevronDown, Plus } from "lucide-react";
import type { AiConfig } from "@/stores/use-config-store";
import { modelOptionName } from "@/stores/use-config-store";
import type { GenerationTask } from "@/services/api/task-center";
import type { EcommerceDraft, EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import { createClientUUID } from "@/lib/client-id";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { imageSizeLabel, imageTypes, labelOf, options } from "./catalog";
import { commerceGroupDraft, commerceGroupLabels } from "./production-groups";
import { commerceImageAllowsText, commerceSampleInput } from "./workflow";
import { commerceProductReferenceIssue, commerceSelectableProductReferences, commerceSupportsProductSelection } from "./model-context";
import { referenceRoleOptions } from "./reference-uploader";
import { commerceImageStatus } from "./flow";
import { CommerceFactReview } from "./fact-review";
import { ReferenceScreenSummary } from "./reference-mode-panel";
import { commerceRemakeRatio } from "./reference-plan";
import "./plan-review.css";

type Props = {
    plan: EcommercePlan;
    draft: EcommerceDraft;
    tasks: Record<string, GenerationTask>;
    imageModels: string[];
    config: AiConfig;
    busy: boolean;
    directRound: boolean;
    submitted: number;
    order: EcommercePlanImage[];
    costs?: (number | null)[];
    allowTrial: boolean;
    onTrial: (image: EcommercePlanImage) => void;
    onChooseArtwork?: (slotId: string) => void;
    onSelection: (ids: Set<string> | null) => void;
    onUpdate: (id: string, patch: Partial<EcommercePlanImage>) => void;
    onResize: (images: EcommercePlanImage[]) => void;
    onMove: (index: number, direction: -1 | 1) => void;
    onCancel: (image: EcommercePlanImage) => void;
    onRetry: (image: EcommercePlanImage) => void;
    onRevise: (value: string) => void;
    onExclude: () => void;
};

const taskLabels = { active: "进行中", completed: "已完成", saving: "保存中", failed: "生成失败", recoverable: "保存失败", cancelled: "已取消" };

export function PlanReview({
    plan,
    draft,
    tasks,
    imageModels,
    config,
    busy,
    directRound,
    submitted,
    order,
    costs,
    allowTrial,
    onTrial,
    onChooseArtwork,
    onSelection,
    onUpdate: updateImage,
    onResize: resizePlan,
    onMove: moveImage,
    onCancel: cancelImage,
    onRetry: retryImage,
    onRevise,
    onExclude,
}: Props) {
    const [picker, setPicker] = useState<{ id: string; ids: string[] }>();
    const [preview, setPreview] = useState<string>();
    const target = picker && plan.images.find((image) => image.id === picker.id && !image.taskId);
    const choices = commerceSelectableProductReferences(draft);
    const custom = picker && choices.filter((ref) => picker.ids.includes(ref.resourceId)).map((ref) => ref.resourceId);
    const picked = custom?.length === choices.length ? undefined : custom;
    const targetDraft = target && commerceGroupDraft(draft, target);
    const limit = target ? Math.min(20, modelCapabilityConfigFor(config, target.imageModel).image?.references.maxImages || 0) : 0;
    const selectionCount = target && targetDraft ? commerceSampleInput(targetDraft, { ...target, productReferenceIds: picked }, plan.images.indexOf(target), plan.sample, limit, true).count : 0;
    const selectionIssue = targetDraft && (commerceProductReferenceIssue(targetDraft, { productReferenceIds: picked }) || (selectionCount > limit ? `本张共需 ${selectionCount} 张参考图，当前模型最多接收 ${limit} 张` : ""));
    const selected = new Set(order.map((image) => image.id));
    const reused = plan.images.filter((image) => image.reused && image.taskId).length;
    const canResize = !busy && !draft.cloneOptions && submitted === 0 && !["sku", "single", "marketing"].includes(draft.imageType) && draft.referenceMode !== "detail";
    const verified = [...new Set(plan.confirmedFacts.filter(Boolean))];
    const summary = directRound ? "按商品原图和你填写的要求直接制作，保留商品外观。" : plan.productSummary;
    const technical = /visualStrategy|textMode|colorRhythm|用户创作参数|\{\s*"/.test(plan.visualStrategy) || plan.visualStrategy?.length > 260;
    return (
        <section className="ecs-review" aria-label="图片制作方案">
            {preview && (
                <AppModal open centered title="复刻参考原图" width={720} onCancel={() => setPreview(undefined)} footer={null}>
                    <div className="ecs-remake-preview">
                        <CachedResourceImage storageKey={resourceStorageKey(preview)} alt="复刻参考原图" fallback="参考图暂不可用" loadingFallback="正在加载参考图…" />
                    </div>
                </AppModal>
            )}
            {target && picker && (
                <AppModal open centered title={`第 ${plan.images.indexOf(target) + 1} 张 · 选择商品素材`} width={560} onCancel={() => setPicker(undefined)} footer={null}>
                    <p>只调整这张图，模特和已采用的样稿仍按方案使用。</p>
                    <div className="ecs-ref-picker">
                        {choices.map((ref, i) => {
                            const checked = picker.ids.includes(ref.resourceId);
                            const name = ref.name || referenceRoleOptions.find((option) => option.value === ref.role)?.label || "商品图";
                            return (
                                <label key={ref.resourceId} title={name}>
                                    <CachedResourceImage storageKey={resourceStorageKey(ref.resourceId)} variant="thumbnail" alt={name} />
                                    <span>
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            disabled={busy}
                                            aria-label={`参考素材 ${i + 1} · ${name}`}
                                            onChange={() => setPicker({ ...picker, ids: checked ? picker.ids.filter((id) => id !== ref.resourceId) : [...picker.ids, ref.resourceId] })}
                                        />
                                        {i + 1} · {referenceRoleOptions.find((option) => option.value === ref.role)?.label}
                                    </span>
                                </label>
                            );
                        })}
                    </div>
                    <div className="ecs-ref-picker-footer">
                        <span role="status">{selectionIssue || `含固定素材共 ${selectionCount} 张，模型上限 ${limit} 张`}</span>
                        <Button size="small" disabled={busy} onClick={() => setPicker({ ...picker, ids: choices.map((r) => r.resourceId) })}>
                            沿用本轮
                        </Button>
                        <Button
                            type="primary"
                            disabled={busy || Boolean(selectionIssue)}
                            onClick={() => {
                                updateImage(target.id, { productReferenceIds: picked });
                                setPicker(undefined);
                            }}
                        >
                            应用到本张
                        </Button>
                    </div>
                </AppModal>
            )}
            <div className="ecs-review-body">
                <section aria-label="商品分析" className="ecs-insights">
                    <h3>{directRound ? "制作要求" : "商品分析"}</h3>
                    <p>{summary}</p>
                    {draft.audience && <p>目标人群 · {draft.audience}</p>}
                    {verified.length > 0 && (
                        <details className="ecs-fold">
                            <summary>
                                商品资料依据 <span>{verified.length} 项</span>
                            </summary>
                            <ul>
                                {verified.map((fact) => (
                                    <li key={fact}>{fact}</li>
                                ))}
                            </ul>
                        </details>
                    )}
                    {plan.visualStrategy && (
                        <details className="ecs-fold" open={(!technical && !directRound) || undefined}>
                            <summary>{technical || directRound ? "查看完整设计说明" : "视觉与营销策略"}</summary>
                            <p>{plan.visualStrategy}</p>
                        </details>
                    )}
                    {plan.referenceSummary ? (
                        <section aria-label="参考图分析">
                            <h4>{draft.cloneOptions ? "参考案例分析" : "参考图分析"}</h4>
                            <p>{plan.referenceSummary}</p>
                        </section>
                    ) : null}
                    <div inert={busy}>
                        <CommerceFactReview facts={plan.uncertainFacts} onApply={onRevise} onExclude={onExclude} excludeLabel="本轮不使用这些卖点" />
                    </div>
                </section>
                <div className="ecs-list-heading">
                    <h3>
                        {draft.cloneOptions ? "我的商品方案" : "制作清单"} <span>{plan.images.length} 张</span>
                    </h3>
                    {plan.images.length > submitted && (
                        <Button size="small" type="text" disabled={busy} onClick={() => onSelection(order.length === plan.images.length - submitted ? new Set<string>() : null)}>
                            {order.length === plan.images.length - submitted ? "取消全选" : "全选待生成项"}
                        </Button>
                    )}
                </div>
                {(reused > 0 || onChooseArtwork) && (
                    <div className="ecs-review-actions">
                        <span>
                            计划交付 {plan.images.length} 张 · 复用 {reused} 张 · 待生成 {plan.images.length - submitted} 张
                        </span>
                    </div>
                )}
                <div className="ecommerce-plan-list">
                    {plan.images.map((image, index) => {
                        const price = costs?.[index];
                        const status = image.taskId ? commerceImageStatus(tasks[image.taskId]) : null;
                        const source = commerceGroupDraft(image.sourceDraft || draft, image);
                        const text = commerceImageAllowsText(source, image);
                        const capacity = Math.min(20, modelCapabilityConfigFor(config, image.imageModel).image?.references.maxImages || 0);
                        const sourceId = source.cloneOptions && (image.layoutReferenceId || image.referenceScreen?.sourceResourceId);
                        const visual = (
                            <p className="ecs-line-visual">
                                {image.mainVisual}
                                {image.composition && !directRound ? " · " + image.composition : ""}
                            </p>
                        );
                        const missingSource = source.cloneOptions && !source.layoutReferences?.some((ref) => ref.resourceId === sourceId);
                        const reference = image.taskId || missingSource ? undefined : commerceSampleInput(source, image, index, plan.sample, capacity, true);
                        const adjustable = reference && commerceSupportsProductSelection(source) && choices.length > 1;
                        const group = image.groupId && image.groupId !== plan.images[index - 1]?.groupId ? draft.productionGroups?.find((item) => item.id === image.groupId) : undefined;
                        const pending = group ? plan.images.filter((entry) => entry.groupId === group.id && !entry.taskId) : [];
                        const checked = pending.every((entry) => selected.has(entry.id));
                        const selectedCosts = group ? plan.images.flatMap((entry, n) => (entry.groupId === group.id && !entry.taskId && selected.has(entry.id) ? [costs?.[n]] : [])) : [];
                        return (
                            <Fragment key={image.id}>
                                {group && (
                                    <header className="ecs-plan-group">
                                        <h4>
                                            {commerceGroupLabels[group.id]} · {group.count} {group.id === "detail" ? "屏" : "张"} · {imageSizeLabel(group.ratio)}
                                        </h4>
                                        {pending.length > 0 && (
                                            <>
                                                <span>
                                                    已选 {selectedCosts.length} 张{selectedCosts.every((value) => value != null) ? ` · ${Number(selectedCosts.reduce<number>((sum, value) => sum + (value ?? 0), 0).toFixed(6))} 积分` : " · 正在报价"}
                                                </span>
                                                <Button
                                                    size="small"
                                                    type="text"
                                                    disabled={busy}
                                                    aria-label={`${checked ? "取消全选" : "全选"}${commerceGroupLabels[group.id]}`}
                                                    onClick={() => {
                                                        const next = new Set(selected);
                                                        for (const entry of pending) {
                                                            if (checked) next.delete(entry.id);
                                                            else next.add(entry.id);
                                                        }
                                                        onSelection(next);
                                                    }}
                                                >
                                                    {checked ? "取消本组" : "全选本组"}
                                                </Button>
                                            </>
                                        )}
                                        {group.instruction && <p>{group.instruction}</p>}
                                    </header>
                                )}
                                <section className="ecs-plan-line" aria-label={`第 ${index + 1} 张图片方案`}>
                                    <div className="ecs-line-header">
                                        {image.taskId ? (
                                            <span className="ecs-row-status">
                                                {image.reused ? "已复用 · " : ""}
                                                {image.id === plan.sample?.imageId ? "已采用样稿 · " : image.id === plan.trialImageId ? "试做 · " : ""}
                                                {status && taskLabels[status]}
                                            </span>
                                        ) : (
                                            <label className="ecs-pick-plan">
                                                <input
                                                    type="checkbox"
                                                    aria-label={`生成第 ${index + 1} 张`}
                                                    disabled={busy}
                                                    checked={selected.has(image.id)}
                                                    onChange={(event) => {
                                                        const next = new Set(selected);
                                                        if (event.target.checked) next.add(image.id);
                                                        else next.delete(image.id);
                                                        onSelection(next);
                                                    }}
                                                />
                                                <span>{String(index + 1).padStart(2, "0")}</span>
                                            </label>
                                        )}
                                        <strong>{[...new Set([labelOf(imageTypes, image.imageType), image.goal || image.theme].filter(Boolean))].join(" · ")}</strong>
                                        {!image.taskId && onChooseArtwork && (
                                            <Button type="link" size="small" disabled={busy} aria-label={`第 ${index + 1} 张复用已有作品`} onClick={() => onChooseArtwork(image.id)}>
                                                复用已有作品
                                            </Button>
                                        )}
                                        {!image.taskId && plan.images.length > 1 && (
                                            <Button
                                                className="ecs-trial"
                                                size="small"
                                                disabled={!allowTrial || busy || price == null || plan.uncertainFacts.length > 0}
                                                aria-label={`先试第 ${index + 1} 张${price != null ? "，预计 " + Number(price.toFixed(6)) + " 积分" : ""}`}
                                                onClick={() => onTrial(image)}
                                            >
                                                先试这张{price != null ? ` · ${Number(price.toFixed(6))} 积分` : ""}
                                            </Button>
                                        )}
                                    </div>
                                    {sourceId ? (
                                        <div className="ecs-remake-comparison">
                                            <button type="button" onClick={() => setPreview(sourceId)} aria-label={`查看第 ${index + 1} 张方案的参考原图`}>
                                                <CachedResourceImage storageKey={resourceStorageKey(image.referenceScreen?.resourceId || sourceId)} variant="thumbnail" alt="参考案例" fallback="暂不可用" />
                                                {image.referenceScreen ? "参考长图" : "参考原图"}
                                            </button>
                                            <div>
                                                <strong>改编画面 · {imageSizeLabel(image.ratio)}</strong>
                                                {visual}
                                            </div>
                                        </div>
                                    ) : (
                                        visual
                                    )}
                                    {image.verifiedClaims && <p>卖点依据 · {image.verifiedClaims}</p>}
                                    {image.performanceAngle && <p>{image.performanceAngle}</p>}
                                    <ReferenceScreenSummary screen={image.referenceScreen} />
                                    {reference && reference.count > 0 && (
                                        <div className="ecs-plan-refs">
                                            <span>参考素材 · {reference.count} 张</span>
                                            {reference.refs.slice(0, 5).map((ref) => (
                                                <CachedResourceImage
                                                    key={ref.resourceId}
                                                    storageKey={resourceStorageKey(ref.resourceId)}
                                                    variant="thumbnail"
                                                    alt={ref.name || referenceRoleOptions.find((option) => option.value === ref.role)?.label || "本张参考图"}
                                                />
                                            ))}
                                            {reference.refs.length > 5 && <span>+{reference.refs.length - 5}</span>}
                                            {adjustable && (
                                                <Button
                                                    type="link"
                                                    size="small"
                                                    disabled={busy}
                                                    aria-label={`调整第 ${index + 1} 张参考素材`}
                                                    onClick={() => setPicker({ id: image.id, ids: image.productReferenceIds || choices.map((ref) => ref.resourceId) })}
                                                >
                                                    调整
                                                </Button>
                                            )}
                                            {reference.count > capacity && <span role="status">已超过模型上限 {capacity} 张，请减少素材或换模型</span>}
                                            {reference.textOnly && <span>样稿沿用视觉描述</span>}
                                        </div>
                                    )}
                                    {text && image.copy ? <p className="ecs-line-copy">{image.copy}</p> : !text ? <p>保留原有标识，不新增文字</p> : null}
                                    {image.taskId && status === "active" && tasks[image.taskId] && (
                                        <Button size="small" onClick={() => cancelImage(image)}>
                                            取消任务
                                        </Button>
                                    )}
                                    {status && ["failed", "cancelled", "recoverable"].includes(status) && (
                                        <Button size="small" disabled={busy} onClick={() => retryImage(image)}>
                                            {status === "recoverable" ? "重新保存" : "重试"}
                                        </Button>
                                    )}
                                    <details className="ecs-row-edit">
                                        <summary>
                                            <ChevronDown size={14} />
                                            {image.taskId ? "查看制作设置" : "编辑画面与文案"}
                                        </summary>
                                        <div className="ecs-row-fields">
                                            <div className="ecs-plan-options">
                                                <Select
                                                    value={image.imageType}
                                                    options={options(imageTypes)}
                                                    aria-label="图片用途"
                                                    disabled={busy || Boolean(image.taskId) || image.groupId === "detail" || image.groupId === "main"}
                                                    onChange={(value) => updateImage(image.id, { imageType: value })}
                                                />
                                                <Select
                                                    aria-label="图片模型"
                                                    value={image.imageModel}
                                                    options={imageModels.map((value) => ({ value, label: modelOptionName(value) }))}
                                                    disabled={busy || Boolean(image.taskId)}
                                                    onChange={(value) => {
                                                        const profile = modelCapabilityConfigFor(config, value).image;
                                                        const updated = {
                                                            ...image,
                                                            imageModel: value,
                                                            ratio: profile?.size.values.includes(image.ratio) ? image.ratio : profile?.size.default || image.ratio,
                                                            resolution: profile?.resolution.supported ? profile.resolution.default : profile?.quality.default || image.resolution,
                                                        };
                                                        updateImage(image.id, { imageModel: value, ratio: commerceRemakeRatio(config, source, updated), resolution: updated.resolution });
                                                    }}
                                                />
                                            </div>
                                            <div className="ecs-brief-fields">
                                                <label>
                                                    <span>要解决的购买问题</span>
                                                    <Input value={image.goal} disabled={busy || Boolean(image.taskId)} onChange={(event) => updateImage(image.id, { goal: event.target.value })} />
                                                </label>
                                                <label>
                                                    <span>用什么画面证明</span>
                                                    <Input value={image.mainVisual} disabled={busy || Boolean(image.taskId)} onChange={(event) => updateImage(image.id, { mainVisual: event.target.value })} />
                                                </label>
                                            </div>
                                            {text && (
                                                <label>
                                                    <span>成品文案</span>
                                                    <Input.TextArea
                                                        aria-label="成品文案"
                                                        autoSize={{ minRows: 1, maxRows: 4 }}
                                                        value={image.copy}
                                                        disabled={busy || Boolean(image.taskId)}
                                                        onChange={(event) => updateImage(image.id, { copy: event.target.value })}
                                                    />
                                                </label>
                                            )}
                                            <details className="ecs-fold">
                                                <summary>高级画面描述与提示词</summary>
                                                <Input.TextArea
                                                    aria-label="画面描述"
                                                    autoSize={{ minRows: 2, maxRows: 6 }}
                                                    value={image.prompt}
                                                    disabled={busy || Boolean(image.taskId)}
                                                    onChange={(event) => updateImage(image.id, { prompt: event.target.value })}
                                                />
                                            </details>
                                            {!draft.cloneOptions && (
                                                <div className="ecs-review-actions">
                                                    <Button size="small" type="text" disabled={busy || draft.referenceMode === "detail" || index === 0 || plan.images[index - 1]?.groupId !== image.groupId} onClick={() => moveImage(index, -1)}>
                                                        上移
                                                    </Button>
                                                    <Button
                                                        size="small"
                                                        type="text"
                                                        disabled={busy || draft.referenceMode === "detail" || index === plan.images.length - 1 || plan.images[index + 1]?.groupId !== image.groupId}
                                                        onClick={() => moveImage(index, 1)}
                                                    >
                                                        下移
                                                    </Button>
                                                    <Button size="small" type="text" danger disabled={!canResize || plan.images.length <= 1} onClick={() => resizePlan(plan.images.filter((entry) => entry.id !== image.id))}>
                                                        删除
                                                    </Button>
                                                </div>
                                            )}
                                        </div>
                                    </details>
                                </section>
                            </Fragment>
                        );
                    })}
                </div>
                {canResize && (
                    <Button
                        size="small"
                        icon={<Plus size={14} />}
                        disabled={plan.images.length >= (draft.productionGroups?.length ? 20 : 30)}
                        onClick={() => {
                            const template = plan.images.at(-1);
                            if (template) resizePlan([...plan.images, { ...template, id: createClientUUID(), taskId: undefined, goal: "新增图片", theme: "待编辑", prompt: "请描述这张商品图片的视觉目标与保真约束" }]);
                        }}
                    >
                        添加一张
                    </Button>
                )}
                {plan.qualityChecks.length > 0 && (
                    <details className="ecs-fold">
                        <summary>成图核对建议</summary>
                        <ul>
                            {plan.qualityChecks.map((check, index) => (
                                <li key={index}>{check}</li>
                            ))}
                        </ul>
                        <p>请对照商品原图核对外观、文字和标识。</p>
                    </details>
                )}
            </div>
        </section>
    );
}
