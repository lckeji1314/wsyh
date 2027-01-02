import { Button, Checkbox, Input, Popconfirm } from "antd";
import { ChevronDown, ChevronUp, PackageOpen, PencilLine, Save } from "lucide-react";
import { useId, useState } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import type { EcommerceDraft } from "@/services/api/ecommerce";
import { resourceStorageKey } from "@/services/api/resources";
import { ProductIdentityFields, SKUEditor } from "./sku-editor";

const coreFields = [
    ["productName", "商品名称", "例如：便携式香薰机"],
    ["category", "品类", "如蓝牙耳机"],
    ["description", "商品说明", "功能、用途与使用场景"],
    ["claims", "已核实卖点", "有依据的参数或使用优势"],
] as const;

const extraFields = [
    ["brand", "品牌", "品牌或店铺名"],
    ["colors", "颜色与外观", "实物颜色和款式"],
    ["materials", "材质", "仅填写已核实的信息"],
    ["specifications", "规格", "型号、容量或可选规格"],
    ["dimensions", "尺寸", "商品尺寸与单位"],
    ["packaging", "包装与配件", "实际交付内容"],
    ["lockedDetails", "必须保留", "如标志、接口位置、包装文字"],
] as const;

type ProductFieldsProps = {
    draft: EcommerceDraft;
    onChange: (value: Partial<EcommerceDraft>) => void;
    disabled: boolean;
};

export function ProductFields({ draft, onChange, disabled }: ProductFieldsProps) {
    const filled = extraFields.filter(([key]) => draft[key]?.trim()).length;
    const renderField = ([key, label, placeholder]: (typeof coreFields)[number] | (typeof extraFields)[number]) => (
        <label key={key} className="ecs-brief-field">
            <span>{label}</span>
            <Input placeholder={placeholder} disabled={disabled} value={draft[key]} onChange={(event) => onChange({ [key]: event.target.value })} />
        </label>
    );

    return (
        <div className="ecs-product-fields">
            <div className="ecs-brief-fields">{coreFields.map(renderField)}</div>
            <details className="ecs-fold ecs-extra-fold">
                <summary>
                    <ChevronDown aria-hidden={true} className="ecs-fold-chevron" size={14} />
                    <strong>更多资料</strong>
                    <span>{filled ? `已填 ${filled} 项` : "品牌、材质、规格等"}</span>
                </summary>
                <div className="ecs-brief-fields">{extraFields.map(renderField)}</div>
            </details>
            <ProductIdentityFields disabled={disabled} draft={draft} onChange={onChange} />
            <SKUEditor disabled={disabled} draft={draft} onChange={onChange} />
        </div>
    );
}

type ProductBriefProps = ProductFieldsProps & {
    identity?: { name: string; context: string; cover?: string };
    onSave?: () => void;
    onNewProduct?: () => void;
};

export function ProductBrief({ draft, onChange, disabled, identity, onSave, onNewProduct }: ProductBriefProps) {
    const fieldsId = useId();
    const [editing, setEditing] = useState(true);
    const summary = identity ? [draft.specifications, draft.colors, identity.context].filter(Boolean).join(" · ") : [draft.productName, draft.category].filter(Boolean).join(" · ") || draft.description || "可补充商品名称和已核实的卖点";
    const placeholder = <PackageOpen aria-hidden={true} size={18} />;

    return (
        <section className="ecs-brief ecs-brief-compact" aria-label="商品档案">
            <header className="ecs-brief-header">
                <span className={`ecs-product-cover${identity?.cover ? "" : " is-placeholder"}`}>
                    {identity?.cover ? <CachedResourceImage storageKey={resourceStorageKey(identity.cover)} variant="thumbnail" alt="" fallback={placeholder} /> : placeholder}
                </span>
                <div className={identity ? "ecs-project-line" : "ecs-brief-summary"}>
                    <strong title={identity?.name}>{identity?.name || "商品资料"}</strong>
                    <p title={summary}>{summary}</p>
                </div>
                <Button
                    htmlType="button"
                    type="text"
                    size="small"
                    autoInsertSpace={false}
                    className="ecs-brief-edit"
                    aria-expanded={editing}
                    aria-controls={fieldsId}
                    icon={editing ? <ChevronUp aria-hidden={true} size={14} /> : <PencilLine aria-hidden={true} size={14} />}
                    onClick={() => setEditing((value) => !value)}
                >
                    {editing ? "收起" : "编辑资料"}
                </Button>
            </header>
            <div id={fieldsId} className="ecs-brief-body" hidden={!editing}>
                <ProductFields disabled={disabled} draft={draft} onChange={onChange} />
                {onSave && (
                    <div className="ecs-profile-options">
                        <strong className="ecs-profile-title">下次用此商品继续创作时</strong>
                        <div className="ecs-profile-checks">
                            {(
                                [
                                    ["keepStyle", "沿用已确认的视觉风格"],
                                    ["keepModel", "沿用已选择的模特"],
                                    ["keepInstruction", "沿用本轮文字要求（含临时活动）"],
                                ] as const
                            ).map(([key, label]) => {
                                const checked = Boolean(draft.productProfile?.[key]);
                                return (
                                    <Checkbox
                                        key={key}
                                        className={`ecs-profile-check${checked ? " is-checked" : ""}`}
                                        disabled={disabled}
                                        checked={checked}
                                        onChange={(event) =>
                                            onChange({
                                                productProfile: {
                                                    keepStyle: false,
                                                    keepModel: false,
                                                    keepInstruction: false,
                                                    ...draft.productProfile,
                                                    [key]: event.target.checked,
                                                },
                                            })
                                        }
                                    >
                                        {label}
                                    </Checkbox>
                                );
                            })}
                        </div>
                        <div className="ecs-profile-actions">
                            <Button htmlType="button" type="primary" size="small" className="ecs-profile-save" icon={<Save aria-hidden={true} size={14} />} disabled={disabled} onClick={onSave}>
                                保存商品及草稿
                            </Button>
                            {onNewProduct && (
                                <Popconfirm title="另开项目制作新商品？" description="已保存的商品和作品会保留。若有未保存的修改，请先取消并保存草稿。" okText="另开项目" cancelText="取消" onConfirm={onNewProduct} disabled={disabled}>
                                    <Button htmlType="button" size="small" className="ecs-profile-switch" disabled={disabled}>
                                        更换商品
                                    </Button>
                                </Popconfirm>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </section>
    );
}
