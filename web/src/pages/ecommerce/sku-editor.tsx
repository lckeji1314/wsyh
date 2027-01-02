import { Button, Input, InputNumber, Popconfirm, Select } from "antd";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { createClientUUID } from "@/lib/client-id";
import type { EcommerceDraft, EcommerceReference, EcommerceReferenceRole, EcommerceSku } from "@/services/api/ecommerce";
import { resourceStorageKey } from "@/services/api/resources";
import { reconcileSKUReferences, referenceViewOptions, skuDraftPatch } from "./product-identity";
import { referenceRoleOptions } from "./reference-uploader";
import "./sku-editor.css";

type Props = {
    draft: EcommerceDraft;
    disabled: boolean;
    onChange: (patch: Partial<EcommerceDraft>) => void;
};

const identityFields = [
    ["productCode", "商品货号", "用于查找商品和导出文件命名", 128],
    ["brandText", "品牌标志原文", "按实物填写，保留大小写", 256],
    ["modelNumber", "商品型号", "如 A102 Pro", 128],
    ["forbiddenContent", "禁止出现", "如其他品牌、未附送的配件", 1000],
] as const;

const skuFields = [
    ["skuCode", "SKU 编码", "如 SP001-BK-500", 128],
    ["color", "颜色", "如曜石黑", 128],
    ["spec", "规格", "如 500 ml", 256],
    ["modelNumber", "款式型号", "未填时沿用商品型号", 128],
    ["packaging", "包装", "如双瓶礼盒", 256],
    ["claims", "已核实卖点", "仅本款适用的卖点", 1000],
    ["price", "价格", "含币种，未知留空", 128],
] as const;

function ProductImage({ photo }: { photo: EcommerceReference }) {
    return (
        <span className="ecs-sku-preview">
            <CachedResourceImage storageKey={resourceStorageKey(photo.resourceId)} variant="thumbnail" alt={photo.name || "商品图"} loading="lazy" decoding="async" fallback={<span>无预览</span>} />
        </span>
    );
}

function QuantityField({ value, disabled, onChange, inherited }: { value?: number; disabled: boolean; onChange: (value?: number) => void; inherited?: number }) {
    return (
        <label>
            <span>每张图中的商品件数</span>
            <InputNumber<number> min={1} max={9999} precision={0} disabled={disabled} value={value || null} onChange={(quantity) => onChange(quantity ?? undefined)} placeholder={inherited ? `沿用商品设置 · ${inherited} 件` : "不限定"} />
        </label>
    );
}

/** Keep product images separate from style, competitor and model inputs. */
export function ProductIdentityFields({ draft, onChange, disabled }: Props) {
    const [expanded, setExpanded] = useState(false);
    const photos = draft.references.filter((ref) => referenceRoleOptions.some((option) => option.value === ref.role));
    const update = (photo: EcommerceReference, patch: Partial<EcommerceReference>) => {
        const references = draft.references.map((item) => (item === photo ? { ...item, ...patch } : item));
        onChange({ references, skus: reconcileSKUReferences(draft.skus, references) });
    };
    return (
        <details className="ecs-fold ecs-extra-fold ecs-identity" onToggle={(event) => setExpanded(event.currentTarget.open)}>
            <summary>
                <ChevronDown aria-hidden className="ecs-fold-chevron" size={14} />
                <strong>商品一致性</strong>
                <span>标志、型号与实物角度</span>
            </summary>
            <div className="ecs-identity-fields">
                {identityFields.map(([key, title, placeholder, limit]) => (
                    <label key={key}>
                        <span>{title}</span>
                        <Input value={draft[key] || ""} maxLength={limit} placeholder={placeholder} disabled={disabled} onChange={(event) => onChange({ [key]: event.target.value })} />
                    </label>
                ))}
                <QuantityField value={draft.expectedQuantity} disabled={disabled} onChange={(expectedQuantity) => onChange({ expectedQuantity })} />
            </div>
            {expanded && photos.length > 0 && (
                <div className="ecs-identity-refs">
                    <p className="ecs-identity-note">标记本轮实物图。改为「SKU 参考」后，请在款式中绑定这张图。</p>
                    {photos.map((photo, i) => {
                        const bound = draft.skus.find((sku) => sku.resourceId === photo.resourceId);
                        return (
                            <div key={photo.resourceId} className="ecs-identity-ref">
                                <ProductImage photo={photo} />
                                <span title={photo.name}>
                                    图 {i + 1} · {photo.name || "商品图"}
                                    {bound && ` · 已绑定 ${bound.name}`}
                                </span>
                                <Select aria-label={`商品图 ${i + 1} 用途`} options={referenceRoleOptions} disabled={disabled} value={photo.role} onChange={(role: EcommerceReferenceRole) => update(photo, { role })} />
                                <Select aria-label={`商品图 ${i + 1} 角度或部位`} placeholder="角度或部位" allowClear options={referenceViewOptions} disabled={disabled} value={photo.view} onChange={(view) => update(photo, { view })} />
                            </div>
                        );
                    })}
                </div>
            )}
        </details>
    );
}

