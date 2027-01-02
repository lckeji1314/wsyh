import { useRef, useState } from "react";
import { Button, Input, Radio } from "antd";
import { CachedResourceImage } from "@/components/cached-resource-image";
import type { EcommerceDraft, EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import { resourceStorageKey } from "@/services/api/resources";
import { commerceImageAllowsText, commerceScopedSample } from "./workflow";
import { commerceGroupLabels, commerceImageGroup } from "./production-groups";
import "./sample-review.css";

type Sample = NonNullable<EcommercePlan["sample"]>;

export function SampleReview({
    draft,
    plan,
    image,
    resourceId,
    disabled,
    warning,
    onSave,
    onEdit,
    onDismiss,
}: {
    draft: EcommerceDraft;
    plan: EcommercePlan;
    image: EcommercePlanImage;
    resourceId: string;
    disabled: boolean;
    warning?: (sample: Sample) => string;
    onSave: (sample: Sample) => Promise<void>;
    onEdit?: (request: string) => void;
    onDismiss: () => void;
}) {
    const sku = image.skuId ? draft.skus.find((item) => item.id === image.skuId) : undefined;
    const original = draft.references.find((ref) => ref.role === "sku" && ref.resourceId === sku?.resourceId) ?? draft.references.find((ref) => ref.role === "primary");
    const group = image.groupId;
    const candidate: Sample = { imageId: image.id, taskId: image.taskId!, resourceId, description: "" };
    const pending = plan.images.filter((entry) => !entry.taskId && commerceScopedSample(plan.images, entry, candidate));
    const remaining = pending.filter((entry) => entry.groupId === group);
    const canScope = Boolean(group && remaining.length && remaining.length < pending.length);
    const [local, setLocal] = useState(canScope && (!plan.sample || Boolean(plan.sample.groupId)));
    const [description, setDescription] = useState(plan.sample && plan.sample.taskId === image.taskId ? plan.sample.description : [draft.stylePrompt || draft.style, plan.visualStrategy, image.lighting].filter(Boolean).join(" · ").slice(0, 360));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const lock = useRef(false);
    const scoped = canScope && local;
    const sample: Sample = { ...candidate, description: description.trim(), groupId: scoped ? group : undefined };
    const notice = warning?.(sample);
    const save = async () => {
        if (lock.current || !pending.length || !sample.description || disabled || !image.taskId) return;
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            await onSave(sample);
            onDismiss();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "样稿保存失败，请重试");
        } finally {
            lock.current = false;
            setBusy(false);
        }
    };
    return (
        <section aria-label="确认商品样稿" className="ecs-sample-review">
            <div className="ecs-sample-pair">
                {original && (
                    <figure>
                        <CachedResourceImage storageKey={resourceStorageKey(original.resourceId)} alt="商品原图" fallback={<span>原图暂不可用</span>} />
                        <figcaption>商品原图</figcaption>
                    </figure>
                )}
                <figure>
                    <CachedResourceImage storageKey={resourceStorageKey(resourceId)} alt="实际样稿" fallback={<span>样稿暂不可用</span>} />
                    <figcaption>
                        第 {plan.images.findIndex((entry) => entry.id === image.id) + 1} 张 · 实际样稿{image.versions?.length ? " · 版本 " + (image.versions.findIndex((entry) => entry.taskId === image.taskId) + 1) : ""}
                    </figcaption>
                </figure>
            </div>
            <div className="ecs-sample-settings">
                <strong>沿用这张样稿的效果吗？</strong>
                {onEdit ? (
                    <div className="ecs-sample-actions">
                        <Button size="small" disabled={disabled || busy} onClick={() => onEdit("对照商品原图修正商品外观")}>
                            商品不准确
                        </Button>
                        <Button size="small" disabled={disabled || busy} onClick={() => onEdit("调整背景，商品保持原样")}>
                            调整背景
                        </Button>
                        {commerceImageAllowsText(draft, image) && (
                            <Button size="small" disabled={disabled || busy} onClick={() => onEdit("修正画面中的文字")}>
                                文字问题
                            </Button>
                        )}
                        <Button size="small" disabled={disabled || busy} onClick={() => onEdit("")}>
                            重新试稿
                        </Button>
                    </div>
                ) : (
                    <p>只引用此版本的视觉效果，当前交付版本保持不变。</p>
                )}
                <label>
                    <span>希望延续的视觉特点</span>
                    <Input.TextArea
                        aria-label="希望延续的视觉特点"
                        autoSize={{ minRows: 2, maxRows: 4 }}
                        maxLength={400}
                        disabled={busy}
                        value={description}
                        onChange={(event) => setDescription(event.target.value)}
                        placeholder="例如，浅木色背景、柔和自然光、简洁排版"
                    />
                </label>
                {canScope && (
                    <Radio.Group aria-label="样稿应用范围" value={local} onChange={(event) => setLocal(event.target.value)} disabled={busy}>
                        <Radio value={true}>
                            仅{commerceGroupLabels[commerceImageGroup(image, draft)]} · {remaining.length} 张
                        </Radio>
                        <Radio value={false}>
                            {sku ? "本款余图" : "同语言余图"} · {pending.length} 张
                        </Radio>
                    </Radio.Group>
                )}
                {pending.length ? (
                    <p>
                        {sku ? "仅应用于「" + sku.name + "」" : "仅应用于"}同语言的 {(scoped ? remaining : pending).length} 张待制作图片。返回方案核对费用后再生成。
                    </p>
                ) : (
                    <p role="status">当前样稿没有同款、同语言的待制作图片。</p>
                )}
                {notice && <p role="status">{notice}</p>}
                {error && <p role="alert">{error}</p>}
                <div className="ecs-sample-actions">
                    <Button disabled={busy} onClick={onDismiss}>
                        暂不采用
                    </Button>
                    <Button type="primary" disabled={disabled || !pending.length || !sample.description} loading={busy} onClick={save}>
                        采用样稿，核对余图
                    </Button>
                </div>
            </div>
        </section>
    );
}
