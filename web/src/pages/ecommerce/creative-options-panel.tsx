import { Select } from "antd";
import type { EcommerceDraft } from "@/services/api/ecommerce";
import { commerceAllowsText, commerceExclusions, creativeControlFields, normalizeCreativeOptions } from "./creative-controls";
import { ecommerceTypeConfig } from "./type-config";
import { commercePlatformListingMain } from "./platform-style";
import { commercePlatformNoText } from "./platform-knowledge";

export function CreativeOptionsPanel({ draft, onChange }: { draft: EcommerceDraft; onChange: (patch: Partial<EcommerceDraft>) => void }) {
    const selected = normalizeCreativeOptions(draft);
    const platformNoText = commercePlatformListingMain(draft.platform, draft.imageType, draft.typeOptions?.purpose) || commercePlatformNoText(draft.platform, draft.imageType, draft.typeOptions?.purpose);
    const requestedNoText = commerceExclusions(draft.instruction).noText;
    const fixedNoText = Boolean(ecommerceTypeConfig[draft.imageType]?.noText) || draft.cloneOptions?.copyMode === "none" || platformNoText || requestedNoText;
    const allowsText = commerceAllowsText(draft);
    return (
        <section className="ecommerce-creative-options" aria-label="文案与视觉参数">
            <div className="ecommerce-creative-grid">
                {creativeControlFields.map((field) => (
                    <label className="ecommerce-field" key={field.key}>
                        <span>{field.label}</span>
                        <Select<string>
                            variant="filled"
                            aria-label={field.label}
                            value={!allowsText && field.key === "textMode" ? "none" : selected[field.key]}
                            options={field.options}
                            disabled={field.key === "textMode" ? fixedNoText : !allowsText && ["copyTone", "fontStyle", "informationDensity"].includes(field.key)}
                            onChange={(value) => onChange({ creativeOptions: { ...selected, [field.key]: value }, ...(field.key === "textMode" ? { noText: value === "none" } : {}) })}
                        />
                    </label>
                ))}
            </div>
            {!allowsText ? (
                <p className="ecommerce-creative-note">
                    {platformNoText
                        ? "所选平台的该类图片不添加营销文字，只保留商品本身的 Logo 与包装原文。"
                        : requestedNoText
                          ? "本轮需求指定不加文字。如需添加文案，请先修改本轮需求。"
                          : fixedNoText
                            ? "当前创作类型为纯图，保留商品本身的 Logo 与包装原文。"
                            : "已选择纯图无字。文案与字体设置保留，切回图文模式后生效。"}
                </p>
            ) : null}
        </section>
    );
}
