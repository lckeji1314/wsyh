import { Button, Input } from "antd";
import { PackageOpen, Sparkles } from "lucide-react";
import type { EcommerceDraft, EcommercePlan } from "@/services/api/ecommerce";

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
    const field = ([key, label, placeholder]: (typeof coreFields)[number] | (typeof extraFields)[number]) => (
        <label key={key}>
            <span>{label}</span>
            <Input placeholder={placeholder} disabled={disabled} value={draft[key]} onChange={(event) => onChange({ [key]: event.target.value })} />
        </label>
    );
    return (
        <div className="ecs-product-fields">
            <div className="ecs-brief-fields">{coreFields.map(field)}</div>
            <details className="ecs-fold">
                <summary>
                    更多资料
                    <span>{filled ? `已填 ${filled} 项` : "品牌、材质、规格等"}</span>
                </summary>
                <div className="ecs-brief-fields">{extraFields.map(field)}</div>
            </details>
        </div>
    );
}

export function ProductBrief({
    draft,
    plan,
    onChange,
    disabled,
    canPlan,
    onPlan,
    goal,
    price,
}: ProductFieldsProps & {
    plan: EcommercePlan | null;
    canPlan: boolean;
    onPlan?: () => void;
    goal: string;
    price?: number | null;
}) {
    const photoCount = draft.references.filter((ref) => ref.role === "primary" || ref.role === "detail").length;
    return (
        <section className="ecs-brief" aria-label="商品档案">
            <header>
                <PackageOpen size={20} aria-hidden />
                <div>
                    <strong>商品资料</strong>
                    <p>
                        {photoCount ? `${photoCount} 张商品图 · ` : ""}
                        {goal} · 图片和视频共用
                    </p>
                </div>
                {onPlan && (
                    <Button type="primary" icon={<Sparkles size={15} />} disabled={!canPlan} onClick={onPlan}>
                        分析商品并策划
                    </Button>
                )}
            </header>
            <ProductFields draft={draft} onChange={onChange} disabled={disabled} />
            {onPlan && <p>先看每张图的卖点、构图和文案，确认后出图。{price != null && `本次策划约 ${Number(price.toFixed(3))} 积分。`}</p>}
            {plan && plan.images.length > 0 && (
                <div className="ecs-brief-summary">
                    <strong>商品分析摘要</strong>
                    <p>{plan.productSummary}</p>
                    {plan.confirmedFacts.length > 0 && <p>已提供的事实 · {plan.confirmedFacts.join(" · ")}</p>}
                    {plan.uncertainFacts.length > 0 && <p>待核实 · {plan.uncertainFacts.join("、")}</p>}
                </div>
            )}
        </section>
    );
}
