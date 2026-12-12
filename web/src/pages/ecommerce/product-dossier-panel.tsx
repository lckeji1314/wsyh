import { Button, Input, Select } from "antd";
import { Check, ChevronDown, FolderOpen, Globe, Images, Minus, Plus, Sparkles, Trash2, Upload, UserRound, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { createClientUUID } from "@/lib/client-id";
import type { EcommerceDraft, EcommerceReference, EcommerceSku } from "@/services/api/ecommerce";
import { resourceStorageKey } from "@/services/api/resources";
import { labelOf, languages, options, platforms } from "./catalog";
import { PlatformMark, LanguageFlag } from "./market-picker";
import { COMMERCE_IMAGE_ACCEPT } from "./image-transfer";
import { commerceModelById, suggestCommerceModel, type CommerceModelProfile } from "./model-catalog";
import { ecommerceTypeConfig, fieldLabel, type ProductField } from "./type-config";

const dossierFields: Array<{ key: ProductField; label: string; placeholder: string; fullRow?: boolean }> = [
    { key: "claims", label: "核心卖点", placeholder: "仅填真实卖点，如：304不锈钢、Type-C快充", fullRow: true },
    { key: "specifications", label: "规格参数", placeholder: "例如：容量 350ml、功率 15W" },
    { key: "materials", label: "材质工艺", placeholder: "例如：磨砂铝合金、亲肤硅胶" },
    { key: "dimensions", label: "真实尺寸", placeholder: "例如：高 148mm × 直径 72mm" },
    { key: "packaging", label: "包装与配件", placeholder: "例如：主机×1、数据线×1、礼盒装" },
    { key: "brand", label: "品牌名称", placeholder: "选填，与包装 Logo 保持一致" },
    { key: "pricePosition", label: "价格 / 活动信息", placeholder: "制作海报时选填真实活动价与利益点" },
    { key: "lockedDetails", label: "禁改外观细节", placeholder: "例如：保留正面烫金 Logo 与顶部按键位置", fullRow: true },
];

export function ProductDossierPanel({
    draft,
    confirmedFacts = [],
    disabled = false,
    onChange,
    onPickSkuFromLibrary,
}: {
    draft: EcommerceDraft;
    confirmedFacts?: string[];
    disabled?: boolean;
    onChange: (patch: Partial<EcommerceDraft>) => void;
    onPickSkuFromLibrary?: (skuId: string) => void;
}) {
    const requiredFields = new Set(ecommerceTypeConfig[draft.imageType]?.required || []);
    const filledCount = dossierFields.filter(({ key }) => Boolean(draft[key]?.trim())).length;
    const missingRequired = [...requiredFields].some((key) => !draft[key]?.trim());
    const [open, setOpen] = useState(false);
    const isOpen = open || missingRequired;

    const unadoptedFacts = confirmedFacts.filter((fact) => fact.trim() && !draft.claims.includes(fact.trim()));
    const adoptConfirmedFacts = () => {
        if (!unadoptedFacts.length) return;
        const merged = [draft.claims.trim(), ...unadoptedFacts.map((item) => item.trim())].filter(Boolean).join("；");
        onChange({ claims: merged });
    };

    const productRefs = draft.references.filter((ref) => ref.role !== "model");
    const addSku = () => {
        const nextIndex = draft.skus.length + 1;
        const candidateRef = productRefs.find((ref) => ref.role === "sku" && !draft.skus.some((sku) => sku.resourceId === ref.resourceId)) || productRefs[0];
        const nextSku: EcommerceSku = {
            id: createClientUUID(),
            name: `款式 ${nextIndex}`,
            color: "",
            spec: "",
            packaging: "",
            claims: "",
            price: "",
            resourceId: candidateRef?.resourceId,
            count: 1,
        };
        const skus = [...draft.skus, nextSku];
        onChange({ skus, count: skus.reduce((sum, item) => sum + item.count, 0) });
    };
    const patchSku = (id: string, patch: Partial<EcommerceSku>) => {
        const skus = draft.skus.map((sku) => (sku.id === id ? { ...sku, ...patch } : sku));
        onChange({
            skus,
            count: Math.max(
                1,
                skus.reduce((sum, item) => sum + item.count, 0),
            ),
        });
    };
    const removeSku = (id: string) => {
        const skus = draft.skus.filter((sku) => sku.id !== id);
        onChange({
            skus,
            count: Math.max(
                1,
                skus.reduce((sum, item) => sum + item.count, 0),
            ),
        });
    };

    return (
        <div className="ecs-dossier-stack">
            {draft.imageType === "sku" ? (
                <section className="ecs-sku-panel" aria-label="SKU 规格配置">
                    <header className="ecs-sku-head">
                        <div>
                            <strong>SKU 批量列表</strong>
                            <span>共 {draft.skus.reduce((sum, sku) => sum + sku.count, 0) || 0} 张（上限 30 张）</span>
                        </div>
                        <Button size="small" icon={<Plus size={13} />} disabled={disabled || draft.skus.length >= 20} onClick={addSku}>
                            添加 SKU
                        </Button>
                    </header>
                    {draft.skus.length ? (
                        <div className="ecs-sku-list">
                            {draft.skus.map((sku, index) => (
                                <div className="ecs-sku-card" key={sku.id}>
                                    <div className="ecs-sku-card-top">
                                        <span className="ecs-sku-badge">#{index + 1}</span>
                                        <Input
                                            size="small"
                                            variant="filled"
                                            aria-label={`第 ${index + 1} 个 SKU 名称`}
                                            value={sku.name}
                                            disabled={disabled}
                                            placeholder="款式名（必填），如：樱花粉"
                                            onChange={(event) => patchSku(sku.id, { name: event.target.value })}
                                        />
                                        <div className="ecs-sku-stepper" role="group" aria-label={`${sku.name || `SKU ${index + 1}`}张数`}>
                                            <button type="button" aria-label="减少 SKU 张数" disabled={disabled || sku.count <= 1} onClick={() => patchSku(sku.id, { count: sku.count - 1 })}>
                                                <Minus size={12} />
                                            </button>
                                            <span>{sku.count}张</span>
                                            <button type="button" aria-label="增加 SKU 张数" disabled={disabled || draft.skus.reduce((sum, item) => sum + item.count, 0) >= 30} onClick={() => patchSku(sku.id, { count: sku.count + 1 })}>
                                                <Plus size={12} />
                                            </button>
                                        </div>
                                        <button type="button" className="ecs-sku-remove" aria-label={`删除 ${sku.name || `SKU ${index + 1}`}`} disabled={disabled} onClick={() => removeSku(sku.id)}>
                                            <Trash2 size={13} />
                                        </button>
                                    </div>
                                    <div className="ecs-sku-card-fields">
                                        <Input size="small" variant="filled" value={sku.color} disabled={disabled} placeholder="颜色/外观，如：雾面浅粉" onChange={(event) => patchSku(sku.id, { color: event.target.value })} />
                                        <Input size="small" variant="filled" value={sku.spec} disabled={disabled} placeholder="规格差异，如：500ml 礼盒版" onChange={(event) => patchSku(sku.id, { spec: event.target.value })} />
                                    </div>
                                    <div className="ecs-sku-ref-row">
                                        <Select
                                            size="small"
                                            variant="filled"
                                            className="ecs-sku-ref-select"
                                            aria-label={`第 ${index + 1} 个 SKU 绑定参考图`}
                                            placeholder="绑定该款商品参考图"
                                            allowClear
                                            disabled={disabled}
                                            value={sku.resourceId || undefined}
                                            options={productRefs.map((ref, refIndex) => ({
                                                value: ref.resourceId,
                                                label: ref.name?.trim() || `商品图 ${refIndex + 1}`,
                                            }))}
                                            onChange={(value) => patchSku(sku.id, { resourceId: value || undefined })}
                                        />
                                        {onPickSkuFromLibrary ? (
                                            <Button size="small" type="text" icon={<FolderOpen size={13} />} disabled={disabled} onClick={() => onPickSkuFromLibrary(sku.id)}>
                                                素材库
                                            </Button>
                                        ) : null}
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <button type="button" className="ecs-sku-empty" disabled={disabled} onClick={addSku}>
                            <Plus size={15} />
                            <span>添加第一个 SKU 款式（按颜色/规格统一版式批量出图）</span>
                        </button>
                    )}
                </section>
            ) : null}

            <details className={`ecs-collapsible ecs-dossier${missingRequired ? " is-required" : ""}`} open={isOpen} onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
                <summary className="ecs-collapsible-summary">
                    <span className="ecs-collapsible-title">
                        <strong>商品保真档案</strong>
                        <small>{missingRequired ? `请补充必填项：${[...requiredFields].map((key) => fieldLabel[key]).join("、")}` : filledCount ? `已锁定 ${filledCount} 项真实资料 · 跨轮复用` : "选填卖点/规格/禁改细节，防 AI 编造"}</small>
                    </span>
                    <ChevronDown size={14} className="ecs-collapsible-chevron" aria-hidden="true" />
                </summary>
                {isOpen ? (
                    <div className="ecs-collapsible-body ecs-dossier-body">
                        {unadoptedFacts.length ? (
                            <div className="ecs-dossier-adopt">
                                <span>已从本商品分析出 {unadoptedFacts.length} 条可见特征</span>
                                <button type="button" disabled={disabled} onClick={adoptConfirmedFacts}>
                                    <Sparkles size={12} />
                                    一键填入卖点
                                </button>
                            </div>
                        ) : null}
                        <div className="ecs-dossier-grid">
                            {dossierFields.map((item) => {
                                const required = requiredFields.has(item.key);
                                return (
                                    <label key={item.key} className={`ecs-field${item.fullRow ? " is-full" : ""}${required ? " is-required-field" : ""}`}>
                                        <span>
                                            {item.label}
                                            {required ? <em className="ecs-required-tag">必填</em> : null}
                                        </span>
                                        <Input variant="filled" value={draft[item.key]} disabled={disabled} placeholder={item.placeholder} onChange={(event) => onChange({ [item.key]: event.target.value })} />
                                    </label>
                                );
                            })}
                        </div>
                    </div>
                ) : null}
            </details>
        </div>
    );
}

export function InlineModelSelector({
    draft,
    references,
    primaryId,
    uploading = false,
    addingCatalogId = "",
    disabled = false,
    onOpenCatalog,
    onQuickAddCatalog,
    onUploadFiles,
    onOpenLibrary,
    onPrimary,
    onRemove,
}: {
    draft: EcommerceDraft;
    references: EcommerceReference[];
    primaryId?: string;
    uploading?: boolean;
    addingCatalogId?: string;
    disabled?: boolean;
    onOpenCatalog: () => void;
    onQuickAddCatalog?: (profile: CommerceModelProfile) => void;
    onUploadFiles: (files: File[]) => void;
    onOpenLibrary: () => void;
    onPrimary: (resourceId: string) => void;
    onRemove: (resourceId: string) => void;
}) {
    const inputRef = useRef<HTMLInputElement>(null);
    const activePrimary = primaryId && references.some((ref) => ref.resourceId === primaryId) ? primaryId : references[0]?.resourceId;
    const suggested = useMemo(() => suggestCommerceModel(draft), [draft]);
    const busy = disabled || uploading || Boolean(addingCatalogId);
    return (
        <section className="ecs-inline-models" aria-label="统一模特参考图">
            <div className="ecs-inline-models-head">
                <span>{references.length ? `已绑定 ${references.length} 位模特参考（点选设为主模特）` : "可选官方内置模特、本地上传或从素材库选定，整套画面保持同一人物"}</span>
                {!references.length && onQuickAddCatalog ? (
                    <button type="button" className="ecs-inline-model-suggest" disabled={busy} onClick={() => onQuickAddCatalog(suggested)}>
                        <Sparkles size={11} aria-hidden="true" />
                        <span>{addingCatalogId === suggested.id ? "正在载入…" : `推荐：${suggested.name}`}</span>
                    </button>
                ) : null}
            </div>
            {references.length ? (
                <div className="ecs-inline-models-list">
                    {references.map((ref, index) => {
                        const isPrimary = ref.resourceId === activePrimary;
                        const preset = commerceModelById(ref.catalogId);
                        const label = ref.name?.trim() || preset?.name || `模特 ${index + 1}`;
                        return (
                            <div key={`${ref.resourceId}-${index}`} className={`ecs-inline-model-chip${isPrimary ? " is-primary" : ""}`}>
                                <button
                                    type="button"
                                    className="ecs-inline-model-pick"
                                    aria-pressed={isPrimary}
                                    disabled={disabled}
                                    onClick={() => onPrimary(ref.resourceId)}
                                    title={isPrimary ? `${label}（当前主模特，贯穿整套）` : `点击将 ${label} 设为主模特`}
                                >
                                    <span className="ecs-inline-model-avatar">
                                        <CachedResourceImage storageKey={resourceStorageKey(ref.resourceId)} variant="thumbnail" alt={label} loading="lazy" decoding="async" fallback={<Images size={14} />} loadingFallback={<Images size={14} />} />
                                    </span>
                                    <span className="ecs-inline-model-meta">
                                        <strong>{label}</strong>
                                        <small>
                                            {isPrimary ? "主模特 · 全套一致" : "辅助模特"}
                                            {preset ? ` · ${preset.kind === "mannequin" ? "官方假人" : "官方模特"}` : ""}
                                        </small>
                                    </span>
                                    {isPrimary ? <Check size={13} aria-hidden="true" /> : null}
                                </button>
                                <button type="button" className="ecs-inline-model-remove" aria-label={`移除模特 ${label}`} disabled={busy} onClick={() => onRemove(ref.resourceId)}>
                                    <X size={13} />
                                </button>
                            </div>
                        );
                    })}
                </div>
            ) : null}
            <div className="ecs-inline-models-actions">
                <button type="button" className="ecs-minor-action is-catalog" disabled={busy} onClick={onOpenCatalog}>
                    <UserRound size={14} />
                    <span>{addingCatalogId ? "添加中…" : "官方模特库"}</span>
                </button>
                <button type="button" className="ecs-minor-action" disabled={busy} onClick={() => inputRef.current?.click()}>
                    <Upload size={14} />
                    <span>{uploading ? "上传中…" : "上传模特图"}</span>
                </button>
                <button type="button" className="ecs-minor-action" disabled={busy} onClick={onOpenLibrary}>
                    <FolderOpen size={14} />
                    <span>从素材库选</span>
                </button>
                <input
                    ref={inputRef}
                    type="file"
                    hidden
                    multiple
                    accept={COMMERCE_IMAGE_ACCEPT}
                    aria-label="上传模特参考图文件"
                    disabled={busy}
                    onChange={(event) => {
                        const files = Array.from(event.target.files || []);
                        event.target.value = "";
                        if (files.length) onUploadFiles(files);
                    }}
                />
            </div>
        </section>
    );
}

const quickMarkets: Array<{ label: string; platform: string; language: string; region: string }> = [
    { label: "Amazon · 英文", platform: "amazon", language: "en", region: "美国" },
    { label: "TikTok · 英文", platform: "tiktok", language: "en", region: "北美/英国" },
    { label: "Shopee · 英文", platform: "shopee", language: "en", region: "东南亚" },
    { label: "Rakuten · 日文", platform: "rakuten", language: "ja", region: "日本" },
    { label: "Coupang · 韩文", platform: "coupang", language: "ko", region: "韩国" },
    { label: "Ozon · 俄语", platform: "ozon", language: "ru", region: "俄罗斯" },
    { label: "Noon · 阿语", platform: "noon", language: "ar", region: "中东" },
    { label: "小红书 · 简中", platform: "xiaohongshu", language: "zh-CN", region: "中国" },
];

export function CrossMarketForkModal({
    open,
    draft,
    hasPlan,
    disabled = false,
    onClose,
    onConfirm,
}: {
    open: boolean;
    draft: EcommerceDraft;
    hasPlan: boolean;
    disabled?: boolean;
    onClose: () => void;
    onConfirm: (target: { platform: string; language: string; region: string; autoRun: boolean }) => void;
}) {
    const [platform, setPlatform] = useState(draft.platform === "taobao" ? "amazon" : "taobao");
    const [language, setLanguage] = useState(draft.language === "zh-CN" ? "en" : "zh-CN");
    const [region, setRegion] = useState(draft.region || "");
    const isRtl = language === "ar";
    const isAmazonStrict = ["amazon", "ebay", "walmart"].includes(platform);

    return (
        <AppModal open={open} onCancel={onClose} footer={null} centered width="min(560px, calc(100vw - 24px))" title="跨平台 / 多语种套图裂变" className="ecs-fork-modal">
            <div className="ecs-fork-body">
                <p className="ecs-fork-lead">沿用当前商品图片、保真档案与已选视觉风格，一键切换目标市场规范与图中语言派生新一轮套图，已完成作品自动归档保留。</p>
                <div className="ecs-fork-presets" role="group" aria-label="常用跨境与国内市场预设">
                    {quickMarkets.map((preset) => {
                        const active = platform === preset.platform && language === preset.language;
                        return (
                            <button
                                key={preset.label}
                                type="button"
                                className="ecs-chip"
                                aria-pressed={active}
                                onClick={() => {
                                    setPlatform(preset.platform);
                                    setLanguage(preset.language);
                                    setRegion(preset.region);
                                }}
                            >
                                <PlatformMark platform={preset.platform} />
                                <span>{preset.label}</span>
                            </button>
                        );
                    })}
                </div>
                <div className="ecs-fork-fields">
                    <label className="ecs-field">
                        <span>目标电商平台</span>
                        <Select variant="filled" aria-label="裂变目标平台" value={platform} options={options(platforms)} onChange={setPlatform} />
                    </label>
                    <label className="ecs-field">
                        <span>图中文字语言</span>
                        <Select variant="filled" aria-label="裂变目标语言" value={language} options={options(languages)} onChange={setLanguage} />
                    </label>
                </div>
                <label className="ecs-field">
                    <span>目标国家 / 地区（选填，用于适配人物面孔与场景）</span>
                    <Input variant="filled" prefix={<Globe size={14} />} value={region} placeholder="例如：美国、日本、中东、欧洲" onChange={(event) => setRegion(event.target.value)} />
                </label>
                {isAmazonStrict || isRtl ? (
                    <div className="ecs-fork-compliance" role="note">
                        {isAmazonStrict ? <p>• {labelOf(platforms, platform)} 规范已启用：首张主图自动遵循纯白无字要求，副图与模块图按目标语言排版。</p> : null}
                        {isRtl ? <p>• 阿拉伯语采用从右向左（RTL）阅读顺序，策划时会自动预留右侧主标题与对齐留白。</p> : null}
                    </div>
                ) : null}
                <footer className="ecs-fork-footer">
                    <span className="ecs-fork-summary">
                        <LanguageFlag language={language} />
                        <span>
                            {labelOf(platforms, platform)} · {labelOf(languages, language)}
                        </span>
                    </span>
                    <div className="ecs-fork-actions">
                        <Button onClick={() => onConfirm({ platform, language, region, autoRun: false })} disabled={disabled}>
                            仅回填配置
                        </Button>
                        <Button type="primary" icon={<Sparkles size={14} />} disabled={disabled} onClick={() => onConfirm({ platform, language, region, autoRun: true })}>
                            {hasPlan && draft.creativeDirectionId ? "按原风格策划新语种" : "开始多语种创作"}
                        </Button>
                    </div>
                </footer>
            </div>
        </AppModal>
    );
}