export function SKUEditor({ draft, onChange, disabled }: Props) {
    const { skus } = draft;
    const [selected, setSelected] = useState<string>();
    const current = skus.find((entry) => entry.id === selected) ?? skus[0];
    const total = skus.reduce((sum, sku) => sum + sku.count, 0);
    const refs = draft.references.filter((photo) => photo.role === "sku");
    const assigned = new Set(skus.map((sku) => sku.resourceId).filter(Boolean));
    const unbound = refs.filter((photo) => !assigned.has(photo.resourceId));
    const boundPhoto = refs.find((photo) => photo.resourceId === current?.resourceId);
    const save = (next: EcommerceSku[]) => onChange(skuDraftPatch(draft, next));
    const add = () => {
        const id = createClientUUID();
        save([...skus, { id, name: "", color: "", spec: "", packaging: "", price: "", claims: "", count: total < 30 ? 1 : 0 }]);
        setSelected(id);
    };
    const update = (patch: Partial<EcommerceSku>) => save(skus.map((entry) => (entry === current ? { ...entry, ...patch } : entry)));
    const remove = () => {
        const next = skus.filter((entry) => entry !== current);
        save(next);
        setSelected(next[0]?.id);
    };
    const invalidCount = draft.imageType === "sku" && (total < 1 || total > 30);
    return (
        <details className="ecs-fold ecs-extra-fold ecs-identity" open={draft.imageType === "sku"}>
            <summary>
                <ChevronDown aria-hidden className="ecs-fold-chevron" size={14} />
                <strong>SKU 与规格</strong>
                <span>{skus.length ? `${skus.length} 款 · 计划 ${total} 张` : "按颜色、包装或型号区分"}</span>
            </summary>
            <div className="ecs-sku-body">
                <div className="ecs-sku-actions">
                    {current && (
                        <Select
                            aria-label="选择要编辑的 SKU"
                            value={current.id}
                            showSearch={{ optionFilterProp: "label" }}
                            options={skus.map((entry, index) => ({ value: entry.id, label: `${index + 1} · ${entry.name?.trim() || "待填写名称"} · ${entry.count} 张` }))}
                            onChange={(id: string) => setSelected(id)}
                        />
                    )}
                    <Button htmlType="button" disabled={disabled || skus.length >= 30} icon={<Plus size={14} aria-hidden />} onClick={add}>
                        添加 SKU
                    </Button>
                    {current && (
                        <Popconfirm title="移除此款 SKU？" description="款式资料会从草稿移除，原图和已有作品保留。" onConfirm={remove} disabled={disabled} okText="移除" cancelText="取消">
                            <Button aria-label="移除当前 SKU" htmlType="button" disabled={disabled} icon={<Trash2 size={14} aria-hidden />} />
                        </Popconfirm>
                    )}
                </div>
                {current && (
                    <div key={current.id} className="ecs-identity-fields">
                        <label data-invalid={!current.name?.trim() || undefined}>
                            <span>SKU 名称或编号</span>
                            <Input required value={current.name} aria-invalid={!current.name?.trim()} maxLength={128} disabled={disabled} placeholder="如黑色 500ml" onChange={(event) => update({ name: event.target.value })} />
                        </label>
                        <label>
                            <span>本款出图张数</span>
                            <InputNumber<number> min={0} max={30} precision={0} disabled={disabled} value={current.count} onChange={(value) => update({ count: value ?? 0 })} />
                        </label>
                        <div className="ecs-sku-binding">
                            {boundPhoto && <ProductImage photo={boundPhoto} />}
                            <Select
                                aria-label="绑定当前 SKU 专属参考图"
                                placeholder={refs.length ? "选择专属参考图" : "请先将商品图标为 SKU 参考"}
                                disabled={disabled || (!refs.length && !current.resourceId)}
                                allowClear
                                value={current.resourceId}
                                options={refs.map((ref, i) => ({ value: ref.resourceId, label: `专图 ${i + 1} · ${ref.name || "商品参考"}`, disabled: ref !== boundPhoto && assigned.has(ref.resourceId) }))}
                                onChange={(resourceId: string | undefined) => update({ resourceId })}
                            />
                        </div>
                        {skuFields.map(([key, label, placeholder, limit]) => (
                            <label key={key}>
                                <span>{label}</span>
                                <Input maxLength={limit} disabled={disabled} placeholder={placeholder} value={current[key] || ""} onChange={(event) => update({ [key]: event.target.value })} />
                            </label>
                        ))}
                        <QuantityField value={current.expectedQuantity} disabled={disabled} inherited={draft.expectedQuantity} onChange={(expectedQuantity) => update({ expectedQuantity })} />
                    </div>
                )}
                {invalidCount && (
                    <p className="ecs-identity-note" role="alert">
                        每轮 SKU 图合计需 1 至 30 张。张数为 0 的款式本轮不制作。
                    </p>
                )}
                {unbound.length > 0 && (
                    <p className="ecs-identity-note" role="status">
                        {unbound.length} 张 SKU 参考图尚未绑定，不会用于对应款式出图。
                    </p>
                )}
                {current && !boundPhoto && <p className="ecs-identity-note">本款无专属参考，请核对成图的颜色和规格。可在「商品一致性」中设置图片用途。</p>}
                {draft.imageType !== "sku" && <p className="ecs-identity-note">单商品创作时选择「SKU 图」，即可按款式和张数分别制作。</p>}
            </div>
        </details>
    );
}
