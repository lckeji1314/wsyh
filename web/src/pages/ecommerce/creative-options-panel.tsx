import { Select } from "antd";
import { ChevronDown } from "lucide-react";
import type { EcommerceDraft } from "@/services/api/ecommerce";
import { commerceAllowsText, creativeControlFields, defaultCreativeOptions, normalizeCreativeOptions } from "./creative-controls";
import { ecommerceTypeConfig } from "./type-config";
import { commercePlatformListingMain } from "./platform-style";

export function CreativeOptionsPanel({ draft, onChange }: { draft: EcommerceDraft; onChange: (patch: Partial<EcommerceDraft>) => void }) {
    const selected = normalizeCreativeOptions(draft);
    const platformNoText = commercePlatformListingMain(draft.platform, draft.imageType, draft.typeOptions?.purpose);
    const fixedNoText = Boolean(ecommerceTypeConfig[draft.imageType]?.noText) || draft.cloneOptions?.copyMode === "none" || platformNoText;
    const allowsText = commerceAllowsText(draft);
    const labelFor = (key: keyof typeof selected) => creativeControlFields.find((field) => field.key === key)?.options.find((opt) => opt.value === selected[key])?.label || "";
    const customCount = creativeControlFields.filter((field) => selected[field.key] !== defaultCreativeOptions[field.key]).length;
    const summaryText = !allowsText ? "纯图无字 · 仅保留商品原包装与 Logo" : [labelFor("textMode"), labelFor("copyTone"), labelFor("colorRhythm")].filter(Boolean).join(" · ");

    return (
        <section className="ecommerce-creative-options" aria-label="文案与视觉参数">
            <details className="ecs-collapsible ecs-creative-details">
                <summary className="ecs-collapsible-summary">
                    <span className="ecs-collapsible-title">
                        <strong>
                            文案与视觉偏好
                            {customCount > 0 && allowsText ? <em className="ecs-custom-pill">已调 {customCount} 项</em> : null}
                        </strong>
                        <small>{summaryText}</small>
                    </span>
                    <ChevronDown size={14} className="ecs-collapsible-chevron" aria-hidden="true" />
                </summary>
                <div className="ecs-collapsible-body">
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
                                ? "所选平台的 listing 主图须为纯白无字，只保留商品本身的 Logo 与包装原文；副图、A+ 等可添加文案。"
                                : fixedNoText
                                  ? "当前创作类型为纯图，保留商品本身的 Logo 与包装原文。"
                                  : "已选择纯图无字。文案与字体设置保留，切回图文模式后生效。"}
                        </p>
                    ) : null}
                </div>
            </details>
        </section>
    );
}
